const path = require("node:path");
const fs = require("node:fs/promises");
const crypto = require("node:crypto");
const { atomicWrite } = require("./services.cjs");
const { inspectEngine, engineCapabilities, profileForDigest } = require("./domains/client/engine-profiles.cjs");

// 升级验收条件时同步修改协议号，不继承此前的通过记录。
const protocol = 1;
const pending = "首次启动将用两个临时存档验证独立主机";
const passed = "本机双存档验证通过";
const versionPattern = /^\d+\.\d+\.\d+\.\d+$/;

async function runtimeKey(runtime) {
  const hash = crypto.createHash("sha256");
  for (const name of ["mcdk.exe", "native/dgn-host-isolation.dll", "native/koffi.node"])
    hash.update(crypto.createHash("sha256").update(await fs.readFile(path.join(runtime, name))).digest());
  return hash.digest("hex");
}

function localProfile({ digest, version }) {
  return {
    digest, version, adaptive: true, autoJoin: true, remoteNetwork: false,
    isolatedHost: true, isolatedClient: false,
    hostVerification: { status: "passed", message: passed },
    label: "独立主机本机已验证 · 自动探测联机",
  };
}

class HostVerification {
  constructor({ runtime, dataRoot, protection, probe, onError }) {
    Object.assign(this, { runtime, dataRoot, protection, probe, onError });
    this.file = path.join(dataRoot, "verified-hosts.bin");
    this.records = new Map();
    this.failures = new Map();
    this.current = null;
    this.controller = new AbortController();
  }
  async load() {
    try {
      this.key = await runtimeKey(this.runtime);
    } catch {
      this.onError({method:"host-verification.runtime", message:"无法读取独立主机运行库，请完整解压工具箱后重新启动"});
      return;
    }
    try {
      const stat = await fs.lstat(this.file);
      if (!stat.isFile() || stat.size > 128 * 1024) throw Error("无效的验证记录");
      const value = JSON.parse(this.protection.decryptString(await fs.readFile(this.file)));
      if (value.protocol !== protocol || value.runtime !== this.key) return;
      if (!Array.isArray(value.records)) throw Error("无效的验证记录");
      for (const record of value.records) {
        if (/^[a-f0-9]{64}$/.test(record?.digest) && versionPattern.test(record.version) &&
            !profileForDigest(record.digest))
          this.records.set(record.digest, record);
      }
    } catch (error) {
      if (error.code === "ENOENT") return;
      this.records.clear();
      this.onError({method:"host-verification.load", message:"本机独立主机验证记录不可用，将在下次启动时重新验证"});
    }
  }
  async checkRuntime() {
    if (this.key !== await runtimeKey(this.runtime))
      throw Error("验证期间隔离运行库发生变化，请重启工具箱");
  }
  localProfiles() {
    return Array.from(this.records.values(), localProfile);
  }
  capabilities(profile) {
    const result = engineCapabilities(profile);
    if (profile?.adaptive && this.records.get(profile.digest)?.version === profile.version && profile.version)
      result.isolatedHost = "verified";
    return result;
  }
  async inspect(file) {
    const engine = await inspectEngine(file);
    const { profile, digest, version } = engine;
    if (!profile?.adaptive || !versionPattern.test(version)) return engine;
    if (this.records.get(digest)?.version === version) {
      engine.profile = localProfile(engine);
      engine.capabilities = this.capabilities(engine.profile);
    } else {
      const failure = this.failures.get(digest);
      profile.hostVerification = this.current?.digest === digest
        ? { status: "running", message: this.current.message }
        : failure ? { status: "failed", message: failure }
          : { status: "pending", message: pending };
    }
    return engine;
  }
  async verify(engine, publish) {
    const { digest, version, file } = engine;
    const signal = this.controller.signal;
    signal.throwIfAborted();
    if (this.current) throw Error("已有独立主机验证正在进行");
    const checkGame = async () => {
      const actual = await this.inspect(file);
      if (actual.digest !== digest || actual.version !== version || !actual.profile?.hostVerification)
        throw Error("待验证的游戏程序发生变化，请重新选择");
      return actual;
    };
    const actual = await checkGame();
    if (actual.profile.isolatedHost) return actual;
    if (this.current) throw Error("已有独立主机验证正在进行");
    const progress = message => {
      this.current = { version, digest, message };
      publish();
    };
    progress("正在准备两个临时存档");
    try {
      await this.checkRuntime();
      signal.throwIfAborted();
      const result = await this.probe({
        runtime: this.runtime, dataRoot: this.dataRoot, engine: actual, signal, progress,
      });
      if (result?.passed !== true) throw Error("双存档验证未完成");
      await this.checkRuntime();
      await checkGame();
      signal.throwIfAborted();
      const record = { digest, version, verifiedAt: new Date().toISOString() };
      const records = [...this.records.values()].filter(r => r.digest !== digest).slice(-127);
      records.push(record);
      const sealed = this.protection.encryptString(JSON.stringify({protocol, runtime:this.key, records}));
      await atomicWrite(this.file, sealed);
      this.records = new Map(records.map(r => [r.digest, r]));
      this.failures.delete(digest);
    } catch (error) {
      if (signal.aborted) throw signal.reason;
      // 运行库已被替换或临时进程无法确认退出时，共享模式也不能继续启动。
      if (error.stopLaunch) throw error;
      await this.checkRuntime();
      const message = "独立主机验证失败：" + error.message;
      this.failures.set(digest, message);
      this.onError({method:"host-verification.failed", message: version + " " + message});
    } finally {
      this.current = null;
      publish();
    }
    return checkGame();
  }
  cancel() {
    this.controller.abort(Error("工具箱正在关闭，已取消独立主机验证"));
  }
}
module.exports = { HostVerification };
