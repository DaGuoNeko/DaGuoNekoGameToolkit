const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises"),
  path = require("node:path"),
  os = require("node:os"),
  net = require("node:net");
const { AutomationRouter } = require("../electron/domains/automation/automation-router.cjs");
const { AutomationBridge } = require("../electron/domains/automation/automation-bridge.cjs");
const { registerForeground, findForeground } = require("../electron/domains/automation/foreground-instance.cjs");
const { atomicWrite } = require("../electron/services.cjs");
const {
  allocateMcp,
  ownedEndpoint,
  parseListeners,
  withMcdk,
} = require("../electron/domains/automation/mcp-endpoint.cjs");
const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
const {
  StdioClientTransport,
} = require("@modelcontextprotocol/sdk/client/stdio.js");
const { Server } = require("@modelcontextprotocol/sdk/server/index.js");
const {
  StreamableHTTPServerTransport,
} = require("@modelcontextprotocol/sdk/server/streamableHttp.js");
const {
  ListToolsRequestSchema,
  CallToolRequestSchema,
} = require("@modelcontextprotocol/sdk/types.js");
function fixture() {
  const calls = [],
    workers = [1, 2].map((i) => ({
      session: {
        id: "client" + i,
        pid: 100 + i,
        running: true,
        bridgeRegistrationId: "reg" + i,
        userName: "player" + i,
      },
      logs: [{ id: 1, text: "only-" + i }],
      sourceSnapshot: {
        config: {
          mcp_server_config: { enabled: true, server_port: 19132 + i },
        },
      },
    }));
  const bridges = workers.map((w, i) => ({
    id: "bridge" + (i + 1),
    registrationId: w.session.bridgeRegistrationId,
    mcdkPid: w.session.pid,
    connected: true,
    connectionGeneration: 4,
    stateSequence: 1,
    minecraftPid: 200 + i,
    state: "game_ready",
    gameIpcConnected: true,
    debugCapabilityEnabled: true,
  }));
  const sessions = {
    workers,
    startQueue: Promise.resolve(),
    pendingStarts: [],
    publish() {},
    enqueueStart: require("../electron/sessions.cjs").Sessions.prototype.enqueueStart,
    async start(...args) {
      return this.enqueueStart(args[1], async () => {
        calls.push(["start", ...args]);
        await new Promise((r) => setTimeout(r, 10));
        return { selectedSession: "client2" };
      });
    },
    async stop(id) {
      calls.push(["stop", id]);
    },
    async remove(id) {
      calls.push(["remove", id]);
    },
  };
  const debug = {
    snapshot: () => ({ sessions: bridges }),
    session(id, generation) {
      const b = bridges.find((b) => b.id === id);
      if (generation !== b.connectionGeneration)
        throw Error("stale generation");
      return b;
    },
    async code(...args) {
      calls.push(["code", ...args]);
      if (String(args[2]).includes("DGN_AUTOMATION_READINESS"))
        return { world: "fixture-world", playerId: "123", position:[0,4,0],topUI:"hud_screen" };
      return "ok";
    },
    async reload(args) {
      calls.push(["reload", args]);
      return "accepted";
    },
  };
  const router = new AutomationRouter({
    sessions,
    debug,
    worlds: {
      list: async () => ({
        worlds: [{ id: "world", profileId: "profile", name: "world" }],
      }),
      importWorld: async (profileId, name, source, mode) => ({
        id: "w_imported",
        profileId,
        name,
        source,
        mode,
      }),
    },
    store: {
      value: {
        settings: { IndependentWorlds: true, AutomationEnabled: true },
        projects: [{ id: "profile", name: "fixture", secret: "not exposed" }],
      },
      async updateSettings(patch) {
        this.value.settings = { ...this.value.settings, ...patch };
        return this.value;
      },
      async settingsRevision() { return "settings-rev"; },
    },
    profiles: {
      async read(id) {
        return {
          project: { id, name: "fixture", root: "C:/fixture" },
          revision: "rev",
          raw: '{"user_name":"fixture"}',
          config: { user_name: "fixture" },
        };
      },
      async save(id, revision, patch, raw) {
        return {
          project: { id, name: "fixture", root: "C:/fixture" },
          revision: "next",
          raw: raw || JSON.stringify(patch),
          config: patch || { user_name: "fixture" },
        };
      },
    },
    gameOptions: {
      async snapshot() {
        return { revision: "options-rev", overrides: {}, current: {} };
      },
      async save(revision, overrides) {
        return { revision: "options-next", overrides, current: {} };
      },
    },
    inspectWindow: async () => ({pid:200,processCreatedAt:"123",window:{hwnd:12,width:800,height:500,visible:true,minimized:false},assertions:[]}),
    captureWindow: async () => ({data:Buffer.from("image"),width:800,height:500,backend:"fixture",frameTimestamp:null}),
    proxy: async (worker, check, action) => {
      check();
      calls.push(["proxy", worker.session.id, action]);
      return {
        content: [{ type: "image", data: "AA==", mimeType: "image/png" }],
      };
    },
  });
  return { router, workers, bridges, calls };
}
const json = (value) => JSON.parse(value.content[0].text);
test("height writes require a registered test clone, matching live world and stable host", async t => {
  const { router, workers, bridges } = fixture();
  const { WorldLibrary } = require("../electron/domains/worlds/worlds.cjs");
  const { levelData } = require("./fixtures/zip.cjs");
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "dgn-height-"));
  t.after(async () => {
    assert.equal(await fs.realpath(root), root);
    assert.equal(path.dirname(root), await fs.realpath(os.tmpdir()));
    await fs.rm(root, { recursive: true, force: true });
  });
  const source = path.join(root, "original");
  await fs.mkdir(path.join(source, "db"), { recursive: true });
  await fs.writeFile(path.join(source, "level.dat"), levelData());
  router.store.project = () => ({ id: "profile", root });
  const worlds = router.worlds = new WorldLibrary(router.store, path.join(root, "worlds"));
  const base = { instanceId: router.instanceId, confirmed: true };
  const original = json(await router.call("import_world", { ...base, name: "original", profileId: "profile",
    source, mode: "linked", requestId: "original" })).world;
  const clone = async (id, testCopy, worldId = original.id) => json(await router.call("clone_world", {
    ...base, requestId: id, name: "测试副本", profileId: "profile", worldId, testCopy,
  })).world;
  const copy = await clone("test", true);
  const plain = await clone("plain", false, copy.id);
  const list = json(await router.call("list_worlds")).worlds;
  assert.equal(list.find(w => w.id === copy.id).testCopyOf, original.id);
  assert.equal(list.find(w => w.id === plain.id).testCopyOf, null);
  const session = workers[0].session, dir = worlds.location(copy.id), mount = path.join(root, "mount");
  await fs.symlink(dir, mount, "junction");
  const args = { ...base, sessionId: session.id, generation: 4, dimension: 0, candidateY: [100], worldId: copy.id };
  let requests = 0, writes = 0, loaded = mount, response = { ok: true }, afterReady;
  const call = (options = {}) => router.call("probe_build_height", { ...args, requestId: "p" + ++requests, ...options });
  router.debug.code = async (id, generation, code, client, guard) => {
    guard();
    if (client) {
      assert.match(code, /get_level_path/);
      return { world: "fixture", worldPath: loaded, playerId: "123", position: [0,4,0], topUI: "hud_screen" };
    }
    assert.match(code, /DGN_BUILD_HEIGHT_PROBE/);
    afterReady?.();
    guard();
    writes++;
    return response;
  };
  Object.assign(session, { storageMode: "isolated", role: "world", worldId: copy.id, actualWorldPath: dir });
  await assert.rejects(call({ worldId: undefined }), /参数/);
  await assert.rejects(call({ candidateY: [1,1] }), /参数/);
  await assert.rejects(call({ confirmed: false }), /参数/);
  await assert.rejects(call({ generation: 3 }), /generation/);
  await assert.rejects(call({ worldId: original.id }), /ISOLATED_SESSION/);
  for (const change of [{role:"menu"}, {storageMode:"shared"}, {actualWorldPath:null}, {externalDataRoot:root}]) {
    const prior = { ...session };
    Object.assign(session, change);
    await assert.rejects(call(), /ISOLATED_SESSION/);
    Object.assign(session, prior);
    delete session.externalDataRoot;
  }
  for (const worldId of [original.id, plain.id]) {
    session.worldId = worldId;
    session.actualWorldPath = loaded = worldId === original.id ? source : worlds.location(worldId);
    await assert.rejects(call({ worldId }), /REQUIRES_TEST_COPY/);
  }
  session.worldId = copy.id;
  await assert.rejects(call(), /WORLD_CHANGED/);
  session.actualWorldPath = dir;
  await assert.rejects(call(), /WORLD_CHANGED/);
  loaded = mount;
  afterReady = () => { bridges[0].stateSequence++; };
  await assert.rejects(call(), /WORLD_CHANGED/);
  afterReady = null;
  assert.equal(writes, 0);
  assert.equal(json(await call({ requestId: "probe" })).ok, true);
  assert.equal(json(await call({ requestId: "probe" })).ok, true);
  assert.equal(writes, 1);
  response = { ok: false, restored: [{ y: 100, ok: false }] };
  const failure = await call();
  assert.equal(failure.isError, true);
  assert.deepEqual(json(failure), response);
  response = null;
  await assert.rejects(call(), /HEIGHT_PROBE_UNKNOWN/);
  assert.equal(writes, 3);
  await fs.rename(dir, path.join(root, "saved"));
  await fs.cp(source, dir, { recursive: true });
  await assert.rejects(call(), /WORLD_CHANGED/);
  assert.equal(writes, 3);
});
test("game log queries stay scoped to the requested session and report recovery state",async()=>{
  const {router}=fixture();
  const args={sessionId:"client2",channel:"game",afterId:2};
  await assert.rejects(router.call("client_logs",args),/原版日志/);
  router.sessions.gameLogs={snapshot:id=>({phase:"capturing",logs:[{id:1,text:"old"},{id:3,text:id}]})};
  const response=json(await router.call("client_logs",args));
  assert.equal(response.phase,"capturing");
  assert.deepEqual(response.logs,[{id:3,text:"client2"}]);
});

test("MCP accepts int32 custom dimension IDs such as 818555435", () => {
  const { validate } = require("../electron/domains/automation/automation-tools.cjs");
  validate("probe_dimension_runtime", { sessionId: "client1", generation: 1, instanceId: "instance", requestId: "dimension", confirmed: true, dimension: 818555435 });
  assert.throws(() => validate("probe_dimension_runtime", { sessionId: "client1", generation: 1, instanceId: "instance", requestId: "dimension-overflow", confirmed: true, dimension: 2147483648 }));
});
test("MCP asset diagnostics run only on request and never gate launch_world", async () => {
  const {router,calls}=fixture();
  const report={ok:false,errors:[{type:"invalid_png"}],warnings:[{type:"missing_entities_directory"}]};
  router.sessions.inspectWorldAssets=async id=>{
    calls.push(["inspect",id]);
    return report;
  };
  const args={instanceId:router.instanceId,worldId:"world"};
  assert.deepEqual(json(await router.call("validate_world_assets",{worldId:"world"})),report);
  const result=json(await router.call("launch_world",{...args,requestId:"start"}));
  assert.equal("assetPreflight" in result,false);
  await assert.rejects(router.call("launch_world",{...args,requestId:"old",assetPreflight:"strict"}),/工具参数无效/);
  assert.deepEqual(calls.map(c=>c[0]),["inspect","start"]);
});
test("MCP 存档列表区分未保存、空清单和上次方式，只公开约定字段", async () => {
  const { router } = fixture();
  const modIds = ["11111111-1111-1111-1111-111111111111"];
  router.worlds.list = async () => ({ worlds: [
    { id: "new", profileId: "profile", path: "private" },
    { id: "legacy", quickTestModIds: [] },
    { id: "quick", lastLaunchMode: "quick", quickTestModIds: modIds },
    { id: "bound", profileId: "profile", lastLaunchMode: "profile", quickTestModIds: modIds },
  ] });
  const { worlds } = json(await router.call("list_worlds"));
  assert.equal("path" in worlds[0], false);
  assert.equal(worlds[3].profileId, "profile");
  assert.deepEqual(worlds.map(w => [w.id, w.lastLaunchMode, w.hasQuickTest, w.quickTestModIds]), [
    ["new", null, false, null],
    ["legacy", null, true, []],
    ["quick", "quick", true, modIds],
    ["bound", "profile", true, modIds],
  ]);
});
test("MCP 存档启动与预览共用方式参数，保留隔离状态并拒绝非法输入", async () => {
  const { router, calls, workers } = fixture();
  const instanceId = router.instanceId;
  router.worlds.list = async () => assert.fail("应在会话启动队列内解析存档和配置");
  for (const [fields, launchMode] of [
    [{}, "quick"],
    [{ mode: "last" }, "profile"],
    [{ mode: "quick" }, "quick"],
    [{ mode: "profile" }, "profile"],
  ]) {
    const mode = fields.mode ?? "last";
    const quickTest = launchMode === "quick", worldId = quickTest ? "unbound" : "bound";
    const options = { instanceId, worldId, ...fields, requestId: fields.mode ?? "default" };
    const preview = {
      worldId, mode: "isolated", launchMode, lastLaunchMode: quickTest ? null : "profile",
      hasQuickTest: true, quickTestModIds: [],
    };
    router.sessions.previewWorld = async (...args) => {
      calls.push(["preview", ...args]);
      return preview;
    };
    Object.assign(workers[1].session, { role: "world", worldId, quickTest });
    assert.deepEqual(json(await router.call("preview_world_launch", { worldId, ...fields })), preview);
    assert.deepEqual(calls.at(-1), ["preview", worldId, null, mode]);
    const { client } = json(await router.call("launch_world", options));
    assert.deepEqual(calls.at(-1), ["start", null, worldId, null, { debug: true, worldMode: mode }]);
    assert.equal(client.launchMode, preview.launchMode);
    assert.equal(client.quickTest, quickTest);
    assert.equal(client.launchHistoryError, null);
    const { clients } = json(await router.call("list_clients"));
    assert.equal(clients[0].launchMode, null);
    assert.equal(clients[0].quickTest, false);
    assert.deepEqual(clients[1], client);
  }
  for (const fields of [{ mode: "debug" }, { mode: null }, { mode: "" }, { mode: "quick", modIds: [] }]) {
    const args = { worldId: "world", ...fields };
    await assert.rejects(router.call("preview_world_launch", args), /参数无效/);
    await assert.rejects(router.call("launch_world", { ...args, instanceId, requestId: "invalid" }), /参数无效/);
  }
  assert.equal(calls.length, 8);
});
test("MCP 快速测试缺失清单时回传失败，不切换方式或重复启动", async () => {
  const { router, calls } = fixture();
  const args = { worldId: "world", mode: "quick" };
  const reason = "未保存快速测试清单";
  router.sessions.previewWorld = async () => { throw Error(reason); };
  assert.deepEqual(json(await router.call("preview_world_launch", args)), { worldId: "world", mode: "blocked", reason });
  router.sessions.start = async (...params) => { calls.push(params); throw Error(reason); };
  const request = { ...args, instanceId: router.instanceId, requestId: "missing" };
  await assert.rejects(router.call("launch_world", request), { message: reason });
  await assert.rejects(router.call("launch_world", request), { message: reason });
  await assert.rejects(router.call("launch_world", { ...request, mode: "profile" }), /requestId/);
  assert.deepEqual(calls, [[null, "world", null, { debug: true, worldMode: "quick" }]]);
});
test("MCP reports isolated engine versions and the actual running compatibility reason", async () => {
  const { router, workers } = fixture();
  router.sessions.isolation = {};
  router.store.value.settings = { IndependentWorlds: true };
  const status = json(await router.call("toolbox_status", {}));
  assert.deepEqual(status.capabilities.isolatedHostGameVersions, [
    "3.10.0.436581",
    "3.10.0.448891",
    "3.10.0.467018",
  ]);
  assert.equal(status.capabilities.terrainAutomation.buildHeightProbe, "isolated_test_copy_only");
  const largeDimension = await router.call("toolbox_status", {});
  assert.equal(JSON.parse(largeDimension.content[0].text).online, true);
  workers[0].session.storageMode = "shared";
  workers[0].session.isolationReason = "当前游戏程序尚未适配独立主机";
  const clients = json(await router.call("list_clients", {})).clients;
  assert.equal(clients[0].storageMode, "shared");
  assert.equal(clients[0].isolationReason, workers[0].session.isolationReason);
  assert.equal(clients[1].isolationReason, null);
});

test("a live probe cannot promote an unknown engine based on readiness or a display version",async()=>{
  const {router,workers}=fixture();
  workers[0].session.engineProfile={adaptive:true,autoJoin:true,isolatedHost:true,isolatedClient:true,digest:"unknown"};
  const {engine}=json(await router.call("client_readiness",{sessionId:"client1",generation:4}));
  assert.equal(engine.observed.player,true);
  assert.equal(engine.observed.window,true);
  assert.equal(engine.allowed.isolatedHost,"unavailable");
  assert.equal(engine.allowed.isolatedClient,"unavailable");
  assert.equal(engine.allowed.autoJoin,"probe");
});

test("首次验证期间 MCP 返回排队状态，同一请求只启动一次并可取得最终结果",async t=>{
  const {router}=fixture();
  t.mock.timers.enable({apis:["setTimeout"]});
  const task=Promise.withResolvers();
  let starts=0;
  router.sessions.start=()=>{starts++;return task.promise;};
  const version="3.11.0.123456";
  const profile={version,digest:"a".repeat(64),isolatedHost:true,isolatedClient:false,adaptive:true};
  router.sessions.isolation={verification:{
    current:null,localProfiles:()=>[profile],
    capabilities:require("../electron/domains/client/engine-profiles.cjs").engineCapabilities,
  }};
  const args={instanceId:router.instanceId,worldId:"world",requestId:"verify-once"};
  const first=router.call("launch_world",args);
  t.mock.timers.tick(20000);
  assert.equal(json(await first).pending,true);
  await assert.rejects(router.call("launch_world",{...args,mode:"quick"}),/requestId/);
  router.sessions.isolation.verification.current={version,message:"A"};
  const status=json(await router.call("toolbox_status"));
  assert.equal(status.hostVerification.message,"A");
  assert.equal(status.capabilities.gameVersions.at(-1).isolatedClient,false);
  assert(status.capabilities.isolatedHostGameVersions.includes(version));
  task.resolve({selectedSession:"client2"});
  const last=json(await router.call("launch_world",args));
  assert.equal(last.client.sessionId,"client2");
  assert.equal(starts,1);
});

test("automation publishes the same registered capabilities and immutable session identity", async () => {
  const { router, workers } = fixture();
  router.sessions.isolation = {};
  router.store.value.settings = { IndependentWorlds: true };
  const { profilesForDiscovery } = require("../electron/domains/client/engine-profiles.cjs");
  const profiles = profilesForDiscovery();
  workers[0].session.engineDigest = profiles[0].digest;
  workers[0].session.engineVersion = profiles[0].version;
  workers[0].session.engineProfile = profiles[0];
  const status = json(await router.call("toolbox_status"));
  assert.deepEqual(status.capabilities.gameVersions, profiles);
  assert.deepEqual(status.capabilities.isolatedHostGameVersions, profiles.filter(p => p.isolatedHost).map(p => p.version));
  assert.equal(status.clients[0].engineDigest, profiles[0].digest);
  assert.equal(status.clients[0].engineProfile.isolatedHost, false);
});

test("control-plane MCP observes clients and routes project, settings, import and scene operations", async () => {
  const { router } = fixture();
  const ready = json(
    await router.call("client_readiness", {
      sessionId: "client1",
      generation: 4,
    }),
  );
  assert.equal(ready.ready, true);
  assert.equal(ready.world, "fixture-world");
  assert.equal(ready.playerLoaded, true);
  const waited = json(
    await router.call("wait_client_ready", {
      sessionId: "client1",
      generation: 4,
      timeoutMs: 100,
      pollMs: 100,
    }),
  );
  assert.equal(waited.timedOut, false);
  assert.deepEqual(
    json(await router.call("list_client_assertions", { sessionId: "client1", generation:4 })).assertions,
    [],
  );
  assert.equal(json(await router.call("list_projects")).projects[0].id, "profile");
  assert.equal(
    json(await router.call("read_project", { projectId: "profile" })).revision,
    "rev",
  );
  assert.equal(
    json(
      await router.call("update_project", {
        projectId: "profile",
        revision: "rev",
        patch: { user_name: "next" },
      }),
    ).revision,
    "next",
  );
  assert.equal(json(await router.call("read_settings")).settings.IndependentWorlds, true);
  assert.equal(
    json(await router.call("update_settings", { revision:"settings-rev", patch: { IndependentWorlds: false } })).settings
      .IndependentWorlds,
    false,
  );
  assert.equal(json(await router.call("read_game_options")).revision, "options-rev");
  assert.equal(
    json(
      await router.call("update_game_options", {
        revision: "options-rev",
        overrides: { gfx_max_framerate: "30" },
      }),
    ).revision,
    "options-next",
  );
  const imported = json(
    await router.call("import_world", {
      instanceId: router.instanceId,
      requestId: "import-one",
      name: "fixture world",
      source: "C:/fixture-world",
      confirmed: true,
    }),
  );
  assert.equal(imported.world.mode, "copy");
  const screenshot = await router.call("capture_client_window", {
    sessionId: "client1",
    generation: 4,
  });
  assert.equal(screenshot.content[0].type, "image");
  await assert.rejects(router.call("capture_scene", {
    sessionId: "client1",
    generation: 4,
    confirmed: true,
    instanceId:router.instanceId,requestId:"scene",settings:{},
  }), /SCENE_HOST_REQUIRED/);
});

test("automation routes logs/code/MCDK/stop to explicit client and rejects stale/foreign session", async () => {
  const { router, calls, bridges } = fixture();
  assert.equal(
    json(await router.call("client_logs", { sessionId: "client2" })).logs[0]
      .text,
    "only-2",
  );
  await router.call("execute_client_code", {
    sessionId: "client2",
    generation: 4,
    code: "print(2)",
    side: "client",
  });
  assert.deepEqual(calls[0], ["code", "bridge2", 4, "print(2)", true]);
  const image = await router.call("call_client_mcdk_tool", {
    sessionId: "client2",
    generation: 4,
    name: "capture_game_window",
    arguments: {},
  });
  assert.equal(image.content[0].type, "image");
  assert.equal(calls[1][1], "client2");
  await assert.rejects(
    router.call("execute_client_code", {
      sessionId: "client2",
      generation: 3,
      code: "print(2)",
      side: "client",
    }),
    /stale/,
  );
  bridges[1].mcdkPid = 999;
  await assert.rejects(
    router.call("execute_client_code", {
      sessionId: "client2",
      generation: 4,
      code: "print(2)",
      side: "client",
    }),
    /Host Bridge/,
  );
  await assert.rejects(
    router.call("close_client", { confirmed: true }),
    /参数无效/,
  );
  await router.call("close_client", { sessionId: "client1", confirmed: true });
  assert.deepEqual(calls.at(-1), ["stop", "client1"]);
  await assert.rejects(
    router.call("call_client_mcdk_tool", {
      sessionId: "client1",
      generation: 4,
      name: "reload_game",
      arguments: {},
    }),
    /reload_client/,
  );
  assert(
    !JSON.stringify(await router.call("list_launch_profiles", {})).includes(
      "secret",
    ),
  );
});
test("MCDK 后台输入定向投递，保留原始回执，查询和释放不附加批次参数", async () => {
  const { router, calls, workers } = fixture();
  const target = { sessionId: "client2", generation: 4 };
  const worker = workers[1];
  await assert.rejects(router.call("client_input", { ...target, op: "/state" }), /1\.6\.5/);
  Object.assign(worker.session, { mcdkVersion: "1.6.5", background: true, pluginCount: 2 });
  const client = json(await router.call("list_clients")).clients[1];
  assert.equal(client.background, true);
  assert.equal(client.mcdkVersion, "1.6.5");
  assert.equal(client.pluginCount, 2);
  const args = {
    steps: [{ do: "click", at: [0.2, 0.3] }, { do: "turn", yaw: -90, pitch: 30, absolute: true }],
    capture: "end",
  };
  const response = await router.call("client_input", { ...target, op: "/run", args });
  assert.equal(response.content[0].type, "image");
  assert.deepEqual(calls[0], ["proxy", "client2", {
    name: "mc_input", arguments: {
      op: "/run", args: { ...args, delivery: "post", restore_if_minimized: false },
    },
  }]);
  assert.equal(args.delivery, undefined);
  for (const op of ["/state", "/release-all", "/help"]) {
    await router.call("client_input", { ...target, op });
    assert.deepEqual(calls.at(-1)[2].arguments, { op, args: {} });
  }
  await router.call("call_client_mcdk_tool", {
    ...target, name: "mc_input", arguments: { op: "/key", args: { keys: "w" } },
  });
  assert.deepEqual(calls.at(-1)[2].arguments.args, {
    keys: "w", delivery: "post", restore_if_minimized: false,
  });
  worker.sourceSnapshot.config.mcp_server_config.enabled = false;
  await assert.rejects(router.call("client_input", { ...target, op: "/state" }), /未开启/);
});
test("MCDK 后台调用与通用代理都不能改投桌面或错投其它会话", async () => {
  const { router, workers, calls, bridges } = fixture();
  Object.assign(workers[1].session, { mcdkVersion: "1.6.5", background: true });
  const target = { sessionId: "client2", generation: 4 };
  const raw = (op, args) => router.call("call_client_mcdk_tool", {
    ...target, name: "mc_input", arguments: { op, args },
  });
  await assert.rejects(raw("/key", { keys: "a", delivery: "sendinput" }), /delivery=post/);
  await assert.rejects(raw("/click", { restore_if_minimized: true }), /最小化/);
  await assert.rejects(raw("/run", { steps: [{ do: "look", by: [4, 1] }] }), /turn/);
  await assert.rejects(raw("/turn", { pitch: 100, absolute: true }), /角度/);
  await assert.rejects(raw("/run", { steps: [{ do: "turn", yaw: 1.5 }] }), /整数/);
  workers[1].session.background = false;
  await assert.rejects(router.call("client_input", {
    ...target, op: "/key", args: { keys: "a", delivery: "sendinput" },
  }), /delivery=post/);
  await assert.rejects(raw("/key", { keys: "a", delivery: "sendinput", focus: "keep" }), /前台/);
  await assert.rejects(raw("/run", { steps:[],delivery:"sendinput",leave_held:true }), /跨请求/);
  await assert.rejects(router.call("client_input", { ...target, op: "/state", generation: 3 }), /stale/);
  assert.equal(calls.length, 0);
  router.proxy = async (worker, check) => {
    check();
    bridges[1].minecraftPid++;
    check();
  };
  await assert.rejects(raw("/turn", { yaw: 45 }), /WORLD_CHANGED/);
});
test("MCDK 显式桌面输入跨客户端互斥，后台投递可用，异常后释放互斥", async () => {
  const { router, workers } = fixture();
  for (const worker of workers) worker.session.mcdkVersion = "1.6.5";
  const desktop = sessionId => router.call("call_client_mcdk_tool", {
    sessionId, generation: 4, name: "mc_input",
    arguments: { op: "/key", args: { keys: "a", delivery: "sendinput", focus: "require" } },
  });
  const gate = Promise.withResolvers();
  router.proxy = async (worker, check, action) => {
    check();
    if (worker === workers[0]) return gate.promise;
    return action.arguments.args.delivery;
  };
  const first = desktop("client1");
  await assert.rejects(desktop("client2"), /CLIENT_BUSY/);
  assert.equal(await router.call("client_input", {
    sessionId: "client2", generation: 4, op: "/key", args: { keys: "a" },
  }), "post");
  gate.reject(Error("input failed"));
  await assert.rejects(first, /input failed/);
  assert.equal(await desktop("client2"), "sendinput");
});
test("后台投递期间同一客户端切换世界，拒绝继续投递；旧版工具保留既有参数",async()=>{
  const {router,workers,bridges,calls}=fixture();
  const target={sessionId:"client2",generation:4};
  const raw=args=>router.call("call_client_mcdk_tool",{...target,name:"mc_input",arguments:{op:"/key",args}});
  await raw({keys:"a"});
  assert.deepEqual(calls.at(-1)[2].arguments,{op:"/key",args:{keys:"a"}});
  await assert.rejects(raw({keys:"a",delivery:"post"}),/1\.6\.5/);
  workers[1].session.mcdkVersion="1.6.5";
  router.proxy=async (worker,check)=>{ bridges[1].stateSequence++; check(); };
  await assert.rejects(raw({keys:"a"}),/WORLD_CHANGED/);
});
test("MCDK 精确重载只经调试控制器和匹配的桥接会话转发，保留失败堆栈", async () => {
  const { router, workers, calls, bridges } = fixture();
  const { DebugController } = require("../electron/debug/controller.cjs");
  const args = { sessionId: "client2", generation: 4, action: "mcdk_scripts" };
  Object.assign(router.debug, {
    reload: DebugController.prototype.reload,
    mcdkReload: target => router.reloadScripts(target),
    profiles: new Map(), pickers: new Map(), queues: new Map(),
  });
  await assert.rejects(router.call("reload_client", args), /1\.6\.5/);
  workers[1].session.mcdkVersion = "1.6.5";
  router.debug.beforeReload = () => { throw Error("来源已变更"); };
  await assert.rejects(router.call("reload_client", args), /来源已变更/);
  router.debug.beforeReload = target => assert.deepEqual(target, { sessionId: "bridge2", generation: 4 });
  router.debug.profiles.set("probe", { sessionId: "bridge2", status: "running" });
  await assert.rejects(router.call("reload_client", args), /采样/);
  router.debug.profiles.clear();
  router.debug.pickers.set("bridge2", true);
  await assert.rejects(router.call("reload_client", args), /拾取/);
  router.debug.pickers.clear();
  await assert.rejects(router.call("reload_client", { ...args, action: "world" }), /确认/);
  for (const name of ["reload_scripts", "reload_game", "example_restart"]) {
    await assert.rejects(router.call("call_client_mcdk_tool", {
      sessionId: args.sessionId, generation: 4, name, arguments: {}, confirmed: true,
    }), /reload_client/);
  }
  await assert.rejects(router.call("reload_client", { ...args, generation: 3 }), /stale/);
  assert.equal(calls.length, 0);
  const failure = {
    isError: true, content: [{ type: "text", text: "Failed 1 module(s):\n  test: error\nTraceback" }],
  };
  router.proxy = async (worker, check, action) => {
    check();
    assert.equal(worker, workers[1]);
    assert.deepEqual(action, { name: "reload_scripts", arguments: {} });
    return failure;
  };
  assert.equal(await router.call("reload_client", args), failure);
  bridges[1].mcdkPid++;
  await assert.rejects(router.reloadScripts({ sessionId: "bridge2", generation: 4 }), /所属/);
});
test("launch retries deduplicate, preserve names, serialize starts and reject reused or old instance IDs", async () => {
  const { router, calls } = fixture();
  const args = {
    instanceId: router.instanceId,
    requestId: "same",
    playerName: "a",
    mode: "debug",
  };
  const values = await Promise.all([
    router.call("launch_client", args),
    router.call("launch_client", args),
    router.call("launch_client", {
      ...args,
      requestId: "second",
      playerName: "b",
    }),
  ]);
  assert.deepEqual(values[0], values[1]);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0], [
    "start",
    null,
    null,
    { userName: "a" },
    { debug: true, playerName: "a" },
  ]);
  await assert.rejects(
    router.call("launch_client", { ...args, playerName: "changed" }),
    /requestId/,
  );
  await assert.rejects(
    router.call("launch_client", { ...args, instanceId: "old" }),
    /instanceId/,
  );
  await router.call("launch_world", {
    instanceId: router.instanceId,
    requestId: "world-start",
    worldId: "world",
  });
  assert.deepEqual(calls.at(-1), [
    "start",
    null,
    "world",
    null,
    { debug: true, worldMode: "last" },
  ]);
});
test("MCP 三类启动均保留显式后台选择，省略时沿用设置，重试不可更改参数", async () => {
  const { router, calls } = fixture();
  router.joiner = { async launch(host, name, options) {
    calls.push(["join", host, name, options]);
    return "client2";
  } };
  for (const [name, fields] of [
    ["launch_world", { worldId: "world" }],
    ["launch_client", { playerName: "Guest", mode: "debug" }],
    ["launch_joined_client", { playerName: "Guest", hostSessionId: "client1" }],
  ]) {
    const args = { instanceId: router.instanceId, requestId: name, ...fields };
    await router.call(name, args);
    assert.equal(Object.hasOwn(calls.at(-1).at(-1), "background"), false);
    await assert.rejects(router.call(name, { ...args, background: true }), /requestId/);
    for (const background of [true, false]) {
      await router.call(name, { ...args, requestId: name + background, background });
      assert.equal(calls.at(-1).at(-1).background, background);
    }
    await assert.rejects(router.call(name, { ...args, background: "true" }), /参数无效/);
  }
  assert.equal(calls.length, 9);
});
test("port selection avoids conflicts and proxy refuses ports owned by another process", async (t) => {
  const server = net.createServer();
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => server.close(r)));
  const original = {
    enabled: true,
    server_ip: "127.0.0.1",
    server_port: server.address().port,
  };
  const selected = await allocateMcp(original);
  assert.notEqual(selected.server_port, original.server_port);
  const rows = parseListeners(
    `  TCP    127.0.0.1:${selected.server_port}   0.0.0.0:0  LISTENING  888\n TCP [::1]:19133 [::]:0 LISTENING 999`,
  );
  await assert.rejects(
    ownedEndpoint(selected, 777, async () => rows),
    /不属于/,
  );
  assert.equal(
    await ownedEndpoint(selected, 888, async () => rows),
    `http://127.0.0.1:${selected.server_port}/mcp`,
  );
  await assert.rejects(
    ownedEndpoint(
      { ...selected, server_ip: "example.com" },
      888,
      async () => rows,
    ),
    /回环/,
  );
});

test("real IPv6 loopback listener is discovered and foreign PID is refused", async (t) => {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "::1", resolve);
  });
  t.after(() => new Promise((r) => server.close(r)));
  const config = {
    enabled: true,
    server_ip: "localhost",
    server_port: server.address().port,
  };
  assert.equal(
    await ownedEndpoint(config, process.pid),
    `http://[::1]:${config.server_port}/mcp`,
  );
  await assert.rejects(ownedEndpoint(config, process.pid + 100000), /不属于/);
});

test("joined-client MCP deduplicates startup and exposes background join state", async () => {
  const { router, workers } = fixture();
  let starts = 0;
  router.joiner = {
    async launch(host, name) {
      starts++;
      assert.equal(host, "client1");
      assert.equal(name, "Guest");
      workers[1].session.autoJoin = {
        phase: "waiting_menu",
        hostSessionId: host,
      };
      return "client2";
    },
  };
  const args = {
    instanceId: router.instanceId,
    requestId: "joined-once",
    hostSessionId: "client1",
    playerName: "Guest",
  };
  const [a, b] = await Promise.all([
    router.call("launch_joined_client", args),
    router.call("launch_joined_client", args),
  ]);
  assert.equal(starts, 1);
  assert.deepEqual(a, b);
  assert.equal(json(a).client.autoJoin.phase, "waiting_menu");
  workers[1].session.autoJoin.phase = "joined";
  assert.equal(
    json(await router.call("list_clients")).clients[1].autoJoin.phase,
    "joined",
  );
});
test("authenticated loopback bridge + real SDK stdio client supports offline tools, blocks browser and foreign token", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "dgn-automation-"));
  const { router, workers, calls } = fixture(),
    bridge = new AutomationBridge(root, router);
  const registry = path.join(root, "DaGuoNeko_GameToolkit");
  let shown = 0;
  const unregister = await registerForeground(registry, root,
    () => bridge.server?.listening ? router.instanceId : "disabled", () => shown++, atomicWrite);
  t.after(async () => {
    await unregister();
    await bridge.setEnabled(false);
    assert.equal(path.dirname(root), os.tmpdir());
    await fs.rm(root, { recursive: true, force: true });
  });
  await bridge.setEnabled(true);
  const c = JSON.parse(
    await fs.readFile(path.join(root, "mcp/connection.json"), "utf8"),
  );
  const url = `http://127.0.0.1:${c.port}/call`;
  const headers = {
    "Content-Type": "application/json",
    Authorization: "Bearer " + c.token,
  };
  assert.equal((await fetch(url, { method: "POST", body: "{}" })).status, 401);
  assert.equal(
    (
      await fetch(url, {
        method: "POST",
        headers: { ...headers, Origin: "https://example.com" },
        body: "{}",
      })
    ).status,
    403,
  );
  assert(!JSON.stringify(bridge.status()).includes(c.token));
  const client = new Client({ name: "test", version: "1" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [
      path.resolve("electron/domains/automation/automation-stdio.cjs"),
      "--data-dir",
      root,
    ],
    env: { LOCALAPPDATA: root },
    stderr: "pipe",
  });
  t.after(() => client.close());
  await client.connect(transport);
  assert.match(
    client.getInstructions(),
    /本地多人测试默认使用存档房主 \+ 多开客户端/,
  );
  assert.match(client.getInstructions(), /只有用户明确要求远程联机/);
  assert.equal(json(await client.callTool({ name: "open_toolbox" })).instanceId, router.instanceId);
  assert.equal(shown, 1);
  const status = json(
    await client.callTool({ name: "toolbox_status", arguments: {} }),
  );
  const guidance = status.localMultiplayer;
  assert.equal(guidance.scope, "local_host_and_clients");
  assert.ok(guidance.steps.includes("launch_joined_client"));
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(t => t.name), require("../electron/domains/automation/automation-tools.cjs").tools.map(t => t.name));
  assert.deepEqual(status.capabilities.worldLaunchModes, ["profile", "quick", "last"]);
  for (const name of ["launch_world", "preview_world_launch"]) {
    const { inputSchema } = tools.find(t => t.name === name);
    assert.deepEqual(inputSchema.properties.mode.enum, status.capabilities.worldLaunchModes);
    assert.equal(inputSchema.properties.mode.default, "last");
    assert(!inputSchema.required.includes("mode"));
  }
  const worldId = "unbound", launchHistoryError = "未能保存本次启动方式";
  router.worlds.list = async () => ({ worlds: [{ id: worldId, quickTestModIds: [] }] });
  const [world] = json(await client.callTool({ name: "list_worlds" })).worlds;
  assert.equal(world.hasQuickTest, true);
  assert.deepEqual(world.quickTestModIds, []);
  Object.assign(workers[1].session, { role: "world", worldId, quickTest: true, launchHistoryError });
  const request = { instanceId: status.instanceId, requestId: "stdio-quick", worldId: world.id, mode: "quick" };
  const started = json(await client.callTool({ name: "launch_world", arguments: request })).client;
  assert.equal(started.launchMode, "quick");
  assert.equal(started.launchHistoryError, launchHistoryError);
  assert.deepEqual(json(await client.callTool({ name: "list_clients" })).clients[1], started);
  assert.deepEqual(calls, [["start", null, worldId, null, { debug: true, worldMode: "quick" }]]);
  assert.equal(
    json(await client.callTool({ name: "toolbox_status", arguments: {} }))
      .online,
    true,
  );
  assert.equal(
    json(
      await client.callTool({
        name: "client_logs",
        arguments: { sessionId: "client2" },
      }),
    ).logs[0].text,
    "only-2",
  );
  await bridge.setEnabled(false);
  const disabled = json(await client.callTool({ name: "toolbox_status", arguments: {} }));
  assert.equal(disabled.online, false);
  assert.match(disabled.message, /AI MCP 已关闭/);
  assert.equal(shown, 1);
  assert.equal((await client.callTool({ name: "list_clients" })).isError, true);
  assert.equal((await findForeground(registry)).state, "disabled");
  assert.deepEqual((await client.listTools()).tools.map(t => t.name), require("../electron/domains/automation/automation-tools.cjs").tools.map(t => t.name));
});
test("MCDK proxy performs real HTTP initialize/list/call for native and plugin tools", async (t) => {
  const http = require("node:http");
  const transports = new Set();
  const invoked = [];
  let listed = false;
  const httpServer = http.createServer(async (req, res) => {
    const server = new Server(
      { name: "fake-mcdk", version: "1" },
      { capabilities: { tools: {} } },
    );
    server.setRequestHandler(ListToolsRequestSchema, async () => {
      listed = true;
      return { tools: [
        {
          name: "capture_game_window",
          description: "fixture",
          inputSchema: { type: "object", additionalProperties: false },
        },
        {
          name: "mc_input",
          inputSchema: {
            type: "object", properties: { op: { type: "string" }, args: { type: "object" } },
            required: ["op"], additionalProperties: false,
          },
        },
        {
          name: "example.greet",
          description: "runtime plugin",
          inputSchema: {
            type: "object", properties: { who: { type: "string" } },
            required: ["who"], additionalProperties: false,
          },
        },
      ] };
    });
    server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
      invoked.push(params.name);
      if (params.name === "example.greet") return {
        content: [{ type: "text", text: params.arguments.who }],
        structuredContent: { who: params.arguments.who },
      };
      if (params.name === "mc_input") return {
        content: [{ type: "text", text: "dispatched" }],
        structuredContent: { ok: true, op: params.arguments.op, data: params.arguments.args },
      };
      return { content: [{ type: "image", mimeType: "image/png", data: "AA==" }] };
    });
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });
    transports.add(transport);
    res.on("close", () => {
      transport.close();
      transports.delete(transport);
    });
    await server.connect(transport);
    await transport.handleRequest(req, res);
  });
  await new Promise((r) => httpServer.listen(0, "127.0.0.1", r));
  t.after(async () => {
    for (const tr of transports) await tr.close();
    httpServer.closeAllConnections();
    await new Promise((r) => httpServer.close(r));
  });
  const port = httpServer.address().port;
  const worker = {
    session: { pid: 123 },
    sourceSnapshot: {
      config: {
        mcp_server_config: {
          enabled: true,
          server_ip: "127.0.0.1",
          server_port: port,
        },
      },
    },
  };
  let checked = 0;
  const response = await withMcdk(
    worker,
    () => {
      checked++;
    },
    { name: "capture_game_window", arguments: {} },
    async () => [{ host: "127.0.0.1", port, pid: 123 }],
  );
  assert.equal(response.content[0].type, "image");
  assert(checked >= 4);
  const { router, workers, bridges } = fixture();
  const target = { sessionId: "client2", generation: 4 };
  workers[1].sourceSnapshot = worker.sourceSnapshot;
  workers[1].session.mcdkVersion = "1.6.5";
  router.proxy = (selected, check, action) => withMcdk(selected, check, action,
    async () => [{ host: "127.0.0.1", port, pid: workers[1].session.pid }]);
  const list = json(await router.call("list_client_mcdk_tools", target));
  assert.deepEqual(list.tools.map(tool => tool.source), ["builtin", "builtin", "plugin"]);
  const input = await router.call("client_input", { ...target, op: "/turn", args: { yaw: 60 } });
  assert.deepEqual(input.structuredContent, {
    ok: true, op: "/turn", data: { yaw: 60, delivery: "post", restore_if_minimized: false },
  });
  const plugin = { ...target, name: "example.greet", arguments: { who: "玩家" } };
  const reply = await router.callPlugin(plugin);
  assert.deepEqual(reply.structuredContent, plugin.arguments);
  assert.equal(reply.content[0].text, "玩家");
  await assert.rejects(router.callPlugin({ ...plugin, arguments: { who: 42 } }), /参数无效/);
  await assert.rejects(router.callPlugin({ ...plugin, name: "not.loaded" }), /没有此/);
  await assert.rejects(router.callPlugin({ ...plugin, name: "capture_game_window" }), /只允许/);
  await assert.rejects(router.callPlugin({ ...plugin, name: "reload_scripts" }), /只允许/);
  await assert.rejects(router.callPlugin({ ...plugin, sessionId: "client1" }), /1\.6\.5/);
  // 列完工具、准备发送 tools/call 时客户端重连，端口和 PID 都没变。
  listed = false;
  router.proxy = (selected, check, action) => withMcdk(selected, check, action, async () => {
    if (listed) bridges[1].connectionGeneration++;
    return [{ host: "127.0.0.1", port, pid: workers[1].session.pid }];
  });
  await assert.rejects(router.callPlugin(plugin), /stale/);
  assert.deepEqual(invoked, ["capture_game_window", "mc_input", "example.greet"]);
});
