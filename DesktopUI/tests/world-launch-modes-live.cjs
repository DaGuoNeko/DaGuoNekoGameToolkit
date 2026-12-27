// 使用真实工具箱 IPC、MCP 和两个标记不同的同 UUID 测试包。只启动新建的测试世界。
const fs = require("node:fs/promises");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const assert = require("node:assert/strict");
const { _electron: electron } = require("playwright");
const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
const { StdioClientTransport } = require("@modelcontextprotocol/sdk/client/stdio.js");
const { WorkspaceStore } = require("../electron/services.cjs");
const { Profiles } = require("../electron/domains/profiles/profiles.cjs");
const { ModLibrary } = require("../electron/domains/profiles/mod-library.cjs");
const { WorldLibrary } = require("../electron/domains/worlds/worlds.cjs");
const { artifactPath, artifactRoot } = require("./fixtures/artifacts.cjs");
const { removeTestRoots } = require("./host-verification-live.cjs");
const log = async text => {
  console.log(text);
  await fs.appendFile(artifactPath("verification.log"),new Date().toISOString()+" "+text+"\n");
};

async function main() {
  const game = process.env.DGN_LIVE_GAME_EXE;
  assert(path.isAbsolute(game || "") && (await fs.stat(game)).isFile(), "请指定 DGN_LIVE_GAME_EXE");
  const roaming = artifactPath("roaming");
  let local = artifactPath("local");
  if (process.env.DGN_TEST_REUSE_LOCAL) {
    // 只允许复用本机已通过的隔离测试环境，不导出密钥或移植加密的验收记录。
    local=await fs.realpath(process.env.DGN_TEST_REUSE_LOCAL);
    const prior=path.dirname(local);
    assert.equal(path.dirname(prior),path.dirname(artifactRoot));
    assert.equal(path.basename(local),"local");
    const manifest=JSON.parse(await fs.readFile(path.join(prior,"manifest.json"),"utf8"));
    assert.equal(manifest.id,path.basename(prior));
    assert.equal(manifest.status,"passed");
    await fs.access(path.join(local,"DaGuoNeko_GameToolkit/verified-hosts.bin"));
  } else await fs.mkdir(local);
  const env = { ...process.env, LOCALAPPDATA:local, APPDATA:roaming, DGN_GAME_HEADLESS:"1" };
  delete env.DGN_GAME_DATA_DIR;
  delete env.ELECTRON_RUN_AS_NODE;
  const data = path.join(local,"DaGuoNeko_GameToolkit");
  const store = new WorkspaceStore(data);
  await store.load();
  const profiles = new Profiles(store);
  await profiles.initialize();
  await store.updateSettings({ GamePath:game,McdkBackground:true,IndependentWorlds:true,GameWindowSize:{enabled:true,width:800,height:500} });
  assert(!store.value.settings.LauncherPath);
  const worlds = new WorldLibrary(store,path.join(roaming,"MinecraftPE_Netease/minecraftWorlds"));
  const profileId=(await profiles.create("Mode check "+randomUUID().slice(0,8))).project.id;
  const source = {}, packId=randomUUID(), moduleName="mode"+randomUUID().slice(0,8)+"Scripts";
  for(const mode of ["profile","quick"]) {
    source[mode]=artifactPath(mode);
    const pack=path.join(source[mode],"behavior"), scripts=path.join(pack,moduleName);
    await fs.mkdir(scripts,{recursive:true});
    await fs.writeFile(path.join(pack,"manifest.json"),JSON.stringify({
      format_version:1,header:{name:"Mode test",uuid:packId,version:[1,0,0]},
      modules:[{type:"data",uuid:randomUUID(),version:[1,0,0]}],
    }));
    await fs.writeFile(path.join(scripts,"__init__.py"),"");
    await fs.writeFile(path.join(scripts,"modMain.py"),`from mod.common.mod import Mod
SELECTED = '${mode}'
@Mod.Binding(name='${moduleName}', version='1.0.0')
class Probe(object):
    @Mod.InitClient()
    def initClient(self):
        pass
    @Mod.InitServer()
    def initServer(self):
        pass
`);
  }
  const saved = await profiles.save(profileId,(await profiles.read(profileId)).revision,{
    included_mod_dirs:[source.profile],user_name:"ProfileHost",auto_hot_reload_mods:false,
  });
  const mods=new ModLibrary(store,profiles);
  await mods.addDirectories([source.quick],(await mods.list()).revision);
  const modId=(await mods.list()).mods.find(m=>m.path===source.quick).id;
  const world=await worlds.create(profileId,{name:"Launch modes",worldType:2,seed:123});
  const worldId=world.id;
  let canClean=false;
  for (const restart of [false,true]) {
    await log(restart?"restart":"start");
    const app=await electron.launch({...process.env.DGN_GAME_TEST_EXE
      ? {executablePath:process.env.DGN_GAME_TEST_EXE,args:[]} : {args:["."]},env});
    const client=new Client({name:"quick-mode-check",version:"1"});
    let ipc;
    try {
      const page=await app.firstWindow();
      await page.getByRole("heading",{name:"存档",exact:true}).waitFor();
      ipc=(method,args={})=>page.evaluate(([m,a])=>window.toolkit.call(m,a),[method,args]);
      assert((await ipc("mcdk-plugins.list")).plugins.every(p=>!p.enabled || p.pluginId==="test.dgn.probe"));
      await client.connect(new StdioClientTransport({command:process.execPath,
        args:[path.join(data,"mcp/server.cjs"),"--data-dir",data],env,stderr:"pipe"}));
      async function call(name,args={}) {
        const response=await client.callTool({name,arguments:args},undefined,{timeout:90000});
        const body=response.content.find(c=>c.type==="text")?.text;
        if (response.isError) throw Error(name+" "+body.slice(0,280));
        return JSON.parse(body);
      }
      const status=await call("toolbox_status");
      assert(status.capabilities.worldLaunchModes.includes("last"));
      const listed=async()=>{
        const rows=(await call("list_worlds")).worlds;
        assert.deepEqual(rows.map(w=>w.id),[worldId]);
        assert.equal(rows[0].profileId,profileId);
        return rows[0];
      };
      const clients=async()=>(await call("list_clients")).clients.filter(c=>c.running);
      assert.equal((await listed()).lastLaunchMode,restart?"quick":null);
      assert.equal((await clients()).length,0);
      async function verify(sessionId,expected) {
        const rows=await clients();
        assert.equal(rows.length,1);
        const s=rows[0];
        assert.equal(s.sessionId,sessionId);
        assert.equal(s.worldId,worldId);
        assert.equal(s.launchMode,expected);
        assert.equal(s.quickTest,expected==="quick");
        assert.equal(s.launchHistoryError,null);
        assert.equal(s.storageMode,"isolated",s.isolationReason);
        assert(s.background && s.capabilities.mcdkConfigured);
        assert.deepEqual(s.sourceRoots,[source[expected]]);
        assert.equal(s.sharedSources.length,0);
        canClean=true;
        let ready=await call("wait_client_ready",{sessionId,timeoutMs:60000});
        for (let n=1;n<3 && !ready.ready && ready.timedOut && ready.running;n++) {
          const observed=await call("client_readiness",{sessionId});
          await log("waiting on the same launch "+JSON.stringify(observed.blockers));
          if (!observed.running || observed.needsAttention) break;
          const target=(await clients()).find(c=>c.sessionId===sessionId);
          assert(target && target.worldId===worldId && target.launchMode===expected);
          ready=await call("wait_client_ready",{sessionId,timeoutMs:60000,...(target.generation==null?{}:{generation:target.generation})});
        }
        assert(ready.ready && ready.world===world.name,JSON.stringify(ready.blockers));
        const current=(await clients()).find(c=>c.sessionId===sessionId);
        assert(current && current.generation===ready.generation && current.worldId===worldId);
        for (const side of ["client","server"]) {
          const result=await call("execute_client_code",{sessionId,generation:current.generation,side,
            code:`import sys\n_result=sys.modules['${moduleName}.modMain'].SELECTED`});
          assert.equal(result,expected);
        }
        const row=await listed();
        assert.equal(row.lastLaunchMode,expected);
        assert.deepEqual(row.quickTestModIds,[modId]);
        await log("PASS "+expected+" client/server, original profile retained");
        await call("close_client",{sessionId,confirmed:true});
        assert.equal((await clients()).length,0);
      }
      if (!restart) {
        const plan=await call("preview_world_launch",{worldId});
        assert.equal(plan.launchMode,"profile");
        if (plan.hostVerification?.status==="pending") await ipc("games.verifyHost",{path:game});
        const confirmed=await call("preview_world_launch",{worldId});
        assert.equal(confirmed.mode,"isolated",confirmed.reason);
        const quick=await call("preview_world_launch",{worldId,mode:"quick"});
        assert.equal(quick.mode,"blocked");
        const catalog=await ipc("mods.list");
        const state=await ipc("launch.quick",{worldId,modIds:[modId],revision:catalog.revision});
        await verify(state.selectedSession,"quick");
      } else {
        for (const [mode,expected] of [[undefined,"quick"],["profile","profile"],["last","profile"],["quick","quick"]]) {
          const args={worldId,...(mode?{mode}:{})};
          const plan=await call("preview_world_launch",args);
          assert.equal(plan.launchMode,expected,plan.reason);
          assert.equal(plan.mode,"isolated");
          const request={...args,instanceId:status.instanceId,requestId:randomUUID(),background:true};
          await log("launch_world "+(mode || "(default)"));
          let result;
          do { result=await call("launch_world",request); } while(result.pending);
          assert.equal(result.client.launchMode,expected);
          await verify(result.client.sessionId,expected);
          if (mode==="profile")
            assert.equal((await call("preview_world_launch",{worldId,mode:"last"})).launchMode,"profile");
        }
      }
    } finally {
      await client.close();
      try {
        if (ipc) for(const s of (await ipc("launch.state")).sessions.filter(s=>s.running&&s.worldId===worldId))
          await ipc("launch.stop",{sessionId:s.id});
      } finally { await app.close(); }
    }
  }
  assert.equal((await profiles.read(profileId)).raw,saved.raw);
  if(canClean) await removeTestRoots(worlds.location(worldId));
  await log("PASS persisted selection, no profile changes, test hosts closed");
}
main().catch(async error=>{
  process.exitCode=1;
  await log("FAIL "+error.message.slice(0,420));
});
