// A separate utility process owns every native handle. If it dies, Windows
// closes the kill-on-close Job and terminates only this launch's descendants.
const path = require("node:path");
const { environmentBlock } = require("./isolation-environment.cjs");
const port = process.parentPort;
const send = (value) =>
  port ? port.postMessage(value) : process.send?.(value);
const listen = (fn) =>
  port ? port.on("message", (e) => fn(e.data)) : process.on("message", fn);
let api,
  kernel,
  info = {},
  mutex,
  saveLock,
  owner,
  timer,
  deadline,
  initialized = false,
  finished = false;
function finish(code = 0, error) {
  if (finished) return;
  finished = true;
  clearInterval(timer);
  clearTimeout(deadline);
  if (info.process) api.close(info);
  if (saveLock) kernel.close(saveLock);
  if (mutex) api.release(mutex);
  if (owner) kernel.close(owner);
  send({ type: "exit", code, error });
  setTimeout(() => process.exit(0), 100);
}
listen((message) => {
  if (finished) return;
  try {
    if (message.type === "init") {
      if (initialized) throw Error("重复初始化隔离服务");
      initialized = true;
      const { runtime, lockName, worldLock, holdWorldLock, ownerPid } = message;
      const koffi = require(path.join(runtime, "native/koffi.node"));
      const lib = koffi.load(
        path.join(runtime, "native/dgn-host-isolation.dll"),
      );
      if(lib.func("DgnIsolationVersion","uint32_t",[])()!==2)throw Error("独立主机运行库版本不匹配，请完整解压新版工具箱");
      const Process = koffi.struct("DgnProcess", {
        process: "void *",
        thread: "void *",
        job: "void *",
        gate: "void *",
        pid: "uint32_t",
        error: "uint32_t",
      });
      api = {
        spawn: lib.func("DgnSpawn", "bool", [
          "str16",
          "str16",
          "void *",
          "str16",
          "str16",
          "int32_t",
          koffi.out(koffi.pointer(Process)),
        ]),
        resume: lib.func("DgnResume", "bool", [koffi.pointer(Process)]),
        poll: lib.func("DgnPoll", "bool", [
          koffi.pointer(Process),
          koffi.out(koffi.pointer("uint32_t")),
        ]),
        close: lib.func("DgnClose", "void", [koffi.pointer(Process)]),
        acquire: lib.func("DgnAcquire", "void *", ["str16"]),
        release: lib.func("DgnRelease", "void", ["void *"]),
        free: lib.func("DgnWorldFree", "bool", ["str16"]),
      };
      const k32 = koffi.load("kernel32.dll");
      kernel = {
        open: k32.func("OpenProcess", "void *", [
          "uint32_t",
          "bool",
          "uint32_t",
        ]),
        wait: k32.func("WaitForSingleObject", "uint32_t", [
          "void *",
          "uint32_t",
        ]),
        close: k32.func("CloseHandle", "bool", ["void *"]),
      };
      owner = kernel.open(0x100000, false, ownerPid);
      if (!owner) throw Error("无法确认工具箱进程身份");
      mutex = api.acquire(lockName);
      if (!mutex)
        throw Error(
          "此存档已有主机运行，或上次隔离进程异常退出，请确认旧游戏已结束后重试",
        );
      if (worldLock && !api.free(worldLock))
        throw Error("此存档仍被其他游戏占用，请先在该游戏中保存并退出");
      if (worldLock && holdWorldLock) {
        const fs = require("node:fs");
        const db = fs.lstatSync(path.dirname(worldLock), { throwIfNoEntry: false });
        if (db) {
          const existing = fs.lstatSync(worldLock, { throwIfNoEntry: false });
          if (!db.isDirectory() || db.isSymbolicLink() || (existing && (!existing.isFile() || existing.isSymbolicLink())))
            throw Error("存档数据库锁路径无效");
          // 仅共享读权限。缺失的 LOCK 用临时句柄创建，关闭时由系统删除。
          const openFile = k32.func("CreateFileW", "void *", ["str16", "uint32_t", "uint32_t", "void *", "uint32_t", "uint32_t", "void *"]);
          const access = existing ? 0xc0000000 : 0xc0010000;
          const flags = existing ? 0x00200000 : 0x04200100;
          const handle = openFile(worldLock, access, 1, null, existing ? 3 : 1, flags, null);
          if (!handle || BigInt.asUintN(64, koffi.address(handle)) === 0xffffffffffffffffn)
            throw Error("无法在操作期间锁定存档数据库，请确认游戏已保存并退出");
          saveLock = handle;
        }
      }
      if (!holdWorldLock)
        deadline = setTimeout(() => finish(-1, "隔离启动准备超时"), 120000);
      timer = setInterval(() => {
        try {
          if (kernel.wait(owner, 0) !== 0x102)
            return finish(-1, "工具箱已退出");
          if (info.process) {
            const code = [0];
            if (api.poll(info, code)) finish(code[0]);
          }
        } catch (e) {
          finish(-1, e.message);
        }
      }, 100);
      send({ type: "reserved", worldLockHeld: !!saveLock });
    } else if (message.type === "launch") {
      if (!api || info.process) throw Error("无效隔离启动状态");
      const env = environmentBlock(message.env);
      if (
        !api.spawn(
          message.exe,
          message.cwd,
          env,
          message.outPipe,
          message.errPipe,
          message.background === true ? 1 : 0,
          info,
        )
      )
        throw Error("无法创建隔离启动器，Windows 错误 " + info.error);
      send({ type: "ready", pid: info.pid });
    } else if (message.type === "resume") {
      if (!info.process || !api.resume(info)) throw Error("无法恢复隔离启动器");
      clearTimeout(deadline);
      send({ type: "spawn" });
    } else if (message.type === "stop") finish(1);
  } catch (e) {
    finish(-1, e.message);
  }
});
if (!port) process.on("disconnect", () => finish(-1, "工具箱连接已断开"));
setTimeout(() => {
  if (!initialized) process.exit(1);
}, 15000).unref();
