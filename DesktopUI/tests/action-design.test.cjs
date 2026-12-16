const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { artifactPath } = require("./fixtures/artifacts.cjs");
const { spawnSync } = require("node:child_process");

test("导出客户端按进度驱动镜头，停止与抢占时归还，跟随动作只触发一次", t=>{
  const input=resources(defaults(),"initial")["DgnActionsB/dgnActionsScripts/modMain.py"];
  const result=spawnSync("python",["-B",path.join(__dirname,"fixtures","action-runtime.py")],{input,encoding:"utf8",windowsHide:true});
  if(result.error?.code==="ENOENT")return t.skip("缺少 Python");
  assert.equal(result.status,0,result.stderr);
  assert.match(result.stdout,/action runtime ok/);
});
const { defaults, sample, validateProject, editFrame } = require("../shared/action-design.cjs");
const { resources, importActions } = require("../electron/domains/profiles/action-resources.cjs");
const { exportFolder, importFile } = require("../electron/domains/profiles/action-library.cjs");
const { AutomationRouter } = require("../electron/domains/automation/automation-router.cjs");
const { tools, validate } = require("../electron/domains/automation/automation-tools.cjs");
const json = async p=>JSON.parse((await p).content[0].text);
const routerFor = name => new AutomationRouter({studioRoot:artifactPath(name+"/model-studio")});
const write = (router,requestId)=>({instanceId:router.instanceId,confirmed:true,requestId});

test("双视角同步，镜头平滑，淡出回到静止姿势，阶跃到帧才跳变",()=>{
  const [roll,dash]=defaults().actions;
  const mid=sample(roll,.23);
  assert.deepEqual(mid.offset,[0,-.32,0]);
  assert.equal(mid.fov,67);
  assert.equal(sample(roll,.025).fov,69.84375);
  assert.equal(sample(dash,.22,109).fov,110);
  let a=editFrame(roll,"first.rightItem.scale",0,[2,1,2]);
  a=editFrame(a,"first.rightItem.scale",.2,[3,4,5]);
  a.easing["first.rightItem.scale"]="step";
  assert.deepEqual(sample(a,.199).pose["first.rightItem.scale"],[2,1,2]);
  assert.deepEqual(sample(a,.2).pose["first.rightItem.scale"],[3,4,5]);
  assert.deepEqual(sample({...a,fadeOut:.2},a.duration).pose["first.rightItem.scale"],[1,1,1]);
  assert.ok(sample(a,.39).pose["third.root.rotation"][0]===180);
  assert.ok(sample(a,.39).pose["first.rightArm.position"][1]===-11);
});
test("工程拒绝重复标识、无效轨道、非法时间和未定义脚本字段",()=>{
  for(const patch of [{id:"a');x()"}, {id:"dash"}, {duration:-1}, {speed:Infinity}, {events:[{type:"marker",time:2,name:"out"}]},
    {tracks:{"first.head.rotation":[[0,0,0,0]]}}, {tracks:{"camera.fov":[[0,1],[0,2]]}}, {script:"no"}]){
    const doc=defaults(); Object.assign(doc.actions[0],patch);
    assert.throws(()=>validateProject(doc));
  }
  assert.throws(()=>validate("play_client_action",{actionId:"roll"}));
  assert.throws(()=>validate("import_action_project",{source:{},path:"a"}));
  assert.equal(tools.find(t=>t.name==="save_action_project").annotations.readOnlyHint,false);
});
test("导入第一人称保留原秒数，未知骨骼提示，表达式不能悄悄转为数字",()=>{
  const source={animations:{"animation.ccdl.player_fp.dash":{loop:true,animation_length:.48,bones:{
    rightarm:{rotation:{"0.09":[-16,-12,10]}},unused:{position:[1,2,3]}
  }}}};
  const {project,warnings}=importActions(source);
  assert.match(warnings.join(" "),/unused/);
  const a=project.actions[0];
  assert.deepEqual(a.tracks["first.rightArm.rotation"],[[.09,-16,-12,10]]);
  assert.equal(sample(a,.22).fov,76);
  source.animations["animation.ccdl.player_fp.dash"].bones.rightarm.rotation=["query.foo",0,0];
  assert.throws(()=>importActions(source),/数值/);
});
test("MCP 与本地导出共享库，保存幂等，冲突不覆盖，备份可读，导出包含双视角资源和同版客户端",async()=>{
  const r=routerFor("files");
  const root=artifactPath("files/action-studio");
  const {project,revision}=await json(r.call("read_action_project"));
  project.actions[0].events=[{type:"sound",name:"random.levelup",time:.1}];
  const save={...write(r,"first"),revision,project};
  const res=await json(r.call("save_action_project",save));
  assert.equal((await json(r.call("save_action_project",save))).revision,res.revision);
  await assert.rejects(r.call("save_action_project",{...save,requestId:"second"}),/已变化/);
  await assert.rejects(r.call("save_action_project",{...save,revision:res.revision}),/requestId/);
  const changed=structuredClone(project);changed.actions[0].name="新版";
  const next=await json(r.call("save_action_project",{...write(r,"update"),revision:res.revision,project:changed}));
  const backup=(await fs.readdir(root)).find(f=>f.endsWith(".bak"));
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(root,backup),"utf8")),project);
  const exported=await exportFolder(root,next.revision,artifactPath("files"));
  assert.deepEqual((await importFile(path.join(exported.folder,"actions.dgn.json"))).project,changed);
  const {files}=await json(r.call("export_action_project",{revision:next.revision}));
  const anim=JSON.parse(files["DgnActionsR/animations/dgn.animation.json"]).animations;
  assert.ok(anim["animation.dgn.roll.third"] && anim["animation.dgn.roll.first"]);
  const clip=JSON.parse(files["clips/roll.third.animation.json"]);
  assert.deepEqual(importActions(clip).project.actions[0].tracks["third.root.rotation"],project.actions[0].tracks["third.root.rotation"]);
  assert.ok(files["DgnActionsB/dgnActionsScripts/modMain.py"].includes(next.revision));
  const sampled=await json(r.call("sample_action",{revision:next.revision,actionId:"roll",time:.1}));
  assert.deepEqual(sampled.events,project.actions[0].events);
  await fs.writeFile(path.join(root,"library.json"),JSON.stringify(project));
  await assert.rejects(r.call("export_action_project",{revision:next.revision}),/已变化/);
});
test("游戏联调检查归属、代次和世界，去重并拒绝代次中途变化",async()=>{
  const r=routerFor("sessions");
  const session={id:"s",worldId:"w",pid:71,bridgeRegistrationId:"reg",running:true};
  const bridge={id:"b",registrationId:"reg",mcdkPid:71,minecraftPid:81,stateSequence:9,connected:true,connectionGeneration:7};
  r.sessions={workers:[{session}]};
  const calls=[];
  r.debug={snapshot:()=>({sessions:[bridge]}),session:(id,g)=>{
    assert.equal(id,"b");if(g!==bridge.connectionGeneration)throw Error("STALE_GENERATION");return bridge;
  },code:async (id,g,code,client,guard)=>{
    guard();assert.equal(client,true);calls.push(code);
    return {revision:"initial",playing:code.includes("Play("),time:0};
  }};
  const target={sessionId:"s",worldId:"w",generation:7};
  const play={...target,...write(r,"play"),actionId:"roll",revision:"initial"};
  await assert.rejects(r.call("play_client_action",{...play,generation:4,requestId:"bad"}),/STALE_GENERATION/);
  await assert.rejects(r.call("play_client_action",{...play,worldId:"another",requestId:"wrong"}),/WORLD_CHANGED/);
  assert.equal(calls.length,0);
  assert.ok((await json(r.call("play_client_action",play))).playing);
  await r.call("play_client_action",play);
  assert.equal(calls.length,1);
  assert.match(calls[0],/Play\('roll', 'initial'\)/);
  await r.call("stop_client_action",{...target,...write(r,"stop")});
  assert.match(calls[1],/Stop\(\)/);
  r.debug.code=async()=>{bridge.stateSequence++;return {playing:false,revision:"initial"};};
  await assert.rejects(r.call("client_action_status",target),/WORLD_CHANGED/);
});
