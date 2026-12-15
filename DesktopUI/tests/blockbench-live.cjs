// 显式指定 Blockbench 程序。仅操作独立数据目录和合成工程。
const { _electron: electron } = require("playwright");
const fs = require("node:fs/promises");
const path = require("node:path");
const assert = require("node:assert/strict");
const { artifactPath } = require("./fixtures/artifacts.cjs");
const { exportProject, importProject } = require("../electron/domains/profiles/bbmodel-codec.cjs");
(async () => {
  const executablePath = process.env.DGN_BLOCKBENCH_EXE;
  assert(path.isAbsolute(executablePath || ""), "请指定 DGN_BLOCKBENCH_EXE");
  const root = await fs.mkdtemp(artifactPath("blockbench-"));
  const file = path.join(root, "exchange.bbmodel");
  const { createModel, createTexture } = require("../electron/domains/profiles/content-files.cjs");
  const model = await createModel({identifier:"geometry.exchange"}, root);
  const image = await createTexture({list:async()=>({mods:[]})},{modelPath:model.path,name:"panel",width:16,height:16,templateBones:[{name:"body",cubes:[{origin:[-2,0,-1],size:[4,4,2],uv:[0,0]}]}]},null,root);
  const texture = "data:image/png;base64," + (await fs.readFile(image.path)).toString("base64");
  const source = exportProject({
    texture,
    identifier:"geometry.exchange", textureWidth:16, textureHeight:16,
    bones:[{name:"body", pivot:[0,0,0], cubes:[{name:"panel",origin:[-2,0,-1],size:[4,4,2],uv:[0,0]}]}],
    animations:{"animation.exchange.wave":{loop:true,animation_length:1,bones:{body:{rotation:{"0.00":[0,0,0],"1.00":[0,30,0]}}}}},
  });
  await fs.writeFile(file,JSON.stringify(source));
  const env = {...process.env, APPDATA:root, LOCALAPPDATA:root, USERPROFILE:root, HOME:root};
  delete env.ELECTRON_RUN_AS_NODE;
  const app = await electron.launch({executablePath, cwd:root, env, args:["--user-data-dir="+root, "--disable-background-networking", file],timeout:25000});
  try {
    const page = await app.firstWindow({timeout:20000});
    page.on("dialog",dialog=>dialog.dismiss().catch(()=>{}));
    await page.waitForFunction(() => typeof Codecs !== "undefined" && Codecs.project && typeof Cube !== "undefined",null,{timeout:30000});
    await page.waitForFunction(() => Cube.all.some(c=>c.name==="panel"), null, {timeout:15000});
    await page.waitForFunction(() => Texture.all[0]?.width === 16, null, {timeout:12000});
    const result = await page.evaluate(() => {
      const cube = Cube.all.find(c=>c.name==="panel");
      cube.name="panel_edited";
      Project.saved = true;
      return { version:Blockbench.version, model:Codecs.project.compile({raw:true,bitmaps:true}) };
    });
    const raw = typeof result.model === "string" ? JSON.parse(result.model) : result.model;
    await fs.writeFile(path.join(root,"returned.bbmodel"), JSON.stringify(raw));
    console.log("Blockbench",result.version,raw.meta.format_version,raw.meta.model_format);
    const decoded = importProject(raw);
    const cube = decoded.bones[0].cubes[0];
    assert.equal(cube.name,"panel_edited");
    assert.deepEqual(cube.origin,[-2,0,-1]);
    assert.deepEqual(cube.size,[4,4,2]);
    assert.deepEqual(cube.uv,[0,0]);
    assert.deepEqual(decoded.animations["animation.exchange.wave"].bones.body.rotation["1.00"],[0,30,0]);
    assert.ok(decoded.texture.startsWith("data:image/png;base64,"));
    await fs.writeFile(artifactPath("blockbench-returned.bbmodel"),JSON.stringify(raw));
    console.log("Blockbench round trip passed");
  } finally {
    await app.evaluate(({BrowserWindow}) => { for (const w of BrowserWindow.getAllWindows()) w.destroy(); }).catch(()=>{});
    await app.close().catch(error=>{if(app.process().exitCode == null) throw error;});
  }
})().catch(error=>{console.error(error.message); process.exitCode=1;});
