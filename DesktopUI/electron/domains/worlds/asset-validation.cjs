const fs = require("node:fs/promises");
const path = require("node:path");
const crypto = require("node:crypto");
const jsonc = require("jsonc-parser");
const { walkPackDirectory } = require("./world-path.cjs");

const PNG_SIGNATURE = Buffer.from([137,80,78,71,13,10,26,10]);
const jsonExt = new Set([".json", ".jsonc", ".material"]);
const refKey = /(?:^|[_:.\-])(?:textures?|images?|resources?|paths?|files?|atlas|materials?|sprites?)$/i;
const pathValue = /^(?:[a-z0-9_.-]+:)?[a-z0-9_./\\-]+(?:\.(?:png|tga|jpg|jpeg|json|jsonc|material))?$/i;
const crcTable = Array.from({length:256},(_,n)=>{let c=n;for(let i=0;i<8;i++)c=(c&1)?0xedb88320^(c>>>1):c>>>1;return c>>>0;});
function crc32(bytes) { let c=0xffffffff; for(const b of bytes)c=crcTable[(c^b)&255]^(c>>>8); return (c^0xffffffff)>>>0; }

function digest(text) {
  return crypto.createHash("sha256").update(text).digest("hex");
}
function inside(root, file) {
  const rel = path.relative(root, path.resolve(file));
  return rel && rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
}
async function pngError(file, warnings, rel) {
  const bytes = Buffer.isBuffer(file) ? file : await fs.readFile(file);
  if (warnings && ((bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255 && bytes.at(-2) === 255 && bytes.at(-1) === 217) ||
      (bytes.length >= 26 && bytes.subarray(-18).toString("ascii") === "TRUEVISION-XFILE.\0"))) {
    warnings.push({ type:"image_format_mismatch", file:rel, format:bytes[0] === 255 ? "JPEG" : "TGA" });
    return null;
  }
  const chunks = [];
  if (bytes.length < 33 || !bytes.subarray(0, 8).equals(PNG_SIGNATURE)) return "PNG 签名或文件长度无效";
  let offset = 8, sawHeader = false, sawData = false, sawEnd = false;
  while (offset + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(offset), type = bytes.toString("ascii", offset + 4, offset + 8);
    if (length > bytes.length - offset - 12) return "PNG chunk 超出文件长度";
    if (!/^[A-Za-z]{4}$/.test(type)) return "PNG chunk 类型无效";
    if (!sawHeader && type !== "IHDR") return "PNG 首个 chunk 不是 IHDR";
    if (type === "IHDR") {
      if (sawHeader || length !== 13 || bytes.readUInt32BE(offset + 8) < 1 || bytes.readUInt32BE(offset + 12) < 1)
        return "PNG IHDR 无效";
      sawHeader = true;
    }
    const expected = bytes.readUInt32BE(offset + 8 + length);
    const actual = crc32(Buffer.concat([Buffer.from(type, "ascii"), bytes.subarray(offset + 8, offset + 8 + length)]));
    if (expected !== actual) return "PNG chunk CRC 无效";
    if (type === "IDAT" && length > 0) {
      sawData = true;
      chunks.push(bytes.subarray(offset + 8, offset + 8 + length));
    }
    offset += 12 + length;
    if (type === "IEND") {
      if (length !== 0) return "PNG IEND 无效";
      sawEnd = true; break;
    }
  }
  if (!sawHeader || !sawData || !sawEnd) return "PNG 缺少图像数据或完整 IEND";
  const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20);
  const depth = bytes[24], color = bytes[25], interlace = bytes[28];
  const channels = {0:1, 2:3, 3:1, 4:2, 6:4}[color];
  if (!channels || !({0:[1,2,4,8,16],2:[8,16],3:[1,2,4,8],4:[8,16],6:[8,16]})[color].includes(depth)
      || bytes[26] || bytes[27] || interlace > 1) return "PNG 像素格式无效";
  const passes = interlace ? [[0,0,8,8],[4,0,8,8],[0,4,4,8],[2,0,4,4],[0,2,2,4],[1,0,2,2],[0,1,1,2]] : [[0,0,1,1]];
  let size = 0;
  const rows = [];
  for (const [x,y,dx,dy] of passes) {
    if (x >= width || y >= height) continue;
    const stride = 1 + Math.ceil(Math.ceil((width-x)/dx)*channels*depth/8), count = Math.ceil((height-y)/dy);
    size += stride * count;
    rows.push([stride,count]);
  }
  if (size > 64*1024*1024) {
    warnings?.push({ type:"png_decode_limit", file:rel, bytes:size });
    return null;
  }
  try {
    const pixels = require("node:zlib").inflateSync(Buffer.concat(chunks), {maxOutputLength:size});
    if (pixels.length !== size) return "PNG 扫描行长度无效";
    let cursor = 0;
    for (const [stride,count] of rows) {
      for (let i=0;i<count;i++,cursor+=stride) if (pixels[cursor] > 4) return "PNG 扫描行滤波类型无效";
    }
  } catch { return "PNG IDAT 图像数据损坏"; }
  if (offset !== bytes.length) warnings?.push({ type:"png_trailing_data", file:rel, bytes:bytes.length-offset });
  return null;
}
function readJson(bytes) {
  try {
    const text = bytes.toString("utf8").replace(/^\uFEFF/, "");
    const errors = [];
    const value = jsonc.parse(text, errors, { allowTrailingComma: true });
    if (errors.length) throw Error("JSONC 解析失败");
    return value;
  } catch (error) {
    return { __parseError: error.message };
  }
}
function collectReferences(value, key, out, file, field = key) {
  if (typeof value === "string") {
    if (/^[#$]/.test(field) || !refKey.test(field.replace(/([a-z])([A-Z])/g, "$1_$2"))) return;
    if (!value.trim()) out.push({ type: "empty_resource_path", file, key });
    if (value && pathValue.test(value) &&
        (/[\\/]/.test(value) || /\.(?:png|tga|jpg|jpeg|json|jsonc|material)$/i.test(value)))
      out.push({ type: "reference", file, key, value });
    return;
  }
  if (Array.isArray(value)) return value.forEach(item => collectReferences(item, key, out, file, field));
  if (!value || typeof value !== "object") return;
  for (const [child, item] of Object.entries(value)) {
    const slot = /^(textures|images)$/i.test(key) && !/^[#$]/.test(child);
    collectReferences(item, slot ? key+"."+child : child, out, file, slot ? key : child);
  }
}
function candidatePaths(packRoot, value) {
  const raw = value.replaceAll("\\", "/").replace(/^\//, "");
  const candidates = [path.resolve(packRoot, raw)];
  if (!path.extname(raw)) for (const ext of [".png",".tga",".jpg",".jpeg"]) candidates.push(path.resolve(packRoot, raw + ext));
  return candidates.filter(file => inside(packRoot, file));
}
// 只有符合图集结构的帧名才是标识符，其余字段继续走普通引用检查。
async function inspectAtlas(value, root, file, files, result) {
  if (!value?.frames || typeof value.meta?.image !== "string") return value;
  const frames = Object.values(value.frames);
  if (!frames.length || !frames.every(row => row?.frame && typeof row.frame === "object")) return value;
  const image = value.meta.image.replaceAll("\\", "/");
  const candidates = [path.resolve(path.dirname(file), image), path.resolve(root, image)];
  const target = candidates.find(candidate => inside(root, candidate) && files.has(candidate));
  const ref = { file:path.relative(root, file).replaceAll("\\", "/"), key:"meta.image", value:image };
  result.references++;
  if (!target || path.isAbsolute(image) || image.includes(":")) {
    result.errors.push({ ...ref, type:"missing_resource_reference", reason:"atlas_image_missing" });
  } else if (path.extname(target).toLowerCase() === ".png") {
    const handle = await fs.open(target, "r");
    const header = Buffer.alloc(24);
    try { await handle.read(header, 0, 24, 0); } finally { await handle.close(); }
    if (header.subarray(0, 8).equals(PNG_SIGNATURE)) {
      const width = header.readUInt32BE(16), height = header.readUInt32BE(20);
      frames.forEach(({frame:{x,y,w,h}}, index) => {
        if (![x,y,w,h].every(Number.isSafeInteger) || x<0 || y<0 || w<1 || h<1 || x+w>width || y+h>height)
          result.errors.push({ ...ref, type:"atlas_frame_out_of_bounds", index });
      });
    }
  }
  const {image:unused, ...meta} = value.meta;
  return { ...value, meta, frames:frames.map(({filename, ...row}) => row) };
}
async function validateAssetRoot(root, label = root, kind) {
  const result = { root, label, ok: true, files: 0, pngs: 0, references: 0, errors: [], warnings: [], digest: null };
  const files = [];
  let hasEntities = false;
  await walkPackDirectory(root, (dir, entry) => {
    if (dir === root && entry.name === "entities" && entry.isDirectory()) hasEntities = true;
    if (entry.isFile()) {
      files.push(path.join(dir,entry.name));
      if (files.length > 200000) throw Error("资源文件超过诊断上限");
    }
  });
  files.sort();
  const fileSet = new Set(files);
  const hashes = crypto.createHash("sha256");
  if (kind === "behavior") {
    // 空目录也有效，补齐目录后即使文件内容没变，诊断摘要也应变化。
    if (hasEntities) hashes.update("entities/\0");
    else result.warnings.push({
      type: "missing_entities_directory", file: "entities/",
      reason: "网易手机端可能无法加载该行为包的脚本。请在包根目录保留 entities/，打包 ZIP 时也要保留空目录。",
    });
  }
  for (const file of files) {
    const rel = path.relative(root, file).replaceAll("\\", "/");
    const bytes = await fs.readFile(file);
    hashes.update(rel + "\0").update(bytes);
    result.files++;
    if (path.extname(file).toLowerCase() === ".png") {
      result.pngs++;
      const error = await pngError(bytes, result.warnings, rel);
      if (error) result.errors.push({ type: "invalid_png", file: rel, error });
    }
    if (!jsonExt.has(path.extname(file).toLowerCase())) continue;
    const value = readJson(bytes);
    if (value?.__parseError) {
      result.errors.push({ type: "invalid_json", file: rel, error: value.__parseError });
      continue;
    }
    const refs = [];
    collectReferences(await inspectAtlas(value, root, file, fileSet, result), "", refs, rel);
    for (const ref of refs) {
      if (ref.type === "empty_resource_path") {
        const uiSlot = /^ui\//i.test(rel) && ref.key === "texture";
        (uiSlot ? result.warnings : result.errors).push(ref);
        continue;
      }
      result.references++;
      if (ref.value.includes(":") && !ref.value.includes("/")) continue;
      if (!candidatePaths(root, ref.value).some(file => fileSet.has(file))) {
        const explicit = /\.(?:png|tga|jpg|jpeg|json|jsonc|material)$/i.test(ref.value);
        (explicit ? result.errors : result.warnings).push({
          type: "missing_resource_reference", file: rel, key: ref.key, value: ref.value,
          reason: explicit ? "explicit_file_missing" : "extensionless_alias_or_vanilla_reference",
        });
      }
    }
  }
  result.digest = hashes.digest("hex");
  result.ok = result.errors.length === 0;
  return result;
}
async function validateWorldAssets(root, selected) {
  const result = { root, ok: true, packs: [], errors: [], warnings: [] };
  const dirs = ["behavior_packs", "resource_packs", ".toolbox-packs/behavior_packs", ".toolbox-packs/resource_packs"];
  const targets = selected ? [...selected] : [];
  for (const relative of selected ? [] : dirs) {
    const dir = path.join(root, relative);
    let entries;
    try {
      const stat = await fs.lstat(dir);
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw Error("资源目录被重定向或不是文件夹");
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch (error) {
      if (error.code !== "ENOENT") result.errors.push({ type: "asset_scan_failed", file: relative, error: error.message });
      continue;
    }
    for (const entry of entries.sort((a,b) => a.name.localeCompare(b.name))) {
      try {
        if (entry.isSymbolicLink()) throw Error("资源包目录含链接");
        if (!entry.isDirectory()) continue;
        targets.push({ dir:path.join(dir, entry.name), label:relative + "/" + entry.name,
          kind:relative.endsWith("behavior_packs") ? "behavior" : "resource" });
      } catch (error) {
        result.errors.push({ type: "asset_scan_failed", file: relative + "/" + entry.name, error: error.message });
      }
    }
  }
  for (const {dir,label,kind} of targets) {
    try {
      const pack = await validateAssetRoot(dir, label, kind);
      result.packs.push(pack);
      result.errors.push(...pack.errors.map(error => ({ ...error, pack:label })));
      result.warnings.push(...pack.warnings.map(warning => ({ ...warning, pack:label })));
    } catch (error) {
      result.errors.push({type:"asset_scan_failed", file:label, error:error.message});
    }
  }
  result.ok = result.errors.length === 0;
  result.digest = digest(JSON.stringify([result.packs.map(p => [p.root, p.label, p.digest]), result.errors]));
  return result;
}
module.exports = { validateAssetRoot, validateWorldAssets, pngError };
