const { overlappingPaths } = require("./world-path.cjs");
const path = require("node:path");
const { canonical } = require("../game/game-processes.cjs");

async function verifiedWorker(workers, process) {
  const worker = workers.find(({session: w, observedGame: g}) => g &&
      w.storageMode === "isolated" && w.isolationRoot && w.actualWorldPath && g.registrationId === w.bridgeRegistrationId &&
      Number.isFinite(process.createdMs) && g.pid === process.pid && process.parentPid === w.pid &&
      process.createdMs >= Date.parse(w.startedAt) && process.createdMs <= g.observedAt);
  const game = worker?.sourceSnapshot?.config.game_executable_path;
  return game && (await canonical(game)) === (await canonical(process.path)) ? worker : null;
}

async function assertWorldMutation(sessions, gameProcesses, ids, resource) {
  const independent = ["import", "clone"].includes(resource?.operation) &&
    path.isAbsolute(resource.source) && path.isAbsolute(resource.target);
  const blocked = (message, pid) => Object.assign(Error(message), { code: "WORLD_BUSY", blockingPid: pid });
  const overlaps = actual => overlappingPaths(resource.source, actual) || overlappingPaths(resource.target, actual);
  const check = () => {
    const workers = (sessions?.workers || []).filter(w => w.session?.running || w.stopping);
    if (sessions?.starting) {
      const start = sessions.startingWorld;
      if (!independent || !start?.worldId || ids.includes(start.worldId))
        throw blocked("正在启动或停止游戏，请稍后再管理存档");
      // 未发布隔离目录或新进程尚未登记时，等本次启动结束再按实际路径判断。
      if (!start.actualWorldPath || workers.some(w => !w.session?.storageMode)) return start.settled;
      if (overlaps(start.actualWorldPath)) throw blocked("来源或目标与正在启动的存档重叠");
    }
    if (sessions?.stopping && (!independent || !workers.some(w => w.stopping)))
      throw blocked("正在启动或停止游戏，请稍后再管理存档");
    if (workers.some((w) => ids.includes(w.session?.worldId)))
      throw blocked("该存档正在运行，请先保存并退出该存档");
    if (workers.some((w) => w.session?.storageMode !== "isolated"))
      throw blocked(
        "共享模式或菜单客户端仍在运行，无法确认存档占用，请先退出这些客户端",
      );
    if (independent && workers.some(({ session }) => !session.actualWorldPath || overlaps(session.actualWorldPath)))
      throw blocked("来源或目标与活动存档重叠，或无法确认活动目录");
    if (resource?.lease?.active === false) throw blocked("存档锁已释放，请重新检查来源");
  };
  for (;;) {
    const pending = check();
    if (pending) { await pending; continue; }
    // 此阶段只允许申请锁；锁助手回执返回后，调用方必须再次检查才能读写存档。
    if (independent && resource.reserving) return;
    const processes = await gameProcesses.conflicts();
    const changed = check();
    if (changed) { await changed; continue; }
    if (!independent || resource.lease?.worldLockHeld !== true) {
      const workers = (sessions?.workers || []).filter(w => w.session?.running);
      for (const process of processes) {
        if (!(await verifiedWorker(workers, process)))
          throw blocked(independent ? "存在未托管游戏，且未持有来源数据库锁；请使用独立存档包或在游戏退出后导入" :
            "检测到未由当前工具箱隔离管理的游戏，请退出该游戏后再管理存档", process.pid);
      }
    }
    const last = check();
    if (!last) return;
    await last;
  }
}

module.exports = { assertWorldMutation, verifiedWorker };
