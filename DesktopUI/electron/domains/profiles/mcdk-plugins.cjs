const fs = require("node:fs/promises");
const { createReadStream } = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { atomicWrite } = require("../../services.cjs");

const format = "DaGuoNekoGameToolkit.McdkPlugins/1";
const maxBytes = 2 * 1024 * 1024;
const digest = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");
const conflict = "本机插件列表已变化，请刷新后重试";
const unsafeText = /[\u0000-\u001f\u202a-\u202e\u2066-\u2069]/;

function checkPath(file) {
  if (process.platform !== "win32" || process.arch !== "x64")
    throw Error("内置 MCDK 原生插件只支持 Windows x64");
  if (typeof file !== "string" || !/^[A-Za-z]:[\\/]/.test(file) ||
      unsafeText.test(file) || file.slice(2).includes(":") ||
      file.split(/[\\/]/).some(part => part !== "." && /[. ]$|\.asar$/i.test(part)))
    throw Error("请选择本机磁盘上的插件文件，不能使用网络路径、归档文件或上级目录");
}

async function checkFile(file) {
  checkPath(file);
  const stat = await fs.lstat(file);
  if (!stat.isFile() || stat.nlink !== 1 || (await fs.realpath(file)).toLowerCase() !== file.toLowerCase())
    throw Error("插件路径不能包含硬链接、符号链接或目录联接");
  return stat;
}

async function hashLibrary(file) {
  await checkFile(file);
  const hash = crypto.createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

async function readManifest(file) {
  if ((await checkFile(file)).size > maxBytes) throw Error("plugin.json 超过 2 MB");
  return fs.readFile(file);
}

function parseJson(text, label) {
  try {
    return JSON.parse(text, (_, value) => {
      if (typeof value === "number" && !Number.isFinite(value)) throw Error();
      return value;
    });
  } catch {
    // 不把含插件参数的原始解析错误写入活动记录。
    throw Error(label + " 需要有效的 JSON，不能包含注释或末尾逗号");
  }
}

function manifestInfo(bytes, file) {
  const value = parseJson(bytes.toString("utf8").replace(/^\uFEFF/, ""), "plugin.json");
  if (!value || (value.schema !== undefined && value.schema !== 1) ||
      typeof value.id !== "string" || !value.id.trim() || unsafeText.test(value.id))
    throw Error("plugin.json 需要 schema 1 和非空的插件 id");
  const { major = 0, minor = 0 } = value.abi || {};
  if ((major !== 0 && major !== 1) || minor !== 0)
    throw Error("插件 ABI 与内置 MCDK 的 1.0 不兼容");
  // v1.6.5 的 Windows x64 Release 不取 .debug 键，也不猜测 DLL 名称。
  const relative = value.libraries?.["windows.x86_64"];
  if (typeof relative !== "string" || path.extname(relative).toLowerCase() !== ".dll")
    throw Error("plugin.json 缺少 libraries 中的 windows.x86_64 DLL");
  if (path.isAbsolute(relative) || relative.includes(":") || relative.split(/[\\/]/).includes(".."))
    throw Error("plugin.json 中的 DLL 必须使用插件目录内的相对路径");
  const library = path.join(path.dirname(file), relative);
  const { name = "", version = "", permissions = [], mcpTools = [] } = value;
  if (!Array.isArray(permissions) || !Array.isArray(mcpTools))
    throw Error("plugin.json 的 permissions 和 mcpTools 必须是数组");
  const tools = mcpTools.map(item => item?.name);
  if ([name, version, ...permissions, ...tools].some(item => typeof item !== "string" || unsafeText.test(item)))
    throw Error("plugin.json 的名称、版本、权限和工具名应为不含控制字符的字符串");
  if (tools.some(tool => !tool) || new Set(tools).size !== tools.length ||
      mcpTools.some(item => !item.inputSchema || typeof item.inputSchema !== "object" || Array.isArray(item.inputSchema)))
    throw Error("plugin.json 中的 MCP 工具需要唯一的名称和对象类型的 inputSchema");
  return {
    manifest: file,
    manifestHash: digest(bytes),
    pluginId: value.id,
    name: name || value.id,
    version,
    permissions,
    tools,
    library,
  };
}

async function inspectSelection(selected) {
  checkPath(selected);
  const file = path.resolve(selected);
  let info;
  if (path.basename(file).toLowerCase() === "plugin.json") {
    const manifest = path.join(path.dirname(file), "plugin.json");
    info = manifestInfo(await readManifest(manifest), manifest);
  } else if (path.extname(file).toLowerCase() === ".dll")
    info = { name: path.basename(file), library: file };
  else throw Error("请在插件目录中选择 plugin.json，或直接选择 DLL 文件");
  return {
    id: crypto.randomUUID(),
    enabled: false,
    priority: 0,
    ...info,
    libraryHash: await hashLibrary(info.library),
  };
}

async function verify(plugin) {
  try {
    // 固定原始清单和入口库，清单变化后不再跟随其中的新路径。
    if (plugin.manifest && digest(await readManifest(plugin.manifest)) !== plugin.manifestHash)
      throw Error("plugin.json 已变化");
    if (await hashLibrary(plugin.library) !== plugin.libraryHash) throw Error("DLL 已变化");
  } catch (error) {
    throw Error("插件「" + plugin.name + "」无法验证，请停用或移除后重新添加。" + error.message);
  }
}

function trustDetails(plugin) {
  return [
    "插件及其依赖可使用 MCDK 的全部权限，包括读写存档、改写启动参数和访问网络。权限声明不限制实际行为。",
    "从下次启动起生效。工具箱只校验清单和入口 DLL，依赖由插件自行加载。",
    "入口 DLL：" + plugin.library,
    "SHA-256：" + plugin.libraryHash,
    ...(plugin.manifest ? [
      "清单：" + plugin.manifest,
      "插件 ID：" + plugin.pluginId,
      "声明权限：" + (plugin.permissions.join("、") || "无"),
      "声明的 MCP 工具：" + (plugin.tools.join("、") || "无"),
    ] : ["直接加载 DLL，没有插件清单。"]),
  ].join("\n");
}

function declarationsFor(plugins) {
  const result = plugins.filter(plugin => plugin.enabled).map(plugin => ({
    enable: true,
    path: plugin.manifest ? path.dirname(plugin.manifest) : plugin.library,
    ...(plugin.manifest ? { id: plugin.pluginId } : {}),
    priority: plugin.priority,
    ...(Object.hasOwn(plugin, "config") ? { config: plugin.config } : {}),
  }));
  // 启动时通过 Windows 环境变量传给内置 MCDK，预留变量名、等号和结尾空字符。
  if ("MCDEV_PLUGINS=".length + JSON.stringify(result).length + 1 > 32767)
    throw Error("已启用插件的声明合计过长，请缩短配置或停用部分插件");
  return result;
}

class McdkPlugins {
  constructor(dataRoot, protection) {
    this.file = path.join(dataRoot, "mcdk-plugins.bin");
    this.protection = protection;
    this.busy = false;
  }

  async readBytes() {
    let stat;
    try {
      stat = await fs.lstat(this.file);
    } catch (error) {
      if (error.code === "ENOENT") return null;
      throw error;
    }
    if (!stat.isFile() || !stat.size || stat.size > maxBytes)
      throw Error("本机插件记录文件无效，原文件已保留");
    return fs.readFile(this.file);
  }

  async list() {
    const bytes = await this.readBytes();
    if (!bytes) return { revision: digest(""), plugins: [] };
    let data;
    try {
      data = JSON.parse(this.protection.decryptString(bytes));
    } catch {
      throw Error("无法读取本机插件记录，请检查 mcdk-plugins.bin 或其备份");
    }
    if (data?.format !== format || !Array.isArray(data.plugins) ||
        data.plugins.some(plugin => typeof plugin?.enabled !== "boolean"))
      throw Error("无法识别本机插件记录格式，原文件已保留");
    return { revision: digest(bytes), plugins: data.plugins };
  }

  async change(revision, edit) {
    if (this.busy) throw Error("正在修改本机插件列表，请稍后重试");
    this.busy = true;
    try {
      const current = await this.list();
      if (current.revision !== revision) throw Error(conflict);
      const { plugins } = current;
      if (await edit(plugins) === false) return null;
      const bytes = this.protection.encryptString(JSON.stringify({ format, plugins }));
      if (bytes.length > maxBytes) throw Error("本机插件记录合计不能超过 2 MB");
      const before = await this.readBytes();
      if (digest(before || "") !== revision) throw Error(conflict);
      if (before) {
        await atomicWrite(this.file + ".bak", before);
        if (digest(await this.readBytes() || "") !== revision) throw Error(conflict);
      }
      await atomicWrite(this.file, bytes);
      return { revision: digest(bytes), plugins };
    } finally {
      this.busy = false;
    }
  }

  add(revision, selected) {
    return this.change(revision, async plugins => {
      plugins.push(await inspectSelection(selected));
    });
  }

  remove({ id, revision }) {
    return this.change(revision, plugins => {
      const index = plugins.findIndex(item => item.id === id);
      if (index < 0) throw Error("插件记录不存在，请刷新列表");
      plugins.splice(index, 1);
    });
  }

  update({ id, revision, enabled, priority, configText }, confirm) {
    return this.change(revision, async plugins => {
      const plugin = plugins.find(item => item.id === id);
      if (!plugin) throw Error("插件记录不存在，请刷新列表");
      if (enabled !== undefined) {
        if (typeof enabled !== "boolean" || priority !== undefined || configText !== undefined)
          throw Error("请单独修改插件的启用状态");
        plugin.enabled = enabled;
        if (enabled) {
          declarationsFor(plugins);
          await verify(plugin);
          if (await confirm(trustDetails(plugin)) !== true) return false;
          await verify(plugin);
        }
        return;
      }
      if (plugin.enabled) throw Error("请先停用插件，再修改配置");
      if (!Number.isInteger(priority) || priority < -2147483648 || priority > 2147483647)
        throw Error("加载优先级应为 32 位整数");
      if (typeof configText !== "string" || Buffer.byteLength(configText) > maxBytes)
        throw Error("插件配置应为 2 MB 以内的 JSON 文本");
      plugin.priority = priority;
      if (configText.trim()) plugin.config = parseJson(configText, "插件配置");
      else delete plugin.config;
    });
  }

  async declarations() {
    const { revision, plugins } = await this.list();
    for (const plugin of plugins) if (plugin.enabled) await verify(plugin);
    if (digest(await this.readBytes() || "") !== revision) throw Error(conflict);
    return declarationsFor(plugins);
  }
}

module.exports = { McdkPlugins };
