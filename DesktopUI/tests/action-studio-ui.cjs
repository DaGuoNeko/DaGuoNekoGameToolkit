const { _electron: electron }=require("playwright");
const assert=require("node:assert/strict"), fs=require("node:fs/promises"), path=require("node:path");
const {Client}=require("@modelcontextprotocol/sdk/client/index.js");
const {StdioClientTransport}=require("@modelcontextprotocol/sdk/client/stdio.js");
const {artifactPath,artifactRoot}=require("./fixtures/artifacts.cjs");
const {decodePng}=require("../electron/domains/skins/npc-skins.cjs");

(async()=>{
  const data=artifactPath("data");
  const local=artifactPath("local-user");
  await fs.mkdir(local,{recursive:true});
  const env={...process.env,LOCALAPPDATA:local,DGN_GAME_DATA_DIR:data};
  delete env.ELECTRON_RUN_AS_NODE;
  const app=await electron.launch({env,...(process.env.DGN_GAME_TEST_EXE?{executablePath:process.env.DGN_GAME_TEST_EXE,args:[]}:{args:["."]})});
  const errors=[];
  console.log(artifactRoot);
  let client;
  try {
    const page=await app.firstWindow();
    page.setDefaultTimeout(10000);page.on("pageerror",e=>errors.push(e.message));
    const resize=(w,h)=>app.evaluate(({BrowserWindow},pair)=>{
      const win=BrowserWindow.getAllWindows()[0]; win.setSize(...pair);win.webContents.setBackgroundThrottling(false);
    },[w,h]);
    const click=name=>page.getByRole("button",{name,exact:true}).click();
    const field=async(name,value)=>{
      const input=page.getByLabel(name,{exact:true});await input.fill(String(value));await input.press("Enter");
    };
    const snap=async name=>{
      await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
      const image=await app.evaluate(async({BrowserWindow})=>(await BrowserWindow.getAllWindows()[0].webContents.capturePage()).toPNG().toString("base64"));
      await fs.writeFile(artifactPath("outputs/"+name+".png"),Buffer.from(image,"base64"));
    };
    await page.emulateMedia({reducedMotion:"reduce"});
    await resize(1440,900);
    await page.getByRole("heading",{name:"存档",exact:true}).waitFor();
    await click("模组与资源");await click("动作设计");
    await page.locator(".act-views canvas").first().waitFor();
    assert.equal(await page.locator(".act-views canvas").count(),2);
    await page.locator(".act-studio").evaluate(el=>Promise.all(el.getAnimations({subtree:true}).filter(a=>a.effect.getTiming().iterations===1).map(a=>a.finished.catch(()=>{}))));
    await snap("editor");
    await field("秒",.23);
    await page.getByText(/FOV 67\.0°/).waitFor();
    await page.getByLabel("视角轨道").selectOption("camera");
    await field("FOV 增量",-8);
    await page.getByText(/FOV 62\.0°/).waitFor();
    await click("撤销");await page.getByText(/FOV 67\.0°/).waitFor({state:"hidden"});
    await click("重做");await field("秒",.23);
    await page.getByText(/FOV 62\.0°/).waitFor();
    await page.locator(".act-tabs").getByRole("button",{name:"事件",exact:true}).click();await page.getByLabel("事件名称").fill("ready");await click("加入事件");
    await click("动作");await field("播放速度",1.5);
    await click("保存动作库");
    await page.getByText("已保存动作库",{exact:true}).waitFor();
    await click("复位");await click("播放");await page.getByText("触发 · ready",{exact:true}).waitFor();
    await click("联调");await page.getByLabel("目标会话").waitFor();
    assert.ok(await page.getByRole("button",{name:"游戏内播放"}).isDisabled());
    await resize(1050,720);await snap("compact");
    assert.ok(await page.locator(".act-studio").evaluate(el=>el.scrollWidth<=el.clientWidth+1));
    client=new Client({name:"actions-test",version:"1"});
    await client.connect(new StdioClientTransport({command:process.execPath,args:[path.join(data,"mcp/server.cjs"),"--data-dir",data],env:{LOCALAPPDATA:local},stderr:"pipe"}));
    const call=async(name,args={})=>{
      const result=await client.callTool({name,arguments:args});
      assert(!result.isError,JSON.stringify(result).slice(0,400));
      return result.content;
    };
    const json=async(name,args)=>JSON.parse((await call(name,args))[0].text);
    assert.equal((await client.listTools()).tools.filter(t=>t.name.includes("action")&& !t.name.includes("world")).filter(t=>/^(list_actions|read_action_project|import_action_project|export_action_project|save_action_project|sample_action|capture_action_preview|play_client_action|stop_client_action|client_action_status)$/.test(t.name)).length,10);
    const {revision,project}=await json("read_action_project");
    const params={revision,actionId:"roll",time:.23};
    assert.equal((await json("sample_action",params)).fov,62);
    assert.equal(project.actions[0].events[0].name,"ready");
    assert.equal(project.actions[0].speed,1.5);
    const shot=async time=>{
      const result=await call("capture_action_preview",{...params,time,width:640,height:320});
      const bytes=Buffer.from(result.find(item=>item.type==="image").data,"base64");
      await fs.writeFile(artifactPath("outputs/pose-"+time+".png"),bytes);
      const png=decodePng(bytes);assert.equal(png.width,640);return png.pixels;
    };
    const base=await shot(0), pose=await shot(.23);
    const changed=[0,0];
    for(let i=0;i<base.length;i+=4)if(Math.abs(base[i]-pose[i])>8)changed[(i/4%640)<320?0:1]++;
    assert.ok(changed.every(n=>n>500),String(changed));
    const status=await json("toolbox_status");
    project.actions[0].name="外部保存";
    await json("save_action_project",{instanceId:status.instanceId,requestId:"external",confirmed:true,revision,project});
    await click("复制");await click("保存动作库");
    await page.locator(".act-status").filter({hasText:"已变化"}).waitFor();
    await page.locator(".act-library summary").click();
    await click("重新读取"); await click("丢弃草稿并重读");
    await page.locator(".act-top strong").filter({hasText:"外部保存"}).waitFor();
    assert.deepEqual(errors,[]);
    console.log(JSON.stringify({artifactRoot,changed,tools:10}));
  } finally {await client?.close();await app.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
