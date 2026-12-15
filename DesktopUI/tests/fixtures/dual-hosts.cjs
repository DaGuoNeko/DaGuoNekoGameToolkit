// 仅由 automation-live 的两张新建测试地图调用。每个连接独立握手，写入和重启不自动重放。
const assert = require("node:assert/strict");
const path = require("node:path");
const {Client} = require("@modelcontextprotocol/sdk/client/index.js");
const {StdioClientTransport} = require("@modelcontextprotocol/sdk/client/stdio.js");
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function dualHosts(data, status, hosts, record) {
  const peers = [];
  const start = Date.now();
  const duration = 60 * 60 * 1000;
  const request = async (index, name, args = {}, expectError = false) => {
    const result = await peers[index].callTool({name,arguments:args},undefined,{timeout:110000});
    assert.equal(!!result.isError,expectError, name + " " + (result.isError ? result.content[0].text : ""));
    if (!expectError) return JSON.parse(result.content[0].text);
  };
  const check = async index => {
    const host = hosts[index];
    const row = (await request(index, "list_clients")).clients.find(item => item.sessionId === host.sessionId);
    assert(row?.running && row.worldId === host.worldId && row.storageMode === "isolated");
    assert.equal(row.gamePid,host.gamePid);
    return {sessionId:row.sessionId,generation:row.generation};
  };
  try {
    for (let i=0;i<3;i++) {
      const client = new Client({name:"dual-host-"+i,version:"1"});
      peers.push(client);
      await client.connect(new StdioClientTransport({command:process.execPath,args:[path.join(data,"mcp/server.cjs"),"--data-dir",data],stderr:"pipe"}));
      assert.equal((await request(i,"toolbox_status")).instanceId,status.instanceId);
    }
    for (let n=0;n<20;n++) {
      const targets=await Promise.all([check(0),check(1)]);
      const concurrent=await Promise.allSettled([
        ...targets.map((target,index)=>request(index,"reload_client",{...target,action:"scripts"})),
        request(2,"client_readiness",{...targets[0],generation:targets[0].generation+100},true),
        request(2,"list_clients"),
      ]);
      for (const item of concurrent) if(item.status==="rejected")throw item.reason;
      for (const i of [0,1]) {
        const state = await request(i,"wait_client_ready",{sessionId:hosts[i].sessionId,timeoutMs:60000});
        assert(state.ready && state.gamePid===hosts[i].gamePid);
      }
      if(n%4===3) {
        const target=await check(1);
        await request(1,"execute_client_code",{...target,side:"server",code:"import serverlevel\nserverlevel.save_game_data()\n_result=True"});
        await request(1,"close_client",{sessionId:target.sessionId,confirmed:true});
        const next=await request(1,"launch_world",{instanceId:status.instanceId,requestId:"restart-"+n,worldId:hosts[1].worldId});
        const ready=await request(1,"wait_client_ready",{sessionId:next.client.sessionId,timeoutMs:60000});
        assert(ready.ready && ready.gamePid && ready.gamePid!==hosts[1].gamePid);
        Object.assign(hosts[1],{sessionId:ready.sessionId,gamePid:ready.gamePid});
        await check(0);
      }
      await record("dual-host-round",{round:n+1,restarts:Math.floor((n+1)/4),elapsed:Date.now()-start});
      const deadline = start + (n+1)*duration/20;
      while (Date.now()<deadline) {
        await sleep(Math.min(15000,deadline-Date.now()));
        await Promise.all([check(0),check(1)]);
      }
    }
    await record("dual-host-finished",{reloads:40,restarts:5,elapsed:Date.now()-start});
  } finally { await Promise.allSettled(peers.map(client=>client.close())); }
}
module.exports = { dualHosts };
