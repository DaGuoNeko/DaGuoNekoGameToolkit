const fs = require("node:fs/promises");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { defaultRoot, findForeground } = require("./foreground-instance.cjs");
const { Server } = require("@modelcontextprotocol/sdk/server/index.js");
const {
  StdioServerTransport,
} = require("@modelcontextprotocol/sdk/server/stdio.js");
const {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} = require("@modelcontextprotocol/sdk/types.js");
const {
  tools,
  validate,
  result,
  localMultiplayer,
} = require("./automation-tools.cjs");
const rootArg = process.argv.indexOf("--data-dir");
const root =
  rootArg >= 0
    ? process.argv[rootArg + 1]
    : process.env.DGN_GAME_DATA_DIR ||
      defaultRoot();
async function connection(root) {
  const raw = await fs.readFile(path.join(root, "mcp/connection.json"), "utf8");
  if (raw.length > 4096) throw Error("工具箱连接文件无效");
  const c = JSON.parse(raw);
  if (
    c.version !== 1 ||
    !Number.isInteger(c.port) ||
    c.port < 1 ||
    c.port > 65535 ||
    !/^[a-f0-9]{64}$/.test(c.token) ||
    typeof c.instanceId !== "string"
  )
    throw Error("工具箱连接文件无效");
  return c;
}
async function forward(owner, name, args) {
  const c = await connection(owner.dataRoot);
  if (c.instanceId !== owner.instanceId) throw Error("工具箱前台已切换，请重新确认目标");
  if (name === "launch_joined_client" && !(c.apiVersion >= 3))
    throw Error(
      "当前运行的旧工具箱尚未接入原生 OreUI 联机，请保存游戏后切换到新版工具箱",
    );
  const response = await fetch(`http://127.0.0.1:${c.port}/call`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer " + c.token,
    },
    body: JSON.stringify({ name, arguments: args, instanceId: c.instanceId }),
    redirect: "error",
    signal: AbortSignal.timeout(110000),
  });
  let size = 0;
  const chunks = [];
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > 24 * 1024 * 1024) throw Error("工具箱结果过大");
    chunks.push(chunk);
  }
  const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (!response.ok) throw Object.assign(Error(body.error || `工具箱 HTTP ${response.status}`), {details:body.details});
  return body;
}
async function launchRegistered() {
  const config = JSON.parse(await fs.readFile(path.join(root, "mcp/app.json"), "utf8"));
  if (!path.isAbsolute(config.executable) || !Array.isArray(config.args) ||
      config.args.some(x => typeof x !== "string"))
    throw Error("请先手动打开新版工具箱一次，登记启动路径");
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.DGN_GAME_HEADLESS;
  if (path.resolve(root).toLowerCase() === path.resolve(defaultRoot()).toLowerCase())
    delete env.DGN_GAME_DATA_DIR;
  else env.DGN_GAME_DATA_DIR = root;
  const child = spawn(config.executable, config.args, { detached: true, stdio: "ignore", shell: false, env });
  await new Promise((resolve, reject) => { child.once("spawn", resolve); child.once("error", reject); });
  child.unref();
}

let opening;
async function foreground(show) {
  let owner = await findForeground(defaultRoot(), show);
  if (!owner) {
    opening ??= launchRegistered().then(() => waitForWindow()).finally(() => { opening = null; });
    owner = await opening;
  } else if (owner.state === "starting") owner = await waitForWindow();
  if (owner.state === "closing") throw Error("工具箱正在关闭，请等待退出后重新查询状态");
  if (owner.state === "disabled") throw Error("前台工具箱已打开；AI MCP 已关闭，请在设置中开启");
  return owner;
}

async function waitForWindow() {
  const deadline = Date.now() + 15000;
  do {
    await new Promise(resolve => setTimeout(resolve, 150));
    const owner = await findForeground(defaultRoot());
    if (owner && owner.state !== "starting") return owner;
  } while (Date.now() < deadline);
  throw Error("前台工具箱尚未就绪；请检查窗口及已登记的版本");
}
const server = new Server(
  { name: "daguoneko-toolbox", version: "0.1.0" },
  {
    capabilities: { tools: {} },
    instructions:
      "大果喵工具箱负责多客户端生命周期与定向路由，原 mcdk_game 保留。先 toolbox_status/list_clients 确认 instanceId、sessionId 与 generation。" +
      "核对 toolbox_status.capabilities.worldLaunchModes，用 list_worlds 查看 lastLaunchMode 和快速测试清单。launch_world 与 preview_world_launch 默认 mode=last 沿用上次方式，可指定 profile 使用绑定配置或 quick 使用已保存清单。用 launchMode 核对实际方式。" +
      localMultiplayer.guidance +
      localMultiplayer.remoteRooms +
      "launch_client 保留主菜单，自动入房优先 launch_joined_client。内置 MCDK 1.6.5 用 client_input 后台投递，视角用 /turn，精确重载用 reload_client 的 mcdk_scripts。各客户端的桌面键鼠仍需串行操作。代码/重载/输入超时结果未知，禁止自动重放。关闭前保存游戏。",
  },
);
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));
server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args = {} } = request.params;
  try {
    validate(name, args);
    let owner;
    try {
      owner = await foreground(name === "open_toolbox");
    } catch (error) {
      if (name === "toolbox_status" || name === "open_toolbox")
        return result({ online: false, message: error.message });
      throw error;
    }
    // 显式绑定测试数据的写入不能转投另一个工作区。
    if (name !== "open_toolbox" && path.resolve(root).toLowerCase() !== path.resolve(defaultRoot()).toLowerCase() &&
        path.resolve(root).toLowerCase() !== owner.dataRoot.toLowerCase())
      throw Error("已有前台工具箱正在使用另一个数据目录；本次请求未执行");
    return await forward(owner, name === "open_toolbox" ? "toolbox_status" : name, args);
  } catch (error) {
    return {
      isError: true,
      ...(error.details ? {structuredContent:{details:error.details}} : {}),
      content: [
        {
          type: "text",
          text:
            error.message +
            "；连接失败或超时不代表操作未执行。启动重试请复用 instanceId/requestId；其他写操作先检查状态，禁止自动重放。",
        },
      ],
    };
  }
});
server.connect(new StdioServerTransport()).catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
