const { test } = require("node:test"),
  assert = require("node:assert/strict"),
  fs = require("node:fs/promises"),
  path = require("node:path"),
  os = require("node:os"),
  { EventEmitter } = require("node:events"),
  { PassThrough } = require("node:stream");
const { WorkspaceStore } = require("../electron/services.cjs"),
  { Profiles } = require("../electron/domains/profiles/profiles.cjs"),
  { WorldLibrary } = require("../electron/domains/worlds/worlds.cjs"),
  { Sessions } = require("../electron/sessions.cjs"),
  { ModLibrary } = require("../electron/domains/profiles/mod-library.cjs"),
  { ReloadSources } = require("../electron/domains/reload/reload-sources.cjs");
async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "dgn-reload-sources-"));
  let sessions;
  t.after(async () => {
    await sessions?.shutdown();
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    await fs.rm(root, { recursive: true, force: true });
  });
  const store = new WorkspaceStore(path.join(root, "data"));
  await store.load();
  const profiles = new Profiles(store);
  await profiles.initialize();
  const id = store.value.projects[0].id;
  const old = path.join(root, "old"),
    next = path.join(root, "worktree"),
    game = path.join(root, "Game.exe"),
    launcher = path.join(root, "Launcher.exe");
  await fs.mkdir(old);
  await fs.mkdir(next);
  await fs.writeFile(game, "fixture");
  await fs.writeFile(launcher, "fixture");
  await store.updateSettings({ GamePath: game });
  let p = await profiles.read(id);
  await profiles.save(id, p.revision, { included_mod_dirs: [old] });
  const worlds = new WorldLibrary(store, path.join(root, "worlds")),
    a = await worlds.create(id, { name: "A" }),
    b = await worlds.create(id, { name: "B" }),
    stops = [];
  for (const world of [a, b]) {
    await fs.mkdir(worlds.location(world.id), { recursive: true });
    await fs.writeFile(
      path.join(worlds.location(world.id), "level.dat"),
      "fixture",
    );
  }
  let serial = 0;
  const isolation = {
    prepare: async (worldId) => {
      let child;
      return {
        roaming: path.join(root, "isolated", worldId),
        actualWorld: worlds.location(worldId),
        options: async () => ({ changed: [] }),
        spawn: async () => {
          child = new EventEmitter();
          Object.assign(child, {
            pid: ++serial + 100,
            exitCode: null,
            signalCode: null,
            stdout: new PassThrough(),
            stderr: new PassThrough(),
            start() {
              process.nextTick(() => child.emit("spawn"));
            },
          });
          return child;
        },
        stop: async () => {
          if (child && child.exitCode === null) {
            stops.push(worldId);
            child.exitCode = 0;
            process.nextTick(() => child.emit("close", 0));
          }
        },
      };
    },
  };
  const mods = new ModLibrary(store, profiles);
  sessions = new Sessions(store, launcher, {
    profiles,
    worlds,
    isolation,
    modLibrary: mods,
  });
  await sessions.start(id, a.id);
  const worker = sessions.current;
  worker.session.bridgeRegistrationId = "registered";
  worker.bridge = { stopForLaunch: async () => {}, releaseLaunch: () => {} };
  const bridge = {
    id: "bridge",
    registrationId: "registered",
    mcdkPid: worker.session.pid,
    connectionGeneration: 1,
    stateSequence: 2,
  };
  const debug = {
    session: (bid, gen) => {
      if (bid !== bridge.id || gen !== bridge.connectionGeneration)
        throw Error("stale bridge");
      return bridge;
    },
    assertReloadIdle() {},
  };
  const service = new ReloadSources(sessions, debug),
    context = { sessionId: "bridge", generation: 1 };
  const change = async (entries) => {
    const p = await profiles.read(id);
    await profiles.save(id, p.revision, { included_mod_dirs: entries });
  };
  return {
    root,
    store,
    profiles,
    worlds,
    id,
    a,
    b,
    worker,
    sessions,
    stops,
    old,
    next,
    game,
    debug,
    bridge,
    service,
    context,
    change,
    mods,
  };
}
test("world launch and confirmed restart leave resource diagnostics to explicit requests", async t => {
  const f = await fixture(t);
  await fs.writeFile(path.join(f.next,"manifest.json"), JSON.stringify({
    header:{uuid:"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",version:[1,0,0]}, modules:[{type:"data"}],
  }));
  await fs.writeFile(path.join(f.next,"broken.png"), "invalid");
  await f.change([f.next]);
  const inspect = t.mock.method(f.worlds, "validateAssets");
  const reads = t.mock.method(fs, "readFile");
  const imageReads = () => reads.mock.calls.filter(c => c.arguments[0] === path.join(f.next,"broken.png")).length;
  await f.sessions.start(f.id, f.b.id);
  const status = await f.service.status(f.context);
  await f.service.restart({...f.context,confirmed:true,token:status.token});
  assert.deepEqual(f.stops, [f.a.id]);
  assert.equal(f.sessions.current.session.running,true);
  assert.equal(inspect.mock.callCount(),0);
  assert.equal(imageReads(),0);
  const report = await f.sessions.inspectWorldAssets(f.a.id);
  assert.equal(inspect.mock.callCount(),1);
  assert.equal(imageReads(),1);
  assert.equal(report.errors[0].type,"invalid_png");
  assert.equal(report.warnings[0].type,"missing_entities_directory");
});
test("unsafe external pack links still block launch and restart before stopping the host", async t => {
  const f = await fixture(t);
  await fs.writeFile(path.join(f.next,"manifest.json"), JSON.stringify({
    header:{uuid:"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",version:[1,0,0]}, modules:[{type:"resources"}],
  }));
  await f.change([f.next]);
  const link = path.join(f.next,"textures");
  await fs.symlink(f.old,link,process.platform === "win32" ? "junction" : "dir");
  try {
    await assert.rejects(f.sessions.start(f.id,f.b.id),/目录含链接/);
    const status = await f.service.status(f.context);
    await assert.rejects(f.service.restart({...f.context,confirmed:true,token:status.token}),/目录含链接/);
    assert.equal(f.worker.session.running,true);
    assert.deepEqual(f.stops,[]);
  } finally {
    await fs.unlink(link);
  }
});
test("restart rejects a replacement that would require compatibility beside another host before stopping", async t => {
  const f = await fixture(t);
  await f.sessions.start(f.id, f.b.id);
  f.sessions.isolation.assess = async () => ({ reason: "兼容启动" });
  const status = await f.service.status(f.context);
  await assert.rejects(f.service.restart({ ...f.context, confirmed: true, token: status.token }), /无法同时启动.*兼容启动/);
  assert.equal(f.worker.session.running, true);
  assert.equal(f.sessions.workers.filter(w => w.session.running).length, 2);
});
test("reload compares saved sources without treating edits to source bytes or profile comments as a source switch", async (t) => {
  const f = await fixture(t);
  assert.equal((await f.service.status(f.context)).changed, false);
  await fs.writeFile(path.join(f.old, "modMain.py"), "new code");
  assert.equal((await f.service.status(f.context)).changed, false);
  await f.change([{ path: f.old, enabled: false, hot_reload: true }, f.next]);
  const status = await f.service.status(f.context);
  assert.equal(status.changed, true);
  assert.deepEqual(status.activeSources, [f.old]);
  assert.equal(status.savedSources[0].enabled, false);
  assert.equal(status.savedSources[1].path, f.next);
  await assert.rejects(f.service.check(f.context), /最新配置重启/);
  assert.deepEqual(f.stops, []);
});
test("confirmed restart deploys the changed source to the same world and leaves another host alive", async (t) => {
  const f = await fixture(t);
  await f.sessions.start(f.id, f.b.id);
  const other = f.sessions.current;
  await f.change([f.next]);
  const status = await f.service.status(f.context),
    oldId = f.worker.session.id;
  const before = await f.profiles.read(f.id);
  await f.service.restart({
    ...f.context,
    confirmed: true,
    token: status.token,
  });
  const current = f.sessions.current;
  assert.notEqual(current.session.id, oldId);
  assert.equal(current.session.worldId, f.a.id);
  assert.deepEqual(current.sourceSnapshot.config.included_mod_dirs, [f.next]);
  assert(other.session.running);
  assert.deepEqual(f.stops, [f.a.id]);
  assert.equal((await f.profiles.read(f.id)).raw, before.raw);
  assert.equal(
    f.worlds.find(await f.worlds.read(), null, f.a.id).profileId,
    f.id,
  );
});
test("invalid paths, stale preview or generation never stop the current game", async (t) => {
  const f = await fixture(t);
  await f.change([f.next]);
  const status = await f.service.status(f.context);
  await assert.rejects(
    f.service.restart({ ...f.context, token: status.token }),
    /确认/,
  );
  await f.change([path.join(f.root, "missing")]);
  await assert.rejects(
    f.service.restart({ ...f.context, confirmed: true, token: status.token }),
    /配置.*变化/,
  );
  const invalid = await f.service.status(f.context);
  await assert.rejects(
    f.service.restart({ ...f.context, confirmed: true, token: invalid.token }),
    /ENOENT|不可用/,
  );
  await assert.rejects(
    f.service.restart({
      ...f.context,
      generation: 2,
      confirmed: true,
      token: invalid.token,
    }),
    /stale/,
  );
  assert(f.worker.session.running);
  assert.deepEqual(f.stops, []);
  assert.equal(f.sessions.restartReservation, null);
});
test("a failed stop is not followed by a new launch; saved menu state can still restart", async (t) => {
  const f = await fixture(t);
  await f.change([f.next]);
  const status = await f.service.status(f.context);
  const original = f.sessions.stop.bind(f.sessions);
  f.sessions.stop = async () => {
    throw Error("stop failed");
  };
  await assert.rejects(
    f.service.restart({ ...f.context, confirmed: true, token: status.token }),
    /stop failed/,
  );
  assert.equal(f.sessions.workers.length, 1);
  assert(f.worker.session.running);
  f.sessions.stop = original;
  f.bridge.state = "game_unavailable";
  await f.service.restart({
    ...f.context,
    confirmed: true,
    token: (await f.service.status(f.context)).token,
  });
  assert.equal(f.sessions.workers.length, 2);
});
test("last 在队列内选择上次启动方式，普通配置和快速测试清单互不覆盖",async t=>{
  const f=await fixture(t);
  await f.sessions.stop(f.worker.session.id);
  const read=async()=>f.worlds.find(await f.worlds.read(),null,f.a.id);
  const start=worldMode=>f.sessions.start(null,f.a.id,null,{debug:true,worldMode});
  const original=(await f.profiles.read(f.id)).raw;
  assert.equal((await read()).lastLaunchMode,"profile");
  await assert.rejects(start("quick"),/还没有快速测试记录/);
  const before=await f.mods.list();
  await f.mods.addDirectories([f.old,f.next],before.revision);
  const catalog=await f.mods.list();
  const ids=[f.next,f.old].map(dir=>catalog.mods.find(m=>m.path===dir).id);
  const gate=Promise.withResolvers();
  const task=f.sessions.enqueueStart(f.a.id,async()=>{
    await gate.promise;
    await f.worlds.recordLaunch(f.a.id,"quick",ids);
  });
  const queued=start("last");
  gate.resolve();
  await task;
  await queued;
  assert.equal(f.sessions.session.launchMode,"quick");
  assert.deepEqual(f.sessions.session.sourceRoots,[f.next,f.old]);
  await f.sessions.stop(f.sessions.session.id);
  const plan=await f.sessions.previewWorld(f.a.id,null,"profile");
  assert.equal(plan.launchMode,"profile");
  assert.equal(plan.lastLaunchMode,"quick");
  assert.equal((await read()).lastLaunchMode,"quick");
  await start("profile");
  assert.deepEqual(f.sessions.session.sourceRoots,[f.old]);
  await f.sessions.stop(f.sessions.session.id);
  assert.equal((await read()).lastLaunchMode,"profile");
  assert.deepEqual((await read()).quickTestModIds,ids);
  await start("last");
  assert.equal(f.sessions.session.quickTest,false);
  await f.sessions.stop(f.sessions.session.id);
  await start("quick");
  assert.deepEqual(f.sessions.session.sourceRoots,[f.next,f.old]);
  await f.sessions.stop(f.sessions.session.id);
  assert.equal((await f.profiles.read(f.id)).raw,original);
  assert.equal((await read()).lastLaunchMode,"quick");
  assert.equal(f.worlds.find(await f.worlds.read(),null,f.b.id).lastLaunchMode,undefined);
  await fs.rmdir(f.next);
  await assert.rejects(start("last"),/模组目录不可用/);
  await assert.rejects(f.sessions.previewWorld(f.a.id,null,"last"),/模组目录不可用/);
  assert.deepEqual((await read()).quickTestModIds,ids);
  assert.equal(f.sessions.hasRunning,false);
});
test("旧索引的快速测试预览不生成新模组库，缺少清单来源时不切换配置",async t=>{
  const f=await fixture(t);
  await f.sessions.stop(f.worker.session.id);
  await f.worlds.commit(data=>{
    const world=f.worlds.find(data,null,f.a.id);
    delete world.lastLaunchMode;
    world.quickTestModIds=[];
  });
  const plan=await f.sessions.previewWorld(f.a.id,null,"last");
  assert.equal(plan.launchMode,"quick");
  assert.equal(plan.lastLaunchMode,null);
  assert.equal(plan.hasQuickTest,true);
  await assert.rejects(fs.stat(f.mods.file),{code:"ENOENT"});
  await f.worlds.recordLaunch(f.a.id,"quick",["11111111-1111-1111-1111-111111111111"]);
  await assert.rejects(f.sessions.previewWorld(f.a.id,null,"last"),/未找到原模组库/);
  await assert.rejects(f.sessions.start(null,f.a.id,null,{worldMode:"quick"}),/未找到原模组库/);
  await assert.rejects(fs.stat(f.mods.file),{code:"ENOENT"});
  assert.equal(f.sessions.hasRunning,false);
});
test("启动准备期间被外部替换的快速测试清单不会被旧快照覆盖",async t=>{
  const f=await fixture(t);
  await f.sessions.stop(f.worker.session.id);
  await f.worlds.recordLaunch(f.a.id,"quick",[]);
  const find=async()=>f.worlds.find(await f.worlds.read(),null,f.a.id);
  const original=await find();
  const other=["11111111-1111-1111-1111-111111111111"];
  const prepare=f.sessions.isolation.prepare;
  t.mock.method(f.sessions.isolation,"prepare",async(...args)=>{
    const isolated=await prepare(...args);
    await f.worlds.recordLaunch(f.a.id,"quick",other);
    return isolated;
  });
  await assert.rejects(f.sessions.start(null,f.a.id,null,{worldMode:"last"}),/清单已变化/);
  assert.equal(f.sessions.hasRunning,false);
  await assert.rejects(f.worlds.recordLaunch(f.a.id,"quick",[],original),/清单已变化/);
  assert.deepEqual((await find()).quickTestModIds,other);
});
test("启动器创建前失败不改方式；启动后记录失败仍返回原会话",async t=>{
  const f=await fixture(t);
  await f.sessions.stop(f.worker.session.id);
  const {revision}=await f.mods.list();
  const quickTest={revision,modIds:[]};
  await assert.rejects(f.sessions.start(null,f.a.id,null,{quickTest,preflight:async()=>{throw Error("blocked");}}),/blocked/);
  const read=async()=>f.worlds.find(await f.worlds.read(),null,f.a.id);
  assert.equal((await read()).lastLaunchMode,"profile");
  assert.equal((await read()).quickTestModIds,undefined);
  t.mock.method(f.worlds,"recordLaunch",async()=>{throw Error("write failed");});
  const started=await f.sessions.start(null,f.a.id,null,{quickTest});
  assert(started.session.running);
  assert.equal(started.session.launchMode,"quick");
  assert.match(started.session.launchHistoryError,/write failed/);
  assert.equal((await read()).lastLaunchMode,"profile");
});
test("quick-test source comparison uses its saved choices instead of the bound profile", async (t) => {
  const f = await fixture(t);
  const inspect = t.mock.method(f.worlds, "validateAssets");
  await f.sessions.stop(f.worker.session.id);
  let catalog = await f.mods.list();
  await f.mods.addDirectories([f.old, f.next], catalog.revision);
  catalog = await f.mods.list();
  const one = catalog.mods.find((m) => m.path === f.old).id,
    two = catalog.mods.find((m) => m.path === f.next).id;
  await f.sessions.start(null, f.a.id, null, {
    quickTest: { modIds: [one], revision: catalog.revision },
  });
  const worker = f.sessions.current;
  worker.session.bridgeRegistrationId = "registered";
  worker.bridge = { stopForLaunch: async () => {}, releaseLaunch: () => {} };
  f.bridge.mcdkPid = worker.session.pid;
  assert.equal((await f.service.status(f.context)).changed, false);
  await f.worlds.recordLaunch(f.a.id, "quick", [two]);
  const status = await f.service.status(f.context);
  assert(status.changed);
  const original = (await f.profiles.read(f.id)).raw;
  await f.service.restart({
    ...f.context,
    confirmed: true,
    token: status.token,
  });
  assert.equal(f.sessions.current.session.quickTest, true);
  assert.equal(inspect.mock.callCount(), 0);
  assert.equal(
    f.sessions.current.sourceSnapshot.config.included_mod_dirs[0].path,
    f.next,
  );
  assert.equal((await f.profiles.read(f.id)).raw, original);
});
test("configuration edits during stop abort startup without falling back to stale sources", async (t) => {
  const f = await fixture(t);
  await f.change([f.next]);
  const status = await f.service.status(f.context);
  const stop = f.sessions.stop.bind(f.sessions);
  f.sessions.stop = async (id) => {
    const state = await stop(id);
    await f.change([f.old]);
    return state;
  };
  await assert.rejects(
    f.service.restart({ ...f.context, confirmed: true, token: status.token }),
    /原游戏已停止.*配置在停止期间/,
  );
  assert.equal(f.sessions.workers.length, 1);
  assert.equal(f.worker.session.running, false);
  assert.equal(f.sessions.restartReservation, null);
});
test("an unrelated failed profile save does not poison later source checks", async (t) => {
  const f = await fixture(t);
  f.profiles.queue = Promise.reject(Error("earlier save failed"));
  f.profiles.queue.catch(() => {});
  assert.equal((await f.service.status(f.context)).changed, false);
  f.profiles.queue = Promise.resolve();
});
test("closing the toolbox during restart cannot launch a new game afterward", async (t) => {
  const f = await fixture(t);
  await f.change([f.next]);
  const status = await f.service.status(f.context);
  const stop = f.sessions.stop.bind(f.sessions);
  f.sessions.stop = async (id) => {
    const state = await stop(id);
    await f.sessions.shutdown();
    return state;
  };
  await assert.rejects(
    f.service.restart({ ...f.context, confirmed: true, token: status.token }),
    /正在关闭/,
  );
  assert.equal(f.sessions.workers.length, 1);
  assert.equal(f.worker.session.running, false);
});
