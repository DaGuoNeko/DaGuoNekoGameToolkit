// 专属测试模组。只通过本轮工具箱的 MCP 访问新建测试存档。
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { setTimeout: wait } = require("node:timers/promises");
async function prepare(profiles,id,source) {
  const moduleName="mcdkTest"+randomUUID().slice(0,8)+"Scripts";
  const pack=path.join(source,"behavior"), scripts=path.join(pack,moduleName);
  await fs.mkdir(scripts,{recursive:true});
  await fs.writeFile(path.join(pack,"manifest.json"),JSON.stringify({
    format_version:1,
    header:{name:"MCDK test",uuid:randomUUID(),version:[1,0,0]},
    modules:[{type:"data",uuid:randomUUID(),version:[1,0,0]}],
  }));
  await fs.writeFile(path.join(scripts,"__init__.py"),"");
  const rules=path.join(scripts,"rules.py");
  await fs.writeFile(rules,"def value():\n    return 101\n");
  await fs.writeFile(path.join(scripts,"modMain.py"),`from mod.common.mod import Mod
import ${moduleName}.rules
@Mod.Binding(name='${moduleName}', version='1.0.0')
class Probe(object):
    @Mod.InitClient()
    def initClient(self):
        pass
    @Mod.InitServer()
    def initServer(self):
        pass
`);
  await profiles.save(id,(await profiles.read(id)).revision,{included_mod_dirs:[source],auto_hot_reload_mods:false,user_name:"McdkTest"});
  return {
    async enable(app,call) {
      const file=await fs.realpath(process.env.DGN_CONTROLS_PLUGIN);
      assert.equal(JSON.parse(await fs.readFile(file,"utf8")).id,"test.dgn.probe");
      await app.evaluate(({dialog},file)=>{
        dialog.showOpenDialog=async()=>({canceled:false,filePaths:[file]});
        dialog.showMessageBox=async (_,args)=>{
          if (args.title!=="启用 MCDK 原生插件" || !args.detail.includes("test.dgn.probe")) throw Error("unexpected prompt");
          return {response:1};
        };
      },file);
      const original=await call("mcdk-plugins.list");
      assert.equal(original.plugins.length,0);
      const saved=await call("mcdk-plugins.add",{revision:original.revision});
      await call("mcdk-plugins.update",{revision:saved.revision,id:saved.plugins[0].id,enabled:true});
    },
    async check(call,client,s,log) {
      assert.equal(s.mcdkVersion,"1.6.5");
      assert(s.background && s.pluginCount===1 && s.sourceRoots.length===1 && !s.sharedSources.length);
      assert.equal(s.sourceRoots[0],source);
      const target={sessionId:s.sessionId,generation:s.generation};
      const tool=async(name,args)=>{
        const response=await client.callTool({name,arguments:{...target,...args}});
        const text=response.content.filter(c=>c.type==="text").map(c=>c.text).join("\n");
        if (response.isError) throw Error(name+" "+text.slice(0,260));
        return text;
      };
      const input=(op,args)=>tool("client_input",{op,args});
      const read=()=>call("execute_client_code",{...target,side:"client",code:`import mod.client.extraClientApi as c
import sys
f=c.GetEngineCompFactory()
p=c.GetLocalPlayerId()
_result={'rotation':f.CreateRot(p).GetRot(),'view':f.CreatePlayerView(p).GetPerspective(),'rule':sys.modules['${moduleName}.rules'].value()}
`});
      const tools=await call("list_client_mcdk_tools",target);
      assert(tools.tools.some(t=>t.name==="dgn_probe" && t.source==="plugin"));
      assert.equal(await tool("call_client_mcdk_tool",{name:"dgn_probe",arguments:{tag:"live"}}),"dgn-probe");
      await log("PASS C++ plugin call with live host");
      const before=await read();
      assert.equal(before.rule,101);
      await wait(1200);
      await fs.writeFile(rules,"def value():\n    return 202\n");
      const receipt=await tool("reload_client",{action:"mcdk_scripts"});
      const reloaded=await read();
      await log("reload "+receipt.slice(0,160)+" value="+reloaded.rule);
      assert(receipt.includes(moduleName+".rules") && reloaded.rule===202);
      await input("/turn",{absolute:true,yaw:67,pitch:15});
      await wait(450);
      const after=await read();
      await log("absolute rotation "+JSON.stringify(after.rotation));
      assert(Math.abs(after.rotation[0]-15)<1 && Math.abs(after.rotation[1]-67)<1);
      await input("/turn",{yaw:12,pitch:-5});
      await wait(450);
      const relative=await read();
      await log("relative rotation "+JSON.stringify(relative.rotation));
      assert(Math.abs(relative.rotation[0]-10)<1 && Math.abs(relative.rotation[1]-79)<1);
      await input("/key",{keys:"f5",hold_ms:80});
      await wait(600);
      const view=(await read()).view;
      await log("post F5 perspective "+relative.view+" -> "+view);
      assert.notEqual(view,relative.view);
    },
  };
}
module.exports={prepare};
