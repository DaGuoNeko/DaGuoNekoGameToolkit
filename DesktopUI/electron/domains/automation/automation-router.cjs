const crypto = require("node:crypto");
const { profilesForDiscovery, engineCapabilities } = require("../client/engine-profiles.cjs");
const { inspectWindow, readinessCode, gameplayUIs } = require("./automation-observation.cjs");
const { settingsSchema, select, projectView } = require("./automation-config.cjs");
const { captureScene } = require("./automation-scene.cjs");
const { AssertionTracker } = require("./assertion-tracker.cjs");
const { worldLaunchInfo } = require("../reload/quick-test.cjs");
const { AUTO_IMPORT_PROFILE } = require("../../../shared/world-import-model.cjs");
const {
  validate,
  result,
  localMultiplayer,
  worldLaunchModes,
} = require("./automation-tools.cjs");
const { withMcdk } = require("./mcp-endpoint.cjs");
const { prepareInput, requireMcdk165, toolSource } = require("./mcdk-operations.cjs");
const { dimensionProbeCode, buildHeightProbeCode } = require("../worlds/terrain-runtime.cjs");
const { sharedSources } = require("../../../shared/source-sharing.cjs");
const { isolatedGameVersions } = require("../../host-isolation-support.cjs");
const { runContentCommand, resolveWorld } = require("../profiles/content-commands.cjs");
const { importModelBytes, prepareModelProject } = require("../profiles/model-projects.cjs");
const { readGeometry, readTexture } = require("../profiles/content-files.cjs");
const { captureEffect } = require("./effect-preview.cjs");
const { actionNames, dispatchAction } = require("./action-tools.cjs");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const launchOptions = ({ background }) => background === undefined ? {} : { background };
const terrainTools = {
  terrain_prepare: "prepare",
  terrain_start_source: "startSource",
  terrain_capture_source: "sourceSave",
  terrain_source_done: "sourceDone",
  terrain_start_target: "startTarget",
  terrain_preview: "preview",
  terrain_apply: "targetPaste",
  terrain_rollback: "revoke",
  terrain_verify_target: "verifyTarget",
};
const modelTools = {
  list_content: "content.scan",
  read_content: "content.scan",
  list_models: "content.list-models",
  read_geometry: "content.read-geometry",
  save_geometry: "content.save-geometry",
  create_model: "content.create-model",
  delete_model: "content.delete-model",
  list_textures: "content.list-textures",
  read_texture: "content.read-texture",
  save_texture: "content.save-texture",
  create_texture: "content.create-texture",
  list_animations: "content.list-animations",
  list_controllers: "content.list-controllers",
  read_controller: "content.read-controller",
  save_controller: "content.save-controller",
  create_controller: "content.create-controller",
  read_animation: "content.read-animation",
  save_animation: "content.save-animation",
  create_animation: "content.create-animation",
  delete_animation: "content.delete-animation",
  rename_animation: "content.rename-animation",
  duplicate_animation: "content.duplicate-animation",
  save_manifest: "content.save-manifest",
};
const modelWrites = new Set(Object.keys(modelTools).filter((name) => !["list_content", "read_content", "list_models", "read_geometry", "list_textures", "read_texture", "list_animations", "list_controllers", "read_controller", "read_animation"].includes(name)));
const skinWrites = new Set(["create_skin", "update_skin", "remove_skin"]);
const resultLimit = 20 * 1024 * 1024;
function bounded(value) {
  const payload = result(value);
  if (JSON.stringify(payload).length > resultLimit) throw Error("结果超过 MCP 返回上限，请缩小范围或在工具箱界面打开");
  return payload;
}
function boundedImage(dataUrl, meta) {
  const prefix = "data:image/png;base64,";
  if (typeof dataUrl !== "string" || !dataUrl.startsWith(prefix)) throw Error("无效的 PNG 文件");
  const payload = {
    content: [
      { type: "image", mimeType: "image/png", data: dataUrl.slice(prefix.length) },
      { type: "text", text: JSON.stringify(meta) },
    ],
  };
  if (JSON.stringify(payload).length > resultLimit) throw Error("图片超过 MCP 返回上限，请在工具箱界面打开");
  return payload;
}
function withoutPreview(row) {
  if (!row || typeof row !== "object") return row;
  const next = { ...row };
  delete next.preview;
  if (next.texture && typeof next.texture === "object") {
    const { preview, ...texture } = next.texture;
    next.texture = texture;
  }
  return next;
}
function summarizeContent(scan) {
  return {
    generatedAt: scan.generatedAt,
    summary: scan.summary,
    issues: scan.issues,
    limits: scan.limits,
    sources: scan.sources || [],
    packs: (scan.packs || []).map(({ assets, entries, languageMap, textureCatalog, ...pack }) => pack),
  };
}
// shortcut: 分页每次重新扫描，不缓存快照；内容目录很大时再做成有界快照。
function pageContent(scan, args) {
  const source = args.view === "files" ? scan.assets || [] : scan.entries || [];
  const query = typeof args.query === "string" ? args.query.toLowerCase() : "";
  let rows = source.map(withoutPreview);
  if (args.type) rows = rows.filter((row) => row.type === args.type);
  if (query) rows = rows.filter((row) => [row.identifier, row.label, row.relative, row.path, row.name].join("\n").toLowerCase().includes(query));
  const offset = args.offset || 0;
  const limit = args.limit || 50;
  return { total: rows.length, offset, limit, rows: rows.slice(offset, offset + limit) };
}
function assertionPhase(text) {
  if (/png|resource|texture|ImageHash|Empty resource/i.test(text || "")) return "resources";
  if (/UI|UITypes|layout|modifier/i.test(text || "")) return "ui";
  if (/sky|PSO|RenderMaterial|material/i.test(text || "")) return "render";
  return "unknown";
}
function blockingFile(text) {
  const m = /([A-Za-z]:[\\/][^\r\n ]+\.(?:png|json|jsonc|material|tga|jpg|jpeg))/i.exec(text || "");
  return m ? m[1].slice(0, 4096) : null;
}
class AutomationRouter {
  constructor({
    sessions,
    debug,
    worlds,
    store,
    joiner,
    profiles,
    gameOptions,
    runtime,
    onSettingsChanged,
    onDataChanged,
    inspectWindow: windowProbe = inspectWindow,
    captureWindow,
    renderPreview,
    captureToolbox,
    architecture,
    worldData,
    proxy = withMcdk,
    onError = () => {},
    modLibrary,
    contentIndex,
    studioRoot,
    version, buildId, processStatus,
    skins,
  }) {
    Object.assign(this, {
      sessions,
      debug,
      worlds,
      store,
      joiner,
      profiles,
      gameOptions,
      runtime,
      onSettingsChanged,
      onDataChanged,
      inspectWindow: windowProbe,
      captureWindow,
      renderPreview,
      captureToolbox,
      architecture,
      worldData,
      proxy,
      onError,
      modLibrary,
      contentIndex,
      studioRoot,
      version, buildId, processStatus,
      skins,
    });
    this.instanceId = crypto.randomUUID();
    this.launches = new Map();
    this.writes = new Map();
    this.busy = new Set();
    this.desktopInputBusy = false;
    this.captures = new Map();
    this.assertions = new AssertionTracker();
    this.writeQueue = Promise.resolve();
    this.operationQueue = Promise.resolve();
  }
  worker(id) {
    const worker = this.sessions.workers.find((w) => w.session?.id === id);
    if (!worker) throw Error("客户端不存在，请重新 list_clients");
    return worker;
  }
  bridge(worker, generation, ready = false) {
    if (!worker.session.running || worker.stopping)
      throw Error("客户端已结束或正在停止");
    const match = this.debug
      .snapshot()
      .sessions.find(
        (s) =>
          s.connected &&
          s.registrationId === worker.session.bridgeRegistrationId &&
          s.mcdkPid === worker.session.pid,
      );
    if (!match) throw Error("此客户端尚未连接 Host Bridge");
    return this.debug.session(match.id, generation, ready);
  }
  async mcdk(worker, generation, action, ready = false) {
    const { id, registrationId, mcdkPid, minecraftPid, stateSequence } =
      this.bridge(worker, generation, ready);
    const check = () => {
      const current = this.bridge(worker, generation, ready);
      if (!this.sessions.workers.includes(worker) || current.id !== id ||
          current.registrationId !== registrationId || current.mcdkPid !== mcdkPid ||
          current.minecraftPid !== minecraftPid || (action && current.stateSequence !== stateSequence))
        throw Error("WORLD_CHANGED：MCDK 目标已变化，请重新确认客户端");
    };
    return this.proxy(worker, check, action);
  }
  // 仅由 DebugController.reload 在来源、采样与拾取检查通过后调用。
  async reloadScripts({ sessionId, generation }) {
    const bridge = this.debug.session(sessionId, generation, true);
    const worker = this.sessions.workers.find(w =>
      w.session?.bridgeRegistrationId === bridge.registrationId && w.session.pid === bridge.mcdkPid,
    );
    if (!worker || this.bridge(worker, generation, true).id !== sessionId)
      throw Error("找不到此 Host Bridge 所属的 MCDK 客户端");
    requireMcdk165(worker);
    return this.mcdk(worker, generation, { name: "reload_scripts", arguments: {} }, true);
  }
  // 渲染器只能使用插件工具，不能通过插件调用入口执行内置工具。
  async callPlugin(args) {
    const worker = this.worker(args.sessionId);
    requireMcdk165(worker);
    if (toolSource(worker.session, args.name) !== "plugin")
      throw Error("此入口只允许调用插件工具");
    return this.call("call_client_mcdk_tool", args);
  }
  async input(worker, generation, envelope, postOnly) {
    const input = prepareInput(envelope, postOnly || worker.session.background === true);
    if (input.desktop && this.desktopInputBusy)
      throw Error("CLIENT_BUSY：另一个客户端正在使用桌面键鼠");
    if (input.desktop) this.desktopInputBusy = true;
    try {
      return await this.mcdk(worker, generation, {
        name: "mc_input", arguments: input.envelope,
      }, input.ready);
    } finally {
      if (input.desktop) this.desktopInputBusy = false;
    }
  }
  clients() {
    const bridges = this.debug.snapshot().sessions;
    return this.sessions.workers
      .filter((w) => w.session)
      .map((w) => {
        const s = w.session,
          b = bridges.find(
            (b) =>
              b.connected &&
              b.registrationId === s.bridgeRegistrationId &&
              b.mcdkPid === s.pid,
          );
        return {
          sessionId: s.id,
          profileName: s.profileName,
          playerName: s.userName,
          role: s.role,
          worldId: s.worldId,
          worldName: s.worldName,
          launchMode: s.role === "world" ? (s.quickTest ? "quick" : "profile") : null,
          launchHistoryError: s.launchHistoryError || null,
          quickTest: !!s.quickTest,
          storageMode: s.storageMode || "shared",
          isolationReason: s.isolationReason || null,
          engineVersion: s.engineVersion || null,
          engineDigest: s.engineDigest || null,
          engineProfile: s.engineProfile || null,
          engineCapabilities: this.sessions.isolation?.verification?.capabilities(s.engineProfile) ?? engineCapabilities(s.engineProfile),
          sourceRoots: s.sourceRoots || [],
          sharedSources: sharedSources(
            s.sourceRoots,
            this.sessions.workers.map((w) => w.session).filter(Boolean),
            s.id,
          ),
          running: s.running,
          launcherPid: s.pid,
          gamePid: b?.minecraftPid || s.minecraftPid || null,
          playerNameStatus: s.playerNameStatus,
          autoJoin: s.autoJoin || null,
          state: b?.state || (s.running ? "connecting" : "ended"),
          generation: b?.connectionGeneration ?? null,
          mcdkVersion: s.mcdkVersion || null,
          background: s.background === true,
          pluginCount: s.pluginCount ?? 0,
          capabilities: {
            logs: true,
            stop: !!s.running,
            code: !!(
              s.running &&
              b?.state === "game_ready" &&
              b.gameIpcConnected &&
              b.debugCapabilityEnabled
            ),
            mcdkConfigured:
              !!w.sourceSnapshot?.config.mcp_server_config?.enabled,
          },
          mcdkPort: w.sourceSnapshot?.config.mcp_server_config?.enabled
            ? w.sourceSnapshot.config.mcp_server_config.server_port || 19133
            : null,
        };
      });
  }
  async once(name, args, fn) {
    if (args.instanceId !== this.instanceId)
      throw Error(
        "工具箱已重启或 instanceId 错误，请先检查 list_clients 和 toolbox_status，不能直接重试启动",
      );
    const hash = crypto
      .createHash("sha256")
      .update(
        JSON.stringify([
          name,
          Object.keys(args)
            .sort()
            .map((k) => [k, args[k]]),
        ]),
      )
      .digest("hex");
    const old = this.launches.get(args.requestId);
    if (old) {
      if (old.hash !== hash) throw Error("requestId 已用于另一组启动参数");
      return old.promise;
    }
    // Never evict launch IDs: refusing after the cap is safer than replaying an old launch.
    if (this.launches.size >= 1000)
      throw Error("本次运行的 AI 启动请求已达 1000 条上限，请先检查现有客户端");
    const independent = !!args.sessionId || ["launch_client", "launch_world", "import_world", "clone_world", "recycle_world", "restore_world", "purge_world"].includes(name);
    const promise = (independent ? Promise.resolve() : this.operationQueue).then(fn);
    if (!independent) this.operationQueue = promise.catch(() => {});
    this.launches.set(args.requestId, { hash, promise });
    return promise;
  }
  async writeOnce(name, args, fn) {
    if (args.instanceId !== this.instanceId)
      throw Error("工具箱已重启或 instanceId 错误，请先检查 toolbox_status，不能直接重试这次写入");
    const hash = crypto.createHash("sha256").update(JSON.stringify([name, Object.keys(args).sort().map((k) => [k, args[k]])])) .digest("hex");
    const old = this.writes.get(args.requestId);
    if (old) {
      if (old.hash !== hash) throw Error("requestId 已用于另一组写入参数");
      return old.promise;
    }
    if (this.writes.size >= 1000) throw Error("本次运行的内容写入请求已达 1000 条上限");
    const promise = this.writeQueue.then(fn);
    this.writeQueue = promise.catch(() => {});
    this.writes.set(args.requestId, { hash, promise });
    return promise;
  }
  guard(worker, generation, sequence, gamePid) {
    const b = this.bridge(worker, generation);
    if ((sequence !== undefined && b.stateSequence !== sequence) || (gamePid !== undefined && b.minecraftPid !== gamePid))
      throw Error("WORLD_CHANGED：世界已切换或重载");
    return b;
  }
  async window(worker, bridge, assertionId) {
    const value = await this.inspectWindow(this.runtime, worker, bridge, assertionId);
    this.guard(worker, bridge.connectionGeneration, bridge.stateSequence, bridge.minecraftPid);
    return value;
  }
  noteAssertions(sessionId, bridge, snapshot) {
    return this.assertions.observe(sessionId, bridge, snapshot).map(assertion => ({
      ...assertion, assetLoadPhase: assertionPhase(assertion.text), blockingFile: blockingFile(assertion.text),
    }));
  }
  async readiness(args, includeWorldPath = false) {
    const worker = this.worker(args.sessionId), s = worker.session;
    const match = this.debug.snapshot().sessions.find(
      x => x.connected && x.registrationId === s.bridgeRegistrationId && x.mcdkPid === s.pid,
    );
    const b = match ? {...match} : null;
    if (args.generation !== undefined && b?.connectionGeneration !== args.generation)
      throw Object.assign(Error("游戏会话已更新，请刷新 generation"), { code: "STALE_GENERATION" });
    const state = {
      sessionId: s.id, generation: b?.connectionGeneration ?? null,
      gamePid: b?.minecraftPid || s.minecraftPid || null,
      running: !!s.running && !worker.stopping,
      state: b?.state || (s.running ? "connecting" : "ended"),
      stateSequence: b?.stateSequence ?? null,
      bridgeConnected: !!b, gameIpcConnected: b?.gameIpcConnected === true,
      debugCapabilityEnabled: b?.debugCapabilityEnabled === true,
      worldLoaded: null, playerLoaded: null, rendering: "unknown",
      window: null, assertions: [], blockers: [], ready: false,
      assetLoadPhase: "unknown", safeToCaptureScene: false,
      observedAt: new Date().toISOString(),
    };
    if (!state.running || !b) {
      state.blockers.push(state.running ? "BRIDGE_UNAVAILABLE" : "CLIENT_ENDED");
      return state;
    }
    try {
      const native = await this.window(worker, b);
      state.window = native.window;
      state.processCreatedAt = native.processCreatedAt;
      state.assertions = this.noteAssertions(s.id, b, native);
      if (state.assertions.length) {
        state.interactionState = "blocked_by_assertion";
        state.blockers.push("ASSERTION_PENDING");
        state.assetLoadPhase = state.assertions[0].assetLoadPhase;
        state.lastBlockingAssertionId = state.assertions.at(-1).id;
        if (state.assertions.some(a => a.repeated)) {
          state.blockers.push("REPEATED_ASSERTION");
          state.needsAttention = true;
        }
      } else state.assetLoadPhase = "unknown";
      if (!native.window) state.blockers.push("WINDOW_NOT_FOUND");
    } catch (error) {
      if (error.code === "STALE_GENERATION" && args.generation !== undefined) throw error;
      state.windowError = error.message;
      state.blockers.push("WINDOW_OBSERVATION_FAILED");
    }
    // 模态断言会堵住游戏线程；先查窗口，再决定是否发 Python 请求。
    if (!state.blockers.length && b.state === "game_ready" && b.gameIpcConnected && b.debugCapabilityEnabled) {
      try {
        const code = includeWorldPath ? readinessCode + "\n_result['worldPath']=clientlevel.get_level_path()" : readinessCode;
        const identity = await this.debug.code(b.id, b.connectionGeneration, code, true,
          () => this.guard(worker, b.connectionGeneration, b.stateSequence, b.minecraftPid));
        this.guard(worker, b.connectionGeneration, b.stateSequence, b.minecraftPid);
        state.worldLoaded = typeof identity?.world === "string" && identity.world.length > 0;
        state.playerLoaded = typeof identity?.playerId === "string" &&
          !["", "-1", "0"].includes(identity.playerId) &&
          Array.isArray(identity.position) && identity.position.length === 3 &&
          identity.position.every(Number.isFinite);
        state.world = identity?.world ?? null;
        if (includeWorldPath) state.worldPath = identity?.worldPath;
        state.playerId = identity?.playerId ?? null;
        state.position = identity?.position ?? null;
        state.topUI = identity?.topUI ?? null;
        if (!state.worldLoaded) state.blockers.push("WORLD_UNAVAILABLE");
        if (!state.playerLoaded) state.blockers.push("PLAYER_UNAVAILABLE");
        if (!gameplayUIs.includes(state.topUI))
          state.blockers.push("GAMEPLAY_UI_UNCONFIRMED");
      } catch (error) {
        if (error.code === "STALE_GENERATION" && args.generation !== undefined) throw error;
        state.identityError = error.message;
        state.blockers.push("GAME_PROBE_FAILED");
      }
    } else if (!state.blockers.length) state.blockers.push("DEBUG_NOT_READY");
    state.ready = state.blockers.length === 0 && state.worldLoaded === true && state.playerLoaded === true;
    state.safeToCaptureScene = state.ready && state.needsAttention !== true &&
      state.window?.visible === true && state.window.minimized === false;
    state.observedAt = new Date().toISOString();
    return state;
  }
  async runtimeDimensionProbe(args, buildHeight = false) {
    const worker = this.worker(args.sessionId);
    const session = worker.session, actual = session.actualWorldPath;
    const checkHost = () => {
      if (worker.session !== session || session.role !== "world" || session.storageMode !== "isolated" ||
          session.worldId !== args.worldId || !actual || session.actualWorldPath !== actual || session.externalDataRoot)
        throw Error("HEIGHT_PROBE_REQUIRES_ISOLATED_SESSION：请指定测试副本对应的独立存档主机");
    };
    if (buildHeight) checkHost();
    const ready = await this.readiness(args, buildHeight);
    if (!ready.playerId || (buildHeight && (!ready.ready || !ready.gamePid || ready.stateSequence == null)))
      throw Error("PLAYER_UNAVAILABLE：请先进入目标存档并确认游戏就绪");
    const b = { ...this.bridge(worker, args.generation, true) };
    if (buildHeight) await this.worlds.verifyTestCopy(args.worldId, actual, ready.worldPath);
    const guard = () => {
      if (buildHeight) checkHost();
      const current = this.guard(worker, args.generation, ready.stateSequence, ready.gamePid);
      if (current.id !== b.id) throw Error("WORLD_CHANGED：调试连接已切换");
    };
    guard();
    const code = buildHeight
      ? buildHeightProbeCode(ready.playerId, args.dimension, args.candidateY)
      : dimensionProbeCode(ready.playerId, args.dimension ?? null, args.candidateY || []);
    const value = await this.debug.code(b.id, b.connectionGeneration, code, false, guard);
    if (buildHeight && typeof value?.ok !== "boolean")
      throw Error("HEIGHT_PROBE_UNKNOWN：无法确认测试副本恢复结果，请检查存档，勿自动重试");
    return buildHeight && !value.ok ? { ...result(value), isError: true } : result(value);
  }
  async capture(args) {
    const worker = this.worker(args.sessionId);
    const b = { ...this.bridge(worker, args.generation) }, before = await this.window(worker, b);
    if (before.assertions.length) throw Error("ASSERTION_PENDING：请先读取断言");
    if (!this.captureWindow) throw Error("CAPTURE_BACKEND_UNAVAILABLE");
    const startedAt = new Date().toISOString();
    const frame = await this.captureWindow(before, worker, b);
    this.guard(worker, args.generation, b.stateSequence, b.minecraftPid);
    const after = await this.window(worker, b);
    const target = snapshot => {
      const { foreground, occluded, ...window } = snapshot.window || {};
      return JSON.stringify({pid:snapshot.pid,processCreatedAt:snapshot.processCreatedAt,window,assertions:snapshot.assertions});
    };
    if (target(after) !== target(before))
      throw Error("CAPTURE_TARGET_CHANGED：窗口、进程或断言状态已变化");
    if (!Buffer.isBuffer(frame.data) || frame.data.length > 16 * 1024 * 1024 ||
        frame.width !== before.window.width || frame.height !== before.window.height)
      throw Error("CAPTURE_INVALID_OR_RESIZED");
    const key = args.sessionId + ":" + args.generation + ":" + before.processCreatedAt;
    const captureId = crypto.createHash("sha256").update(frame.data).digest("hex");
    const previous = this.captures.get(key);
    const timestamp = frame.frameTimestampClock === "qpc_100ns" && Number.isSafeInteger(frame.frameTimestamp)
      && frame.frameTimestamp > 0 ? frame.frameTimestamp : null;
    const comparable = timestamp !== null && previous?.timestamp != null;
    if (comparable && timestamp <= previous.timestamp)
      throw Error("CAPTURE_STALE_FRAME：截图帧时间未前进，请核查目标窗口");
    this.captures.set(key, { captureId, timestamp:timestamp ?? previous?.timestamp });
    if (this.captures.size > 128) this.captures.delete(this.captures.keys().next().value);
    const sameAsPrevious = previous === undefined ? null : previous.captureId === captureId;
    if (args.requireChanged && sameAsPrevious !== false)
      throw Error("FRAME_CHANGE_UNCONFIRMED：没有基准帧或画面完全相同，不能区分静止画面和旧帧");
    return {
      content: [
        { type: "image", mimeType: "image/png", data: frame.data.toString("base64") },
        { type: "text", text: JSON.stringify({
          sessionId: args.sessionId, generation: args.generation, stateSequence: b.stateSequence,
          gamePid: b.minecraftPid, processCreatedAt: before.processCreatedAt,
          startedAt, capturedAt: new Date().toISOString(), captureId,
          width: frame.width, height: frame.height, originalResolution: frame.originalResolution !== false,
          window: after.window, backend: frame.backend,
          sameAsPrevious, frameTimestamp: frame.frameTimestamp, frameTimestampClock: frame.frameTimestampClock || null, freshness: comparable ? "newer_than_previous" : "unknown",
        }) },
      ],
    };
  }
  async call(name, args = {}) {
    const started = Date.now();
    let lockedSession, target;
    try {
      validate(name, args);
      target = {sessionId:args.sessionId, worldId:args.worldId, requestId:args.requestId};
      const mutating = args.sessionId && !["list_clients", "client_logs", "client_readiness", "wait_client_ready", "list_client_assertions", "list_client_mcdk_tools"].includes(name);
      if (mutating && this.busy.has(args.sessionId)) throw Error("CLIENT_BUSY：此会话已有自动化操作未完成");
      if (mutating) {
        this.busy.add(args.sessionId);
        lockedSession = args.sessionId;
      }
      const response = await this.dispatch(name, args);
      if (["create_project", "update_project", "import_world", "clone_world", "recycle_world", "restore_world", "purge_world", "import_bbmodel", "update_game_options"].includes(name))
        this.onDataChanged?.({method:name,projectId:args.projectId||null});
      return response;
    } catch (error) {
      error.activityLogged = true;
      const code = error.code || /^([A-Z][A-Z_]+)[:：]/.exec(error.message)?.[1];
      error.details = {...target, code, blockingPid:error.blockingPid, phase:error.phase, elapsedMs:error.elapsedMs ?? Date.now()-started};
      const level = ["CLIENT_BUSY", "WORLD_BUSY", "WORLD_CHANGED", "STALE_GENERATION"].includes(code) ? "warning" : "error";
      this.onError({ method: "mcp." + name, message:name === "execute_client_code" ? code || "游戏代码执行失败" : error.message || String(error),
        ...error.details, level });
      throw error;
    }
    finally { if (lockedSession) this.busy.delete(lockedSession); }
  }
  async dispatch(name, args) {
    if (actionNames.has(name)) return dispatchAction(this, name, args, result);
    if (Object.hasOwn(terrainTools, name) || name === "terrain_status") {
      if (!this.architecture) throw Error("当前实例未提供地形导入");
      if (args.instanceId !== this.instanceId) throw Error("工具箱实例已变化，请重新读取 toolbox_status");
      if (name === "terrain_status") return result(await this.architecture.call("status", args));
      return this.once(name, args, async () => result(await this.architecture.call(terrainTools[name], args)));
    }
    switch (name) {
      case "capture_skin_preview":
      case "capture_model_preview":
      case "capture_texture_preview":
      case "capture_animation_preview":
      case "capture_controller_preview":
        if (!this.renderPreview) throw Error("当前实例不支持效果图，请更新工具箱并重新连接");
        if (name === "capture_texture_preview" && !!args.modelPath !== !!args.identifier) throw Error("UV 预览须同时提供 modelPath 和 identifier");
        return captureEffect(name, args, this, this.renderPreview);
      case "capture_toolbox_window":
        if (!this.captureToolbox) throw Error("当前实例不支持工具箱截图");
        return this.captureToolbox();
      case "toolbox_status": {
        const verification = this.sessions.isolation?.verification;
        const local = verification?.localProfiles() || [];
        return result({
          online: true, version: this.version, buildId: this.buildId,
          ...(this.processStatus ? await this.processStatus() : {}),
          instanceId: this.instanceId,
          clients: this.clients(),
          pendingStarts: this.sessions.pendingStarts || [],
          hostVerification: verification?.current || null,
          launchRequests: this.launches.size,
          localMultiplayer,
          capabilities: {
            automationControlVersion: 2,
            assertionPolicy: "explicit_single_ignore",
            readiness: "layered_observation",
            capture: {backend:"windows_graphics_capture",originalResolution:true,frameTimestamp:true},
            effectPreview: { skin:true, model:true, texture:true, animation:true, controller:true, toolboxWindow:true, gameValidated:false },
            actionDesign: { format:1, views:["first","third"], capture:true, clientRequiresPack:true },
            autoJoin: !!this.joiner,
            worldLaunchModes,
            isolatedWorldHosts:
              !!this.sessions.isolation &&
              this.store.value.settings.IndependentWorlds !== false,
            isolatedHostGameVersions: this.sessions.isolation
              ? [...new Set([...isolatedGameVersions, ...local.map(p => p.version)])]
              : [],
            gameVersions: [...profilesForDiscovery(), ...local],
            autoJoinTransport: this.joiner ? "oreui" : null,
            autoJoinAssertionPolicy: this.joiner ? "pause_preserve" : null,
            terrainAutomation: {
              dimensionRuntimeProbe: true,
              buildHeightProbe: "isolated_test_copy_only",
              architectureImport: !!this.architecture,
              taskSessionControl: !!this.architecture,
              externalDataRoot: !!this.architecture,
            },
          },
        });
      }
      case "list_clients":
        return result({ clients: this.clients() });
      case "recycle_world":
      case "restore_world":
      case "purge_world":
        return this.once(name, args, async () => {
          const id = args.worldId;
          if (name === "purge_world") await this.worlds.purge([id], args.confirmed, args.name);
          else if (name === "restore_world") await this.worlds.restore(null,id);
          else await this.worlds.recycle(null,id,args.confirmed);
          return result({worldId:id, status:name === "purge_world" ? "deleted" : name === "restore_world" ? "restored" : "recycled"});
        });
      case "preview_world_launch":
        return result(await this.sessions.previewWorld(args.worldId, null, args.mode ?? "last").catch((error) => ({
          worldId: args.worldId, mode: "blocked", reason: error.message,
        })));
      case "list_launch_profiles":
        return result({
          profiles: this.store.value.projects.map((p) => ({
            id: p.id,
            name: p.name,
          })),
        });
      case "list_projects":
        return result({
          projects: this.store.value.projects.map((p) => ({
            id: p.id,
            name: p.name,
            root: p.root,
            baseDirectory: p.baseDirectory || p.root,
            profile: p.profile !== false,
          })),
        });
      case "read_project":
        if (!this.profiles) throw Error("当前工具箱未提供启动配置服务");
        return result(projectView(await this.profiles.read(args.projectId)));
      case "update_project":
        if (!this.profiles) throw Error("当前工具箱未提供启动配置服务");
        if (this.sessions.starting) throw Error("正在准备启动，请稍后保存配置");
        return result(
          projectView(await this.profiles.save(
            args.projectId,
            args.revision,
            args.patch,
          )),
        );
      case "read_settings": {
        await this.store.queue;
        return result({ settings: select(this.store.value.settings, settingsSchema), revision:await this.store.settingsRevision() });
      }
      case "update_settings": {
        const next = await this.store.updateSettings(args.patch, args.revision);
        if (this.onSettingsChanged) await this.onSettingsChanged(next, args.patch);
        return result({ settings: select(next.settings, settingsSchema), revision:await this.store.settingsRevision() });
      }
      case "read_game_options":
        if (!this.gameOptions) throw Error("当前工具箱未提供游戏设置服务");
        return result(await this.gameOptions.snapshot());
      case "update_game_options":
        if (!this.gameOptions) throw Error("当前工具箱未提供游戏设置服务");
        return result(
          await this.gameOptions.save(args.revision, args.overrides),
        );
      case "import_world":
      case "clone_world":
        return this.once(name, args, async () => {
          const world = await this.worlds.importWorld(
            args.profileId || AUTO_IMPORT_PROFILE,
            args.name,
            args.source,
            args.mode || "copy",
            name === "clone_world" ? args.worldId : undefined,
            { testCopy: name === "clone_world" && args.testCopy === true },
          );
          return result({
            world,
            instanceId: this.instanceId,
            requestId: args.requestId,
          });
        });
      case "create_project":
        return this.once(name,args,async()=>result(projectView(await this.profiles.create(args.name,args.copyId))));
      case "inspect_world_source":
        return result(await this.worlds.inspectSource(args.source));
      case "validate_world_assets":
        return bounded(await this.sessions.inspectWorldAssets(args.worldId));
      case "inspect_world_packs":
        return result(await this.worlds.inspectPackHealth(args.worldId));
      case "list_worlds": {
        const value = await this.worlds.list();
        return result({
          worlds: value.worlds.map((w) => ({
            id: w.id,
            name: w.name,
            profileId: w.profileId,
            ...worldLaunchInfo(w),
            deletedAt: w.deletedAt,
            deleted: !!w.deleted,
            copying: !!w.copying,
            testCopyOf: w.testCopy?.sourceWorldId ?? null,
            linked: !!w.linkedPath,
            purging: !!w.purging,
            ready: !!w.ready,
            error: w.error || null,
          })),
        });
      }
      case "scan_world_data":
      case "read_world_data":
      case "world_data_scan_state":
      case "compare_world_data": {
        if (!this.worldData) throw Error("当前实例不支持离线世界数据读取");
        const operation = name === "scan_world_data" ? "scan" : name === "read_world_data" ? "query" : name === "compare_world_data" ? "compare" : args.cancel ? "cancel" : "state";
        return result(await this.worldData(operation, args));
      }
      case "launch_joined_client":
        return this.once(name, args, async () => {
          if (!this.joiner) throw Error("此工具箱实例未提供自动联机服务");
          const id = await this.joiner.launch(
            args.hostSessionId,
            args.playerName,
            launchOptions(args),
          );
          return result({
            client: this.clients().find((c) => c.sessionId === id),
            instanceId: this.instanceId,
            requestId: args.requestId,
          });
        });
      case "launch_client":
      case "launch_world": {
        const operation = this.once(name, args, async () => {
          let state;
          if (name === "launch_world") {
            state = await this.sessions.start(null, args.worldId, null, {
              debug: true, ...launchOptions(args), worldMode: args.mode ?? "last",
            });
          } else {
            if (args.mode === "profile" && !args.profileId)
              throw Error("profile 模式需要 profileId");
            if (args.mode !== "profile" && args.profileId)
              throw Error("仅 profile 模式可传 profileId");
            state = await this.sessions.start(
              args.mode === "profile" ? args.profileId : null,
              null,
              args.mode === "profile" ? null : { userName: args.playerName },
              { debug: args.mode !== "blank", playerName: args.playerName, ...launchOptions(args) },
            );
          }
          return result({
            client: this.clients().find(
              (c) => c.sessionId === state.selectedSession,
            ),
            instanceId: this.instanceId,
            requestId: args.requestId,
          });
        });
        // 首次双主机验收可能比 MCP 请求更久。保留原请求对应的唯一启动操作。
        if (!this.sessions.isolation?.verification) return operation;
        let timer;
        try {
          const pending = new Promise(resolve => {
            timer = setTimeout(() => {
              resolve(result({
                pending: true,
                instanceId: this.instanceId, requestId: args.requestId,
                message: "启动请求仍在排队或处理中。请用相同的请求参数和 requestId 查询启动结果。",
              }));
            }, 20000);
          });
          return await Promise.race([operation, pending]);
        } finally { clearTimeout(timer); }
      }
      case "client_logs": {
        const worker = this.worker(args.sessionId);
        const game = args.channel === "game" ? this.sessions.gameLogs?.snapshot(args.sessionId) : null;
        if (args.channel === "game" && !game) throw Error("当前实例未提供原版日志采集");
        const all = game ? game.logs : worker.logs;
        return result({
          sessionId: args.sessionId,
          ...(game ? {channel:"game",phase:game.phase,message:game.message,error:game.error,
            retryAt:game.retryAt, failure:game.failure} : {}),
          oldestId: all[0]?.id,
          latestId: all.at(-1)?.id,
          truncated:
            args.afterId !== undefined &&
            all.length > 0 &&
            args.afterId < all[0].id - 1,
          logs: all
            .filter((l) => args.afterId === undefined || l.id > args.afterId)
            .slice(-(args.limit || 200)),
        });
      }
      case "close_client":
        this.joiner?.cancel(args.sessionId);
        await this.sessions.stop(args.sessionId);
        return result({
          client: this.clients().find((c) => c.sessionId === args.sessionId),
        });
      case "remove_client":
        await this.sessions.remove(args.sessionId);
        this.assertions.forget(args.sessionId);
        return result({ removed: args.sessionId });
      case "execute_client_code": {
        const b = this.bridge(
          this.worker(args.sessionId),
          args.generation,
          true,
        );
        return result(
          await this.debug.code(
            b.id,
            args.generation,
            args.code,
            args.side === "client",
          ),
        );
      }
      case "reload_client": {
        const b = this.bridge(
          this.worker(args.sessionId),
          args.generation,
          true,
        );
        const value = await this.debug.reload({
          sessionId: b.id,
          generation: args.generation,
          action: args.action,
          confirmed: args.confirmed,
        });
        return args.action === "mcdk_scripts" ? value : result(value);
      }
      case "client_input": {
        const worker = this.worker(args.sessionId);
        requireMcdk165(worker);
        return this.input(worker, args.generation, { op: args.op, args: args.args ?? {} }, true);
      }
      case "list_client_mcdk_tools": {
        const worker = this.worker(args.sessionId);
        const { tools } = await this.mcdk(worker, args.generation, null);
        return result({ tools: tools.map(tool => ({
          ...tool, source: toolSource(worker.session, tool.name),
        })) });
      }
      case "call_client_mcdk_tool": {
        const worker = this.worker(args.sessionId);
        if (/reload|restart/i.test(args.name))
          throw Error("重载请使用 reload_client，以保留采样、拾取与确认保护");
        if (args.name === "mc_input" && worker.session.mcdkVersion === "1.6.5")
          return this.input(worker, args.generation, args.arguments, false);
        const steps = args.arguments.args?.steps;
        if (args.name === "mc_input" && (args.arguments.args?.delivery === "post" ||
            args.arguments.op === "/turn" || (Array.isArray(steps) && steps.some(step => step?.do === "turn"))))
          throw Error("后台输入与视角控制需要内置 MCDK 1.6.5");
        return this.mcdk(worker, args.generation, {
          name: args.name, arguments: args.arguments,
        });
      }
      case "client_readiness": {
        const state = await this.readiness(args);
        const worker = this.worker(args.sessionId);
        const session = worker.session;
        const allowed = this.sessions.isolation?.verification?.capabilities(session.engineProfile) ?? engineCapabilities(session.engineProfile);
        const observed = {debug:state.gameIpcConnected && state.debugCapabilityEnabled,
          player:state.playerLoaded, world:state.worldLoaded, window:!!state.window,
          localJoin:session.autoJoin?.phase || null,
          isolated:session.storageMode === "isolated" && !!session.isolationRoot};
        return result({...state,engine:{digest:session.engineDigest || null,allowed,observed}});
      }
      case "wait_client_ready": {
        const end = Date.now() + (args.timeoutMs ?? 30000);
        let last, generation = args.generation;
        do {
          last = await this.readiness({ ...args, generation });
          generation ??= last.generation ?? undefined;
          if (last.ready) return result({ ...last, timedOut: false });
          if (!last.running || last.assertions.length || last.needsAttention) return result({ ...last, timedOut: false });
          if (Date.now() >= end) break;
          await sleep(Math.min(args.pollMs ?? 1000, Math.max(1, end - Date.now())));
        } while (Date.now() < end);
        return result({ ...last, timedOut: true });
      }
      case "list_client_assertions": {
        const worker = this.worker(args.sessionId), b = this.bridge(worker, args.generation);
        const native = await this.window(worker, b);
        const assertions = this.noteAssertions(args.sessionId, b, native);
        return result({
          sessionId: args.sessionId, generation: b.connectionGeneration,
          processCreatedAt: native.processCreatedAt, assertions,
          observedAt: new Date().toISOString(),
        });
      }
      case "resolve_client_assertion": {
        const worker = this.worker(args.sessionId), b = { ...this.bridge(worker, args.generation) };
        const before = await this.window(worker, b);
        const current = this.noteAssertions(args.sessionId, b, before).find(a => a.id === args.assertionId);
        if (!current || !current.canIgnore)
          throw Error("ASSERT_CHANGED_OR_IGNORE_UNSUPPORTED");
        const nativeId = this.assertions.reserve(args.sessionId, args.assertionId);
        const sent = await this.window(worker, b, nativeId);
        if (!sent.ignoreDispatched) throw Error("ASSERT_IGNORE_RESULT_UNKNOWN");
        const after = await this.window(worker, b);
        const assertions = this.noteAssertions(args.sessionId, b, after);
        return result({
          sessionId: args.sessionId, generation: args.generation, assertionId: args.assertionId,
          dispatched: true, resolved: !after.assertions.some(a => a.id === nativeId),
          method: "dialog_command", assertions, worldReady: null,
          interactionState: assertions.length ? "blocked_by_assertion" : "recheck_readiness",
        });
      }
      case "capture_client_window":
        return this.capture(args);
      case "capture_scene":
        return this.once(name, args, () => captureScene(this, args));
      case "probe_dimension_runtime":
        return this.once(name, args, () => this.runtimeDimensionProbe(args, false));
      case "probe_build_height":
        return this.once(name, args, () => this.runtimeDimensionProbe(args, true));
      case "import_bbmodel":
        return this.writeOnce(name,args,async () => result(await importModelBytes(Buffer.from(JSON.stringify(args.project)),this.studioRoot)));
      case "export_bbmodel": {
        const root = (await resolveWorld(this.worlds,args.worldId))?.root;
        const read = () => readGeometry(this.modLibrary,args.path,root,this.studioRoot);
        const doc = await read();
        const geometry = doc.geometries.find(g => g.identifier === args.identifier);
        if (!geometry || doc.revision !== args.revision) throw Error("模型已变化，请重新读取");
        const texture = args.texturePath ? await readTexture(this.modLibrary,args.texturePath,root,this.studioRoot) : null;
        const data = await prepareModelProject(this.modLibrary,{...geometry,path:doc.path,texture:texture?.dataUrl},root,this.studioRoot);
        if ((await read()).revision !== doc.revision || (texture && (await readTexture(this.modLibrary,args.texturePath,root,this.studioRoot)).revision !== texture.revision))
          throw Error("导出期间模型或贴图已变化，请重新读取");
        return bounded({project:JSON.parse(data.toString("utf8")),revision:doc.revision});
      }
      case "list_content":
      case "read_content":
      case "list_models":
      case "read_geometry":
      case "save_geometry":
      case "create_model":
      case "delete_model":
      case "list_textures":
      case "read_texture":
      case "save_texture":
      case "create_texture":
      case "list_animations":
      case "list_controllers":
      case "read_controller":
      case "save_controller":
      case "create_controller":
      case "read_animation":
      case "save_animation":
      case "create_animation":
      case "delete_animation":
      case "rename_animation":
      case "duplicate_animation":
      case "save_manifest":
        return modelWrites.has(name) ? this.writeOnce(name, args, () => this.modelTool(name, args)) : this.modelTool(name, args);
      case "list_skins":
      case "list_skin_targets":
      case "read_skin":
      case "create_skin":
      case "update_skin":
      case "remove_skin":
        return skinWrites.has(name) ? this.writeOnce(name, args, () => this.skinTool(name, args)) : this.skinTool(name, args);
      default:
        throw Error("此操作由 stdio 桥接器处理");
    }
  }
  async modelTool(name, args) {
    if (!this.modLibrary || !this.contentIndex || !this.studioRoot) throw Error("当前实例不支持模组内容与模型");
    const value = await runContentCommand(modelTools[name], args, {
      sessions: this.sessions,
      modLibrary: this.modLibrary,
      contentIndex: this.contentIndex,
      worlds: this.worlds,
      studioRoot: this.studioRoot,
    });
    if (name === "list_content") return bounded(summarizeContent(value));
    if (name === "read_content") return bounded(pageContent(value, args));
    if (name === "read_texture") return boundedImage(value.dataUrl, { path: value.path, revision: value.revision, layers: value.layers });
    return bounded(value);
  }
  async skinTool(name, args) {
    if (!this.skins) throw Error("当前实例不支持 NPC 皮肤");
    if (name === "list_skins") return bounded(await this.skins.list());
    if (name === "list_skin_targets") return bounded({ targets: this.skins.targets() });
    if (name === "read_skin") return boundedImage(await this.skins.image(args.id), { id: args.id });
    if (name === "create_skin") return bounded(await this.skins.create(args));
    if (name === "update_skin") return bounded(await this.skins.update(args.id, args));
    if (name === "remove_skin") return bounded(await this.skins.remove(args.id));
    throw Error("未知的皮肤操作");
  }
}
module.exports = { AutomationRouter };
