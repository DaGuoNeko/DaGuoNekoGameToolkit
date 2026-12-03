const fs = require("node:fs/promises");
const path = require("node:path");
const { createHash } = require("node:crypto");
const zlib = require("node:zlib");
const { promisify } = require("node:util");
const nbt = require("prismarine-nbt");
const { LIMIT } = require("../../../shared/terrain-model.cjs");
const { inspectSelection, readSelectedFile } = require("../../file-selection.cjs");
const { parseNbtRecord } = require("./world-data-codec.cjs");
const { shadeCells, tileImages } = require("./map-colors.cjs");

const gunzip = promisify(zlib.gunzip);
const deflate = promisify(zlib.deflate);
const MIB = 1024 ** 2;
const MAX_NBT = 176 * MIB;
// shortcut: 俯视图只给常见旧版材质配色，需要逐方块精确着色时再补齐旧版配色表。
const names = {
  1: "stone", 2: "grass_block", 3: "dirt", 4: "cobblestone", 5: "oak_planks", 7: "bedrock",
  8: "water", 9: "water", 10: "lava", 11: "lava", 12: "sand", 13: "gravel", 17: "oak_log",
  18: "oak_leaves", 20: "glass", 22: "lapis_block", 24: "sandstone", 41: "gold_block",
  42: "iron_block", 45: "bricks", 48: "mossy_cobblestone", 49: "obsidian", 57: "diamond_block",
  78: "snow", 79: "ice", 80: "snow_block", 82: "clay", 87: "netherrack", 88: "soul_sand",
  89: "glowstone", 98: "stone_bricks", 110: "mycelium", 112: "nether_bricks", 121: "end_stone",
  133: "emerald_block", 155: "quartz_block", 159: "terracotta", 165: "slime_block",
  168: "prismarine", 169: "sea_lantern", 172: "terracotta", 174: "packed_ice", 179: "red_sandstone",
};
const dyes = ["white", "orange", "magenta", "light_blue", "yellow", "lime", "pink", "gray",
  "light_gray", "cyan", "purple", "blue", "brown", "green", "red", "black"];
const dyed = { 35: "wool", 95: "stained_glass", 159: "terracotta", 160: "stained_glass", 171: "carpet", 251: "concrete", 252: "concrete_powder" };
const nibble = (array, index) => (array[index >> 1] >>> ((index & 1) * 4)) & 15;
const at = (file, x, y, z) => (y * file.length + z) * file.width + x;

async function readSchematic(source, selection) {
  if (typeof source !== "string" || !/\.schematic$/i.test(source)) throw Error("请选择旧版 .schematic 文件");
  const bytes = await readSelectedFile(selection || await inspectSelection(source, "file"), 128 * MIB, "建筑模板");
  const raw = bytes[0] === 31 && bytes[1] === 139 ? await gunzip(bytes, { maxOutputLength: MAX_NBT }) : bytes;
  const root = parseNbtRecord(raw, { little: false, maxBytes: MAX_NBT, rawByteArrays: true });
  const v = root.value;
  const [width, height, length] = [v.Width, v.Height, v.Length];
  const volume = width * height * length;
  if (root.name !== "Schematic" || root.size !== raw.length || v.Materials !== "Alpha" ||
    !["Width", "Height", "Length"].every(key => root.types["/" + key] === "short" && v[key] > 0) ||
    volume > LIMIT || !Buffer.isBuffer(v.Blocks) || v.Blocks.length !== volume ||
    !Buffer.isBuffer(v.Data) || v.Data.length !== volume ||
    (v.AddBlocks !== undefined && (!Buffer.isBuffer(v.AddBlocks) || v.AddBlocks.length !== Math.ceil(volume / 2))))
    throw Error("建筑模板格式无效；需要旧版 Alpha Schematic，最多 67108864 格");
  let solid = 0, extended = 0;
  for (let i = 0; i < volume; i++) {
    const high = v.AddBlocks ? nibble(v.AddBlocks, i) : 0;
    if (v.Blocks[i] || high) solid++;
    if (high) extended++;
  }
  return {
    width, height, length, volume, solid, extended,
    blocks: v.Blocks, data: v.Data, add: v.AddBlocks,
    entities: Array.isArray(v.Entities) ? v.Entities.length : 0,
    blockEntities: Array.isArray(v.TileEntities) ? v.TileEntities.length : 0,
    digest: createHash("sha256").update(bytes).digest("hex"),
  };
}

function schematicPreview(file) {
  const scale = Math.max(1, Math.ceil(Math.max(file.width, file.length) / 640));
  const width = Math.ceil(file.width / scale), length = Math.ceil(file.length / scale);
  const cells = [];
  for (let z = 0; z < length; z++) for (let x = 0; x < width; x++) {
    const sx = Math.min(file.width - 1, x * scale + Math.floor(scale / 2));
    const sz = Math.min(file.length - 1, z * scale + Math.floor(scale / 2));
    for (let y = file.height - 1; y >= 0; y--) {
      const i = at(file, sx, y, sz), id = file.blocks[i], high = file.add && nibble(file.add, i);
      if (!id && !high) continue;
      const name = high ? "unknown" : dyed[id] ? dyes[file.data[i] & 15] + "_" + dyed[id] : names[id] || "unknown";
      cells.push({ x, z, height: y, name: "minecraft:" + name });
      break;
    }
  }
  const { tiles } = tileImages(shadeCells(cells, true, true));
  return {
    size: [file.width, file.height, file.length], volume: file.volume, solid: file.solid,
    digest: file.digest, extended: file.extended, entities: file.entities, blockEntities: file.blockEntities,
    width, length, tiles,
  };
}

// 保存为 Chunker 可读的 1.12.2 Anvil 来源。模板中的实体和可执行 NBT 不进入运行副本。
async function writeSchematicWorld(file, directory, check = () => {}) {
  if (file.height > 256 || file.extended) throw Error("旧版转换支持高度 256 格及标准数字方块 ID；此建筑仍可预览");
  if (!file.solid) throw Error("建筑模板没有可导入的方块");
  const chunksX = Math.ceil(file.width / 16), chunksZ = Math.ceil(file.length / 16);
  if (chunksX * chunksZ > 8192) throw Error("模板跨度过大，请分开导出后再导入");
  const regionPath = path.join(directory, "region");
  await fs.mkdir(regionPath, { recursive: true });
  const dataVersion = nbt.int(1343);
  const level = nbt.comp({ Data: nbt.comp({
    DataVersion: dataVersion, version: nbt.int(19133), LevelName: nbt.string("Schematic"),
    generatorName: nbt.string("flat"), generatorOptions: nbt.string("3;minecraft:air;1;"),
    SpawnX: nbt.int(0), SpawnY: nbt.int(Math.max(64, file.height)), SpawnZ: nbt.int(0),
  }) });
  await fs.writeFile(path.join(directory, "level.dat"), zlib.gzipSync(nbt.writeUncompressed(level)), { flag: "wx" });
  const byteArray = bytes => nbt.byteArray(new Int8Array(bytes.buffer, bytes.byteOffset, bytes.length));
  const list = value => nbt.list({ type: "compound", value });
  for (let rx = 0; rx * 32 < chunksX; rx++) for (let rz = 0; rz * 32 < chunksZ; rz++) {
    const header = Buffer.alloc(8192), payload = [];
    let sector = 2;
    for (let cz = rz * 32; cz < Math.min(chunksZ, (rz + 1) * 32); cz++) {
      for (let cx = rx * 32; cx < Math.min(chunksX, (rx + 1) * 32); cx++) {
        check();
        const sections = [], heightMap = new Int32Array(256);
        for (let sy = 0; sy * 16 < file.height; sy++) {
          const blocks = Buffer.alloc(4096), metadata = Buffer.alloc(2048);
          let populated = false;
          for (let y = 0; y < 16 && sy * 16 + y < file.height; y++) {
            for (let z = 0; z < 16 && cz * 16 + z < file.length; z++) {
              const start = at(file, cx * 16, sy * 16 + y, cz * 16 + z);
              for (let x = 0; x < 16 && cx * 16 + x < file.width; x++) {
                const id = file.blocks[start + x];
                if (!id) continue;
                const i = (y * 16 + z) * 16 + x;
                blocks[i] = id;
                metadata[i >> 1] |= (file.data[start + x] & 15) << ((i & 1) * 4);
                heightMap[z * 16 + x] = sy * 16 + y + 1;
                populated = true;
              }
            }
          }
          if (populated) sections.push({
            Y: nbt.byte(sy), Blocks: byteArray(blocks), Data: byteArray(metadata),
            SkyLight: byteArray(Buffer.alloc(2048, 255)), BlockLight: byteArray(Buffer.alloc(2048)),
          });
        }
        const chunk = nbt.comp({ DataVersion: dataVersion, Level: nbt.comp({
          xPos: nbt.int(cx), zPos: nbt.int(cz), TerrainPopulated: nbt.byte(1), LightPopulated: nbt.byte(1),
          HeightMap: nbt.intArray(heightMap), Biomes: byteArray(Buffer.alloc(256, 1)),
          Sections: list(sections), Entities: list([]), TileEntities: list([]),
        }) });
        const compressed = await deflate(nbt.writeUncompressed(chunk));
        const record = Buffer.alloc(Math.ceil((compressed.length + 5) / 4096) * 4096);
        record.writeUInt32BE(compressed.length + 1);
        record[4] = 2;
        compressed.copy(record, 5);
        const sectors = record.length / 4096;
        header.writeUInt32BE(sector * 256 + sectors, ((cz & 31) * 32 + (cx & 31)) * 4);
        sector += sectors;
        payload.push(record);
      }
    }
    await fs.writeFile(path.join(regionPath, `r.${rx}.${rz}.mca`), Buffer.concat([header, ...payload]), { flag: "wx" });
  }
}

module.exports = { readSchematic, schematicPreview, writeSchematicWorld };
