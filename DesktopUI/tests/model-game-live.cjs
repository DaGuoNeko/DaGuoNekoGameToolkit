// 在隔离主机加载同次 Blockbench 回写的工程，只访问本次创建的两张地图。
const { _electron: electron } = require("playwright");
const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
const { StdioClientTransport } = require("@modelcontextprotocol/sdk/client/stdio.js");
const fs = require("node:fs/promises");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const assert = require("node:assert/strict");
const { WorkspaceStore } = require("../electron/services.cjs");
const { Profiles } = require("../electron/domains/profiles/profiles.cjs");
const { WorldLibrary } = require("../electron/domains/worlds/worlds.cjs");
const { initialLevel } = require("../electron/host-isolation.cjs");
const { inspectEngine } = require("../electron/domains/client/engine-profiles.cjs");
const { importModelProject } = require("../electron/domains/profiles/model-projects.cjs");
const { artifactPath } = require("./fixtures/artifacts.cjs");
const delay = ms => new Promise(resolve=>setTimeout(resolve,ms));
(async () => {
  const game = process.env.DGN_LIVE_GAME_EXE;
  assert(path.isAbsolute(game || "") && (await inspectEngine(game)).profile?.isolatedHost, "仅允许登记的隔离主机");
  const root = await fs.mkdtemp(artifactPath("live-"));
  const normalInventory = process.env.DGN_LIVE_PROCESS_CHECK === "1";
  const local = path.join(root,"local"), roaming = path.join(root,"roaming");
  const data = normalInventory ? path.join(local,"DaGuoNeko_GameToolkit") : path.join(root,"data");
  const source = path.join(root,"source");
  const model = await importModelProject(artifactPath("blockbench-returned.bbmodel"),path.join(root,"draft"));
  const draft = path.dirname(model.path);
  const write = async (name,value) => {
    const file = path.join(source,name);
    await fs.mkdir(path.dirname(file),{recursive:true});
    await fs.writeFile(file,Buffer.isBuffer(value) ? value : JSON.stringify(value));
  };
  for (const type of ["data","resources"]) await write(type+"/manifest.json",{
    format_version:1,header:{name:"Studio "+type,description:"Local studio fixture",uuid:randomUUID(),version:[1,0,0]},
    modules:[{type,uuid:randomUUID(),version:[1,0,0]}],
  });
  const identifier = "studio:panel";
  await write("resources/models/entity/panel.geo.json",await fs.readFile(model.path));
  await write("resources/animations/panel.animation.json",await fs.readFile(path.join(draft,"model.animation.json")));
  await write("resources/textures/entity/panel.png",await fs.readFile(path.join(draft,"textures/texture.png")));
  await write("resources/render_controllers/panel.render_controllers.json",{format_version:"1.8.0",render_controllers:{
    "controller.render.studio_panel":{geometry:"Geometry.default",materials:[{"*":"Material.default"}],textures:["Texture.default"]},
  }});
  await write("resources/entity/panel.entity.json",{format_version:"1.10.0","minecraft:client_entity":{description:{
    identifier,materials:{default:"entity_alphatest"},textures:{default:"textures/entity/panel"},
    geometry:{default:model.identifier},animations:{wave:"animation.exchange.wave"},
    scripts:{animate:["wave"],scale:"5.0"},render_controllers:["controller.render.studio_panel"],
  }}});
  await write("data/entities/panel.json",{format_version:"1.16.0","minecraft:entity":{
    description:{identifier,is_spawnable:true,is_summonable:true,is_experimental:false},
    components:{"minecraft:physics":{has_gravity:false},"minecraft:collision_box":{width:1,height:1}},
  }});
  const store = new WorkspaceStore(data);
  await store.load();
  const profiles = new Profiles(store);
  await profiles.initialize();
  await store.updateSettings({GamePath:game,IndependentWorlds:true,GameWindowSize:{enabled:true,width:800,height:500}});
  const profile = await profiles.read(store.value.projects[0].id);
  await profiles.save(profile.project.id,profile.revision,{included_mod_dirs:[source],user_name:"StudioTester",auto_hot_reload_mods:false});
  const worlds = new WorldLibrary(store,path.join(normalInventory ? roaming : path.join(data,"game-data"),"MinecraftPE_Netease/minecraftWorlds"));
  const active = await worlds.create(profile.project.id,{name:"Studio A",worldType:2,seed:123});
  const idle = await worlds.create(profile.project.id,{name:"Studio B",worldType:2,seed:456});
  await fs.mkdir(worlds.location(idle.id));
  const level=initialLevel({world_name:idle.name,world_type:2,world_seed:456,game_mode:1});
  await fs.writeFile(path.join(worlds.location(idle.id),"level.dat"),level);
  const env = {...process.env,LOCALAPPDATA:local,APPDATA:roaming,DGN_GAME_HEADLESS:"1"};
  if (normalInventory) delete env.DGN_GAME_DATA_DIR;
  else env.DGN_GAME_DATA_DIR=data;
  await fs.mkdir(local,{recursive:true});
  await fs.mkdir(roaming,{recursive:true});
  const client = new Client({name:"studio-acceptance",version:"1"});
  const app = await electron.launch({...process.env.DGN_GAME_TEST_EXE ?
    {executablePath:process.env.DGN_GAME_TEST_EXE,args:[]} : {args:[process.cwd()]},env});
  let sessionId;
  const raw = (name,args={}) => client.callTool({name,arguments:args},undefined,{timeout:150000});
  const call = async (name,args) => {
    const response = await raw(name,args);
    const text = response.content.find(item=>item.type==="text")?.text;
    if(response.isError) throw Error(name+" "+text?.slice(0,250));
    return JSON.parse(text);
  };
  try {
    const page = await app.firstWindow();
    await page.waitForFunction(()=>!!window.toolkit);
    const ipc = (method,args={}) => page.evaluate(({method,args})=>window.toolkit.call(method,args),{method,args});
    await client.connect(new StdioClientTransport({command:process.execPath,args:[path.join(data,"mcp/server.cjs"),"--data-dir",data],env,stderr:"pipe"}));
    const {instanceId}=await call("toolbox_status");
    const listed=(await call("list_worlds")).worlds;
    assert.equal(listed.length,2);
    assert.ok(listed.every(w=>[active.id,idle.id].includes(w.id)));
    assert.equal((await call("list_clients")).clients.length,0);
    console.log("Bound to isolated fixture",path.basename(root));
    const start=await call("launch_world",{instanceId,requestId:randomUUID(),worldId:active.id});
    sessionId=start.client.sessionId;
    assert.equal(start.client.storageMode,"isolated");
    assert.equal(start.assetPreflight.ok,true);
    assert.equal(start.client.worldId,active.id);
    assert.ok(start.client.sourceRoots.length > 0);
    assert.ok(start.client.sourceRoots.every(dir=>path.resolve(dir).toLowerCase().startsWith(root.toLowerCase()+path.sep)));
    let ready;
    for(let i=0;i<130;i++){
      ready=await call("client_readiness",{sessionId});
      if(ready.ready)break;
      if(!ready.running || ready.assertions?.length) throw Error("游戏已退出或出现需要确认的断言");
      if(i%15===0)console.log("waiting",ready.blockers);
      await delay(1000);
    }
    assert.ok(ready.ready,"未能确认测试地图加载完成");
    const target={sessionId,generation:ready.generation};
    console.log("Ready",start.assetPreflight.warningCount);
    if (normalInventory) {
      const status=await call("toolbox_status");
      assert.equal(status.instanceId,instanceId);
      assert.deepEqual(status.unverifiedProcesses,[]);
      assert.equal(status.processInventoryError,undefined);
      console.log("Normal process inventory and ownership verified");
    }
    const manage=async(method,args)=>{
      const {operationId}=await ipc(method,{...args,confirmed:true,background:true});
      for(let i=0;i<100;i++){
        const task=(await ipc("activity.snapshot")).tasks.find(t=>t.id===operationId);
        if(task && task.status!=="running")return task;
        await delay(150);
      }
      throw Error("管理任务未完成");
    };
    assert.equal((await manage("worlds.recycle",{worldId:active.id})).status,"failed");
    for(const method of ["worlds.recycle","worlds.restore","worlds.recycle","worlds.purge"]){
      const task=await manage(method,method==="worlds.purge"?{worldIds:[idle.id]}:{worldId:idle.id});
      assert.equal(task.status,"success",task.error);
      if(method==="worlds.restore")assert.deepEqual(await fs.readFile(path.join(worlds.location(idle.id),"level.dat")),level);
    }
    assert.equal((await call("list_worlds")).worlds.length,1);
    assert.ok((await call("client_readiness",target)).ready);
    console.log("Active protected, idle recycle/restore/purge passed");
    const settled = await call("client_readiness",target);
    assert.ok(settled.ready);
    const result=await call("execute_client_code",{...target,side:"server",code:[
      "import mod.server.extraServerApi as api",
      "players=api.GetPlayerList()",
      "assert len(players)==1",
      "cmd=api.GetEngineCompFactory().CreateCommand(api.GetLevelId())",
      "p=api.GetEngineCompFactory().CreatePos(players[0]).GetFootPos()",
      "ok=all([cmd.SetCommand('/summon studio:panel %f %f %f' % (p[0]+x,p[1]+1,p[2]+z),players[0],True) for x,z in [(0,4),(0,-4),(4,0),(-4,0)]])",
      "_result={'summoned':bool(ok)}",
    ].join("\n")});
    assert.ok(result.summoned || result.result?.summoned,"游戏未确认测试实体生成");
    await delay(2200);
    const observation = await call("execute_client_code",{...target,side:"client",code:[
      "import mod.client.extraClientApi as api",
      "f=api.GetEngineCompFactory()",
      "p=f.CreatePos(api.GetLocalPlayerId()).GetFootPos()",
      "panels=[f.CreatePos(e).GetFootPos() for e in api.GetEngineCompFactory().CreateGame(api.GetLevelId()).GetEntitiesAround(api.GetLocalPlayerId(), 10, {}) if f.CreateEngineType(e).GetEngineTypeStr()=='studio:panel']",
      "_result={'panels':panels,'player':p}",
    ].join("\n")});
    console.log("Client observation",observation.panels,observation.player);
    assert.equal(observation.panels.length,4);
    for (let i=0;i<3;i++) {
      const capture=i===0 ? await raw("capture_scene",{...target,instanceId,requestId:randomUUID(),confirmed:true,settings:{
        position:settled.position,dimension:0,fov:70,perspective:0,rotation:[0,0,0],timeOfDay:6000,weather:"clear",chunkRadius:0},timeoutMs:60000}) : await raw("capture_client_window",target);
      const png=capture.content.find(item=>item.type==="image");
      assert.ok(!capture.isError && png,capture.content.find(item=>item.type==="text")?.text?.slice(-200));
      const meta=JSON.parse(capture.content.find(item=>item.type==="text").text);
      if(i) assert.equal(meta.freshness,"newer_than_previous");
      assert.equal(meta.gamePid,ready.gamePid);
      await fs.writeFile(artifactPath("model-scene-"+i+".png"),Buffer.from(png.data,"base64"));
      await delay(280+i*150);
    }
    console.log("Summoned studio entity and captured scene");
  } finally {
    try {
      if(sessionId){
        const current=(await call("list_clients")).clients.find(c=>c.sessionId===sessionId);
        if(current?.running && current.worldId===active.id) await call("close_client",{sessionId,confirmed:true});
      }
    } finally {
      await client.close();
      await app.close();
    }
  }
})().catch(error=>{console.error(error.message);process.exitCode=1;});
