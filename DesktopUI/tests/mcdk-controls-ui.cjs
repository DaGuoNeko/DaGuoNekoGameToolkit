// 真实内置 MCDK、Host Bridge、HTTP MCP、插件授权、preload 与 React。
// 使用只接收消息的独立替身窗口，不运行 Minecraft 或执行传入的 Python。
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { _electron: electron } = require("playwright");
const { WorkspaceStore } = require("../electron/services.cjs");
const { Profiles } = require("../electron/domains/profiles/profiles.cjs");
const { artifactPath } = require("./fixtures/artifacts.cjs");
const report = message => fs.appendFile(artifactPath("verification.log"),message+"\n");

async function main(root) {
  const game = path.join(root,"DgnControlsFixture.exe");
  const manifest = await fs.realpath(process.env.DGN_CONTROLS_PLUGIN);
  const description = JSON.parse(await fs.readFile(manifest,"utf8"));
  assert.equal(description.id,"test.dgn.probe");
  execFileSync(path.join(process.env.SystemRoot,"Microsoft.NET/Framework64/v4.0.30319/csc.exe"),[
    "/nologo","/target:winexe","/r:System.Web.Extensions.dll","/r:System.Windows.Forms.dll",
    "/out:"+game,path.resolve("tests/fixtures/mcdk-controls-game.cs"),
  ],{windowsHide:true});
  const store = new WorkspaceStore(root);
  await store.load();
  const profiles = new Profiles(store);
  await profiles.initialize();
  await store.updateSettings({GamePath:game});
  const id=store.value.projects[0].id;
  const profile=await profiles.read(id);
  const saved=await profiles.save(id,profile.revision,{included_mod_dirs:[],user_name:"FixtureHost"});
  const original=JSON.stringify({...JSON.parse(saved.raw),pack_link_mode:"world",plugins:[{enable:true,path:"not-approved.dll"}]});
  await profiles.save(id,saved.revision,{},original);
  const app=await electron.launch({
    args:["tests/fixtures/mcdk-controls-ui-entry.cjs"],
    env:{...process.env,DGN_GAME_HEADLESS:"1",DGN_GAME_DATA_DIR:root,DGN_CONTROLS_FIXTURE:game,
      LOCALAPPDATA:path.join(root,"local"),APPDATA:path.join(root,"roaming")},
  });
  let call, page;
  try {
    page=await app.firstWindow();
    page.on("pageerror", error=>report("page error: "+error.message.slice(0,180)));
    page.setDefaultTimeout(12000);
    await page.getByRole("heading",{name:"存档",exact:true}).waitFor();
    await app.evaluate(({dialog},file)=>{
      // 只代替系统文件对话框和原生确认动作，第一次取消，第二次确认。
      dialog.showOpenDialog=async()=>({canceled:false,filePaths:[file]});
      let count=0;
      dialog.showMessageBox=async (_,args)=>{
        if (args.title!=="启用 MCDK 原生插件" || !args.detail.includes("test.dgn.probe")) throw Error("unexpected prompt");
        return {response:count++===0?0:1};
      };
    },manifest);
    call=(m,a={})=>page.evaluate(([method,args])=>window.toolkit.call(method,args),[m,a]);
    const button=name=>page.getByRole("button",{name,exact:true});
    const navigate=name=>page.locator(".sidebar").getByRole("button",{name,exact:true}).click();
    await navigate("设置");
    for (const label of ["后台启动游戏","启用 MCDK 会话工具"]) {
      const field=page.getByLabel(label,{exact:true});
      assert(await field.isChecked(),label+" 应默认开启");
      await field.click();
      await page.waitForFunction(input=>!input.checked,await field.elementHandle());
      await field.click();
      await page.waitForFunction(input=>input.checked,await field.elementHandle());
    }
    await button("添加插件").click();
    const plugin=page.locator("section").filter({has:page.getByRole("heading",{name:"MCDK 原生插件（C++）"})}).last();
    const enable=plugin.getByRole("button",{name:"启用",exact:true});
    await enable.click();
    assert.equal((await call("mcdk-plugins.list")).plugins[0].enabled,false);
    await enable.click();
    await plugin.getByRole("button",{name:"停用",exact:true}).waitFor();
    assert.equal((await call("mcdk-plugins.list")).plugins[0].enabled,true);
    await report("PASS settings and plugin confirmation");
    const state=await call("launch.start",{profileId:id});
    const s=state.sessions.find(s=>s.id===state.selectedSession);
    assert(s.background && s.mcdkEnabled && s.mcdkVersion==="1.6.5");
    assert.equal(s.pluginCount,1);
    const config=JSON.parse(await fs.readFile(path.join(s.runDirectory,".mcdev.json"),"utf8"));
    assert(!Object.hasOwn(config,"plugins"));
    assert.equal(config.pack_link_mode,"global");
    const stored=JSON.parse((await profiles.read(id)).raw);
    assert.equal(stored.pack_link_mode,"world");
    assert.equal(stored.plugins[0].path,"not-approved.dll");
    await require("./fixtures/navigation.cjs").navigate(page,"游戏调试");
    await page.getByText("调试就绪",{exact:true}).waitFor();
    await page.getByRole("tab",{name:"MCDK 操作"}).click();
    await button("发送输入").click();
    await page.locator(".mcdk-receipt").getByRole("status").waitFor();
    assert.equal(await fs.readFile(path.join(s.runDirectory,"key.txt"),"utf8"),"w");
    await button("调整视角").click();
    await page.getByText("视角控制 · 操作回执",{exact:true}).waitFor();
    assert.equal(await fs.readFile(path.join(s.runDirectory,"turn.txt"),"utf8"),"90");
    await report("PASS post key and rotation IPC");
    await button("MCDK 精确重载").click();
    await page.getByText(/fixture\.rules/).waitFor();
    await report("PASS exact reload receipt");
    await button("读取工具").click();
    await page.getByRole("combobox",{name:/插件工具/}).click();
    await page.getByRole("option",{name:"dgn_probe",exact:true}).click();
    await page.locator(".mcdk-panel textarea").fill('{"tag":"ok"}');
    await button("调用插件工具").click();
    await page.getByText("dgn-probe",{exact:true}).waitFor();
    await page.screenshot({path:artifactPath("outputs/controls.png")});
    await report("PASS plugin listing and call");
    console.log("PASS MCDK controls, game stub and plugin selection fixture");
  } catch (error) {
    if(page) await report((await page.locator(".mcdk-panel").allInnerTexts()).join("").slice(0,650));
    if(page) await page.screenshot({path:artifactPath("outputs/failure.png")}).catch(()=>{});
    throw error;
  } finally {
    try {
      if (call) {
        const state=await call("launch.state");
        for(const s of state.sessions.filter(s=>s.running && s.projectId===id))
          await call("launch.stop",{sessionId:s.id});
      }
    } finally { await app.close(); }
  }
}
async function run() {
  // 深层调试包在 Win32 长路径下无法创建。这里只使用会自动清理的空白客户端目录。
  const root = await fs.mkdtemp(path.join(os.tmpdir(),"dgn-controls-"));
  const identity = (await fs.lstat(root,{bigint:true})).ino;
  try { await main(root); } finally {
    assert.equal(path.dirname(root),path.resolve(os.tmpdir()));
    assert.equal(await fs.realpath(root),root);
    assert.equal((await fs.lstat(root,{bigint:true})).ino,identity);
    await fs.rm(root,{recursive:true,maxRetries:5,retryDelay:200});
  }
}
run().catch(async error=>{
  process.exitCode=1;
  await report("FAIL " + error.message.slice(0,640));
  console.error(error.message.slice(0,640));
});
