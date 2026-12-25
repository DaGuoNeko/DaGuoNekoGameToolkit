const { test } = require("node:test"),
  assert = require("node:assert/strict"),
  fs = require("node:fs/promises"),
  os = require("node:os"),
  path = require("node:path"),
  { EventEmitter } = require("node:events"),
  { PassThrough } = require("node:stream");
const { artifactRoot } = require("./fixtures/artifacts.cjs");
const { runHostProbe } = require("../electron/host-isolation-probe.cjs");
const { HostIsolation, initialLevel } = require("../electron/host-isolation.cjs");
const { HostBridgeServer } = require("../electron/debug/vendor/server.cjs");
const { inspectEngine } = require("../electron/domains/client/engine-profiles.cjs");
const observation = require("../electron/domains/automation/automation-observation.cjs");

// 走真实私有配置、存档、Sessions 和 Launcher 流程，只替换原生启动与游戏回读。
async function fixture(t, change = {}) {
  const root = await fs.mkdtemp(path.join(artifactRoot, "probe-")),
    runtime = path.join(root, "runtime"),
    game = path.join(root, "MinecraftPE_Netease/3.11.0.123456/Minecraft.Windows.exe"),
    home = path.join(root, "home"),
    dataRoot = path.join(root, "data"),
    controller = new AbortController(),
    events = [], hosts = [], progress = [];
  for (const dir of [home, dataRoot, runtime, path.dirname(game)])
    await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(game, "test engine");
  await fs.writeFile(path.join(runtime, "mcdk.exe"), "test launcher");
  await fs.writeFile(path.join(dataRoot, "settings.json"), "untouched");
  const engine = await inspectEngine(game);
  t.mock.method(os, "homedir", () => home);
  t.mock.method(HostIsolation.prototype, "assess", async () => ({ gameHash: engine.digest }));
  t.mock.method(HostIsolation.prototype, "validateLauncher", async file => {
    assert.equal(file, path.join(runtime, "mcdk.exe"));
  });
  t.mock.method(HostIsolation.prototype, "prepare", async function(id, config, exe, run) {
    const index = hosts.length, label = ["A", "B"][index];
    const key = String(index).padStart(16, "0"),
      roaming = path.join(this.base, "DgnGT-R-" + key),
      local = path.join(this.base, "DgnGT-L-" + key),
      actualWorld = this.worlds.location(id),
      optionsFile = path.join(roaming, "MinecraftPE_Netease/minecraftpe/options.txt");
    const pack = path.join(config.included_mod_dirs[0], "behavior"),
      manifest = JSON.parse(await fs.readFile(path.join(pack, "manifest.json"), "utf8")),
      moduleName = (await fs.readdir(pack)).find(file => file.endsWith("Scripts")),
      code = await fs.readFile(path.join(pack, moduleName, "modMain.py"), "utf8"),
      marker = /MARKER = '([a-f0-9]+)'/.exec(code)[1];
    assert.equal(config.game_executable_path, engine.file);
    assert.equal(config.included_mod_dirs.length, 1);
    assert.equal(config.user_name, "DgnProbe" + label);
    await fs.mkdir(actualWorld);
    await fs.writeFile(path.join(actualWorld, "level.dat"), initialLevel(config));
    await fs.mkdir(roaming);
    await fs.mkdir(local);
    const mount = path.join(roaming, "world");
    await fs.symlink(actualWorld, mount, "junction");
    // 额外模拟指向外部的链接，删除临时目录时不得越界删除目标。
    await fs.symlink(dataRoot, path.join(local, "unexpected"), "junction");
    const bridge = {
      id: "connection-" + label, registrationId: "registration-" + label,
      connected: true, mcdkPid: 100 + index, minecraftPid: 200 + index,
      state: "game_ready", gameIpcConnected: true, debugCapabilityEnabled: true,
      projectRoot: run, connectionGeneration: 1, stateSequence: 1,
    };
    const host = {
      label, manifest, moduleName, marker, config, optionsFile, bridge,
      cache: path.join(local, "Temp/minecraftpe/ContentCache"),
      value: {
        pid: bridge.minecraftPid, world: config.world_name, path: mount,
        player: config.user_name, playerId: "123", position: [0, 2, 3], topUI: "hud_screen",
        roaming, local, marker,
        paths: [path.join(roaming, "com.netease"), path.join(local, "download_cache")],
      },
    };
    hosts.push(host);
    change.prepare?.(host, hosts);
    let child;
    return {
      mode: "isolated", roaming, actualWorld,
      options: overrides => this.gameOptions.prepareIsolated(optionsFile, overrides),
      async spawn() {
        events.push("spawn " + label);
        if (!change.noOptionsWrite)
          await fs.appendFile(optionsFile, "gfx_gamma:0.5\ngfx_field_of_view:70\n");
        await fs.mkdir(host.cache, { recursive: true });
        child = Object.assign(new EventEmitter(), {
          stdout: new PassThrough(), stderr: new PassThrough(),
          pid: 100 + index, exitCode: null,
          start() { process.nextTick(() => child.emit("spawn")); },
        });
        return child;
      },
      async stop() {
        events.push("stop " + label);
        if (child) {
          child.exitCode = 0;
          child.emit("close", 0);
        }
        change.stop?.(host, hosts);
      },
    };
  });
  const server = HostBridgeServer.prototype;
  t.mock.method(server, "start", async () => 0);
  t.mock.method(server, "registerLaunch", run => {
    const host = hosts.find(item => item.bridge.projectRoot === run);
    return { registrationId: host.bridge.registrationId, environment: {} };
  });
  t.mock.method(server, "getSnapshot", () => ({ sessions: hosts.map(h => ({ ...h.bridge })) }));
  t.mock.method(server, "request", async (id, method, { code, isClient }) => {
    const host = hosts.find(item => item.bridge.id === id);
    assert.equal(method, "game/code/execute");
    assert.ok(code.includes(host.moduleName));
    events.push((isClient ? "client " : "server ") + host.label);
    if (isClient) {
      await change.read?.(host, hosts, controller);
      return host.value;
    }
    return { marker: host.marker, players: [host.config.user_name] };
  });
  t.mock.method(observation, "inspectWindow", async (runtime, worker, b) => ({
    pid: b.minecraftPid, processCreatedAt: "123456", window: {},
    assertions: change.assertions || [],
  }));
  return {
    events, hosts, progress, controller,
    run: () => runHostProbe({
      runtime, dataRoot, engine, signal: controller.signal,
      progress: message => progress.push(message),
    }),
    async checkCleanup() {
      assert.deepEqual(await fs.readdir(home), []);
      assert.deepEqual(await fs.readdir(dataRoot), ["settings.json"]);
      assert.equal(await fs.readFile(path.join(dataRoot, "settings.json"), "utf8"), "untouched");
    },
  };
}

test("双主机验收使用独立同 UUID 包，关闭 B 后再次向 A 的双端读回", async t => {
  const f = await fixture(t);
  assert.deepEqual(await f.run(), { passed: true });
  const [a, b] = f.hosts;
  assert.deepEqual(a.manifest, b.manifest);
  assert.equal(a.moduleName, b.moduleName);
  assert.notEqual(a.marker, b.marker);
  assert.notEqual(a.config.included_mod_dirs[0], b.config.included_mod_dirs[0]);
  assert.deepEqual(f.events, [
    "spawn A", "client A", "server A", "spawn B", "client B", "server B",
    "client A", "server A", "stop B", "client A", "server A", "stop A",
  ]);
  await f.checkCleanup();
});

test("探针专用 HostIsolation 在申请进程前拒绝共享兼容模式", async () => {
  const isolation = new HostIsolation(artifactRoot, {}, null, { probeEngine: {} });
  await assert.rejects(isolation.prepare("probe", { world_source_path: "legacy" },
    path.join(artifactRoot, "mcdk.exe")), /临时验收必须使用专属存档及独立环境/);
});

test("sys.path 中没有 download_cache 时仍能核对游戏实际创建的独立 ContentCache", async t => {
  const f = await fixture(t, {
    prepare(host) { host.value.paths.pop(); },
  });
  assert.deepEqual(await f.run(), { passed: true });
  await f.checkCleanup();
});

test("ContentCache 使用不同路径但目录身份相同时不通过", async t => {
  const lstat = fs.lstat;
  let first;
  t.mock.method(fs, "lstat", async (file, options) => {
    const s = await lstat(file, options);
    if (path.basename(file) !== "ContentCache") return s;
    first ??= s;
    return first;
  });
  const f = await fixture(t);
  await assert.rejects(f.run(), /共用了同一个 ContentCache/);
  await f.checkCleanup();
});

for (const [name, change, expected] of [
  ["私有设置只有启动模板，游戏未写入", {noOptionsWrite:true}, /游戏设置/],
  ["同 UUID 串包", {
    read(host, [a]) { if (host.label === "B") host.value.marker = a.marker; },
  }, /同 UUID/],
  ["下载缓存混用", {
    prepare(host, [a]) {
      if (host.label === "B") host.value.paths[1] = a.value.paths[1];
    },
  }, /下载缓存/],
  ["ContentCache 未生成", {
    async read(host) {
      if (host.label === "B") await fs.rmdir(host.cache);
    },
  }, /ContentCache/],
  ["ContentCache 被重定向", {
    async read(host, [a]) {
      if (host.label === "B") {
        await fs.rmdir(host.cache);
        await fs.symlink(a.cache, host.cache, "junction");
      }
    },
  }, /重定向/],
  ["设置被覆盖", {
    async read(host, hosts) {
      if (hosts.length === 2 && host.label === "A")
        await fs.writeFile(host.optionsFile, "gfx_max_framerate:40");
    },
  }, /游戏设置/],
  ["实际地图不符", {
    read(host, [a]) { if (host.label === "B") host.value.path = a.value.path; },
  }, /存档与本轮目标不符/],
  ["关闭 B 后 A 换代", {
    stop(host, [a]) { if (host.label === "B") a.bridge.connectionGeneration++; },
  }, /进程、连接或世界已变化/],
  ["调试连接冒用其他 PID", {
    prepare(host) { host.bridge.mcdkPid++; },
  }, /启动器身份不符/],
  ["游戏玩家不符", {
    read(host) { host.value.player = "NotTheHost"; },
  }, /玩家或存档/],
  ["游戏进程换代", {
    read(host) { host.bridge.minecraftPid++; },
  }, /进程、连接或世界已变化/],
  ["游戏断言", { assertions: [{}] }, /断言弹窗/],
  ["中途取消", {
    read(host, hosts, controller) { if (host.label === "B") controller.abort(); },
  }, /已取消/],
]) {
  test("未通过验收并清理专属进程和目录 · " + name, async t => {
    const f = await fixture(t, change);
    await assert.rejects(f.run(), expected);
    for (const host of f.hosts)
      assert.equal(f.events.filter(e => e === "stop " + host.label).length, 1);
    await f.checkCleanup();
  });
}

test("已取消的验收不创建目录或启动进程", async t => {
  const f = await fixture(t);
  f.controller.abort();
  await assert.rejects(f.run(), /已取消/);
  assert.deepEqual(f.events, []);
  await f.checkCleanup();
});

test("调试连接已就绪但尚无玩家时超时，不能以游戏已连接代替进世界", async t => {
  const f = await fixture(t, {
    read(host) {
      host.value.playerId = "-1";
      const after = Date.now() + 181000;
      t.mock.method(Date, "now", () => after);
    },
  });
  await assert.rejects(f.run(), /等待游戏、世界与玩家就绪超时/);
  assert.deepEqual(f.events, ["spawn A", "client A", "stop A"]);
  await f.checkCleanup();
});
