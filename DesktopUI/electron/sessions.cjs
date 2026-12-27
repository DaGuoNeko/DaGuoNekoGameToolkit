const fs = require("node:fs/promises"),
  path = require("node:path"),
  crypto = require("node:crypto");
const { EventEmitter } = require("node:events");
const { Launcher, validateConfig, atomicWrite } = require("./services.cjs");
const { SessionHistory } = require("./domains/game/history.cjs");
const { resolvePaths, profileDefaults } = require("./domains/profiles/profiles.cjs");
const { discoverGames } = require("./domains/game/discovery.cjs");
const { folderFor } = require("./domains/worlds/world-path.cjs");
const { reloadDefaults } = require("./domains/reload/reload-options.cjs");
const { menuPlayerName } = require("./domains/client/menu-name.cjs");
const { allocateMcp } = require("./domains/automation/mcp-endpoint.cjs");
const { normalizeActions } = require("./domains/worlds/world-actions.cjs");
const { applyWindowSize } = require("./window-size.cjs");
const { quickTestMods, worldLaunchInfo, resolveWorldMode, savedQuickTest, assertLaunchSelection } = require("./domains/reload/quick-test.cjs");
const { sourceSelection } = require("./domains/reload/reload-sources.cjs");
const { inspectEngine } = require("./domains/client/engine-profiles.cjs");
const { MCDK_VERSION, MCDK_TRACY_HASH } = require("./mcdk-runtime.cjs");
const { assertLaunchVersion } = require("./domains/worlds/world-version-policy.cjs");
class Sessions extends EventEmitter {
  constructor(
    store,
    runtime,
    {
      bridge,
      worlds,
      profiles,
      modLibrary,
      gameOptions,
      isolation,
      mcdkPlugins,
      menuName,
      detectPids,
      discover = discoverGames,
      engineInfo = inspectEngine,
      launcherOptions = {},
      onError = () => {},
    } = {},
  ) {
    super();
    Object.assign(this, {
      store,
      runtime,
      bridge,
      worlds,
      profiles,
      modLibrary,
      gameOptions,
      isolation,
      mcdkPlugins,
      menuName,
      detectPids,
      discover,
      engineInfo,
      launcherOptions,
      onError,
    });
    this.workers = [];
    this.selected = "";
    this.starting = false;
    this.startQueue = Promise.resolve();
    this.pendingStarts = [];
    this.epoch = 0;
    this.revision = 0;
    const history = new SessionHistory(
      path.join(path.dirname(store.file), "logs"),
      () => {},
    );
    this.archive = history;
    this.historyQueue = Promise.resolve();
    this.history = {
      directory: history.directory,
      list: async (channel) =>
        (await this.historyArchive(channel).list()).map((entry) => ({
          ...entry,
          canDelete: !this.historyActive(entry.id),
        })),
      read: (id, channel) => this.historyWriter(id, channel).read(id),
      query: (id, channel, options) =>
        this.historyWriter(id, channel).query(id, options),
      entry: async (id, channel, entryId) => {
        if (!Number.isSafeInteger(entryId) || entryId < 1)
          throw Error("无效日志行号");
        return (
          await this.historyWriter(id, channel).query(
            id,
            { before: entryId + 1 },
            1,
          )
        ).logs.find((entry) => entry.id === entryId);
      },
      export: (id, target, channel) =>
        this.historyWriter(id, channel).export(id, target),
    };
  }
  historyArchive(channel = "script") {
    if (channel === "script") return this.archive;
    if (channel === "game" && this.gameLogs) return this.gameLogs.archive;
    throw Error("无效日志类型");
  }
  historyWriter(id, channel = "script") {
    const archive = this.historyArchive(channel);
    return (
      (channel === "game"
        ? this.gameLogs.records.get(id)?.history
        : this.workers.find((w) => w.session?.id === id)?.history) || archive
    );
  }
  historyActive(id) {
    return (
      this.starting ||
      this.workers.some(
        (w) =>
          w.session?.id === id &&
          (w.session.running || w.starting || w.stopping),
      )
    );
  }
  async previewHistoryDeletion(id, channel) {
    const archive = this.historyArchive(channel);
    if (this.starting) throw Error("正在启动游戏，请稍后清理历史日志");
    const candidates =
      id === undefined ? await archive.deletionCandidates() : [id];
    const ids = [];
    let bytes = 0,
      skipped = 0;
    for (const target of candidates) {
      if (this.historyActive(target)) {
        skipped++;
        continue;
      }
      const files = await archive.deletionFiles(target);
      if (!files.length) continue;
      ids.push(target);
      bytes += files.reduce((sum, f) => sum + f.bytes, 0);
    }
    return { ids, bytes, skipped };
  }
  deleteHistory(ids, confirmed, channel = "script") {
    const operation = this.historyQueue.then(async () => {
      const archive = this.historyArchive(channel);
      if (confirmed !== true) throw Error("请确认永久删除历史日志");
      if (!Array.isArray(ids) || !ids.length || ids.length > 50000)
        throw Error("请选择有效的历史日志");
      const targets = [...new Set(ids)];
      for (const id of targets) archive.file(id);
      const deleted = [],
        skipped = [],
        errors = [];
      for (const id of targets) {
        if (this.historyActive(id)) {
          skipped.push(id);
          continue;
        }
        const worker = this.workers.find((w) => w.session?.id === id);
        try {
          if (channel === "game") await this.gameLogs.finish(id);
          else await worker?.history.finish();
          if (this.historyActive(id)) {
            skipped.push(id);
            continue;
          }
          await archive.remove(id);
          deleted.push(id);
          if (channel === "game") {
            this.gameLogs.clear(id);
            if (worker) worker.session.gameHistoryDeleted = true;
          } else if (worker) {
            worker.session.historyDeleted = true;
            if (this.current === worker) this.epoch++;
            worker.clearLogs();
          }
        } catch (error) {
          errors.push({ id, message: error.message });
        }
      }
      this.publish();
      return { deleted, skipped, errors };
    });
    this.historyQueue = operation.catch(() => {});
    return operation;
  }
  get current() {
    return (
      this.workers.find((w) => w.session?.id === this.selected) ||
      this.workers.at(-1)
    );
  }
  get session() {
    return this.current?.session || null;
  }
  get logs() {
    return this.current?.logs || [];
  }
  get stopping() {
    return this.workers.some((w) => w.stopping);
  }
  get hasRunning() {
    return this.workers.some((w) => w.session?.running);
  }
  get historyError() {
    return this.current?.historyError || "";
  }
  state() {
    const value = this.current?.state() || { session: null, logs: [] };
    return {
      ...value,
      sessions: this.workers
        .filter((w) => w.session)
        .map((w) => ({ ...w.session, child: undefined })),
      selectedSession: this.session?.id || "",
      epoch: this.epoch,
      revision: this.revision,
      starting: this.starting,
      stopping: this.stopping,
      hostVerification: this.isolation?.verification?.current || null,
      pendingStarts: this.pendingStarts.map((entry) => ({ ...entry })),
    };
  }
  publish() {
    this.revision++;
    this.emit("state", this.state());
  }
  select(id) {
    if (!this.workers.some((w) => w.session?.id === id))
      throw Error("游戏会话不存在");
    this.selected = id;
    this.epoch++;
    this.publish();
    return this.state();
  }
  profileRunning(id) {
    return this.workers.some(
      (w) => (w.session?.running || w.stopping) && w.session?.projectId === id,
    );
  }
  gameIsRunning(file) {
    return Launcher.prototype.gameIsRunning.call(this, file);
  }
  log(stream, text) {
    this.current?.log(stream, text);
  }
  clearLogs(id) {
    this.worker(id).clearLogs();
    this.epoch++;
    this.publish();
    return this.state();
  }
  async blankGame() {
    const runningWorld = this.workers.find(
      (w) => w.session?.running && w.session.worldId,
    );
    const candidates = [
      runningWorld?.sourceSnapshot.config.game_executable_path,
    ];
    const usable = async (file) => {
      if (!file || !path.isAbsolute(file) || !/\.exe$/i.test(file))
        return false;
      try {
        return (await fs.stat(file)).isFile();
      } catch (e) {
        if (!["ENOENT", "ENOTDIR"].includes(e.code)) throw e;
        return false;
      }
    };
    if (this.store.value.settings.GamePath) {
      if (await usable(this.store.value.settings.GamePath))
        return this.store.value.settings.GamePath;
      throw Error("全局游戏程序不存在，请在设置中重新选择");
    }
    for (const file of candidates) if (await usable(file)) return file;
    for (const worker of this.workers.slice().reverse()) {
      const file = worker.sourceSnapshot?.config.game_executable_path;
      if (await usable(file)) return file;
    }
    for (const p of this.store.value.projects) {
      const snapshot = await this.store.readProject(p.id);
      if (!snapshot.config?.game_executable_path) continue;
      const file = path.resolve(
        p.baseDirectory || p.root,
        snapshot.config.game_executable_path,
      );
      if (await usable(file)) return file;
    }
    const result = await this.discover();
    if (result.games.length) return result.games[0].path;
    throw Error("没有找到游戏程序。请在工具箱设置中选择全局游戏程序。");
  }
  startBlank(userName) {
    if (
      typeof userName !== "string" ||
      !userName.trim() ||
      [...userName.trim()].length > 32 ||
      /[\x00-\x1f\x7f]/.test(userName)
    )
      return Promise.reject(Error("玩家名应为 1–32 个字符，不能包含控制字符"));
    return this.start(null, null, { userName: userName.trim() });
  }
  enqueueStart(worldId, task, profileId = null, verifyHost = false) {
    if (this.closed) return Promise.reject(Error("工具箱正在关闭，不能启动游戏"));
    const entry = { worldId, phase: "queued", ...(profileId ? { profileId } : {}) };
    if (verifyHost) entry.verifyHost = true;
    this.pendingStarts.push(entry);
    this.publish();
    const operation = this.startQueue.then(async () => {
      if (this.closed) throw Error("工具箱正在关闭，不能启动游戏");
      entry.phase = "preparing";
      this.publish();
      return task();
    }).finally(() => {
      this.pendingStarts = this.pendingStarts.filter((candidate) => candidate !== entry);
      this.publish();
    });
    this.startQueue = operation.catch(() => {});
    return operation;
  }
  start(profileId, worldId = null, blank = null, automation = null, worlds = this.worlds) {
    // 等待目标操作时不占用索引队列，也不发布 starting，避免互相等待。
    const prepare = () => this.startPrepared(profileId, worldId, blank, automation, worlds);
    const task = () => worldId && worlds?.withWorldLock
      ? worlds.withWorldLock(worldId, prepare) : prepare();
    if (this.restartReservation && automation?.restartReservation === this.restartReservation)
      return task();
    return this.enqueueStart(worldId, task, profileId);
  }
  runningWorlds(excludingSessionId) {
    return this.workers.map((w) => w.session).filter(
      (s) => s?.running && s.worldId && s.id !== excludingSessionId,
    );
  }
  assertWorldCanStart(worldId, running) {
    if (running.some((s) => s.worldId === worldId))
      throw Error("已有存档主机正在运行此地图，请勿重复启动同一存档");
    if (!this.isolation && running.length)
      throw Error("已有存档正在运行；当前启动环境未提供独立主机隔离");
    const sharedWorld = running.find((s) => s.storageMode !== "isolated");
    if (sharedWorld)
      throw Error(
        `存档“${sharedWorld.worldName || sharedWorld.worldId}”正以共享兼容模式运行，不能同时启动其他主存档。请先保存并退出该存档，再使用已适配的游戏和内置启动器重新启动；开启独立主机不会改变已经运行的会话`,
      );
  }
  resolveGame(launchConfig, profile, roomGame = "") {
    if (roomGame && (typeof roomGame !== "string" || !path.isAbsolute(roomGame)))
      throw Error("开房游戏版本路径无效");
    const gameSource = roomGame ? "explicit" : launchConfig.game_executable_path.trim() ? "profile" : "global";
    const selectedGame = roomGame || launchConfig.game_executable_path.trim() || this.store.value.settings.GamePath;
    if (!selectedGame)
      throw Error("请先在设置中选择全局游戏程序，或在此启动配置中单独指定");
    if (gameSource === "global" && !path.isAbsolute(selectedGame))
      throw Error("全局游戏程序路径无效，请在设置中重新选择");
    return {
      gameSource,
      config: resolvePaths({ ...launchConfig, game_executable_path: selectedGame }, profile.baseDirectory || profile.root),
    };
  }
  async configureWorld(world, config, profile) {
    const projectRoot = world.projectRoot || profile.baseDirectory || profile.root;
    let source = world.sourcePath ? path.resolve(projectRoot, world.sourcePath) : null;
    if (world.sourcePath === "auto") {
      source = null;
      try {
        if ((await fs.stat(path.join(projectRoot, "level.dat"))).isFile()) source = projectRoot;
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
    }
    return {
      ...config,
      ...world.options,
      world_name: world.name,
      world_folder_name: folderFor(world.id),
      world_source_path: source,
      auto_join_game: true,
      reset_world: false,
    };
  }
  async assessWorld(config, launcher, running) {
    const assessment = this.isolation?.assess
      ? await this.isolation.assess(config, launcher, this.store.value.settings.IndependentWorlds !== false)
      : { reason: this.isolation ? null : "当前启动环境未提供独立主机隔离" };
    if (assessment.reason && running.length && assessment.hostVerification?.status !== "pending")
      throw Error("无法同时启动此主存档：" + assessment.reason + "。当前运行：" +
        running.map((s) => s.worldName || s.worldId).join("、"));
    await this.isolation?.validateLauncher?.(launcher);
    return assessment;
  }
  async checkMcdkTools() {
    const file = path.join(path.dirname(this.runtime), "mcdev-tracy-bridge.dll");
    if (await this.isolation.digest(file) !== MCDK_TRACY_HASH)
      throw Error("内置 MCDK 性能组件校验失败，请完整解压新版工具箱");
  }
  verifyHost(file) {
    return this.enqueueStart(null, async () => {
      const settings = this.store.value.settings;
      if (!file || file !== settings.GamePath)
        throw Error("请先保存要验证的默认游戏程序");
      if (this.hasRunning || this.stopping || this.restartReservation)
        throw Error("请在游戏全部退出后再单独验证");
      this.starting = true;
      this.publish();
      try {
        const launcher = settings.LauncherPath || this.runtime;
        const assessment = await this.assessWorld({game_executable_path:file}, launcher, []);
        if (!assessment.hostVerification) throw Error(assessment.reason || "此版本不需要本机验证");
        const engine = await this.engineInfo(file);
        if (assessment.gameHash !== engine.digest) throw Error("游戏程序已变化，请重新选择");
        const result = await this.isolation.verification.verify(engine, () => this.publish());
        if (!result.profile.isolatedHost) throw Error(result.profile.hostVerification.message);
        return result;
      } finally {
        this.starting = false;
        this.publish();
      }
    }, null, true);
  }
  quickSnapshot(mods, id, root) {
    return {
      project: { id, name: "快速测试（默认参数）", root },
      revision: null,
      exists: true,
      config: {
        ...profileDefaults(),
        included_mod_dirs: mods,
        include_debug_mod: true,
        mcp_server_config: { enabled: true },
      },
    };
  }
  async previewWorld(worldId, replacement = null, mode = "profile") {
    await this.store.queue;
    await this.profiles?.queue.catch(() => {});
    const running = this.runningWorlds(replacement?.sessionId);
    this.assertWorldCanStart(worldId, running);
    const world = this.worlds.find(await this.worlds.read(), null, worldId);
    const info = await this.worlds.inspect(world);
    if (info.deleted || world.copying || (info.present && !info.ready) || (world.linkedPath && !info.ready))
      throw Error("存档目录不可用，请检查是否已移动或复制完成");
    const profileId = world.profileId || world.projectId;
    const launchMode = replacement ? mode : resolveWorldMode(world, mode);
    let snapshot = replacement?.snapshot;
    if (!snapshot) {
      if (launchMode === "quick") {
        const { mods } = await savedQuickTest(this.modLibrary, world.quickTestModIds);
        snapshot = this.quickSnapshot(mods, null, path.dirname(this.store.file));
      } else {
        if (!profileId) throw Error("存档未绑定启动配置");
        snapshot = await (this.profiles ? this.profiles.read(profileId) : this.store.readProject(profileId));
      }
    }
    if (!(replacement?.config || snapshot.config)) throw Error(snapshot.error || "存档未绑定可用的启动配置");
    const profile = snapshot.project || this.store.project(profileId);
    const { config, gameSource } = this.resolveGame(replacement?.config || snapshot.config, profile);
    const engine = await this.engineInfo(config.game_executable_path);
    const launcher = this.store.value.settings.LauncherPath || this.runtime;
    const assessment = await this.assessWorld(await this.configureWorld(world, config, profile), launcher, running);
    if (replacement && assessment.hostVerification?.status === "passed")
      await this.isolation.verification.checkRuntime();
    if (replacement && this.mcdkPlugins && !this.store.value.settings.LauncherPath) {
      await this.mcdkPlugins.declarations();
      if (config.mcp_server_config?.enabled || this.store.value.settings.McdkToolsEnabled ||
          this.worker(replacement.sessionId).launchSource?.debug)
        await this.checkMcdkTools();
    }
    if (replacement && running.length && assessment.hostVerification?.status === "pending")
      throw Error("新版游戏尚未完成独立主机验证，已保留原会话。请先完成验证再与其他存档同时运行");
    if (info.present) await assertLaunchVersion(info.path, engine.version);
    return { worldId, gameSource, launchMode, ...worldLaunchInfo(world),
      engineVersion: engine.version, engineCapabilities:engine.capabilities,
      hostVerification: assessment.hostVerification || null,
      mode: assessment.reason ? "shared" : "isolated", reason: assessment.reason };
  }
  async inspectWorldAssets(worldId) {
    await this.store.queue;
    await this.profiles?.queue.catch(() => {});
    const world = this.worlds.find(await this.worlds.read(), null, worldId);
    const profileId = world.profileId || world.projectId;
    const snapshot = await (this.profiles ? this.profiles.read(profileId) : this.store.readProject(profileId));
    if (!snapshot.config) throw Error(snapshot.error || "存档未绑定可用的启动配置");
    const profile = snapshot.project || this.store.project(profileId);
    const config = resolvePaths(snapshot.config, profile.baseDirectory || profile.root);
    const assets = await this.worlds.validateAssets(worldId, config);
    return { ...assets, profileId, profileName: profile.name };
  }
  async startPrepared(profileId, worldId, blank, automation, worlds = this.worlds) {
    if (this.closed) throw Error("工具箱正在关闭，不能启动游戏");
    if (
      this.restartReservation &&
      automation?.restartReservation !== this.restartReservation
    )
      throw Error("正在按最新配置重启，请等待完成");
    let quickTest = automation?.quickTest;
    if (worldId) this.assertWorldCanStart(worldId, this.runningWorlds());
    let finishStart;
    const transition = { worldId, settled: new Promise(resolve => { finishStart = resolve; }) };
    this.startingWorld = transition;
    this.starting = true;
    this.publish();
    let phase = "launch.prepare", phaseStarted = Date.now(), isolated, adopted = false;
    try {
      await this.store.queue;
      await this.profiles?.queue.catch(() => {});
      const settings = this.store.value.settings;
      const builtIn = !!this.mcdkPlugins && !settings.LauncherPath;
      if (automation?.background === true && !builtIn)
        throw Error("后台启动需要使用工具箱内置 MCDK");
      const background = builtIn && (automation?.background ?? settings.McdkBackground) === true;
      if (builtIn) await this.isolation.validateLauncher(this.runtime);
      const runId = crypto.randomUUID(),
        runDir = path.join(
          automation?.externalDataRoot || path.join(path.dirname(this.store.file), "runs"),
          runId,
        );
      let snapshot, profile, savedMods, launchWorld;
      // MCP 的 last 在拿到启动队列和该存档的锁之后解析，不使用排队前的旧绑定。
      if (automation?.worldMode !== undefined) {
        launchWorld = worlds.find(await worlds.read(), null, worldId);
        if (launchWorld.deletedAt || launchWorld.copying) throw Error("存档已删除或复制未完成");
        const mode = resolveWorldMode(launchWorld, automation.worldMode);
        if (mode === "quick") {
          const saved = await savedQuickTest(this.modLibrary, launchWorld.quickTestModIds);
          quickTest = saved.selection;
          savedMods = saved.mods;
        } else {
          profileId = launchWorld.profileId || launchWorld.projectId;
          if (!profileId) throw Error("存档未绑定启动配置");
        }
      }
      if (quickTest) {
        if (!worldId || blank || automation?.runtimeConfig)
          throw Error("快速测试需要指定存档");
        profileId = "quick-" + runId;
        const mods = savedMods ?? await quickTestMods(this.modLibrary, quickTest);
        snapshot = this.quickSnapshot(mods, profileId, runDir);
        profile = snapshot.project;
      } else if (blank) {
        profileId = "blank-" + runId;
        profile = {
          id: profileId,
          name: automation?.roomGuest || automation?.localJoin
            ? "联机客户端"
            : automation?.debug
              ? "AI 调试客户端"
              : "空白客户端",
          root: runDir,
        };
        snapshot = {
          project: profile,
          revision: null,
          exists: true,
          config: {
            ...profileDefaults(),
            game_executable_path:
              automation?.runtimeConfig?.game_executable_path ||
              (await this.blankGame()),
            user_name: blank.userName,
            included_mod_dirs: [],
            include_debug_mod: !!automation?.debug,
            auto_hot_reload_mods: false,
            auto_hot_reload_ui: false,
            auto_hot_reload_shaders: false,
            auto_hot_reload_materials: false,
            auto_hot_reload_particles: false,
            mcp_server_config: { enabled: !!automation?.debug },
          },
        };
      } else {
        snapshot = await (this.profiles
          ? this.profiles.read(profileId)
          : this.store.readProject(profileId));
        if (!snapshot.config) throw Error(snapshot.error);
        profile = this.store.project(profileId);
      }
      const resolved = this.resolveGame(automation?.runtimeConfig || snapshot.config, profile, automation?.gameExecutablePath);
      let config = resolved.config;
      const launchSource = {
        mode:
          automation?.runtimeConfig || blank
            ? "snapshot"
            : quickTest
              ? "quick"
              : "profile",
        profileId: quickTest ? null : profileId,
        selection: sourceSelection(config),
        ...(quickTest ? { modIds: [...quickTest.modIds] } : {}),
        debug: !!automation?.debug,
        fullscreen: this.store.value.settings.GameWindowSize?.fullscreen ?? false,
        ...(automation?.playerName !== undefined
          ? { playerName: automation.playerName }
          : {}),
      };
      await automation?.preflight?.();
      if (resolved.gameSource === "global") {
        try {
          if (!(await fs.stat(config.game_executable_path)).isFile())
            throw Error("不是文件");
        } catch {
          throw Error("全局游戏程序不存在或无法读取，请在设置中重新选择");
        }
      }
      let launchActions = [];
      let isolationAssessment;
      let engine = await this.engineInfo(config.game_executable_path);
      const checkWorldVersion = async () => {
        if (!worldId) return;
        const current = worlds.find(await worlds.read(), null, worldId);
        assertLaunchSelection(current, launchWorld);
        const info = await worlds.inspect(current);
        if (info.present) await assertLaunchVersion(info.path, engine.version);
      };
      if (
        automation?.expectedGameDigest &&
        automation.expectedGameDigest !== engine.digest
      )
        throw Error("主机与来宾游戏构建不一致，未启动客户端");
      if (worldId) {
        const world = await worlds.launchWorld(
          worldId,
          profileId,
          !!quickTest,
          config.included_mod_dirs,
        );
        if (launchWorld) assertLaunchSelection(world, launchWorld);
        launchWorld = world;
        launchActions = normalizeActions(world.actions);
        config = await this.configureWorld(world, config, profile);
        const launcher = this.store.value.settings.LauncherPath || this.runtime;
        isolationAssessment = await this.assessWorld(config, launcher, this.runningWorlds());
        await checkWorldVersion();
        if (isolationAssessment.hostVerification?.status === "pending") {
          if (engine.digest !== isolationAssessment.gameHash)
            throw Error("游戏程序已变化，请重新启动");
          phase = "isolation.verify"; phaseStarted = Date.now();
          const originalGame = this.store.value.settings.GamePath;
          engine = await this.isolation.verification.verify(engine, () => this.publish());
          if (this.closed || launcher !== (this.store.value.settings.LauncherPath || this.runtime) ||
              this.store.value.settings.IndependentWorlds === false ||
              (resolved.gameSource === "global" && this.store.value.settings.GamePath !== originalGame))
            throw Error("验证期间启动设置已变化或工具箱正在关闭，本次未启动存档");
          isolationAssessment = await this.assessWorld(config, launcher, this.runningWorlds());
        }
        phase = "isolation.prepare"; phaseStarted = Date.now();
        isolated = await this.isolation?.prepare(
          worldId,
          config,
          launcher,
          runDir,
          this.store.value.settings.IndependentWorlds !== false,
          worlds,
        );
        if (worlds !== this.worlds && isolated?.mode !== "isolated")
          throw Error("外部来源副本需要独立主机挂载，请检查启动器和游戏版本");
        phase = "launch.configure"; phaseStarted = Date.now();
        if (isolated?.mode === "isolated") transition.actualWorldPath = isolated.actualWorld;
        if (
          (!isolated || isolated.mode === "shared") &&
          this.workers.some((w) => w.session?.running && w.session.worldId)
        )
          throw Error(
            "无法同时启动此主存档：" +
              (isolated?.isolationReason ||
                isolationAssessment?.reason ||
                "当前启动环境未建立独立主机隔离，请保存退出后检查启动环境"),
          );
        if (world.embeddedPacks)
          config.included_mod_dirs = await worlds.prepareWorldPacks(
            world.id,
            world.embeddedPacks,
            config.included_mod_dirs,
            isolated?.mode === "isolated",
            isolated === null && this.isolation ? undefined : runDir,
          );
      } else
        config = {
          ...config,
          world_folder_name: "MENU",
          world_name: "Menu runtime",
          world_source_path: null,
          auto_join_game: false,
          reset_world: false,
        };
      if (!worldId && automation?.localJoin && this.isolation)
        isolated = await this.isolation.prepareClient(runDir, config, this.store.value.settings.LauncherPath || this.runtime);
      if (automation?.playerName !== undefined)
        config.user_name = menuPlayerName(automation.playerName);
      // Profile launches always provide the toolbox's in-world capabilities,
      // including legacy profiles that explicitly disabled the helper pack.
      if (!blank) config.include_debug_mod = true;
      if (automation?.debug || (builtIn && !blank && settings.McdkToolsEnabled)) {
        config.include_debug_mod = true;
        config.mcp_server_config = {
          ...config.mcp_server_config,
          enabled: true,
        };
      }
      // 旧工程和房间快照中的未知字段不能变成原生代码执行授权。
      // 保留原文件，只在本次启动副本中移除声明。可信插件在创建进程前单独注入。
      delete config.plugins;
      // 包目录由工具箱映射。禁止新版 MCDK 在原存档下另建或清理世界级链接。
      if (builtIn || this.isolation?.probeEngine) config.pack_link_mode = "global";
      config = validateConfig(config);
      if (config.mcp_server_config?.enabled)
        config.mcp_server_config = await allocateMcp(
          config.mcp_server_config,
          this.workers
            .filter((w) => w.session?.running)
            .map((w) => w.sourceSnapshot?.config.mcp_server_config?.server_port)
            .filter(Boolean),
        );
      if (!worldId) config.user_name = menuPlayerName(config.user_name);
      // Local joined clients retain the host's immutable launch snapshot,
      // including absence of an override when the host used game defaults.
      if (!automation?.runtimeConfig || automation?.roomGuest)
        config = applyWindowSize(
          config,
          this.store.value.settings.GameWindowSize,
        );
      if (!blank || automation?.debug)
        config.debug_options = {
          ...config.debug_options,
          ...(this.store.value.settings.ReloadKeys || reloadDefaults),
        };
      const runConfigPath = path.join(runDir, ".mcdev.json");
      const runConfigText = JSON.stringify(config, null, 2);
      await atomicWrite(runConfigPath, runConfigText);
      const actualStore = this.store;
      const launchStore = {
        file: this.store.file,
        value: this.store.value,
        projectQueues: this.store.projectQueues,
        queue: this.store.queue,
        readProject: async () => {
          await automation?.preflight?.();
          if (quickTest) await quickTestMods(this.modLibrary, quickTest);
          if (!blank && !quickTest) {
            const current = await actualStore.readProject(profileId);
            if (current.revision !== snapshot.revision)
              throw Error("启动配置已变化，请重新启动");
          }
          return {
            ...snapshot,
            project: { ...profile, root: runDir },
            config,
            exists: true,
          };
        },
      };
      const appData = isolated ? isolated.roaming
        : worldId ? worlds.appDataOverride : path.join(runDir, "game-data");
      const ownedWorlds = {
        run: (fn) => worlds.run(fn),
        checkLaunch: (id, value) =>
          worldId
            ? worlds.checkLaunch(quickTest ? null : id, value)
            : null,
        appDataOverride: appData,
        get queue() {
          return Promise.resolve();
        },
      };
      const bridge = this.bridge
        ? {
            prepareLaunch: (id, worldGuard) => this.bridge.prepareLaunch(id, runDir, worldGuard),
            releaseLaunch: (id) => this.bridge.releaseLaunch(id),
            stopForLaunch: (id) => this.bridge.stopForLaunch(id),
          }
        : null;
      const detectRunning = async (file) => {
        if (isolated && isolated.mode !== "shared") return false; // Validated private deployment + held world lock.
        if (!worldId) return false;
        if (!this.detectPids) return this.gameIsRunning(file);
        const pids = await this.detectPids(file),
          snap = this.bridge?.snapshot().sessions || [];
        const privateIds = new Set(
          snap
            .filter((s) =>
              this.workers.some(
                (w) =>
                  w.session?.running &&
                  w.session.role === "menu" &&
                  w.session.bridgeRegistrationId === s.registrationId,
              ),
            )
            .map((s) => s.minecraftPid),
        );
        return pids.some((pid) => !privateIds.has(pid));
      };
      const sourceRoots = await Promise.all(
        config.included_mod_dirs
          .filter(
            (entry) => typeof entry === "string" || entry.enabled !== false,
          )
          .map(async (entry) => {
            const dir = path.resolve(
              typeof entry === "string"
                ? entry
                : entry.toolbox_source_path || entry.path,
            );
            try {
              return await fs.realpath(dir);
            } catch (e) {
              if (e.code === "ENOENT") return dir;
              throw e;
            }
          }),
      );
      const worker = new Launcher(launchStore, this.runtime, {
        ...this.launcherOptions,
        background: background || this.isolation?.probeEngine != null,
        pluginDeclarations: builtIn && (!blank || automation?.debug) && !automation?.localJoin && !automation?.roomGuest
          ? () => this.mcdkPlugins.declarations() : null,
        onError: this.onError,
        ...(isolated
          ? { spawn: isolated.spawn, kill: () => isolated.stop() }
          : {}),
        bridge,
        worlds: ownedWorlds,
        historyDirectory: automation?.externalDataRoot && path.join(automation.externalDataRoot, "logs"),
        detectRunning,
        beforeSpawn: async () => {
          if (settings.LauncherPath !== this.store.value.settings.LauncherPath)
            throw Error("启动器设置已变化，请重新启动");
          if (builtIn) {
            await this.isolation.validateLauncher(this.runtime);
            if (config.mcp_server_config?.enabled) await this.checkMcdkTools();
          }
          await checkWorldVersion();
          const windowSettings =
            this.store.value.settings.GameWindowSize || { fullscreen: false };
          const fullscreen =
            automation?.runtimeConfig && !automation?.roomGuest
              ? automation.runtimeFullscreen ?? windowSettings.fullscreen
              : windowSettings.fullscreen;
          const gameOptionOverrides = {
            gfx_fullscreen: fullscreen ? "1" : "0",
          };
          const applied = isolated
            ? await isolated.options(gameOptionOverrides)
            : this.gameOptions
              ? await this.gameOptions.prepare(gameOptionOverrides)
              : { changed: [] };
          await automation?.preflight?.();
          if (
            (await this.engineInfo(config.game_executable_path)).digest !== engine.digest
          )
            throw Error("游戏程序在启动准备期间已变化，未启动本次会话");
          if (await fs.readFile(runConfigPath, "utf8") !== runConfigText)
            throw Error("运行配置在启动准备期间被修改，本次未启动");
          return applied;
        },
      });
      worker.sourceSnapshot = { project: profile, config };
      worker.launchSource = launchSource;
      worker.launchActions = launchActions;
      worker.on("state", () => this.publish());
      worker.on("log", (entry) => {
        if (this.current === worker) {
          this.revision++;
          this.emit("log", entry);
        }
      });
      this.workers.push(worker);
      phase = "launch.spawn"; phaseStarted = Date.now();
      await worker.start(profileId, snapshot.revision);
      adopted = true;
      Object.assign(worker.session, {
        role: worldId ? "world" : "menu",
        worldId: worldId || null,
        profileName: profile.name,
        userName: config.user_name,
        engineDigest: engine.digest,
        engineVersion: engine.version,
        engineProfile: engine.profile,
        mcdkVersion: builtIn ? MCDK_VERSION : null,
        mcdkEnabled: !!config.mcp_server_config?.enabled,
        blank: !!blank && !automation?.localJoin,
        quickTest: !!quickTest,
        runDirectory: runDir,
        externalDataRoot: automation?.externalDataRoot || null,
        storageMode: isolated?.mode || (isolated ? "isolated" : "shared"),
        isolationReason:
          isolated?.isolationReason || isolationAssessment?.reason || null,
        isolationRoot: isolated?.roaming || null,
        actualWorldPath: isolated?.actualWorld || null,
        sourceRoots,
      });
      // 启动器创建成功后再记录，准备失败不能把此前的清单或启动方式冲掉。
      // 记录失败时本次进程已经存在，仍需向调用方返回它的真实会话。
      if (worldId && worlds === this.worlds && launchSource.mode !== "snapshot") {
        try {
          await worlds.recordLaunch(worldId, launchSource.mode, quickTest?.modIds, launchWorld);
        } catch (error) {
          const message = "游戏已启动，但未能保存本次启动方式：" + error.message;
          worker.session.launchHistoryError = message;
          worker.log("stderr", message);
          this.onError({ method: "launch.history", message, worldId, sessionId: worker.session.id });
        }
      }
      worker.session.launchMode = worldId ? launchSource.mode : null;
      if (!worldId && this.menuName) {
        worker.session.playerNameStatus = "applying";
        try {
          const identity = await this.menuName.apply(
            this.bridge,
            worker,
            config.user_name,
            runDir,
            automation?.prepareClient
              ? (session) => automation.prepareClient(worker, session)
              : undefined,
          );
          worker.session.playerNameStatus = "applied";
          worker.session.minecraftPid = identity.pid;
          worker.log("system", "客户端玩家名已设置：" + identity.name);
        } catch (error) {
          worker.session.playerNameStatus = "failed";
          worker.log("stderr", "客户端玩家名设置失败：" + error.message);
          try {
            await worker.stop();
          } catch (stopError) {
            throw Error(
              "玩家名设置失败，且无法停止此客户端，请手动关闭该客户端：" +
                error.message +
                "；" +
                stopError.message,
            );
          }
          throw Error("客户端已停止，玩家名未能设置：" + error.message);
        }
      }
      this.selected = worker.session.id;
      this.epoch++;
      this.publish();
      return this.state();
    } catch (error) {
      error.phase ??= phase;
      error.elapsedMs ??= Date.now() - phaseStarted;
      throw error;
    } finally {
      try {
        if (isolated && !adopted) await isolated.stop();
      } finally {
        this.starting = false;
        this.startingWorld = null;
        finishStart();
        this.publish();
      }
    }
  }
  async stop(id = this.session?.id) {
    const worker = this.worker(id);
    await worker.stop();
    this.publish();
    return this.state();
  }
  worker(id) {
    const worker = id && this.workers.find((w) => w.session?.id === id);
    if (!worker) throw Error("游戏会话已不存在，请重新选择");
    return worker;
  }
  async remove(id) {
    const worker = this.workers.find((w) => w.session?.id === id);
    if (!worker) throw Error("会话已移除，请刷新");
    if (worker.session.running || worker.starting || worker.stopping)
      throw Error("只能删除已结束的会话，请先停止该会话");
    await worker.history.finish();
    await this.gameLogs?.forget(id);
    if (worker.session.running || worker.starting || worker.stopping)
      throw Error("会话状态已变化，请重试");
    const selected = this.current === worker;
    this.workers = this.workers.filter((w) => w !== worker);
    worker.removeAllListeners("state");
    worker.removeAllListeners("log");
    if (selected) {
      this.selected =
        this.workers.find((w) => w.session?.running)?.session.id ||
        this.workers.at(-1)?.session?.id ||
        "";
      this.epoch++;
    }
    this.publish();
    return this.state();
  }
  beginShutdown() {
    this.closed = true;
    this.isolation?.verification?.cancel();
  }
  async shutdown() {
    this.beginShutdown();
    await this.historyQueue;
    if (this.starting)
      await new Promise((resolve) => {
        const done = () => {
          if (!this.starting) {
            this.off("state", done);
            resolve();
          }
        };
        this.on("state", done);
        done();
      });
    await this.profiles?.queue.catch(() => {});
    await this.store.queue;
    await Promise.all([...this.store.projectQueues.values()]);
    await Promise.allSettled(this.worlds.worldLocks?.values() || []);
    await this.worlds.queue.catch(() => {});
    for (const worker of this.workers) await worker.shutdown();
    await this.gameLogs?.dispose();
  }
  recordExit(game) {
    const worker = this.workers.find(
      (w) => w.session?.bridgeRegistrationId === game.registrationId,
    );
    if (worker?.session.running && game.connected && worker.session.pid === game.mcdkPid &&
        game.minecraftPid > 0 && worker.observedGame?.pid !== game.minecraftPid)
      worker.observedGame = { registrationId: game.registrationId, pid: game.minecraftPid, observedAt: Date.now() };
    if (
      !worker ||
      !Number.isInteger(game.minecraftExitCode) ||
      worker.session.gameExitCode !== undefined
    )
      return;
    worker.session.gameExitCode = game.minecraftExitCode;
    worker.log(
      game.minecraftExitCode ? "stderr" : "system",
      `Minecraft 游戏进程已退出：${game.minecraftExitCode}（0x${(game.minecraftExitCode >>> 0).toString(16).toUpperCase()}）；启动器退出码另行记录。`,
    );
    worker.publish();
  }
}
module.exports = { Sessions };
