const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const { validateWorldAssets } = require("../electron/domains/worlds/asset-validation.cjs");

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);
async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "dgn-assets-"));
  t.after(async () => {
    assert.equal(await fs.realpath(root), root);
    assert.equal(path.dirname(root), await fs.realpath(os.tmpdir()));
    await fs.rm(root, { recursive: true, force: true });
  });
  const pack = path.join(root, "resource_packs", "Test");
  await fs.mkdir(path.join(pack, "textures"), { recursive: true });
  await fs.writeFile(path.join(pack, "textures", "ok.png"), png);
  await fs.writeFile(path.join(pack, "manifest.json"), JSON.stringify({
    header: { uuid: "11111111-1111-4111-8111-111111111111", version: [1, 0, 0] },
    modules: [{ type: "resources" }],
  }));
  return { root, pack };
}
test("resource fields distinguish names from mapped texture paths", async t => {
  const { root, pack } = await fixture(t);
  await fs.writeFile(path.join(pack,"entity.json"), JSON.stringify({profile:"", profileName:"absent.png",
    textures:{default:"textures/missing.png",alt:"textures/ok.png"}, fileset:"", empty_texture:""}));
  const {errors} = await validateWorldAssets(root);
  assert.deepEqual(errors.map(row=>row.key).sort(), ["empty_texture","textures.default"]);
});
test("IDAT corruption is rejected even when the chunk CRC still matches", async t => {
  const { root, pack } = await fixture(t);
  const broken = Buffer.from(png);
  const at = broken.indexOf("IDAT"), end = at + 4 + broken.readUInt32BE(at-4);
  broken[at+4] = 0;
  broken.writeUInt32BE(require("node:zlib").crc32(broken.subarray(at,end)),end);
  await fs.writeFile(path.join(pack,"textures","bad.png"),broken);
  const result = await validateWorldAssets(root);
  assert.match(result.errors[0].error,/IDAT/);
});
test("world asset preflight validates PNG structure, empty paths and missing references", async (t) => {
  const f = await fixture(t);
  await fs.writeFile(path.join(f.pack, "ui.jsonc"), `{
    "texture": "textures/ok.png",
    "missing_texture": "textures/missing.png",
    "#armor_trim_material": "",
    "$image_file": "textures/not_a_file.png",
    "empty_texture": ""
  }`);
  const result = await validateWorldAssets(f.root);
  assert.equal(result.ok, false);
  assert(result.errors.some(e => e.type === "missing_resource_reference"));
  assert(result.errors.some(e => e.type === "empty_resource_path"));
  assert.equal(result.errors.length, 2);
  assert.equal(result.packs[0].pngs, 1);
});
test("historical warning patterns keep recoverable image and UI cases separate from missing atlas images", async t => {
  for (const [images,empty,atlases] of [[6,3,0],[17,5,137]]) {
    const { root,pack }=await fixture(t);
    await fs.mkdir(path.join(pack,"ui"));
    await fs.writeFile(path.join(pack,"ui","slots.json"),JSON.stringify(
      Array.from({length:empty},()=>({texture:""}))));
    for(let i=0;i<images;i++) await fs.writeFile(path.join(pack,"textures",i+".png"),Buffer.concat([png,Buffer.alloc(3)]));
    for(let i=0;i<atlases;i++) await fs.writeFile(path.join(pack,"textures",i+".json"),JSON.stringify({
      frames:[{filename:"frame-"+i+".png",frame:{x:0,y:0,w:1,h:1}}],meta:{image:"ok.png"},
    }));
    const report=await validateWorldAssets(root);
    assert.equal(report.errors.length,0);
    assert.equal(report.warnings.filter(row=>row.type==="png_trailing_data").length,images);
    assert.equal(report.warnings.filter(row=>row.type==="empty_resource_path").length,empty);
    if(atlases) {
      await fs.unlink(path.join(pack,"textures","ok.png"));
      const missing=await validateWorldAssets(root);
      assert.equal(missing.errors.filter(row=>row.type==="missing_resource_reference").length,atlases);
    }
  }
});

test("atlas metadata resolves sibling images, checks frame bounds and ignores frame labels", async t => {
  const {root, pack} = await fixture(t);
  const file = path.join(pack,"textures","atlas.json");
  const atlas = {frames:[{filename:"sprite.png",frame:{x:0,y:0,w:1,h:1}}],meta:{image:"ok.png"}};
  await fs.writeFile(file, JSON.stringify(atlas));
  const ok = await validateWorldAssets(root);
  assert.deepEqual(ok.errors, []);
  atlas.frames[0].frame.w=2;
  await fs.writeFile(file,JSON.stringify(atlas));
  assert.equal((await validateWorldAssets(root)).errors[0].type,"atlas_frame_out_of_bounds");
  atlas.meta.image="../absent.png";
  await fs.writeFile(file,JSON.stringify(atlas));
  assert.equal((await validateWorldAssets(root)).errors[0].type,"missing_resource_reference");
});
test("loaded packs exclude disabled assets and distinguish trailing data from damage", async t => {
  const {root,pack}=await fixture(t);
  const {launchAssetPacks}=require("../electron/domains/worlds/world-packs.cjs");
  await fs.mkdir(path.join(pack,"ui"));
  await fs.writeFile(path.join(pack,"ui","empty.json"),'{"texture":""}');
  await fs.writeFile(path.join(pack,"textures","tail.png"),Buffer.concat([png,Buffer.alloc(8)]));
  await fs.writeFile(path.join(root,"world_resource_packs.json"),JSON.stringify([{pack_id:"11111111-1111-4111-8111-111111111111",version:[1,0,0]}]));
  const off=path.join(root,"resource_packs","off");
  await fs.mkdir(off);
  await fs.writeFile(path.join(off,"manifest.json"),(await fs.readFile(path.join(pack,"manifest.json"),"utf8")).replace("11111111","22222222"));
  await fs.writeFile(path.join(off,"bad.json"),"{");
  const selected=await launchAssetPacks(root,undefined,[],true);
  const checked=await validateWorldAssets(root,selected);
  assert.equal(checked.ok,true);
  assert.deepEqual(checked.warnings.map(w=>w.type).sort(),["empty_resource_path","png_trailing_data"]);
  assert.equal((await validateWorldAssets(root)).ok,false);
  assert.equal((await launchAssetPacks(root,undefined,[{path:off,enabled:true}],true)).length,2);
});
test("world asset preflight rejects truncated PNGs and accepts a clean pack", async (t) => {
  const f = await fixture(t);
  assert.equal((await validateWorldAssets(f.root)).ok, true);
  await fs.writeFile(path.join(f.pack, "textures", "bad.png"), png.subarray(0, 20));
  const result = await validateWorldAssets(f.root);
  assert(result.errors.some(e => e.type === "invalid_png" && e.file.endsWith("bad.png")));
});
test("preflight rejects header-only PNGs and reports uncertain references as warnings", async (t) => {
  const f = await fixture(t);
  await fs.writeFile(path.join(f.pack, "textures", "empty.png"), Buffer.concat([png.subarray(0,33),png.subarray(-12)]));
  await fs.writeFile(path.join(f.pack, "ui.json"), JSON.stringify({texture:"textures/vanilla_alias"}));
  const result = await validateWorldAssets(f.root);
  assert(result.errors.some(e => e.type === "invalid_png" && e.file.endsWith("empty.png")));
  assert.equal(result.warnings.length,1);
  assert.equal(result.warnings[0].reason,"extensionless_alias_or_vanilla_reference");
});
test("preflight reports redirected packs and continues checking independent packs", async (t) => {
  const f = await fixture(t);
  const alias = path.join(f.root,"behavior_packs");
  await fs.symlink(path.join(f.root,"resource_packs"),alias,process.platform === "win32" ? "junction" : "dir");
  t.after(() => fs.unlink(alias).catch(() => {}));
  const result = await validateWorldAssets(f.root);
  assert.equal(result.ok,false);
  assert(result.errors.some(e => e.type === "asset_scan_failed" && e.file === "behavior_packs"));
  assert.equal(result.packs.length,1);
});
