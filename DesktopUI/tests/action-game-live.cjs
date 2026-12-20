// 仅使用本次生成的包、配置与测试存档。
const { _electron:electron }=require("playwright");
const { Client }=require("@modelcontextprotocol/sdk/client/index.js");
const { StdioClientTransport }=require("@modelcontextprotocol/sdk/client/stdio.js");
const fs=require("node:fs/promises"),path=require("node:path"),assert=require("node:assert/strict");
const {randomUUID}=require("node:crypto");
const {WorkspaceStore}=require("../electron/services.cjs");
const {Profiles}=require("../electron/domains/profiles/profiles.cjs");
const {WorldLibrary}=require("../electron/domains/worlds/worlds.cjs");
const {inspectEngine}=require("../electron/domains/client/engine-profiles.cjs");
const {artifactPath,artifactRoot}=require("./fixtures/artifacts.cjs");
const {saveLibrary,exportFolder}=require("../electron/domains/profiles/action-library.cjs");
const {defaults}=require("../shared/action-design.cjs");
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));

(async()=>{
  const game=process.env.DGN_LIVE_GAME_EXE;
  assert(path.isAbsolute(game||"") && (await inspectEngine(game)).profile?.isolatedHost,"仅允许已登记的隔离主机");
  const local=artifactPath("local"),roaming=artifactPath("roaming");
  const data=path.join(local,"DaGuoNeko_GameToolkit"),library=path.join(data,"action-studio");
  await fs.mkdir(roaming,{recursive:true});
  const doc=defaults();
  for(const a of doc.actions){a.speed=.2;a.loop=true;}
  const {revision}=await saveLibrary(library,doc,"initial");
  const {folder}=await exportFolder(library,revision,artifactRoot);
  const store=new WorkspaceStore(data);
  await store.load();
  const profiles=new Profiles(store);
  await profiles.initialize();
  await store.updateSettings({GamePath:game,IndependentWorlds:true,GameWindowSize:{enabled:true,width:800,height:500}});
  const profile=await profiles.read(store.value.projects[0].id);
  await profiles.save(profile.project.id,profile.revision,{included_mod_dirs:[folder],user_name:"ActionTester",auto_hot_reload_mods:false});
  const worlds=new WorldLibrary(store,path.join(roaming,"MinecraftPE_Netease/minecraftWorlds"));
  const active=await worlds.create(profile.project.id,{name:"Motion Test",worldType:2,seed:123});
  const env={...process.env,LOCALAPPDATA:local,APPDATA:roaming};
  delete env.DGN_GAME_DATA_DIR;delete env.ELECTRON_RUN_AS_NODE;
  const app=await electron.launch({...process.env.DGN_GAME_TEST_EXE?{executablePath:process.env.DGN_GAME_TEST_EXE,args:[]}:{args:["."]},env});
  const client=new Client({name:"action-live",version:"1"});
  let sessionId;
  const raw=(name,args={})=>client.callTool({name,arguments:args},undefined,{timeout:150000});
  const call=async(name,args)=>{
    const response=await raw(name,args);
    const body=response.content.find(c=>c.type==="text")?.text;
    if(response.isError)throw Error(name+" "+body?.slice(0,230));
    return JSON.parse(body);
  };
  try {
    const page=await app.firstWindow();
    await page.getByRole("heading",{name:"存档",exact:true}).waitFor();
    await client.connect(new StdioClientTransport({command:process.execPath,args:[path.join(data,"mcp/server.cjs"),"--data-dir",data],env,stderr:"pipe"}));
    const {instanceId}=await call("toolbox_status");
    assert.deepEqual((await call("list_worlds")).worlds.map(w=>w.id),[active.id]);
    assert.equal((await call("list_clients")).clients.length,0);
    const op=()=>({instanceId,confirmed:true,requestId:randomUUID()});
    const start=await call("launch_world",{instanceId,requestId:randomUUID(),worldId:active.id});
    sessionId=start.client.sessionId;
    assert.equal(start.client.storageMode,"isolated");
    assert.equal(start.client.worldId,active.id);
    assert.equal("assetPreflight" in start, false);
    assert.ok(start.client.sourceRoots.length && !start.client.sharedSources?.length);
    assert.ok(start.client.sourceRoots.every(dir=>path.resolve(dir).toLowerCase().startsWith(artifactRoot.toLowerCase()+path.sep)));
    console.log("Isolated world started",artifactRoot);
    let ready;
    for(let i=0;i<130;i++){
      ready=await call("client_readiness",{sessionId});
      if(ready.ready)break;
      if(!ready.running||ready.assertions?.length)throw Error("客户端已结束或有断言待处理");
      await delay(1000);
    }
    assert.ok(ready.ready,"测试存档尚未就绪");
    const target={sessionId,generation:ready.generation};
    const current=(await call("list_clients")).clients.find(c=>c.sessionId===sessionId);
    assert.equal(current.generation,target.generation);
    assert.equal(current.worldId,active.id);
    const bound={...target,worldId:active.id};
    const before=await call("client_action_status",bound);
    assert.equal(before.revision,revision);
    const camera=()=>call("execute_client_code",{...target,side:"client",code:"import mod.client.extraClientApi as api\n_c=api.GetEngineCompFactory().CreateCamera(api.GetLevelId())\n_result={'fov':_c.GetFov(),'anchor':_c.GetCameraAnchor(),'view':api.GetEngineCompFactory().CreatePlayerView(api.GetLocalPlayerId()).GetPerspective()}"});
    const baseline=await camera();
    assert.equal(baseline.view,0,"测试客户端需要第一人称");
    for(const actionId of ["roll","dash","guard"]){
      const playing=await call("play_client_action",{...bound,...op(),actionId,revision});
      assert.ok(playing.playing,playing.error||"动作未开始");
      await delay(950);
      const state=await call("client_action_status",bound);
      assert.ok(state.playing&&state.actionId===actionId&&state.time>0,state.error||"进度未推进");
      const observed=await camera();
      console.log(actionId,state.time,observed.fov,observed.anchor);
      const capture=await raw("capture_client_window",target);
      const png=capture.content.find(c=>c.type==="image");
      assert.ok(png,"没有游戏截图");
      await fs.writeFile(artifactPath("outputs/"+actionId+".png"),Buffer.from(png.data,"base64"));
      assert.equal((await call("stop_client_action",{...bound,...op()})).playing,false);
      const after=await camera();
      assert.ok(Math.abs(after.fov-baseline.fov)<.1);
      assert.ok(after.anchor.every((v,i)=>Math.abs(v-baseline.anchor[i])<.001));
      assert.ok(Math.abs(observed.fov-baseline.fov)>.1,"镜头没有变化");
    }
  } finally {
    try {
      if(sessionId){
        const current=(await call("list_clients")).clients.find(c=>c.sessionId===sessionId);
        if(current?.running&&current.worldId===active.id)await call("close_client",{sessionId,confirmed:true});
      }
    } finally {await client.close();await app.close();}
  }
})().catch(e=>{console.error(e.message);process.exitCode=1;});
