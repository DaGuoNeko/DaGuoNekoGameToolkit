const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { artifactRoot } = require("./fixtures/artifacts.cjs");
const { HostVerification } = require("../electron/host-verification.cjs");
const { HostIsolation } = require("../electron/host-isolation.cjs");
const { Sessions } = require("../electron/sessions.cjs");
const { inspectEngine } = require("../electron/domains/client/engine-profiles.cjs");
const { isolatedEngineVersion, isolatedClientEngineVersion } = require("../electron/host-isolation-support.cjs");
const { checkNetworkEngine } = require("../electron/domains/client/ore-native.cjs");

async function fixture(probe = async () => ({passed:true})) {
  const root = await fs.mkdtemp(path.join(artifactRoot, "verify-"));
  const runtime = path.join(root, "runtime");
  const file = path.join(root, "MinecraftPE_Netease/3.11.0.123456/Minecraft.Windows.exe");
  const launcher = path.join(runtime,"mcdk.exe");
  const errors = [], events = [];
  await fs.mkdir(path.dirname(file), {recursive:true});
  await fs.mkdir(path.join(runtime,"native"), {recursive:true});
  for (const target of [file, launcher, path.join(runtime,"native/koffi.node"),path.join(runtime,"native/dgn-host-isolation.dll")])
    await fs.writeFile(target, "fixture " + path.basename(target));
  const config = {game_executable_path:file};
  async function create() {
    const verification = new HostVerification({
      runtime, dataRoot:root, probe, onError:e=>errors.push(e),
      protection:{
        encryptString: value=>Buffer.from("sealed:" + value),
        decryptString: bytes=>{
          assert(bytes.toString().startsWith("sealed:"));
          return bytes.toString().slice(7);
        },
      },
    });
    await verification.load();
    const isolation = new HostIsolation(runtime, null, null, {verification});
    const inspect = () => verification.inspect(file);
    const verify = async () => verification.verify(await inspect(), () => events.push(verification.current));
    return {verification,inspect,verify,isolation};
  }
  return { ...await create(),create,file,root,runtime,launcher,config,errors,events };
}

test("只读发现不启动游戏，本机验收仅开放独立主机，重启后仍受实际文件指纹约束",async()=>{
  let runs=0;
  const f=await fixture(async ({progress})=>{runs++;progress("A");return {passed:true};});
  const before=await f.inspect();
  assert.equal(before.profile.hostVerification.status,"pending");
  assert.equal(runs,0);
  const first=await f.verify();
  assert.deepEqual(first.capabilities,{autoJoin:"probe",isolatedHost:"verified",isolatedClient:"unavailable"});
  assert.equal(first.profile.remoteNetwork,false);
  assert.equal(isolatedEngineVersion(first.digest),null);
  assert.equal(isolatedClientEngineVersion(first.digest),null);
  assert.equal((await inspectEngine(f.file)).profile.isolatedHost,false);
  await assert.rejects(checkNetworkEngine(f.file),/远程联机/);
  assert.equal(f.events.at(-1),null);
  assert.equal(f.events.at(-2).message,"A");
  const next=await f.create();
  assert.equal((await next.verify()).profile.hostVerification.status,"passed");
  assert.equal(runs,1);
  assert.equal(next.verification.localProfiles()[0].digest,before.digest);
  await fs.appendFile(f.file,"new build");
  assert.equal((await next.inspect()).profile.hostVerification.status,"pending");
  assert.equal((await next.inspect()).profile.isolatedHost,false);
});

test("失效的本机记录和变化的隔离运行库都不能授权",async()=>{
  const f=await fixture();
  await f.verify();
  await fs.appendFile(path.join(f.runtime,"native/dgn-host-isolation.dll"),"changed");
  await assert.rejects(f.verification.checkRuntime(),/运行库/);
  assert.equal((await (await f.create()).inspect()).profile.hostVerification.status,"pending");
  await fs.writeFile(f.verification.file,JSON.stringify({records:f.verification.localProfiles()}));
  assert.equal((await (await f.create()).inspect()).profile.isolatedHost,false);
  assert.equal(f.errors.at(-1).method,"host-verification.load");
});

test("验证失败不留通过记录，可重试；未通过时不能靠普通调试状态提权",async()=>{
  let count=0;
  const f=await fixture(async()=>++count===1 ? {} : {passed:true});
  const failed=await f.verify();
  assert.equal(failed.profile.hostVerification.status,"failed");
  assert.match(failed.profile.hostVerification.message,/未完成/);
  assert.equal(f.verification.capabilities({...failed.profile,isolatedHost:true}).isolatedHost,"unavailable");
  assert.equal((await (await f.create()).inspect()).profile.hostVerification.status,"pending");
  assert.equal((await f.verify()).profile.hostVerification.status,"passed");
  assert.equal(count,2);
});

test("测试途中替换游戏不得缓存结果或启动旧请求",async()=>{
  const f=await fixture(async ({engine})=>{
    await fs.appendFile(engine.file,"replacement");
    return {passed:true};
  });
  await assert.rejects(f.verify(),/发生变化/);
  assert.deepEqual(f.verification.localProfiles(),[]);
  assert.equal((await f.inspect()).profile.hostVerification.status,"pending");
});

test("运行库变化和进程清理失败均中止启动，不将异常当作共享模式许可",async()=>{
  const f=await fixture(async ({runtime})=>{
    await fs.appendFile(path.join(runtime,"native/dgn-host-isolation.dll"),"changed");
    return {passed:true};
  });
  await assert.rejects(f.verify(),/运行库/);
  const blocked=await fixture(async()=>{throw Object.assign(Error("清理失败"),{stopLaunch:true});});
  await assert.rejects(blocked.verify(),/清理失败/);
  assert.equal((await blocked.inspect()).profile.hostVerification.status,"pending");
  assert.equal(blocked.verification.current,null);
});

test("退出取消正在验收的任务，重复请求不能另开探针",async()=>{
  const entered=Promise.withResolvers();
  const f=await fixture(async ({signal})=>{
    entered.resolve();
    await new Promise(resolve=>signal.addEventListener("abort",resolve,{once:true}));
    return {passed:true};
  });
  const first=f.verify();
  await entered.promise;
  assert.equal((await f.inspect()).profile.hostVerification.status,"running");
  await assert.rejects(f.verify(),/正在进行/);
  f.verification.cancel();
  await assert.rejects(first,/取消/);
  assert.equal(f.verification.current,null);
  assert.deepEqual(f.verification.localProfiles(),[]);
});

test("临时授权不能跨实例、构建或路径，旧式地图、关闭开关与自定义启动器保留原限制",
  {skip:process.platform!=="win32"}, async()=>{
    const f=await fixture();
    const engine=await f.inspect();
    const trial=new HostIsolation(f.runtime,null,null,{probeEngine:engine});
    assert.equal((await trial.assess(f.config,f.launcher)).version,engine.version);
    assert.equal((await f.isolation.assess(f.config,f.launcher)).version,null);
    const other=path.join(f.root,"other.exe");
    await fs.copyFile(f.file,other);
    await assert.rejects(trial.assess({game_executable_path:other},f.launcher),/不匹配/);
    await f.verify();
    assert.equal((await f.isolation.assess(f.config,f.launcher)).reason,null);
    assert.match((await f.isolation.assess(f.config,f.launcher,false)).reason,/已关闭/);
    assert.match((await f.isolation.assess(f.config,other)).reason,/自定义/);
    assert.match((await f.isolation.assess({...f.config,world_source_path:other},f.launcher)).reason,/旧式/);
    await fs.appendFile(f.file,"new");
    await assert.rejects(trial.assess(f.config,f.launcher),/不匹配/);
    assert.equal((await f.isolation.assess(f.config,f.launcher)).hostVerification.status,"pending");
  });

test("其他主机仍运行时，重启预检不得为未验证的目标停止原会话",async()=>{
  const f=await fixture();
  const manager=Object.create(Sessions.prototype);
  const world={id:"w",name:"test",profileId:"profile"};
  Object.assign(manager,{
    runtime:f.launcher,store:{value:{settings:{GamePath:f.file}}},
    workers:["one","two"].map(id=>({session:{id,worldId:id==="one"?"w":"v",running:true,storageMode:"isolated"}})),
    worlds:{read:async()=>({}),find:()=>world,inspect:async()=>({present:false})},
    isolation:{assess:async()=>({reason:"pending",hostVerification:{status:"pending"}})},
    engineInfo:f.inspect,
  });
  await assert.rejects(manager.previewWorld("w",{
    sessionId:"one",snapshot:{project:{root:f.root},config:f.config},
  }),/保留原会话/);
  assert.equal(manager.runningWorlds().length,2);
});
