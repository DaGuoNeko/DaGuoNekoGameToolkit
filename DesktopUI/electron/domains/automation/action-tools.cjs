const path = require("node:path");
const { readLibrary, saveLibrary } = require("../profiles/action-library.cjs");
const { resources, importActions } = require("../profiles/action-resources.cjs");
const { sample, tracks, items, modes } = require("../../../shared/action-design.cjs");

const { actionTools } = require("./action-schema.cjs");
const actionRoot = router => router.studioRoot && path.join(path.dirname(router.studioRoot),"action-studio");
const actionNames = new Set(actionTools(name=>name,()=>({}),{},{}));
async function clientAction(router, name, args) {
  const worker = router.worker(args.sessionId);
  if (!worker.session.worldId || worker.session.worldId !== args.worldId) throw Error("WORLD_CHANGED：存档与会话不匹配");
  const bridge = {...router.bridge(worker,args.generation,true)};
  const guard = () => {
    if (router.worker(args.sessionId) !== worker || worker.session.worldId !== args.worldId) throw Error("WORLD_CHANGED：会话已切换");
    router.guard(worker,args.generation,bridge.stateSequence,bridge.minecraftPid);
  };
  let command = "Status()";
  if (name === "play_client_action") {
    const {project,revision} = await readLibrary(actionRoot(router),args.revision);
    const a = project.actions.find(row=>row.id === args.actionId);
    if (!a) throw Error("动作不存在");
    command = "Play('" + a.id + "', '" + revision + "')";
  } else if (name === "stop_client_action") command = "Stop()";
  const code = "import mod.client.extraClientApi as api\n_dgn=api.GetSystem('DgnActions','Client')\nif not _dgn: raise RuntimeError('DGN_ACTION_PACK_MISSING')\n_result=_dgn." + command;
  guard();
  const value = await router.debug.code(bridge.id,args.generation,code,true,guard);
  guard();
  if (typeof value?.playing !== "boolean" || typeof value.revision !== "string") throw Error("动作回执不明，请先读取状态");
  return {sessionId:args.sessionId, generation:args.generation, worldId:args.worldId, playing:value.playing,
    revision:value.revision, actionId:value.actionId, time:value.time, error:value.error, nativeHeld:!!value.nativeHeld, following:!!value.following};
}
async function dispatchAction(router,name,args,result) {
  const root = actionRoot(router);
  if (name === "client_action_status") return result(await clientAction(router,name,args));
  if (["play_client_action","stop_client_action"].includes(name)) return router.once(name,args,async()=>result(await clientAction(router,name,args)));
  if (name === "save_action_project") return router.writeOnce(name,args,async()=>result(await saveLibrary(root,args.project,args.revision)));
  if (name === "import_action_project") return result(importActions(args.source,args.view));
  const {project, revision} = await readLibrary(root,args.revision);
  if (name === "list_actions") return result({ revision, actions:project.actions.map(({id,name,duration,binding})=>({id,name,duration,binding})), tracks, items, modes });
  if (name === "read_action_project") return result({project,revision});
  if (name === "export_action_project") return result({revision,files:resources(project,revision)});
  const a = project.actions.find(row=>row.id === args.actionId);
  if (!a || args.time > a.duration) throw Error("动作不存在或超出时长");
  const frame = sample(a,args.time,args.baseFov);
  if (name === "sample_action") return result({revision,...frame});
  const {view="both",width=800,height=420} = args;
  const png = await router.renderPreview({kind:"action",frame,view,width,height});
  await readLibrary(root,revision);
  return {content:[...result({revision, actionId:a.id, view, width, height, time:frame.time, gameValidated:false}).content,
    {type:"image",mimeType:"image/png",data:png.dataUrl.split(",")[1]}]};
}
module.exports = {actionNames, dispatchAction};
