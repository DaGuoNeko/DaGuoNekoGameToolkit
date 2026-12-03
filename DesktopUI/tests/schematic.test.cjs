const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const zlib = require("node:zlib");
const nbt = require("prismarine-nbt");
const { artifactPath } = require("./fixtures/artifacts.cjs");
const { FileSelections } = require("../electron/file-selection.cjs");
const { readSchematic, schematicPreview, writeSchematicWorld } = require("../electron/domains/worlds/schematic.cjs");
const { parseAnvilChunk, bedrockCells } = require("../electron/domains/worlds/map-preview.cjs");
const { prepareChunker } = require("../electron/domains/worlds/chunker.cjs");
const { ArchitectureImport } = require("../electron/domains/worlds/architecture-import.cjs");

async function fixture() {
  const directory = artifactPath("schematic");
  await fs.mkdir(directory, { recursive: true });
  const root = await fs.mkdtemp(path.join(directory, "building-"));
  const source = path.join(root, "building.schematic");
  const size = 17 * 17 * 2;
  const blocks = Array(size).fill(0), metadata = Array(size).fill(0);
  blocks[0] = 1;
  blocks[size - 1] = 35;
  metadata[size - 1] = 14;
  const tags = {
    Width: nbt.short(17), Height: nbt.short(17), Length: nbt.short(2), Materials: nbt.string("Alpha"),
    Blocks: nbt.byteArray(blocks), Data: nbt.byteArray(metadata),
    TileEntities: nbt.list({ type: "compound", value: [{ id: nbt.string("Control") }] }),
  };
  const encode = patch => zlib.gzipSync(nbt.writeUncompressed(nbt.comp({ ...tags, ...patch }, "Schematic")));
  await fs.writeFile(source, encode());
  return { source, root, encode };
}

test("schematic preview validates selection and dimensions, and the Anvil snapshot preserves layout and data nibbles", async t => {
  const { source, root, encode } = await fixture();
  const selections = new FileSelections();
  t.after(() => selections.dispose());
  const selection = await selections.allow(source, "schematic");
  const file = await readSchematic(source, selection);
  const preview = schematicPreview(file);
  assert.deepEqual(preview.size, [17, 17, 2]);
  assert.equal(preview.solid, 2);
  assert.equal(preview.blockEntities, 1);
  assert.match(preview.tiles[0].image, /^data:image\/png;base64,/);
  const directory = path.join(root, "java");
  await writeSchematicWorld(file, directory);
  const region = await fs.readFile(path.join(directory, "region/r.0.0.mca"));
  const first = nbt.simplify(parseAnvilChunk(region, 0)).Level;
  const second = nbt.simplify(parseAnvilChunk(region, 1)).Level;
  assert.equal(first.Sections[0].Blocks[0], 1);
  assert.equal(second.Sections[0].Y, 1);
  assert.equal(second.Sections[0].Blocks[16], 35);
  assert.equal(second.Sections[0].Data[8], 14);
  assert.deepEqual(first.TileEntities, []);
  await fs.writeFile(source, encode({ Width: nbt.short(3) }));
  await assert.rejects(readSchematic(source, selection), /变化/);
  await assert.rejects(readSchematic(source), /格式无效/);
});

test("legacy Anvil source converts into a readable Bedrock map", { skip: !process.env.DGN_SCHEMATIC_TEST_CHUNKER }, async () => {
  const { source, root } = await fixture();
  const directory = path.join(root, "java");
  await writeSchematicWorld(await readSchematic(source), directory);
  const result = await prepareChunker({ javaPath: directory, chunkerJar: process.env.DGN_SCHEMATIC_TEST_CHUNKER, outputRoot: root });
  const map = await bedrockCells(result.outputDirectory, "overworld");
  const cells = map.cells.map(({ x, z, height, name }) => [x, z, height, name]).sort((a, b) => a[0] - b[0]);
  assert.deepEqual(cells, [[0, 0, 0, "minecraft:stone"], [16, 1, 16, "minecraft:red_wool"]], result.stdout + result.stderr);
});

test("schematic terrain preparation binds the preview and bounds before registering a converted copy", async () => {
  const { source, root } = await fixture();
  const file = await readSchematic(source);
  let imports = 0;
  const converted = path.join(root, "bedrock");
  const service = new ArchitectureImport({
    dataRoot: root, sessions: { workers: [] },
    worlds: {
      read: async () => ({}), find: () => ({ id: "target", profileId: "profile", name: "Target" }),
      importWorld: async (profile, name, directory, mode) => {
        imports++;
        assert.deepEqual([profile, directory, mode], ["profile", converted, "copy"]);
        return { id: "source", profileId: profile };
      },
    },
    converter: async ({ javaPath }) => {
      assert((await fs.stat(path.join(javaPath, "region/r.0.0.mca"))).isFile());
      return { outputDirectory: converted, stdout: "", stderr: "" };
    },
  });
  const jar = path.join(root, "fixture.jar");
  await fs.writeFile(jar, "");
  const args = {
    kind: "schematic", source, schematicDigest: file.digest, chunkerJar: jar, targetWorldId: "target",
    planning: { x1: 0, y1: 0, z1: 0, x2: 16, y2: 16, z2: 1, sourceDimension: 0, targetDimension: 0,
      targetX: 0, targetY: 64, targetZ: 0, policy: "overwrite", includeAir: false },
  };
  await assert.rejects(service.prepare({ ...args, schematicDigest: "0".repeat(64) }), /已变化/);
  await assert.rejects(service.prepare({ ...args, planning: { ...args.planning, x2: 17 } }), /位于建筑模板内/);
  assert.equal(imports, 0);
  await service.prepare(args);
  await service.job;
  assert.equal(service.task.stage, "prepared", service.task.error);
  assert.deepEqual(service.task.schematicSize, [17, 17, 2]);
  assert.equal(service.task.sourceWorldId, "source");
  assert.equal(imports, 1);
  assert.equal((await readSchematic(source)).digest, file.digest);
});
