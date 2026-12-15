// 用全新地形与内嵌的 Alpha 模板验收 MCP，保存后重启目标再核对撤销结果。
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const nbt = require("prismarine-nbt");
const zlib = require("node:zlib");
const { randomUUID } = require("node:crypto");
const sleep = ms => new Promise(resolve=>setTimeout(resolve,ms));

async function checkSchematic(call, base, root, worldId, record) {
  const source = path.join(root,"test.schematic");
  const externalDataRoot=path.join(root,"terrain");
  await fs.writeFile(source,zlib.gzipSync(nbt.writeUncompressed(nbt.comp({
    Width:nbt.short(2),Height:nbt.short(1),Length:nbt.short(1),Materials:nbt.string("Alpha"),
    Blocks:nbt.byteArray([1,20]),Data:nbt.byteArray([0,0]),
  },"Schematic"))));
  let task;
  async function operation(name, args, stage) {
    const started = await call(name,{...base,requestId:randomUUID(),externalDataRoot,...(task?{taskId:task.id}:{}),...args});
    const timeout=Date.now()+150000;
    do {
      task=await call("terrain_status",{instanceId:base.instanceId,taskId:started.id,externalDataRoot});
      if (!task.busy) break;
      await sleep(500);
    } while(Date.now()<timeout);
    assert.equal(task.stage,stage,task.error || task.message);
    await record(name,{stage:task.stage,attempted:task.attempted});
  }
  const ready = async sessionId=>{
    let state;
    for(let i=0;i<120;i++){
      state=await call("client_readiness",{sessionId});
      if (state.ready) break;
      assert(state.running && !state.assertions.length);
      await sleep(1000);
    }
    assert(state.ready);
    return {sessionId,generation:state.generation};
  };
  const blocks=target=>call("execute_client_code",{...target,side:"server",code:[
    "import mod.server.extraServerApi as api",
    "info=api.GetEngineCompFactory().CreateBlockInfo(api.GetLevelId())",
    "_result=[info.GetBlockNew((x,100,1),0)['name'] for x in (1,2)]",
  ].join("\n")});
  const saveAndClose=async target=>{
    await call("execute_client_code",{...target,side:"server",code:"import serverlevel\nserverlevel.save_game_data()\n_result=True"});
    // save_game_data 只提交保存请求，留出游戏异步提交时间，重启后仍以实际方块为准。
    await sleep(20000);
    await call("close_client",{sessionId:target.sessionId,confirmed:true});
  };
  await operation("terrain_prepare",{kind:"schematic",name:"template",source,targetWorldId:worldId,chunkerJar:process.env.DGN_CHUNKER_JAR},"prepared");
  await operation("terrain_start_source",{},"source-running");
  const from=await ready(task.sourceSessionId);
  await operation("terrain_capture_source",{...from,sourceDimension:0,x1:0,y1:0,z1:0,x2:1,y2:0,z2:0},"source-ready");
  await operation("terrain_source_done",from,"source-saved");
  await operation("terrain_start_target",{},"target-running");
  const to=await ready(task.targetSessionId);
  const initial=await blocks(to);
  assert.deepEqual(initial,["minecraft:air","minecraft:air"]);
  await operation("terrain_preview",{...to,targetDimension:0,targetX:1,targetY:100,targetZ:1,policy:"overwrite",includeAir:false},"preview-ready");
  assert.equal(task.plan.counts.changed,2);
  await operation("terrain_apply",{...to,previewId:task.plan.id},"done");
  const expected=["minecraft:stone","minecraft:glass"];
  assert.deepEqual(await blocks(to),expected);
  await saveAndClose(to);
  await operation("terrain_start_target",{},"done");
  const reopened=await ready(task.targetSessionId);
  await sleep(3000);
  const persisted = await blocks(reopened);
  await record("after-restart",{persisted});
  assert.deepEqual(persisted,expected);
  await operation("terrain_verify_target",reopened,"done");
  assert(task.verification.ok && task.verification.checked===2);
  await operation("terrain_rollback",reopened,"undone");
  assert.deepEqual(await blocks(reopened),initial);
  await saveAndClose(reopened);
  await operation("terrain_start_target",{},"undone");
  const restored=await ready(task.targetSessionId);
  await operation("terrain_verify_target",restored,"undone");
  assert(task.verification.ok && task.verification.checked===2);
  assert.deepEqual(await blocks(restored),initial);
  await saveAndClose(restored);
  await record("schematic-verified",{persisted:true,rollbackPersisted:true});
}
module.exports={checkSchematic};
