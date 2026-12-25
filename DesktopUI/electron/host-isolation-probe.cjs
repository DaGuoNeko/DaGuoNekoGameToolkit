const fs = require("node:fs/promises"),
  path = require("node:path"),
  os = require("node:os"),
  crypto = require("node:crypto");
const { setTimeout: wait } = require("node:timers/promises");
const { WorkspaceStore } = require("./services.cjs");
const { Profiles } = require("./domains/profiles/profiles.cjs");
const { WorldLibrary } = require("./domains/worlds/worlds.cjs");
const { GameOptions, valuesOf } = require("./domains/game/game-options.cjs");
const observation = require("./domains/automation/automation-observation.cjs");
const { HostBridgeServer } = require("./debug/vendor/server.cjs");
const { Sessions } = require("./sessions.cjs");
const { HostIsolation } = require("./host-isolation.cjs");
const { reserveIsolation } = require("./isolation-spawn.cjs");

const same = (a, b) => typeof a === "string" && path.isAbsolute(a) &&
  path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
const inside = (file, root) => path.isAbsolute(file) &&
  path.resolve(file).toLowerCase().startsWith(path.resolve(root).toLowerCase() + path.sep);

async function directoryId(dir) {
  const s = await fs.lstat(dir, { bigint: true });
  if (!s.isDirectory() || s.isSymbolicLink() || !s.ino || !same(await fs.realpath(dir), dir))
    throw Error("临时验收目录已被重定向，已停止操作");
  return s.dev + ":" + s.ino;
}
async function temporaryRoot(parent, prefix) {
  await directoryId(parent);
  const dir = await fs.mkdtemp(path.join(parent, prefix));
  const id = await directoryId(dir);
  return { dir, async remove() {
    const check = async () => {
      if (!same(path.dirname(dir), parent) || !path.basename(dir).startsWith(prefix) ||
          await directoryId(dir) !== id)
        throw Error("临时验收目录身份变化，已保留现场");
    };
    // 游戏挂载了存档和模组的 junction。先只解除链接，绝不沿链接遍历。
    async function detach(folder) {
      await directoryId(folder);
      for (const entry of await fs.readdir(folder, { withFileTypes: true })) {
        const child = path.join(folder, entry.name);
        if (entry.isSymbolicLink()) await fs.unlink(child);
        else if (entry.isDirectory()) await detach(child);
      }
    }
    await check();
    await detach(dir);
    await check();
    await fs.rm(dir, { recursive: true, maxRetries: 4, retryDelay: 150 });
  } };
}

// 只给这两次启动注册私有连接。没有性能采集、重载或全局调试资源需要回收。
function privateBridge() {
  const server = new HostBridgeServer({
    name: "DaGuoNeko Host Probe", version: "1.0.0", instanceId: crypto.randomUUID(),
  });
  return {
    async prepareLaunch(id, run) {
      await server.start(0);
      return server.registerLaunch(run);
    },
    releaseLaunch: id => server.releaseRegistration(id),
    stopForLaunch: () => {},
    snapshot: () => server.getSnapshot(),
    code: (b, code, isClient) =>
      server.request(b.id, "game/code/execute", { code, isClient }, 15000),
    dispose: () => server.dispose(),
  };
}

async function createHost(ctx, label) {
  const { data, profiles, worlds, packId, moduleId, moduleName } = ctx;
  const source = path.join(data, label),
    pack = path.join(source, "behavior"),
    scripts = path.join(pack, moduleName),
    player = "DgnProbe" + label,
    marker = crypto.randomBytes(8).toString("hex"),
    fps = label === "A" ? "30" : "40";
  await fs.mkdir(scripts, { recursive: true });
  // 包 UUID、模块名、版本完全相同，只有两个独立源码目录中的随机标记不同。
  await fs.writeFile(path.join(pack, "manifest.json"), JSON.stringify({
    format_version: 1,
    header: { name: "DGN host probe", uuid: packId, version: [1, 0, 0] },
    modules: [{ type: "data", uuid: moduleId, version: [1, 0, 0] }],
  }));
  await fs.writeFile(path.join(scripts, "__init__.py"), "");
  await fs.writeFile(path.join(scripts, "modMain.py"), `from mod.common.mod import Mod
MARKER = '${marker}'
@Mod.Binding(name='${moduleName}', version='1.0.0')
class Probe(object):
    @Mod.InitServer()
    def initServer(self):
        pass
    @Mod.InitClient()
    def initClient(self):
        pass
`);
  const profile = await profiles.create("Probe " + label),
    profileId = profile.project.id;
  await profiles.save(profileId, profile.revision, {
    user_name: player, included_mod_dirs: [source], auto_hot_reload_mods: false,
  });
  const world = await worlds.create(profileId, {
    name: "DgnProbe" + label + "-" + marker.slice(0, 8),
    seed: label === "A" ? 101 : 202, worldType: 2,
  });
  return { label, source, player, marker, fps, profileId, world };
}

async function startHost(ctx, host) {
  const { sessions, options, engine, signal, worlds, base } = ctx;
  const template = await options.template();
  await options.save(template.revision, {
    gfx_max_framerate: host.fps, gfx_viewdistance: "128", audio_main: "0",
  });
  const state = await sessions.start(host.profileId, host.world.id, null, {
    expectedGameDigest: engine.digest, preflight: () => signal.throwIfAborted(),
  });
  const worker = sessions.worker(state.selectedSession), s = worker.session;
  if (s.storageMode !== "isolated" || s.secondary || !s.bridgeRegistrationId ||
      s.engineDigest !== engine.digest || s.engineVersion !== engine.version ||
      !same(worker.sourceSnapshot.config.game_executable_path, engine.file) ||
      !same(s.actualWorldPath, worlds.location(host.world.id)) ||
      !same(path.dirname(s.isolationRoot), base) ||
      !/^DgnGT-R-[a-f0-9]{16}$/.test(path.basename(s.isolationRoot)) ||
      s.sourceRoots.length !== 1 || !same(s.sourceRoots[0], host.source))
    throw Error("主机未使用指定构建、独立运行目录或专属测试存档");
  host.worker = worker;
  host.roaming = s.isolationRoot;
  host.local = path.join(base, path.basename(host.roaming).replace("DgnGT-R-", "DgnGT-L-"));
}

function connection(ctx, host) {
  ctx.signal.throwIfAborted();
  const s = host.worker.session;
  if (!s.running || host.worker.stopping) throw Error("测试主机已提前退出");
  const b = ctx.bridge.snapshot().sessions.find(item =>
    item.connected && item.registrationId === s.bridgeRegistrationId);
  if (b && (b.mcdkPid !== s.pid || !same(b.projectRoot, s.runDirectory)))
    throw Error("调试连接与测试启动器身份不符");
  if (!b || b.state !== "game_ready" || !b.gameIpcConnected || !b.debugCapabilityEnabled)
    return null;
  return b;
}
function guard(ctx, host) {
  const b = connection(ctx, host), before = host.connection;
  if (!b || b.id !== before.id || b.minecraftPid !== before.minecraftPid ||
      b.connectionGeneration !== before.connectionGeneration ||
      b.stateSequence !== before.stateSequence)
    throw Error("测试主机的进程、连接或世界已变化");
}
async function readHost(ctx, host) {
  const { worker, roaming, local, player, marker, world, fps } = host;
  const b = connection(ctx, host);
  if (!b && !host.connection) return false;
  host.connection ??= b;
  guard(ctx, host);
  // 使用与自动化就绪检查相同的原生进程、父 PID、EXE、窗口和断言检查。
  const snapshot = await observation.inspectWindow(ctx.runtime, worker, b);
  guard(ctx, host);
  if (snapshot.pid !== b.minecraftPid || !snapshot.processCreatedAt ||
      (host.created && host.created !== snapshot.processCreatedAt))
    throw Error("游戏进程身份不一致");
  host.created = snapshot.processCreatedAt;
  if (snapshot.assertions.length) throw Error("游戏出现断言弹窗，验收已停止");
  if (!snapshot.window) return false;
  const value = await ctx.bridge.code(b, observation.readinessCode + `
import sys, os
m = sys.modules.get('${ctx.moduleName}.modMain')
_result.update({'pid':os.getpid(), 'player':f.CreateName(p).GetName() if valid else None,
    'path':clientlevel.get_level_path(), 'marker':m.MARKER if m else None,
    'roaming':os.environ.get('APPDATA'), 'local':os.environ.get('LOCALAPPDATA'),
    'paths':[x for x in sys.path if 'com.netease' in x.lower() or 'download_cache' in x.lower()]})
`, true);
  guard(ctx, host);
  if (!value.world || typeof value.playerId !== "string" || ["", "0", "-1"].includes(value.playerId) ||
      !value.player || !Array.isArray(value.position) ||
      value.position.length !== 3 || !value.position.every(Number.isFinite) ||
      !observation.gameplayUIs.includes(value.topUI))
    return false;
  if (value.pid !== b.minecraftPid || value.player !== player || value.world !== world.name ||
      !path.isAbsolute(value.path) || !same(await fs.realpath(value.path), worker.session.actualWorldPath))
    throw Error("实际进入的游戏进程、玩家或存档与本轮目标不符");
  if (!same(value.roaming, roaming) || !same(value.local, local) ||
      !value.paths.some(p => inside(p, roaming)) ||
      value.paths.some(p => !inside(p, p.toLowerCase().includes("download_cache") ? local : roaming)))
    throw Error("游戏的模组路径或下载缓存未独立");
  if (value.marker !== marker) throw Error("客户端未加载本存档的同 UUID 测试包");
  const file = path.join(roaming, "MinecraftPE_Netease/minecraftpe/options.txt");
  if (!same(await fs.realpath(file), file)) throw Error("游戏设置路径被重定向");
  // 临时模板只有四个覆盖项。须确认游戏补全过文件，不能仅复读启动器写入的值。
  // 游戏会按设备和世界重算视距，区分主机使用各自的帧率上限。
  const options = valuesOf(await fs.readFile(file, "utf8"));
  if (!Object.hasOwn(options, "gfx_gamma") || !Object.hasOwn(options, "gfx_field_of_view") ||
      Number(options.gfx_max_framerate) !== Number(fps))
    throw Error("独立游戏设置读回不符");
  guard(ctx, host);
  const server = await ctx.bridge.code(b, `import sys
import mod.server.extraServerApi as api
m = sys.modules.get('${ctx.moduleName}.modMain')
_result = {'marker':m.MARKER if m else None,
    'players':[api.GetEngineCompFactory().CreateName(p).GetName() for p in api.GetPlayerList()]}
`, false);
  guard(ctx, host);
  if (server.marker !== marker || server.players.length !== 1 || server.players[0] !== player)
    throw Error("服务端的玩家或同 UUID 测试包不符");
  return true;
}
async function waitForHost(ctx, host) {
  const deadline = Date.now() + 180000;
  while (!await readHost(ctx, host)) {
    if (Date.now() >= deadline) throw Error("等待游戏、世界与玩家就绪超时");
    await wait(750, null, { signal: ctx.signal });
  }
}

async function runHostProbe({ runtime, dataRoot, engine, signal, progress }) {
  const timeout = AbortSignal.timeout(390000);
  const active = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let stage, data, base, bridge, sessions, failure;
  const leases = new Set();
  const cancel = () => {
    for (const lease of leases) if (lease.active) lease.abort();
  };
  active.addEventListener("abort", cancel, { once: true });
  const report = message => {
    active.throwIfAborted();
    stage = message;
    progress?.(message);
  };
  try {
    report("准备两个独立的临时测试存档");
    data = await temporaryRoot(dataRoot, "host-probe-");
    // 原生 Python 加载器要求私有目录与标准 AppData 路径深度相同。
    base = await temporaryRoot(os.homedir(), "DgnProbe-");
    const store = new WorkspaceStore(data.dir);
    await store.load();
    await store.updateSettings({
      GamePath: engine.file, IndependentWorlds: true,
      GameWindowSize: { enabled: true, width: 800, height: 500 },
    });
    const profiles = new Profiles(store),
      worlds = new WorldLibrary(store, path.join(data.dir, "worlds"), {
        profiles, appDataOverride: path.join(data.dir, "game-data"),
      }),
      options = new GameOptions(data.dir, path.join(data.dir, "empty-options.txt"));
    const isolation = new HostIsolation(runtime, worlds, options, {
      base: base.dir, probeEngine: engine,
      reserve: async (...args) => {
        active.throwIfAborted();
        const lease = await reserveIsolation(...args);
        leases.add(lease);
        if (active.aborted) {
          await lease.stop();
          active.throwIfAborted();
        }
        return lease;
      },
    });
    bridge = privateBridge();
    sessions = new Sessions(store, path.join(runtime, "mcdk.exe"), {
      profiles, worlds, bridge, isolation, gameOptions: options,
    });
    const ctx = {
      runtime, engine, signal: active, base: base.dir, data: data.dir,
      profiles, worlds, options, bridge, sessions,
      packId: crypto.randomUUID(), moduleId: crypto.randomUUID(),
      moduleName: "dgnProbe" + crypto.randomBytes(5).toString("hex") + "Scripts",
    };
    const a = await createHost(ctx, "A"), b = await createHost(ctx, "B");
    for (const host of [a, b]) {
      report("启动临时主机 " + host.label + " 并核对游戏与玩家");
      await startHost(ctx, host);
      await waitForHost(ctx, host);
    }
    report("核对双主机的进程、设置、缓存及同 UUID 模组");
    // 主机的 sys.path 不一定含 download_cache，直接检查游戏在私有 Local 下生成的缓存。
    const [cacheA, cacheB] = await Promise.all([a, b].map(host =>
      directoryId(path.join(host.local, "Temp/minecraftpe/ContentCache"))));
    if (cacheA === cacheB) throw Error("两台主机共用了同一个 ContentCache 缓存目录");
    if (a.connection.minecraftPid === b.connection.minecraftPid ||
        a.connection.mcdkPid === b.connection.mcdkPid ||
        same(a.roaming, b.roaming) || same(a.local, b.local) ||
        !await readHost(ctx, a))
      throw Error("两台主机未能保持独立运行");
    guard(ctx, b);
    report("关闭临时主机 B 并复查主机 A");
    await sessions.stop(b.worker.session.id);
    if (b.worker.session.running || !b.worker.session.stopped || !await readHost(ctx, a))
      throw Error("单独关闭主机 B 后未能确认主机 A 正常运行");
    guard(ctx, a);
  } catch (error) {
    failure = active.aborted
      ? timeout.aborted ? "独立主机验收超时" : "已取消独立主机验收"
      : stage + "失败：" + error.message;
  } finally {
    active.removeEventListener("abort", cancel);
    const cleanup = [];
    const finish = async task => {
      try { await task(); } catch (error) { cleanup.push(error.message); }
    };
    if (sessions) await finish(() => sessions.shutdown());
    for (const lease of leases) if (lease.active) await finish(() => lease.stop());
    if (bridge) await finish(() => bridge.dispose());
    if ([...leases].some(lease => lease.active) || sessions?.hasRunning)
      cleanup.push("临时进程未确认退出，已保留验收目录");
    else {
      if (base) await finish(() => base.remove());
      if (data) await finish(() => data.remove());
    }
    if (cleanup.length)
      throw Object.assign(Error([failure, "独立主机验收清理失败", ...cleanup].filter(Boolean).join("；")), {stopLaunch:true});
  }
  if (failure) throw Error(failure);
  if (active.aborted) throw Error("独立主机验收已取消或超时");
  return { passed: true };
}
module.exports = { runHostProbe };
