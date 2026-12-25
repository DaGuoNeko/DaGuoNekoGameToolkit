const { test } = require("node:test"),
  assert = require("node:assert/strict");
const fs = require("node:fs/promises"),
  path = require("node:path"),
  os = require("node:os"),
  crypto = require("node:crypto");
const { EventEmitter } = require("node:events"),
  { PassThrough } = require("node:stream");
const { initialLevel } = require("../electron/host-isolation.cjs");
const { reserveIsolation } = require("../electron/isolation-spawn.cjs");
const { WorkspaceStore, Launcher } = require("../electron/services.cjs");
const { Profiles } = require("../electron/domains/profiles/profiles.cjs");
const { Sessions } = require("../electron/sessions.cjs");
const { WorldLibrary } = require("../electron/domains/worlds/worlds.cjs");
const { GameOptions } = require("../electron/domains/game/game-options.cjs");
const { readWorldInfo } = require("../electron/domains/worlds/world-info.cjs");
const { sharedSources } = require("../shared/source-sharing.cjs");
const { environmentBlock } = require("../electron/isolation-environment.cjs");
test("Windows environment overrides cannot select inherited shared directories through case aliases", () => {
  const block = environmentBlock({
    AppData: "SHARED",
    Path: "old",
    APPDATA: "独立",
    PATH: "new",
    "=c:": "C:\\work",
  }).toString("utf16le");
  assert.deepEqual(block.split("\0"), [
    "=C:=C:\\work",
    "APPDATA=独立",
    "PATH=new",
    "",
    "",
  ]);
  assert.throws(() => environmentBlock({ APPDATA: "a\0b" }), /无效/);
});
async function temp(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "dgn-host-isolation-"));
  t.after(async () => {
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    assert(path.basename(root).startsWith("dgn-host-isolation-"));
    await fs.rm(root, { recursive: true, force: true });
  });
  return root;
}
test("new host worlds reuse the upstream template with independent initial seed, type and Unicode title", () => {
  for (const world_type of [0, 1, 2])
    for (const game_mode of [0, 1, 2]) {
      const config = {
        world_name: "独立世界 ✓",
        world_type,
        game_mode,
        world_seed: -123456,
      };
      const data = initialLevel(config),
        info = readWorldInfo(data);
      assert.equal(info.levelName, config.world_name);
      assert.equal(info.seed, -123456);
      assert.equal(info.worldType, world_type);
      assert.equal(info.gameMode, game_mode);
    }
  assert.notDeepEqual(
    initialLevel({ world_name: "random", world_type: 1, game_mode: 1 }),
    initialLevel({ world_name: "random", world_type: 1, game_mode: 1 }),
  );
});
test("private options inherit initial shared settings and keep subsequent private edits without touching shared files", async (t) => {
  const root = await temp(t),
    shared = path.join(root, "shared.txt"),
    own = path.join(root, "own/options.txt");
  const original = "audio_music:0.5\r\nunknown:KEEP\r\n";
  await fs.writeFile(shared, original);
  const options = new GameOptions(root, shared, {
    isRunning: async () => true,
  });
  await options.save(null, { audio_music: "0.1" });
  await options.prepareIsolated(own);
  assert.equal(await fs.readFile(shared, "utf8"), original);
  assert.match(await fs.readFile(own, "utf8"), /audio_music:0.1/);
  await options.save((await options.template()).revision, {});
  await fs.writeFile(own, "audio_music:0.3\nunknown:PRIVATE\n");
  await options.prepareIsolated(own);
  assert.match(await fs.readFile(own, "utf8"), /PRIVATE/);
  assert.equal(await fs.readFile(shared, "utf8"), original);
});
test("isolated Sessions allow different worlds, reject duplicate saves and stop only the selected host", async (t) => {
  const root = await temp(t),
    store = new WorkspaceStore(path.join(root, "data"));
  await store.load();
  const profiles = new Profiles(store);
  await profiles.initialize();
  const p = await profiles.read(store.value.projects[0].id),
    game = path.join(root, "Game.exe"),
    runtime = path.join(root, "Mcdk.exe");
  await fs.writeFile(game, "fixture");
  await fs.writeFile(runtime, "fixture");
  await profiles.save(p.project.id, p.revision, { game_executable_path: game });
  const worlds = new WorldLibrary(store, path.join(root, "worlds"));
  const external = path.join(root, "external");
  const sourceWorlds = new WorldLibrary(store, path.join(external, "world-library"));
  const a = await sourceWorlds.create(p.project.id, { name: "A" }),
    b = await worlds.create(p.project.id, { name: "B" });
  const children = [],
    launches = [],
    stops = [];
  const isolation = {
    prepare: async (id, config, launcher, run, allow, library) => ({
      roaming: path.join(root, id),
      actualWorld: library.location(id),
      mode: "isolated",
      options: async () => ({ changed: [] }),
      spawn: async (_, __, options) => {
        const c = new EventEmitter();
        Object.assign(c, {
          pid: 100 + children.length,
          stdout: new PassThrough(),
          stderr: new PassThrough(),
          exitCode: null,
          start() {
            process.nextTick(() => c.emit("spawn"));
          },
        });
        children.push(c);
        launches.push(options);
        return c;
      },
      stop: async () => {
        stops.push(id);
        const c = children[[a.id, b.id].indexOf(id)];
        if (c) {
          c.exitCode = 0;
          process.nextTick(() => c.emit("close", 0));
        }
      },
    }),
  };
  const manager = new Sessions(store, runtime, {
    profiles,
    worlds,
    isolation,
    detectPids: async () => [777],
  });
  t.after(() => manager.shutdown());
  await store.updateSettings({
    GameWindowSize: { enabled: true, width: 1600, height: 900 },
  });
  const first = manager.start(p.project.id, a.id, null, { externalDataRoot: external }, sourceWorlds);
  const second = manager.start(p.project.id, b.id);
  assert.deepEqual(manager.state().pendingStarts.map(s => s.phase), ["queued", "queued"]);
  const aid = (await first).selectedSession;
  await second;
  assert.deepEqual(manager.state().pendingStarts, []);
  for (const options of launches) {
    const snapshot = JSON.parse(
      await fs.readFile(path.join(options.cwd, ".mcdev.json"), "utf8"),
    );
    assert.deepEqual(snapshot.window_style.fixed_size, [1600, 900]);
  }
  const bid = manager.session.id;
  assert.equal(manager.worlds, worlds);
  assert.equal(manager.workers[0].session.actualWorldPath, sourceWorlds.location(a.id));
  assert.equal(manager.workers[1].session.actualWorldPath, worlds.location(b.id));
  assert.equal(manager.historyWriter(aid).directory, path.join(external,"logs"));
  assert.equal(manager.historyWriter(bid).directory, manager.archive.directory);
  assert.equal(manager.state().sessions.filter((s) => s.running).length, 2);
  assert(manager.state().sessions.every((s) => s.storageMode === "isolated"));
  assert.notEqual(launches[0].env.APPDATA, launches[1].env.APPDATA);
  assert(!launches[1].env.MCDEV_IS_SUBPROCESS_MODE);
  await assert.rejects(manager.start(p.project.id, a.id), /重复启动/);
  await manager.stop(aid);
  assert.deepEqual(stops, [a.id]);
  assert(manager.state().sessions.find((s) => s.id === bid).running);
});
test("shared-source warnings identify real overlapping directories but not sibling name prefixes", () => {
  const rows = [
    { id: "a", running: true, sourceRoots: ["C:/mods/a"] },
    {
      id: "b",
      worldId: "b",
      running: true,
      sourceRoots: ["c:\\mods\\a\\nested"],
    },
    { id: "c", running: true, sourceRoots: ["C:/mods/ab"] },
  ];
  const shared = sharedSources(rows[0].sourceRoots, rows, "a");
  assert.equal(shared.length, 1);
  assert.equal(shared[0].sessionId, "b");
});
test(
  "real native reservation refuses a second owner and releases after the helper exits",
  { skip: process.platform !== "win32" },
  async (t) => {
    const name = "Local\\DgnHost-test-" + crypto.randomUUID(),
      runtime = path.resolve("runtime");
    const first = await reserveIsolation(runtime, name, null);
    t.after(() => first.stop());
    await assert.rejects(reserveIsolation(runtime, name, null), /已有主机/);
    await first.stop();
    const second = await reserveIsolation(runtime, name, null);
    await second.stop();
  },
);
test("offline copying holds the LevelDB file against other writers and releases it", { skip: process.platform !== "win32" }, async t => {
  const root = await temp(t), runtime = path.resolve("runtime");
  const lock = path.join(root, "LOCK"), name = "Local\\DgnOffline-test-" + crypto.randomUUID();
  const reserve = () => reserveIsolation(runtime, name, lock, { holdWorldLock: true });
  for (const exists of [true, false]) {
    if (exists) await fs.writeFile(lock, "");
    const lease = await reserve();
    try {
      assert.equal(lease.worldLockHeld, true);
      await assert.rejects(fs.open(lock, "r+"), { code: "EBUSY" });
      await assert.rejects(reserve(), /已有主机/);
    } finally {
      await lease.stop();
    }
    assert.equal(lease.worldLockHeld, false);
    if (exists) await fs.unlink(lock);
    else await assert.rejects(fs.stat(lock), { code: "ENOENT" });
  }
  const missingDb = path.join(root, "missing-db");
  const lease = await reserveIsolation(runtime, name, path.join(missingDb, "LOCK"), {holdWorldLock:true});
  try {
    assert.equal(lease.active, true);
    assert.equal(lease.worldLockHeld, false);
    await assert.rejects(fs.stat(missingDb), {code:"ENOENT"});
  } finally { await lease.stop(); }
});
test("内置 MCDK 后台启动经过自有 Job 和目录重定向，不启用 Lane", {skip:process.platform !== "win32",timeout:30000}, async t => {
  const root=await temp(t), runtime=path.resolve("runtime"), exe=path.join(runtime,"mcdk.exe");
  const probe=path.resolve("native/host-isolation/build/isolation-probe.exe");
  try { await fs.access(probe); } catch { t.skip("Build native isolation probe first"); return; }
  const {MCDK_HASH}=require("../electron/mcdk-runtime.cjs");
  assert.equal(crypto.createHash("sha256").update(await fs.readFile(exe)).digest("hex"),MCDK_HASH);
  const game=path.join(root,"Game.exe"), roaming=path.join(root,"Roaming"), local=path.join(root,"Local"), low=path.join(root,"Low");
  for (const dir of [roaming,local,low]) await fs.mkdir(dir);
  await fs.copyFile(probe,game);
  await fs.writeFile(path.join(root,".mcdev.json"),JSON.stringify({
    game_executable_path:game,auto_join_game:false,include_debug_mod:false,
    included_mod_dirs:[],pack_link_mode:"global",world_source_path:null,
  }));
  const lease=await reserveIsolation(runtime,"Local\\DgnHost-test-"+crypto.randomUUID(),null);
  t.after(()=>lease.stop());
  const child=await lease.spawn(exe,{cwd:root,background:true,env:{
    SystemRoot:process.env.SystemRoot,PATH:path.join(process.env.SystemRoot,"System32"),
    TEMP:local,TMP:local,USERPROFILE:root,APPDATA:roaming,LOCALAPPDATA:local,
    MCDEV_IS_PLUGIN_ENV:"1",MCDEV_OUTPUT_MODE:"1",MCDEV_IS_SUBPROCESS_MODE:"1",
    DGN_ISO_ROAMING:roaming,DGN_ISO_LOCAL:local,DGN_ISO_LOW:low,
    DGN_ISO_GAME:game,DGN_ISO_MCDK:exe,DGN_ISO_DLL:path.join(runtime,"native/dgn-host-isolation.dll"),
  }});
  const ended=new Promise(resolve=>child.once("close",resolve));
  child.start();
  assert.equal(await ended,0);
  const record=JSON.parse(await fs.readFile(path.join(root,".mcdev/sessions/default.json"),"utf8"));
  assert.equal(record.mcdkPid,child.pid);
  assert.equal(record.exitCode,0);
  assert.equal(record.launch.background,true);
  assert.equal(record.launch.hotReload,true);
  assert(!record.lane && !record.laneRoot);
});
test("native world mapping preserves original packs and redirects runtime files in launcher and game", { skip: process.platform !== "win32" }, async (t) => {
  const root = await temp(t), probe = path.resolve("native/host-isolation/build/isolation-probe.exe");
  try { await fs.access(probe); } catch { t.skip("Build native isolation probe first"); return; }
  const exe = path.join(root, "Launcher.exe"), game = path.join(root, "Game.exe"),
    source = path.join(root, "原地图"), mount = path.join(root, "mount"),
    view = path.join(root, "world-files"), packs = path.join(root, "world-packs"),
    manifests = path.join(root, "pack-manifests"), id = "0123456789abcdef0123456789abcdef",
    roaming = path.join(root, "roaming"), local = path.join(root, "local"), low = path.join(root, "low");
  for (const dir of [source, source + "-neighbor", view, packs, manifests, roaming, local, low,
    path.join(source, "db"), path.join(source, "behavior_packs"), path.join(view, "behavior_packs"),
    path.join(packs, "behavior_packs")]) await fs.mkdir(dir, {recursive:true});
  await fs.symlink(source, mount, "junction");
  await fs.symlink(path.join(source,"behavior_packs"), path.join(packs,"behavior_packs",id), "junction");
  await fs.writeFile(path.join(manifests, id + ".json"), "test");
  for (const name of ["world_behavior_packs.json", "world_resource_packs.json", "dev_config.cppconfig", "behavior_packs/sentinel.txt"])
    await fs.writeFile(path.join(source,name), "original");
  await fs.copyFile(probe, exe); await fs.copyFile(probe, game);
  const lease = await reserveIsolation(path.resolve("runtime"), "Local\\DgnHost-test-" + crypto.randomUUID(), null);
  t.after(()=>lease.stop());
  const child = await lease.spawn(exe, {cwd:root,env:{...process.env,
    DGN_PROBE_WORLD:mount,DGN_WORLD_SOURCE:source,DGN_WORLD_MOUNT:mount,DGN_WORLD_VIEW:view,
    DGN_PACK_VIEW:packs,DGN_PACK_MANIFESTS:manifests,DGN_ISO_ROAMING:roaming,DGN_ISO_LOCAL:local,DGN_ISO_LOW:low,
    DGN_ISO_MCDK:exe,DGN_ISO_GAME:game,DGN_ISO_DLL:path.resolve("runtime/native/dgn-host-isolation.dll")}});
  const ended = new Promise(resolve=>child.once("close",resolve));child.start();
  assert.equal(await ended, 0, "native mapping probe failed");
  for (const name of ["world_behavior_packs.json", "world_resource_packs.json", "dev_config.cppconfig", "behavior_packs/sentinel.txt"])
    assert.equal(await fs.readFile(path.join(source,name),"utf8"), "original");
  for (const name of ["world_behavior_packs.json", "world_resource_packs.json", "dev_config.cppconfig"])
    assert.equal(await fs.readFile(path.join(view,name),"utf8"), "probe");
  for (const name of ["level.dat", "db/progress"])
    assert.equal(await fs.readFile(path.join(source,name),"utf8"), "probe");
  assert.equal(await fs.readFile(path.join(source+"-neighbor","dev_config.cppconfig"),"utf8"),"probe");
  await assert.rejects(fs.access(path.join(source,"behavior_packs/manifest.json")),{code:"ENOENT"});
});
test(
  "native suspended launcher isolates child known folders and owns its process group",
  { skip: process.platform !== "win32" },
  async (t) => {
    const root = await temp(t),
      runtime = path.resolve("runtime"),
      exe = path.join(root, "Launcher.exe"),
      game = path.join(root, "Game.exe");
    const probe = path.resolve(
      "native/host-isolation/build/isolation-probe.exe",
    );
    try {
      await fs.access(probe);
    } catch {
      t.skip("Build the native probe with scripts/build-host-isolation.ps1");
      return;
    }
    await fs.copyFile(probe, exe);
    await fs.copyFile(probe, game);
    const roaming = path.join(root, "独立目录"),
      local = path.join(root, "local"),
      low = path.join(root, "low");
    for (const dir of [roaming, local, low]) await fs.mkdir(dir);
    const lease = await reserveIsolation(
      runtime,
      "Local\\DgnHost-test-" + crypto.randomUUID(),
      null,
    );
    t.after(() => lease.stop());
    const child = await lease.spawn(exe, {
      cwd: root,
      env: {
        ...process.env,
        DGN_PROBE_HOLD: "1",
        DGN_PROBE_LOCK: path.join(root, "LOCK"),
        DGN_ISO_MCDK: exe,
        DGN_ISO_GAME: game,
        DGN_ISO_DLL: path.join(runtime, "native/dgn-host-isolation.dll"),
        DGN_ISO_ROAMING: roaming,
        DGN_ISO_LOCAL: local,
        DGN_ISO_LOW: low,
      },
    });
    let output = "";
    child.stdout.on("data", (b) => (output += b.toString()));
    const ended = new Promise((resolve) => child.once("close", resolve));
    child.start();
    const deadline = Date.now() + 8000;
    while (output.trim().split(/\r?\n/).length < 3 && Date.now() < deadline)
      await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(output.trim().split(/\r?\n/).slice(0, 2), [
      roaming,
      local,
    ]);
    assert.equal(child.exitCode, null);
    assert.equal(child.signalCode, null);
    await assert.rejects(
      reserveIsolation(
        runtime,
        "Local\\DgnHost-other-" + crypto.randomUUID(),
        path.join(root, "LOCK"),
      ),
      /其他游戏占用/,
    );
    const session = { child, running: true };
    child.once("close", () => {
      session.running = false;
    });
    const receiver = {
      session,
      history: { finish: async () => {} },
      kill: () => lease.stop(),
      state: () => ({ running: session.running }),
      log() {},
    };
    let timeout;
    try {
      await Promise.race([
        Launcher.prototype.stopOwned.call(receiver),
        new Promise((_, reject) => {
          timeout = setTimeout(() => reject(Error("owned stop blocked")), 5000);
        }),
      ]);
    } finally {
      clearTimeout(timeout);
    }
    assert.equal(await ended, 1);
    assert.equal(session.running, false);
    const after = await reserveIsolation(
      runtime,
      "Local\\DgnHost-after-" + crypto.randomUUID(),
      path.join(root, "LOCK"),
    );
    await after.stop();
    // A separate helper's abrupt exit must close its Job, not leave a suspended
    // launcher/game behind or require a broad process-name kill.
    const crash = await reserveIsolation(
      runtime,
      "Local\\DgnHost-crash-" + crypto.randomUUID(),
      null,
    );
    t.after(() => crash.stop());
    const second = await crash.spawn(exe, {
      cwd: root,
      env: {
        ...process.env,
        DGN_PROBE_HOLD: "1",
        DGN_ISO_MCDK: exe,
        DGN_ISO_GAME: game,
        DGN_ISO_DLL: path.join(runtime, "native/dgn-host-isolation.dll"),
        DGN_ISO_ROAMING: roaming,
        DGN_ISO_LOCAL: local,
        DGN_ISO_LOW: low,
      },
    });
    let secondOutput = "";
    second.stdout.on("data", (b) => (secondOutput += b.toString()));
    const stopped = new Promise((resolve) => second.once("close", resolve));
    second.start();
    const limit = Date.now() + 8000;
    while (secondOutput.trim().split(/\r?\n/).length < 3 && Date.now() < limit)
      await new Promise((r) => setTimeout(r, 20));
    const gamePid = Number(secondOutput.trim().split(/\r?\n/)[2]);
    assert(Number.isInteger(gamePid) && gamePid > 0);
    crash.abort();
    await stopped;
    for (const pid of [second.pid, gamePid])
      assert.throws(() => process.kill(pid, 0), /ESRCH/);
  },
);
