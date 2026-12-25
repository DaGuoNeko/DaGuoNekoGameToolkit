// 在 DesktopUI 执行 node tests/mcdk-plugin-runtime.cjs。DGN_TEST_MCDK_EXE 指向官方 v1.6.5，
// DGN_TEST_MCDK_SDK 指向同版 sdk/plugin-sdk，DGN_TEST_ZIG 指向 zig.exe。
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { execFileSync, spawn } = require("node:child_process");
const { setTimeout: sleep } = require("node:timers/promises");
const { artifactPath } = require("./fixtures/artifacts.cjs");
const { WorkspaceStore, Launcher } = require("../electron/services.cjs");
const { DebugController } = require("../electron/debug/controller.cjs");
const { McdkPlugins } = require("../electron/domains/profiles/mcdk-plugins.cjs");
const { AutomationRouter } = require("../electron/domains/automation/automation-router.cjs");
const { allocateMcp } = require("../electron/domains/automation/mcp-endpoint.cjs");
const { MCDK_VERSION, MCDK_HASH, MCDK_TRACY_HASH } = require("../electron/mcdk-runtime.cjs");

function external(name) {
  if (!process.env[name]) throw Error("请设置 " + name);
  return fs.realpathSync.native(process.env[name]);
}

function compile(root, env) {
  const zig = external("DGN_TEST_ZIG"), sdk = external("DGN_TEST_MCDK_SDK");
  const stub = path.join(root, "dgn-mcdk-stub.exe");
  const plugin = path.join(root, "插件 probe");
  fs.mkdirSync(plugin);
  const dll = path.join(plugin, "probe.dll");
  const manifest = path.join(plugin, "plugin.json");
  const build = (driver, output, ...args) => execFileSync(zig, [
    driver, "-target", "x86_64-windows-gnu", "-O", "ReleaseSmall", "-femit-bin=" + output, ...args,
  ], {
    cwd: root, env: { ...env, ZIG_GLOBAL_CACHE_DIR: artifactPath("zig-cache") },
    timeout: 240000, windowsHide: true, stdio: ["ignore", "inherit", "inherit"],
  });
  build("build-exe", stub, "-lc", "--subsystem", "windows", path.join(__dirname, "fixtures/mcdk-plugin-stub.c"));
  const pe = fs.readFileSync(stub);
  assert.equal(pe.readUInt16LE(pe.readUInt32LE(0x3c) + 24 + 68), 2, "替身必须使用无控制台的 GUI 子系统");
  build("build-lib", dll, "-dynamic", "-lc++", "-lc", "-I", path.join(sdk, "include"),
    "-cflags", "-std=c++17", "--", path.join(__dirname, "fixtures/mcdk-plugin-probe.cpp"),
    path.join(sdk, "src/bootstrap.cpp"));
  fs.writeFileSync(manifest, JSON.stringify({
    schema: 1, id: "test.dgn.probe", name: "Probe", version: "1.0.0",
    abi: { major: 1, minor: 0 }, libraries: { "windows.x86_64": "probe.dll" },
    permissions: [],
    mcpTools: [{
      name: "dgn_probe", description: "Manifest probe",
      inputSchema: { type: "object", properties: { tag: { type: "string" } }, required: ["tag"] },
      annotations: { readOnlyHint: true },
    }],
  }));
  return { stub, manifest, dll };
}

async function waitForBridge(debug, worker, project) {
  const pidFile = path.join(project, "stub.pid");
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    if (!worker.session.running) throw Error("MCDK 提前退出，退出码 " + worker.session.code);
    const bridge = debug.snapshot().sessions.find(s =>
      s.connected && s.registrationId === worker.session.bridgeRegistrationId);
    if (bridge && fs.existsSync(pidFile)) {
      const pid = Number(fs.readFileSync(pidFile, "utf8"));
      if (pid) {
        assert.equal(bridge.mcdkPid, worker.session.pid);
        assert.equal(bridge.minecraftPid, pid);
        assert.equal(path.resolve(bridge.projectRoot), project);
        return { sessionId: worker.session.id, generation: bridge.connectionGeneration };
      }
    }
    await sleep(50);
  }
  throw Error("等待替身进程与专属 Host Bridge 连接超时");
}

async function launch({ root, env, exe, stub, plugins }, mode, config) {
  const project = path.join(root, mode);
  fs.mkdirSync(project);
  const store = new WorkspaceStore(project);
  await store.addProject(project);
  const id = store.value.projects[0].id;
  const mcp = await allocateMcp({ enabled: true, server_ip: "127.0.0.1" }, [19133]);
  const raw = JSON.stringify({
    game_executable_path: stub, included_mod_dirs: [], mcp_server_config: mcp,
    auto_hot_reload_mods: false, include_debug_mod: false, auto_join_game: false,
  });
  const file = path.join(project, ".mcdev.json");
  fs.writeFileSync(file, raw);
  const snapshot = await store.readProject(id);
  const debug = new DebugController(store, path.dirname(exe));
  const worker = new Launcher(store, exe, {
    bridge: debug, background: true, pluginDeclarations: () => plugins.declarations(),
    // 强制走子进程模式，跳过存档创建、运行包清理和真实游戏枚举。
    detectRunning: async game => {
      assert.equal(game, stub);
      return true;
    },
    spawn: (runtime, args, options) => {
      assert.equal(runtime, exe);
      assert.equal(options.cwd, project);
      assert.equal(options.env.MCDEV_IS_SUBPROCESS_MODE, "1");
      assert.equal(fs.readFileSync(file, "utf8"), raw);
      assert.ok(fs.statSync(stub).isFile());
      const launchEnv = Object.fromEntries(Object.entries(options.env).filter(([key]) => key.startsWith("MCDEV_")));
      return spawn(runtime, args, { ...options, env: { ...env, ...launchEnv } });
    },
  });
  let result;
  try {
    await worker.start(id, snapshot.revision);
    // 和 Sessions 的组装方式一致。上面已校验官方运行时 SHA-256。
    worker.sourceSnapshot = snapshot;
    worker.session.mcdkVersion = MCDK_VERSION;
    assert.equal(worker.session.pluginCount, mode === "disabled" ? 0 : 1);
    const target = await waitForBridge(debug, worker, project);
    const router = new AutomationRouter({ sessions: { workers: [worker] }, debug });
    const list = await router.call("list_client_mcdk_tools", target);
    const { tools } = JSON.parse(list.content[0].text);
    assert.equal(tools.find(t => t.name === "execute_code")?.source, "builtin");
    const probe = tools.filter(t => t.source === "plugin");
    const args = { tag: "配置回读 " + crypto.randomUUID() };
    const call = { ...target, name: "dgn_probe", arguments: args };
    if (mode === "disabled") {
      assert.deepEqual(probe.map(t => t.name), []);
      await assert.rejects(router.callPlugin(call), /没有此 MCDK 工具/);
    } else {
      assert.deepEqual(probe.map(t => t.name), ["dgn_probe"]);
      assert.equal(probe[0].description, mode === "manifest" ? "Manifest probe" : "Dynamic probe");
      assert.equal(probe[0].annotations.readOnlyHint, true);
      await assert.rejects(router.callPlugin({ ...call, name: "execute_code" }), /只允许调用插件工具/);
      await assert.rejects(router.callPlugin({ ...call, generation: target.generation - 1 }),
        { code: "STALE_GENERATION" });
      if (mode === "manifest")
        await assert.rejects(router.callPlugin({ ...call, arguments: { tag: 1 } }), /MCDK 参数无效/);
      const reply = await router.callPlugin(call);
      assert.deepEqual(reply.content, [{ type: "text", text: "dgn-probe" }]);
      assert.deepEqual(reply.structuredContent, { config, args });
    }
    assert.equal(fs.readFileSync(file, "utf8"), raw, "插件配置不应写入项目");
    result = { mode, tools: tools.length, pluginTools: probe.map(t => t.name) };
  } finally {
    try {
      fs.writeFileSync(path.join(project, "stub.stop"), "");
      if (worker.session?.running) {
        const child = worker.session.child;
        // 上游回收 SSE 连接可能跨过一次 10 秒心跳，仅给本次启动的子进程设置兜底。
        const timer = setTimeout(() => child.kill(), 30000);
        try {
          await new Promise(resolve => child.once("close", resolve));
        } finally {
          clearTimeout(timer);
        }
      }
      await worker.history.finish();
    } finally {
      await debug.dispose();
    }
  }
  assert.equal(worker.session.code, 0, "替身和 MCDK 应正常退出");
  return { ...result, exitCode: worker.session.code };
}

async function exercise(root, env, exe, { stub, manifest, dll }) {
  // 仅替换 Electron safeStorage 的进程依赖，测试配置都是本轮生成的标记。
  const plugins = new McdkPlugins(root, {
    encryptString: value => Buffer.from(value), decryptString: bytes => bytes.toString("utf8"),
  });
  const ctx = { root, env, exe, stub, plugins };
  const results = [];
  for (const [mode, file, config] of [
    ["manifest", manifest, { marker: "测试插件", values: [1, false, null] }],
    ["direct", dll, ["直接加载 DLL", 42]],
  ]) {
    let state = await plugins.add((await plugins.list()).revision, file);
    const { id } = state.plugins.at(-1);
    state = await plugins.update({ id, revision: state.revision, priority: -3, configText: JSON.stringify(config) });
    state = await plugins.update({ id, revision: state.revision, enabled: true }, async () => true);
    results.push(await launch(ctx, mode, config));
    await plugins.update({ id, revision: state.revision, enabled: false });
    if (mode === "manifest") results.push(await launch(ctx, "disabled"));
  }
  const report = JSON.stringify({ version: MCDK_VERSION, mcdkSha256: MCDK_HASH, stubOnly: true, results }, null, 2);
  fs.writeFileSync(artifactPath("outputs/mcdk-plugin-runtime.json"), report + "\n");
  console.log(report);
}

async function main() {
  assert.equal(process.platform, "win32");
  assert.equal(process.arch, "x64");
  assert.equal(MCDK_VERSION, "1.6.5");
  const exe = external("DGN_TEST_MCDK_EXE");
  for (const [file, expected] of [
    [exe, MCDK_HASH], [path.join(path.dirname(exe), "mcdev-tracy-bridge.dll"), MCDK_TRACY_HASH],
  ]) assert.equal(crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex"), expected, path.basename(file));
  const root = fs.mkdtempSync(artifactPath("probe-"));
  const env = { SystemRoot: process.env.SystemRoot, PATH: path.join(process.env.SystemRoot, "System32") };
  for (const key of ["APPDATA", "LOCALAPPDATA", "USERPROFILE", "TEMP"]) {
    env[key] = path.join(root, key);
    fs.mkdirSync(env[key]);
  }
  env.TMP = env.TEMP;
  process.env.APPDATA = env.APPDATA;
  process.env.LOCALAPPDATA = env.LOCALAPPDATA;
  const files = compile(root, env);
  await exercise(root, env, exe, files);
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
