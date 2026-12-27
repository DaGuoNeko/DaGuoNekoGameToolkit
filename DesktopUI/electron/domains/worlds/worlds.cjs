const fs = require("node:fs/promises");
const path = require("node:path");
const crypto = require("node:crypto");
const { atomicWrite, validateConfig } = require("../../services.cjs");
const { renameWithRetry } = require("../../file-rename.cjs");
const { LIBRARY_NAME, ID, managedId, folderFor, overlappingPaths } = require("./world-path.cjs");
const { loadWorldInfo } = require("./world-info.cjs");
const { openWorldZip } = require("./world-zip.cjs");
const {
  packRevision,
  assertPackPaths,
  inspectWorldPacks,
  inspectWorldPackHealth,
  inspectWorldPackVersions,
  editWorldPack,
  prepareWorldPacks,
  rewriteWorldPackUuids,
  syncWorldPackVersions,
} = require("./world-packs.cjs");
const { AUTO_IMPORT_PROFILE } = require("../../../shared/world-import-model.cjs");
const { validateWorldAssets } = require("./asset-validation.cjs");
const { validateModIds, assertLaunchSelection } = require("../reload/quick-test.cjs");
const FORMAT = "DaGuoNekoGameToolkit.WorldLibrary/1";
const RULE_KEYS = [
  "enable_cheats",
  "keep_inventory",
  "do_weather_cycle",
  "do_daylight_cycle",
  "experiment_options",
];
const rules = (value) =>
  Object.fromEntries(
    RULE_KEYS.filter((key) => value?.[key] !== undefined).map((key) => [
      key,
      value[key],
    ]),
  );
const revision = (text) =>
  crypto.createHash("sha256").update(text).digest("hex");
function stamped(value, text) {
  Object.defineProperty(value, "_revision", {
    value: revision(text),
    writable: true,
    enumerable: false,
  });
  return value;
}
const same = (a, b) =>
  path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
async function directoryId(dir) {
  const s = await fs.lstat(dir, { bigint: true });
  if (!s.isDirectory() || s.isSymbolicLink() || !s.ino) throw Error("无法确认测试副本目录身份");
  return `${s.dev}:${s.ino}`;
}
async function stat(file) {
  try {
    return await fs.lstat(file);
  } catch (e) {
    if (e.code === "ENOENT") return null;
    throw e;
  }
}
function title(value) {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    value.length > 80 ||
    /[\0\r\n]/.test(value)
  )
    throw Error("存档名称应为 1–80 个字符");
  return value.trim();
}
class WorldLibrary {
  constructor(store, root, options = {}) {
    this.store = store;
    this.worldsRoot = path.resolve(root);
    this.root = path.join(this.worldsRoot, LIBRARY_NAME);
    this.file = path.join(this.root, "worlds.json");
    this.queue = Promise.resolve();
    this.orderReady = Promise.resolve();
    this.worldLocks = new Map();
    this.importSources = new Set();
    this.appDataOverride = options.appDataOverride || null;
    this.busy = options.busy || (() => false);
    this.mutationGuard = options.mutationGuard;
    this.reserveWorld = options.reserveWorld;
    this.createImportProfile = options.createImportProfile;
    this.profiles = options.profiles;
    this.profileInUse = options.profileInUse;
    this.onProfilesChanged = options.onProfilesChanged;
    this.gameRunning =
      options.gameRunning ||
      async function () {
        return false;
      };
  }
  run(task) {
    const result = this.queue.catch(() => {}).then(task);
    this.queue = result;
    return result;
  }
  commit(task) {
    return this.run(async () => {
      const data = await this.read(true);
      const result = await task(data);
      await this.write(data);
      return result;
    });
  }
  withWorldLock(id, task) {
    const previous = this.worldLocks.get(id) || Promise.resolve();
    const operation = previous.catch(() => {}).then(task);
    this.worldLocks.set(id, operation);
    operation.finally(() => {
      if (this.worldLocks.get(id) === operation) this.worldLocks.delete(id);
    }).catch(() => {});
    return operation;
  }
  async syncProfiles(data) {
    if (!this.profiles) return;
    if ((await this.read())._revision !== data._revision)
      throw Error("存档索引已被外部修改，未清理自动配置");
    if (await this.profiles.reconcileAutomatic(data.worlds, this.profileInUse))
      this.onProfilesChanged?.();
  }
  async safeDirectory(dir, create = false) {
    if (create) await fs.mkdir(dir, { recursive: true });
    const s = await stat(dir);
    if (!s) return false;
    if (
      !s.isDirectory() ||
      s.isSymbolicLink() ||
      !same(await fs.realpath(dir), dir)
    )
      throw Error("存档目录被重定向或不是普通目录，已停止操作");
    return true;
  }
  async read(create = false) {
    if (!(await this.safeDirectory(this.worldsRoot, create)))
      return { format: FORMAT, worlds: [] };
    if (!(await this.safeDirectory(this.root, create)))
      return { format: FORMAT, worlds: [] };
    const s = await stat(this.file);
    if (!s) {
      if ((await fs.readdir(this.root)).length)
        throw Error("专属存档目录已有未登记内容，请先检查目录");
      const value = { format: FORMAT, worlds: [] };
      const text = JSON.stringify(value, null, 2);
      if (create) {
        await atomicWrite(this.file, text);
        return stamped(value, text);
      }
      return value;
    }
    if (!s.isFile() || s.isSymbolicLink() || s.size > 4 * 1024 * 1024)
      throw Error("存档索引无效");
    let value, text;
    try {
      text = await fs.readFile(this.file, "utf8");
      value = JSON.parse(text);
    } catch {
      throw Error("存档索引损坏，已保留原文件");
    }
    if (
      value.format !== FORMAT ||
      !Array.isArray(value.worlds) ||
      value.worlds.length > 10000
    )
      throw Error("无法识别存档索引");
    const ids = new Set();
    for (const w of value.worlds) {
      if (
        !ID.test(w.id) ||
        ids.has(w.id) ||
        typeof w.projectId !== "string" ||
        typeof w.projectRoot !== "string"
      )
        throw Error("存档索引记录无效");
      ids.add(w.id);
      title(w.name);
      if (
        w.linkedPath !== undefined &&
        (typeof w.linkedPath !== "string" || !path.isAbsolute(w.linkedPath))
      )
        throw Error("原目录存档路径无效");
    }
    return stamped(value, text);
  }
  async write(value) {
    if (!(await this.safeDirectory(this.root)))
      throw Error("存档库目录已被移除，请刷新");
    const s = await stat(this.file);
    if (!s?.isFile() || s.isSymbolicLink())
      throw Error("存档索引已被替换，请检查");
    const before = await fs.readFile(this.file, "utf8");
    if (revision(before) !== value._revision)
      throw Error("存档索引已被外部修改，请刷新后重试");
    const text = JSON.stringify(value, null, 2) + "\n";
    if (Buffer.byteLength(text, "utf8") > 4 * 1024 * 1024)
      throw Error("存档索引超过 4 MiB，未保存本次修改");
    await atomicWrite(this.file + ".bak", before);
    if (revision(await fs.readFile(this.file, "utf8")) !== value._revision)
      throw Error("存档索引在保存期间变化，请刷新");
    await atomicWrite(this.file, text);
    value._revision = revision(text);
  }
  owns(w, project) {
    if (!project) return true;
    if (w.profileId) return w.profileId === project.id;
    return w.projectId === project.id || same(w.projectRoot, project.root);
  }
  scopedProject(id) {
    return this.store.value.projects.find(p => p.id === id) ||
      this.store.value.recycledProfiles?.find(p => p.id === id) || this.store.project(id);
  }
  find(data, project, id) {
    if (!ID.test(id)) throw Error("无效存档 ID");
    const w = data.worlds.find((w) => w.id === id && this.owns(w, project));
    if (!w) throw Error("该存档不属于当前项目");
    return w;
  }
  location(id, trash = false) {
    if (!ID.test(id)) throw Error("无效存档 ID");
    return path.join(this.root, ...(trash ? [".trash", id] : [id]));
  }
  async inspect(w) {
    if (w.linkedPath) {
      await this.checkLinkedMount(w);
      const present = await this.safeDirectory(w.linkedPath);
      const level = present
        ? await stat(path.join(w.linkedPath, "level.dat"))
        : null;
      if (level && (!level.isFile() || level.isSymbolicLink()))
        throw Error("存档 level.dat 无效");
      return {
        path: w.linkedPath,
        present,
        inTrash: false,
        deleted: !!w.deletedAt,
        ready: !!level,
        modifiedAt: level?.mtime.toISOString() || null,
      };
    }
    const location = this.location(w.id),
      recycled = this.location(w.id, true);
    if (await stat(path.dirname(recycled)))
      await this.safeDirectory(path.dirname(recycled));
    const present = await this.safeDirectory(location),
      inTrash = await this.safeDirectory(recycled);
    if (present && inTrash)
      throw Error("存档和回收站同时存在同名数据，请先检查");
    const level = present ? await stat(path.join(location, "level.dat")) : null;
    if (level && (!level.isFile() || level.isSymbolicLink()))
      throw Error("存档 level.dat 无效");
    return {
      path: location,
      present,
      inTrash,
      deleted: !!w.deletedAt || inTrash,
      ready: !!level,
      modifiedAt: level?.mtime.toISOString() || null,
    };
  }
  async checkLinkedMount(w) {
    const mount = this.location(w.id),
      s = await stat(mount);
    if (!s) return false;
    // Only this registered root junction is allowed. Descendant links remain forbidden.
    if (
      !s.isSymbolicLink() ||
      !same(
        path.resolve(path.dirname(mount), await fs.readlink(mount)),
        w.linkedPath,
      )
    )
      throw Error("原目录存档的运行入口已被替换，请检查存档库");
    return true;
  }
  async mountLinked(w) {
    if (
      !(await this.safeDirectory(w.linkedPath)) ||
      !(await stat(path.join(w.linkedPath, "level.dat")))?.isFile()
    )
      throw Error("原存档目录不存在或缺少 level.dat，请恢复原路径后启动");
    await this.noLinks(w.linkedPath);
    if (!(await this.checkLinkedMount(w)))
      await fs.symlink(w.linkedPath, this.location(w.id), "junction");
  }
  async detachLinked(w) {
    // unlink removes only the validated junction, never its target directory.
    if (await this.checkLinkedMount(w)) await fs.unlink(this.location(w.id));
  }
  async idle(dataMutation = false) {
    if (this.busy()) throw Error("请先停止当前启动会话，再管理存档");
    if (dataMutation && (await this.gameRunning()))
      throw Error(
        "检测到游戏仍在运行，请保存并退出游戏后再复制、删除、清空回收站或恢复存档",
      );
  }
  async mutable(ids, resource) {
    if (this.mutationGuard) await this.mutationGuard(ids, resource);
    else await this.idle(true);
  }
  async reserveOfflineWorld(source, ids, resource) {
    if (!this.reserveWorld) {
      await this.idle(true);
      return null;
    }
    await this.mutable(ids, resource && { ...resource, reserving: true });
    return this.reserveWorld(source);
  }
  async noLinks(root) {
    await this.safeDirectory(root);
    const pending = [root];
    let count = 0;
    while (pending.length) {
      const dir = pending.pop();
      for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
        if (++count > 250000) throw Error("存档文件过多，请先手动检查");
        const file = path.join(dir, entry.name),
          s = await fs.lstat(file);
        if (s.isSymbolicLink()) throw Error("存档中含目录链接，已停止操作");
        if (s.isDirectory()) {
          await this.safeDirectory(file);
          pending.push(file);
        } else if (!s.isFile()) throw Error("存档包含非普通文件");
      }
    }
  }
  async list(projectId, includePackChecks = false) {
      // 重新进入存档库时等已提交的排序写完，不等待无关的大型复制。
      await this.orderReady;
      const project = projectId ? this.scopedProject(projectId) : null,
        data = await this.read();
      const worlds = [];
      for (const w of data.worlds.filter((w) => this.owns(w, project))) {
        let info;
        try {
          info = await this.inspect(w);
          const packPlan =
              includePackChecks && info.ready && w.embeddedPacks === undefined
                ? await inspectWorldPacks(info.path)
                : w.embeddedPacks,
            packCheck =
              includePackChecks && info.ready && packPlan
                ? await inspectWorldPackVersions(info.path, packPlan)
                : null;
          worlds.push({
            ...w,
            profileId: w.profileId || w.projectId,
            options: this.options(w),
            ...info,
            ...(packPlan ? { embeddedPacks: packPlan } : {}),
            packIssues: packCheck?.issues || [],
          });
        } catch (e) {
          worlds.push({
            ...w,
            path: w.linkedPath || this.location(w.id),
            deleted: !!w.deletedAt,
            ...info,
            // 目录检查通过后，模组预检失败仍可回收。执行时照常复核占用与路径。
            packCheckFailed: !!info,
            error: e.message,
          });
        }
      }
      return { root: this.root, worlds, revision: data._revision };
  }
  reorder(worldIds, expectedRevision) {
    const operation = this.run(async () => {
      const data = await this.read();
      if (!expectedRevision || expectedRevision !== data._revision)
        throw Error("存档索引已变化，未保存排序。请刷新后重试。");
      if (!Array.isArray(worldIds) || worldIds.length < 2 || worldIds.length > data.worlds.length)
        throw Error("存档排序清单无效");
      const ids = new Set(worldIds);
      const visible = data.worlds.filter(w => ids.has(w.id));
      if (visible.length !== worldIds.length ||
          visible.some(w => !!w.deletedAt !== !!visible[0].deletedAt))
        throw Error("存档排序清单包含重复、未知或不同分类的存档");
      if (visible.some((w, i) => w.id !== worldIds[i])) {
        // 仅交换可见项所在的位置。复用索引中的原记录，保留隐藏项和未知字段。
        const records = new Map(visible.map(w => [w.id, w]));
        let next = 0;
        data.worlds = data.worlds.map(w => ids.has(w.id) ? records.get(worldIds[next++]) : w);
        await this.write(data);
        if ((await this.read())._revision !== data._revision)
          throw Error("排序写入后存档索引已变化，请核对最新顺序");
      }
      return { revision: data._revision, worldIds: data.worlds.map(w => w.id) };
    });
    // 失败交给原调用方报告，后续列表仍读取磁盘上的有效索引。
    this.orderReady = operation.catch(() => {});
    return operation;
  }
  create(projectId, options) {
    return this.run(async () => {
      const snapshot = await this.store.readProject(projectId);
      if (snapshot.missing) throw Error(snapshot.error);
      const name = title(options.name);
      const config = validateConfig({
        ...snapshot.config,
        ...rules(options.options),
        world_seed: options.seed ?? null,
        world_type: options.worldType ?? 1,
        game_mode: options.gameMode ?? 1,
      });
      const data = await this.read(true),
        id = "w_" + crypto.randomUUID().replaceAll("-", "");
      const w = {
        id,
        name,
        projectId,
        profileId: projectId,
        projectRoot: snapshot.project.root,
        createdAt: new Date().toISOString(),
        seed: config.world_seed,
        worldType: config.world_type,
        gameMode: config.game_mode,
        options: rules(config),
      };
      data.worlds.push(w);
      await this.write(data);
      return w;
    });
  }
  rename(projectId, id, name) {
    return this.run(async () => {
      const data = await this.read(),
        w = this.find(
          data,
          projectId ? this.scopedProject(projectId) : null,
          id,
        );
      w.name = title(name);
      await this.write(data);
      return true;
    });
  }
  select(projectId, id, revision, confirmedResetDisabled = false) {
    return this.run(async () => {
      await this.idle();
      const project = this.store.project(projectId),
        data = await this.read();
      const w = this.find(data, project, id),
        info = await this.inspect(w);
      if (info.deleted || w.copying)
        throw Error("该存档在回收站或尚未复制完成");
      const snapshot = await this.store.readProject(projectId);
      if (!snapshot.config) throw Error(snapshot.error);
      if (snapshot.config.reset_world && !confirmedResetDisabled)
        throw Error("当前配置启用了重建世界，请确认改为保留存档进度");
      return this.store.saveProject(projectId, revision, {
        world_folder_name: folderFor(id),
        world_name: w.name,
        world_seed: w.seed ?? null,
        world_type: w.worldType ?? 1,
        game_mode: w.gameMode ?? 1,
        world_source_path: w.sourcePath ?? null,
        reset_world: false,
        auto_join_game: true,
      });
    });
  }
  async checkLaunch(projectId, config) {
    const id = managedId(config.world_folder_name);
    if (!id) return null;
    const data = await this.read(),
      w = this.find(data, projectId ? this.scopedProject(projectId) : null, id),
      info = await this.inspect(w);
    if (info.deleted || w.copying)
      throw Error(
        "当前存档已删除或未复制完成，请在存档卡片中选择其他存档或恢复",
      );
    if (info.present && !info.ready)
      throw Error("存档目录缺少 level.dat，请检查后再启动，避免覆盖数据");
    if (w.linkedPath) {
      if (config.reset_world || config.world_source_path)
        throw Error("直接使用原目录时禁止重建或覆盖存档");
      if (!info.ready)
        throw Error("原存档目录不存在或缺少 level.dat，请恢复原路径后启动");
      await this.mountLinked(w);
    }
    if (info.present) await this.noLinks(info.path);
    return w;
  }
  // 先在索引队列外等独立主机发布路径。写入阶段重新读取并核对目标，
  // 此时不得等待同样依赖索引队列的启动任务。
  mutationPaths(w, operation) {
    const live = w.linkedPath || this.location(w.id);
    const trash = w.linkedPath ? this.location(w.id) : this.location(w.id, true);
    if (w.linkedPath) return { operation, source:trash, target:trash, registrationOnly:true, linkedPath:live };
    return operation === "recycle" ? { operation, source: live, target: trash } :
      { operation, source: trash, target: live };
  }
  async guardTarget(w, operation, data) {
    const resource = this.mutationPaths(w, operation);
    await this.mutable([w.id], { ...resource, inQueue: !!data });
    if (data && (await this.read())._revision !== data._revision)
      throw Error("存档索引已被外部修改，请刷新后重试");
  }
  manageTarget(projectId, id, operation, onProgress, task) {
    return this.withWorldLock(id, async () => {
      const find = data => this.find(data, projectId ? this.scopedProject(projectId) : null, id);
      const before = await this.run(async () => find(await this.read()));
      onProgress?.({message:"正在核对存档占用和目录",completed:0,total:2});
      await this.guardTarget(before, operation);
      const snapshot = await this.inspect(before);
      const directory = operation === "restore" ? this.location(id,true) : snapshot.path;
      if (!before.linkedPath && (operation === "restore" ? snapshot.inTrash : snapshot.present))
        await this.noLinks(directory);
      onProgress?.({message:"正在复核并更新存档登记",completed:1,total:2});
      return this.run(async () => {
        const data = await this.read(), w = find(data);
        if (JSON.stringify(before) !== JSON.stringify(w)) throw Error("存档登记已变化，请刷新后重试");
        const info = await this.inspect(w);
        if (JSON.stringify(info) !== JSON.stringify(snapshot)) throw Error("存档目录已变化，请刷新后重试");
        const recheck = () => this.guardTarget(w, operation, data);
        return task(w, data, info, recheck);
      });
    });
  }
  async recycle(projectId, id, confirmed, {onProgress} = {}) {
    if (confirmed !== true) throw Error("请先确认删除存档");
    return this.manageTarget(projectId, id, "recycle", onProgress, async (w, data, info, recheck) => {
      const target = this.location(id, true);
      const move = !info.deleted && !w.linkedPath && info.present;
      if (!w.linkedPath) await this.safeDirectory(path.dirname(target), true);
      await recheck();
      if (move) {
        await this.safeDirectory(info.path);
        await this.safeDirectory(path.dirname(target));
        if (await stat(target)) throw Error("回收站已有同名数据，未覆盖");
        await renameWithRetry(info.path, target, recheck);
      }
      if (w.linkedPath && !info.deleted) await this.detachLinked(w);
      if (!w.deletedAt) {
        w.deletedAt = new Date().toISOString();
        try { await this.write(data); }
        catch (error) { if (move) await renameWithRetry(target, info.path); throw error; }
      }
      await this.syncProfiles(data);
      return true;
    });
  }
  restore(projectId, id, {onProgress} = {}) {
    return this.manageTarget(projectId, id, "restore", onProgress, async (w, data, info, recheck) => {
      if (w.purging) throw Error("该存档已开始永久删除，不能恢复，请重试永久删除");
      if (!info.deleted) { await this.syncProfiles(data); return true; }
      if (w.linkedPath && !info.ready) throw Error("原存档目录不存在或缺少 level.dat，请先恢复原路径");
      if (!w.linkedPath && info.present) throw Error("原位置已有数据，不能覆盖恢复");
      const trash = this.location(id, true);
      await recheck();
      if (info.inTrash) {
        await this.safeDirectory(trash);
        if (await stat(info.path)) throw Error("原位置已有数据，不能覆盖恢复");
        await renameWithRetry(trash, info.path, recheck);
      }
      delete w.deletedAt;
      try { await this.write(data); }
      catch (error) { if (info.inTrash) await renameWithRetry(info.path, trash); throw error; }
      await this.syncProfiles(data);
      return true;
    });
  }
  validateRemovalIds(ids, confirmed, permanent) {
    if (confirmed !== true) throw Error(permanent ? "请先确认永久删除存档，此操作不可恢复" : "请先确认删除存档");
    if (!Array.isArray(ids) || !ids.length || ids.length > 10000 ||
        ids.some(id => typeof id !== "string" || !ID.test(id)) || new Set(ids).size !== ids.length)
      throw Error("无效的待删除存档列表");
  }
  async recycleParallel(ids, confirmed, update, revision) {
    this.validateRemovalIds(ids, confirmed, false);
    return this.removeBatch(ids, update, revision, "recycled", id => this.recycle(null, id, confirmed));
  }
  async purgeParallel(ids, confirmed, update, revision) {
    this.validateRemovalIds(ids, confirmed, true);
    return this.removeBatch(ids, update, revision, "deleted", id => this.purge([id], confirmed));
  }
  async removeBatch(ids, update = () => {}, revision, status, remove) {
    const snapshot = await this.read();
    if (revision !== undefined && snapshot._revision !== revision)
      throw Error("存档列表已变化，请刷新后重新确认所选存档");
    const names = new Map(snapshot.worlds.map(w => [w.id, w.name]));
    const recycling = status === "recycled";
    const results = new Array(ids.length);
    let cursor = 0, completed = 0;
    const next = async () => {
      while (cursor < ids.length) {
        const index = cursor++, id = ids[index];
        try {
          await remove(id);
          results[index] = { worldId: id, name: names.get(id), status };
        } catch (error) {
          const { code, blockingPid, blockingSessionId, blockingWorldId, message } = error;
          results[index] = { worldId: id, name: names.get(id), status: code === "WORLD_BUSY" ? "blocked" : "failed",
            code, blockingPid, blockingSessionId, blockingWorldId, message };
        }
        completed++;
        if (completed === ids.length || completed % Math.ceil(ids.length/100) === 0)
          update({ completed, total:ids.length, message:"已处理 " + completed + " / " + ids.length + " 个存档" });
      }
    };
    await Promise.all(Array.from({length:Math.min(ids.length,4)}, next));
    const failed = results.filter(item => item.status !== status);
    const deleted = results.length - failed.length;
    if (failed.length) {
      const first = failed.find(item => item.status === "failed") || failed[0];
      throw Object.assign(Error((recycling ? "已移入回收站 " : "已永久删除 ") + deleted + " 个，未完成 " + failed.length + " 个。" +
        failed.slice(0, 3).map(item => (item.name || item.worldId) + " " + item.message).join("；")), {
        code: first.code, worldId: first.worldId, blockingPid: first.blockingPid,
        blockingSessionId: first.blockingSessionId, blockingWorldId: first.blockingWorldId, results,
      });
    }
    return recycling ? { recycled: deleted, results } : { deleted, results };
  }
  async purge(ids, confirmed, expectedName) {
    this.validateRemovalIds(ids, confirmed, true);
    const ordered = [...ids].sort();
    const lock = index => index === ordered.length ? this.purgeLocked(ids, expectedName) :
      this.withWorldLock(ordered[index], () => lock(index + 1));
    return lock(0);
  }
  async purgeLocked(ids, expectedName) {
    const before = await this.read();
    const records = ids.map(id => this.find(before, null, id));
    const validate = async w => {
      const info = await this.inspect(w);
      if (!info.deleted) throw Error("只能永久删除回收站中的存档，请刷新后重试");
      if (w.linkedPath) return null;
      if (info.present) throw Error("原位置仍有存档数据，已停止永久删除");
      const target = this.location(w.id, true);
      if (path.dirname(target) !== path.join(this.root, ".trash") || path.dirname(path.dirname(target)) !== this.root)
        throw Error("永久删除路径超出回收站范围");
      if (info.inTrash) await this.noLinks(target);
      return info.inTrash ? target : null;
    };
    if (expectedName !== undefined && (records.length !== 1 || records[0].name !== expectedName)) throw Error("回收站名称已变化，请重新核对存档");
    // 整批先检查，单个目标持锁至完成。仅标记和最终登记需要占用索引队列。
    for (const w of records) {
      await this.guardTarget(w, "purge");
      await validate(w);
    }
    let deleted = 0;
    for (const w of records) {
      const current = async () => {
        const data = await this.read();
        const item = this.find(data, null, w.id);
        if (JSON.stringify(item) !== JSON.stringify(w)) throw Error("存档登记已变化，请刷新后重试");
        return data;
      };
      try {
        await this.run(async () => {
          const data = await current();
          await this.guardTarget(w, "purge", data);
          if (w.linkedPath) await this.detachLinked(w);
          w.purging = true;
          w.deletedAt ||= new Date().toISOString();
          Object.assign(this.find(data, null, w.id), w);
          await this.write(data);
        });
        const target = await validate(w);
        await this.guardTarget(w, "purge");
        await current();
        if (target) {
          await this.safeDirectory(target);
          await fs.rm(target, { recursive: true, force: false });
        }
        await this.run(async () => {
          const data = await current();
          data.worlds = data.worlds.filter(item => item.id !== w.id);
          await this.write(data);
          await this.syncProfiles(data);
        });
        deleted++;
      } catch (error) {
        error.message = "已永久删除 " + deleted + " 个存档；处理“" + w.name + "”时停止：" + error.message + "。请刷新回收站检查并重试。";
        throw error;
      }
    }
    return { deleted };
  }
  copyCurrent(projectId, name, revision) {
    return this.run(async () => {
      await this.idle(true);
      const snapshot = await this.store.readProject(projectId);
      if (!snapshot.config || snapshot.revision !== revision)
        throw Error("项目配置已变化，请重新载入后复制");
      const config = snapshot.config;
      await this.checkLaunch(projectId, config);
      const source = path.resolve(this.worldsRoot, config.world_folder_name),
        relative = path.relative(this.worldsRoot, source);
      if (!relative || relative.startsWith("..") || path.isAbsolute(relative))
        throw Error("源存档路径不安全");
      if (
        !(await this.safeDirectory(source)) ||
        !(await stat(path.join(source, "level.dat")))?.isFile()
      )
        throw Error("当前配置的存档尚不存在");
      await this.noLinks(source);
      const data = await this.read(true),
        id = "w_" + crypto.randomUUID().replaceAll("-", "");
      const w = {
        id,
        name: title(name),
        projectId,
        projectRoot: snapshot.project.root,
        createdAt: new Date().toISOString(),
        seed: config.world_seed,
        worldType: config.world_type,
        gameMode: config.game_mode,
        copying: true,
        sourcePath: config.world_source_path,
      };
      data.worlds.push(w);
      await this.write(data);
      // On failure keep the registered partial copy for explicit recycling; never
      // remove or move the original save, and never launch an incomplete copy.
      await fs.cp(source, this.location(id), {
        recursive: true,
        dereference: false,
        errorOnExist: true,
        force: false,
      });
      delete w.copying;
      await this.write(data);
      return w;
    });
  }
  async openPath(projectId, id) {
    const project = projectId ? this.store.project(projectId) : null,
      data = await this.read(true);
    if (!id) return this.root;
    const w = this.find(data, project, id),
      info = await this.inspect(w);
    if (info.deleted && info.inTrash) return this.location(id, true);
    return info.present ? info.path : this.root;
  }
  options(w) {
    const legacy =
      this.store.value.projects.find(
        (p) => p.id === (w.profileId || w.projectId),
      )?.legacyWorld || {};
    return {
      enable_cheats: legacy.enable_cheats ?? true,
      keep_inventory: legacy.keep_inventory ?? true,
      do_weather_cycle: legacy.do_weather_cycle ?? true,
      do_daylight_cycle: legacy.do_daylight_cycle ?? true,
      ...(legacy.experiment_options
        ? { experiment_options: legacy.experiment_options }
        : {}),
      ...rules(w.options),
      game_mode: w.gameMode ?? 1,
      world_type: w.worldType ?? 1,
      world_seed: w.seed ?? null,
    };
  }
  migrateProfiles() {
    return this.run(async () => {
      const data = await this.read();
      let changed = false;
      for (const w of data.worlds) {
        if (!w.profileId) {
          w.profileId = w.projectId;
          changed = true;
        }
        if (!w.options) {
          w.options = rules(this.options(w));
          changed = true;
        }
      }
      if (changed) await this.write(data);
      await this.syncProfiles(data);
    });
  }
  update(id, values) {
    return this.run(async () => {
      const data = await this.read(),
        w = this.find(data, null, id);
      if (values.profileId) this.store.project(values.profileId);
      const options = { ...this.options(w), ...values.options };
      validateConfig(options);
      const info = await this.inspect(w);
      if (
        info.ready &&
        (options.world_seed !== (w.seed ?? null) ||
          options.world_type !== (w.worldType ?? 1))
      )
        throw Error("世界已生成，不能修改种子或世界类型");
      const allowed = [
        "enable_cheats",
        "keep_inventory",
        "do_weather_cycle",
        "do_daylight_cycle",
        "experiment_options",
      ];
      w.options = Object.fromEntries(
        allowed
          .filter((key) => options[key] !== undefined)
          .map((key) => [key, options[key]]),
      );
      w.seed = options.world_seed;
      w.gameMode = options.game_mode;
      w.worldType = options.world_type;
      if (values.profileId) w.profileId = values.profileId;
      if (values.name !== undefined) w.name = title(values.name);
      await this.write(data);
      await this.syncProfiles(data);
      return true;
    });
  }
  recordLaunch(id, mode, modIds, expected) {
    if (mode !== "profile" && mode !== "quick") throw Error("存档启动方式无效");
    const checked = mode === "quick" ? validateModIds(modIds) : null;
    return this.run(async () => {
      const data = await this.read(),
        w = this.find(data, null, id);
      if (w.deletedAt || w.copying) throw Error("存档已删除或复制未完成");
      if (expected) assertLaunchSelection(w, expected);
      if (w.lastLaunchMode === mode && (mode === "profile" ||
          JSON.stringify(w.quickTestModIds) === JSON.stringify(checked))) return;
      w.lastLaunchMode = mode;
      if (mode === "quick") w.quickTestModIds = checked;
      await this.write(data);
    });
  }
  launchWorld(id, profileId, quickTest = false, external = []) {
    return this.run(async () => {
      const data = await this.read(),
        w = this.find(data, null, id),
        info = await this.inspect(w);
      if (!quickTest && (w.profileId || w.projectId) !== profileId)
        throw Error("存档绑定的启动配置已变化，请刷新后启动");
      if (info.deleted || w.copying) throw Error("存档已删除或复制未完成");
      if (w.linkedPath && !info.ready)
        throw Error("原存档目录不存在或缺少 level.dat，请恢复原路径后启动");
      if (external.length) await assertPackPaths(info.path, external);
      if (info.ready && w.embeddedPacks === undefined) {
        const plan = await inspectWorldPacks(info.path);
        if (plan) {
          w.embeddedPacks = plan;
          await this.write(data);
        }
      }
      return { ...w, options: this.options(w) };
    });
  }
  prepareWorldPacks(id, plan, external, exclusiveHost = false, runDirectory) {
    return this.run(async () => {
      const w = this.find(await this.read(), null, id),
        info = await this.inspect(w);
      if (!info.ready || info.deleted || w.copying)
        throw Error("内置模组对应的存档不可用");
      if (JSON.stringify(w.embeddedPacks) !== JSON.stringify(plan))
        throw Error("存档内置模组登记已变化，请刷新后重试");
      await this.noLinks(info.path);
      return prepareWorldPacks(
        info.path,
        plan,
        external,
        async () => exclusiveHost || !(await this.gameRunning()),
        runDirectory,
      );
    });
  }
  editOfflinePacks(id, expectedRevision, edit) {
    return this.run(async () => {
      const data = await this.read(),
        w = this.find(data, null, id),
        info = await this.inspect(w);
      if (!info.ready || info.deleted || w.copying)
        throw Error("内置模组对应的存档不可用");
      const lease = await this.reserveOfflineWorld(info.path, [id]);
      try {
        await this.noLinks(info.path);
        const plan = w.embeddedPacks || (await inspectWorldPacks(info.path));
        if (plan && (!expectedRevision || await packRevision(info.path, plan) !== expectedRevision))
          throw Error("模组文件已变化，请重新检查后再确认");
        return await edit(info.path, plan, async (next) => {
          w.embeddedPacks = next;
          await this.write(data);
        }, () => this.reserveWorld ? this.mutable([id]) : this.idle(true));
      } finally {
        await lease?.stop();
      }
    });
  }
  async syncPackVersions(id, confirmed, expectedRevision) {
    if (confirmed !== true) throw Error("请先确认同步地图模组清单版本");
    return this.editOfflinePacks(id, expectedRevision, (source, plan, commit, guard) =>
      plan ? syncWorldPackVersions(source, plan, commit, guard) : { changed: false, updated: 0, issues: [] },
    );
  }
  inspectPackHealth(id) {
    return this.run(async () => {
      const data = await this.read(),
        w = this.find(data, null, id),
        info = await this.inspect(w);
      if (!info.ready || info.deleted || w.copying)
        throw Error("内置模组对应的存档不可用");
      return { ...await inspectWorldPackHealth(info.path, w.embeddedPacks),
        worldId: id, path: info.path, linked: !!w.linkedPath };
    });
  }
  async rebindPackUuids(id, packId, confirmed, expectedRevision) {
    if (confirmed !== true) throw Error("请先确认重绑存档模组 UUID");
    return this.editOfflinePacks(id, expectedRevision, (source, plan, commit, guard) => {
      if (!plan) throw Error("存档没有可重绑的内置模组");
      return rewriteWorldPackUuids(source, plan, packId, commit, guard);
    });
  }
  async editPack(id, packId, values, confirmed, expectedRevision) {
    if (confirmed !== true) throw Error("请先确认修改存档模组");
    return this.editOfflinePacks(id, expectedRevision, (source, plan, commit, guard) => {
      if (!plan) throw Error("存档没有可编辑的内置模组");
      return editWorldPack(source, plan, packId, values || {}, commit, guard);
    });
  }
  async inspectSource(source) {
    if (typeof source !== "string" || !path.isAbsolute(source)) throw Error("请输入来源绝对路径");
    source = path.resolve(source);
    const s = await stat(source);
    if (!s || s.isSymbolicLink() || !same(await fs.realpath(source), source)) throw Error("来源不存在或被重定向");
    if (s.isDirectory()) {
      await this.noLinks(source);
      return {source,kind:"folder",metadata:await loadWorldInfo(path.join(source,"level.dat")),packs:await inspectWorldPacks(source),assets:await validateWorldAssets(source)};
    }
    if (!/\.(zip|mcworld)$/i.test(source)) throw Error("只支持存档文件夹、ZIP 或 MCWORLD");
    const archive = await openWorldZip(source);
    try { return {source,kind:"archive",metadata:archive.metadata,packs:null,assets:null}; }
    finally { await archive.close(); }
  }
  async validateAssets(id, launch) {
    const data = await this.read(), w = this.find(data, null, id), info = await this.inspect(w);
    if (info.deleted || w.copying) throw Error("存档已删除或仍在复制");
    const packs = launch && await require("./world-packs.cjs").launchAssetPacks(
      info.path, w.embeddedPacks, launch.included_mod_dirs || [], info.present,
    );
    const assets = await validateWorldAssets(info.path, packs);
    return { worldId:id, worldName:w.name, path:info.path, ...assets };
  }
  async verifyTestCopy(id, actual, loaded) {
    const w = this.find(await this.read(), null, id);
    if (!ID.test(w.testCopy?.sourceWorldId) || w.testCopy.sourceWorldId === id ||
        w.linkedPath || w.copying || w.deletedAt)
      throw Error("HEIGHT_PROBE_REQUIRES_TEST_COPY：请用 clone_world 创建 testCopy 测试副本");
    const info = await this.inspect(w);
    if (!info.ready || info.deleted || ![actual, loaded].every(p => typeof p === "string" && path.isAbsolute(p)) ||
        !same(actual, info.path) || !same(await fs.realpath(loaded), info.path) ||
        await directoryId(info.path) !== w.testCopy.directoryId ||
        !await this.safeDirectory(path.join(info.path, "db")))
      throw Error("WORLD_CHANGED：启动目录、游戏实际加载目录与登记的测试副本不一致");
  }
  importWorld(profileId, name, source, mode = "copy", sourceWorldId, options = {}) {
    const run = async () => {
      if (sourceWorldId) {
        const original = this.find(await this.read(), null, sourceWorldId);
        const info = await this.inspect(original);
        if (info.deleted || original.copying || !info.ready) throw Error("源存档不可复制");
        source = info.path;
        mode = "copy";
      }
      return this.importWorldParallel(profileId, name, source, mode, options, sourceWorldId);
    };
    return sourceWorldId ? this.withWorldLock(sourceWorldId, run) : run();
  }
  async importWorldParallel(profileId, name, source, mode, { onProgress = () => {}, testCopy } = {}, sourceWorldId) {
    onProgress({ message: "正在检查导入来源", completed: null, total: null });
    if (!this.reserveWorld) await this.idle(true);
    const automatic = profileId === AUTO_IMPORT_PROFILE,
      profile = automatic ? null : this.store.project(profileId);
    if (automatic && !this.createImportProfile)
      throw Error("自动匹配配置不可用，请重新打开工具箱");
    if (typeof source !== "string" || !path.isAbsolute(source))
      throw Error("请选择存档文件夹或 ZIP");
    source = path.resolve(source);
    if (!sourceWorldId && overlappingPaths(this.root, source))
      throw Error("导入源不能是存档库、库内内容或存档库的上级目录");
    const sourceStat = await stat(source);
    if (!sourceStat || sourceStat.isSymbolicLink() || (await fs.realpath(source)).toLowerCase() !== source.toLowerCase())
      throw Error("导入源不存在或被目录链接重定向");
    if (mode === "linked" && !sourceStat.isDirectory())
      throw Error("直接使用原目录仅支持文件夹，ZIP 请先解压或选择复制导入");
    if (!["copy", "linked"].includes(mode)) throw Error("无效的存档导入方式");
    let archive, registered = false, createdProfile, lease;
    const id = "w_" + crypto.randomUUID().replaceAll("-", "");
    const ids = sourceWorldId ? [sourceWorldId] : [];
    const resource = { operation: sourceWorldId ? "clone" : "import", source, target: this.location(id), worldId: id };
    return this.withWorldLock(id, async () => {
      if (sourceStat.isDirectory()) {
        if ([...this.importSources].some(other => overlappingPaths(other, source)))
          throw Object.assign(Error("来源与正在导入的目录重叠"), {code:"WORLD_BUSY"});
        this.importSources.add(source);
      }
      try {
      let metadata;
      if (sourceStat.isFile() && /\.(?:zip|mcworld)$/i.test(source)) {
        archive = await openWorldZip(source);
        metadata = archive.metadata;
      } else if (sourceStat.isDirectory()) {
        if (this.reserveWorld) {
          lease = await this.reserveOfflineWorld(source, ids, resource);
          resource.lease = lease;
          await this.mutable(ids, resource);
        }
        await this.safeDirectory(source);
        await this.noLinks(source);
        if (!(await stat(path.join(source, "level.dat")))?.isFile()) throw Error("目录中缺少 level.dat");
        metadata = await loadWorldInfo(path.join(source, "level.dat"));
      } else throw Error("只支持存档文件夹、ZIP 或 MCWORLD 文件");
      const linkedPlan = mode === "linked" ? await inspectWorldPacks(source) : null;
      const w = {
        id, name: title(name), projectId: profileId, profileId,
        projectRoot: profile ? profile.baseDirectory || profile.root : "",
        createdAt: new Date().toISOString(), ...metadata,
        ...(mode === "linked" ? { linkedPath: source } : {}), copying: true,
      };
      await this.commit(data => {
        if (sourceStat.isDirectory() && data.worlds.some(item => item.linkedPath &&
          overlappingPaths(item.linkedPath, source) && (mode === "linked" || !same(item.linkedPath, source)))) throw Error("该原目录或其上下级目录已经登记，请使用已有卡片或先移除回收站中的登记");
        data.worlds.push(w);
        return w;
      });
      registered = true;
      onProgress({ message: "正在复制存档文件", completed: null, total: null });
      if (mode === "linked") {
        onProgress({ message: "正在登记原目录", completed: 1, total: 1 });
      } else if (archive) {
        await archive.extract(this.location(id), dir => this.safeDirectory(dir));
        await archive.close();
        archive = null;
      } else {
        await fs.cp(source, this.location(id), {
          recursive: true, dereference: false, errorOnExist: true, force: false, preserveTimestamps: true,
          filter: async file => {
            if (lease && same(file, path.join(source, "db/LOCK"))) return false;
            const item = await fs.lstat(file);
            if (item.isSymbolicLink() || (!item.isDirectory() && !item.isFile())) throw Error("存档含链接或非普通文件，已停止复制");
            if (item.isDirectory()) await this.safeDirectory(file);
            return true;
          },
        });
      }
      const importedPath = mode === "linked" ? source : this.location(id);
      onProgress({ message: "正在校验导入结果", completed: null, total: null });
      await this.noLinks(importedPath);
      // 只有工具箱完成的显式克隆能获得测试用途，普通导入和再次复制都不继承。
      const copy = sourceWorldId && testCopy === true && mode === "copy"
        ? { sourceWorldId, directoryId: await directoryId(importedPath) } : null;
      const embedded = linkedPlan || await inspectWorldPacks(importedPath);
      if (!this.reserveWorld) await this.idle(true);
      else if (lease) await this.mutable(ids, resource);
      if (automatic) createdProfile = await this.createImportProfile(w.name, w.id);
      await this.commit(data => {
        const current = this.find(data, null, id);
        if (copy) current.testCopy = copy;
        if (embedded) current.embeddedPacks = embedded;
        if (createdProfile) {
          const selected = this.store.project(createdProfile.project.id);
          current.profileId = selected.id;
          current.projectId = selected.id;
          current.projectRoot = selected.baseDirectory || selected.root;
        }
        delete current.copying;
        return current;
      });
      onProgress({ message: "正在完成登记", completed: 1, total: 1 });
      return this.find(await this.read(), null, id);
    } catch (error) {
      if (registered) throw Error(`导入“${name}”未完成，已保留未完成卡片，可移入回收站后重试：${error.message}`);
      throw error;
      } finally {
        try {
          if (archive) await archive.close();
        } finally {
          try { await lease?.stop(); }
          finally { if (sourceStat.isDirectory()) this.importSources.delete(source); }
        }
      }
    });
  }
}
module.exports = { WorldLibrary };
