// 真实未知开发版验收。仅使用新建的临时工具箱数据，保留正常进程检查。
const path = require("node:path");
const fs = require("node:fs/promises");
const assert = require("node:assert/strict");
const os = require("node:os");
const { createHash } = require("node:crypto");
const { _electron: electron } = require("playwright");
const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
const { StdioClientTransport } = require("@modelcontextprotocol/sdk/client/stdio.js");
const { WorkspaceStore } = require("../electron/services.cjs");
const { Profiles } = require("../electron/domains/profiles/profiles.cjs");
const { WorldLibrary } = require("../electron/domains/worlds/worlds.cjs");
const { inspectEngine } = require("../electron/domains/client/engine-profiles.cjs");
const { artifactPath } = require("./fixtures/artifacts.cjs");
const log = async message => {
  console.log(message);
  await fs.appendFile(artifactPath("verification.log"), new Date().toISOString() + " " + message + "\n");
};

// 正常存档启动会保留自己的隔离目录。测试只移除能核对到本轮新建地图的三处目录。
async function removeTestRoots(worldPath) {
  assert.equal(await fs.realpath(worldPath),worldPath);
  assert(worldPath.startsWith(artifactPath("roaming")+path.sep));
  const key=createHash("sha256").update(worldPath.toLowerCase()).digest("hex").slice(0,16);
  const base=path.join(os.homedir(),"DgnGameToolkitHosts");
  assert.equal(await fs.realpath(base),base);
  for (const kind of ["R","L","W"]) {
    const dir=path.join(base,"DgnGT-"+kind+"-"+key);
    assert.equal(await fs.realpath(dir),dir);
    const marker=path.join(dir,".dgn-owner.json");
    assert((await fs.lstat(marker)).isFile());
    assert.deepEqual(JSON.parse(await fs.readFile(marker,"utf8")),{version:1,world:worldPath});
    async function detach(parent) {
      assert.equal(await fs.realpath(parent),parent);
      for (const file of await fs.readdir(parent,{withFileTypes:true})) {
        const target=path.join(parent,file.name);
        if (file.isSymbolicLink()) await fs.unlink(target);
        else if (file.isDirectory()) await detach(target);
      }
    }
    await detach(dir);
    assert.equal(await fs.realpath(dir),dir);
    await fs.rm(dir,{recursive:true,maxRetries:3});
  }
}

async function launchAndCheck(data,env,world,engine,controls,ordinary) {
  const client=new Client({name:"host-verification-live",version:"1"});
  await client.connect(new StdioClientTransport({
    command:process.execPath,args:[path.join(data,"mcp/server.cjs"),"--data-dir",data],env,stderr:"pipe",
  }));
  async function call(name,args={}) {
    const response=await client.callTool({name,arguments:args},undefined,{timeout:90000});
    const body=response.content.find(c=>c.type==="text")?.text;
    if (response.isError) throw Error(body);
    return JSON.parse(body);
  }
  try {
    const {instanceId}=await call("toolbox_status");
    assert.deepEqual((await call("list_worlds")).worlds.map(w=>w.id),[world.id]);
    assert.equal((await call("list_clients")).clients.length,0);
    let s, recordPath;
    if (ordinary) {
      // 手动启动不带 debug 或 background 覆盖；只用 MCP 读回目标会话并测试。
      const state=await ordinary.ipc("launch.start",{profileId:ordinary.profileId,worldId:world.id});
      const started=state.sessions.find(c=>c.id===state.selectedSession);
      assert.equal(started.background,ordinary.enabled);
      assert.equal(started.mcdkEnabled,ordinary.enabled);
      s=(await call("list_clients")).clients.find(c=>c.sessionId===state.selectedSession);
      const snapshot=JSON.parse(await fs.readFile(path.join(started.runDirectory,".mcdev.json"),"utf8"));
      assert.equal(!!snapshot.mcp_server_config?.enabled,ordinary.enabled);
      recordPath=path.join(started.runDirectory,".mcdev/sessions/default.json");
    } else {
      const request={instanceId,requestId:require("node:crypto").randomUUID(),worldId:world.id,background:true};
      let result;
      do {
        result=await call("launch_world",request);
        if (result.pending) {
          assert.equal(result.requestId,request.requestId);
          await log("MCP pending");
        }
      } while (result.pending);
      s=result.client;
    }
    assert.equal(s.storageMode,"isolated",s.isolationReason);
    assert.equal(s.engineDigest,engine.digest);
    assert.equal(s.worldId,world.id);
    assert.equal(s.engineProfile.hostVerification.status,"passed");
    const ready=await call("wait_client_ready",{sessionId:s.sessionId,timeoutMs:60000});
    assert(ready.ready,JSON.stringify(ready.blockers));
    assert.equal(ready.world,world.name);
    const status=await call("toolbox_status");
    const current=status.clients.find(c=>c.sessionId===s.sessionId);
    const enabled=ordinary?.enabled ?? true;
    assert.equal(current.background,enabled);
    assert.equal(current.capabilities.mcdkConfigured,enabled);
    assert.equal(!!current.mcdkPort,enabled);
    if (ordinary) {
      if (enabled) {
        const record=JSON.parse(await fs.readFile(recordPath,"utf8"));
        assert.equal(record.launch.background,true);
        assert.equal(record.mcdkPid,current.launcherPid);
        assert.equal(record.mcpPort,current.mcdkPort);
      } else {
        await assert.rejects(fs.stat(recordPath),{code:"ENOENT"});
        await assert.rejects(call("list_client_mcdk_tools",{sessionId:s.sessionId,generation:current.generation}),/未开启 MCDK/);
      }
      await log("PASS ordinary launch after "+(enabled?"defaults":"restart with both switches off")+" background="+current.background+" MCP="+current.capabilities.mcdkConfigured);
    }
    const profile=status.capabilities.gameVersions.find(p=>p.digest===engine.digest);
    assert(profile.isolatedHost && !profile.isolatedClient && profile.adaptive);
    assert.equal(status.clients.filter(c=>c.running).length,1);
    await log("PASS automatic launch isolated and target world ready");
    if (controls && enabled) await controls.check(call,client,current,log);
    await call("close_client",{sessionId:s.sessionId,confirmed:true});
    assert(!(await call("list_clients")).clients.some(c=>c.running));
  } finally { await client.close(); }
}

async function main() {
  const file = process.env.DGN_LIVE_GAME_EXE, engine = await inspectEngine(file);
  assert(engine.profile?.adaptive, "请指定标准 MCStudio 目录的未登记开发版");
  const local = artifactPath("local"), roaming = artifactPath("roaming");
  const env = { ...process.env, LOCALAPPDATA:local, APPDATA:roaming, DGN_GAME_HEADLESS:"1" };
  delete env.DGN_GAME_DATA_DIR;
  delete env.ELECTRON_RUN_AS_NODE;
  const data = path.join(local, "DaGuoNeko_GameToolkit");
  const store = new WorkspaceStore(data);
  await store.load();
  const profiles = new Profiles(store);
  await profiles.initialize();
  await store.updateSettings({ GamePath:file, IndependentWorlds:true, GameWindowSize:{enabled:true,width:800,height:500} });
  const worlds = new WorldLibrary(store, path.join(roaming,"MinecraftPE_Netease/minecraftWorlds"));
  const profileId = store.value.projects[0].id;
  const checkDefaults=process.env.DGN_VERIFY_LAUNCH_DEFAULTS==="1";
  if (checkDefaults) assert.notEqual(process.env.DGN_PROBE_BUTTON,"1");
  const controls=process.env.DGN_CONTROLS_PLUGIN
    ? await require("./fixtures/mcdk-live.cjs").prepare(profiles,profileId,artifactPath("source"))
    : null;
  const world = await worlds.create(profileId,{name:"Host verification",worldType:2,seed:123});
  const options = process.env.DGN_GAME_TEST_EXE
    ? {executablePath:process.env.DGN_GAME_TEST_EXE,args:[],env} : {args:["."],env};
  for (const restart of [false, true]) {
    await log(engine.version + (restart ? " reload" : " start"));
    const app = await electron.launch(options);
    let call;
    try {
      const page = await app.firstWindow();
      await page.getByRole("heading",{name:"存档",exact:true}).waitFor();
      call = (method,args={}) => page.evaluate(([m,a]) => window.toolkit.call(m,a),[method,args]);
      const inspect = () => call("games.inspect",{path:file});
      const before = await inspect();
      assert.equal(before.digest, engine.digest);
      assert.equal(before.profile.hostVerification.status, restart ? "passed" : "pending");
      const list = await call("worlds.list");
      assert.deepEqual(list.worlds.map(w=>w.id), [world.id]);
      const preview = async () => (await call("launch.preview-worlds",{worldIds:[world.id]}))[0];
      assert.equal((await preview()).hostVerification.status, restart ? "passed" : "pending");
      if (!restart) {
        if (controls) await controls.enable(app,call);
        await page.exposeFunction("recordProbe", log);
        await page.evaluate(() => {
          let last;
          window.toolkit.onSession(state => {
            const message = state.hostVerification?.message;
            if (message && message !== last) window.recordProbe(message);
            last = message;
          });
        });
        if (process.env.DGN_PROBE_BUTTON === "1") {
          await call("games.verifyHost",{path:file});
        } else {
          await launchAndCheck(data,env,world,engine,controls,checkDefaults?{ipc:call,profileId,enabled:true}:null);
          await removeTestRoots(worlds.location(world.id));
        }
      }
      if (checkDefaults) {
        await page.locator(".sidebar").getByRole("button",{name:"设置",exact:true}).click();
        for (const label of ["后台启动游戏","启用 MCDK 会话工具"]) {
          const field=page.getByLabel(label,{exact:true});
          assert.equal(await field.isChecked(),!restart,label);
          if (!restart) {
            await field.click();
            await page.waitForFunction(input=>!input.checked,await field.elementHandle());
          }
        }
        if (restart) {
          await launchAndCheck(data,env,world,engine,controls,{ipc:call,profileId,enabled:false});
          await removeTestRoots(worlds.location(world.id));
        }
      }
      const verified = await inspect();
      assert.equal(verified.capabilities.isolatedHost,"verified");
      assert.equal(verified.capabilities.isolatedClient,"unavailable");
      assert.equal(verified.capabilities.autoJoin,"probe");
      assert.equal(verified.profile.remoteNetwork,false);
      assert.equal((await preview()).mode,"isolated");
      assert.deepEqual((await call("worlds.list")).worlds.map(w=>w.id), [world.id]);
      assert(!(await fs.readdir(data)).some(name=>name.startsWith("host-probe-")));
      await log(restart ? "PASS persisted after restart" : "PASS dual hosts and cleanup");
    } finally {
      try {
        if (call) {
          const state = await call("launch.state");
          for (const s of state.sessions.filter(s=>s.running && s.worldId===world.id))
            await call("launch.stop",{sessionId:s.id});
        }
      } finally { await app.close(); }
    }
  }
}
module.exports = { removeTestRoots };
if (require.main === module) main().catch(async error => {
  process.exitCode=1;
  await log("FAIL " + error.message.slice(0,650));
});
