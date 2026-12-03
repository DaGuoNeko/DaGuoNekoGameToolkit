const fs = require("node:fs/promises");
const net = require("node:net");
const path = require("node:path");
const { randomUUID } = require("node:crypto");

const defaultRoot = () => path.join(process.env.LOCALAPPDATA, "DaGuoNeko_GameToolkit");
const record = root => path.join(root, "mcp/foreground.json");
const pipe = id => "\\\\.\\pipe\\DgnToolboxForeground-" + id;

// Electron 的单实例锁决定谁能登记。管道只查询或唤起窗口，不接受业务请求。
async function registerForeground(root, dataRoot, state, show, atomicWrite) {
  const id = randomUUID();
  const server = net.createServer(socket => {
    socket.on("error", () => {});
    socket.setTimeout(2000, () => socket.destroy());
    socket.once("data", command => {
      if (command.length !== 1 || command[0] > 1) return socket.destroy();
      if (command[0] === 1) show();
      socket.end(state());
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(pipe(id), resolve);
  });
  try {
    await atomicWrite(record(root), JSON.stringify({ id, dataRoot: path.resolve(dataRoot) }));
  } catch (error) {
    server.close();
    throw error;
  }
  return async () => {
    await fs.unlink(record(root)).catch(error => { if (error.code !== "ENOENT") throw error; });
    server.close();
  };
}

async function findForeground(root, show = false) {
  let owner;
  try { owner = JSON.parse(await fs.readFile(record(root), "utf8")); }
  catch (error) { if (error.code === "ENOENT") return null; throw error; }
  if (!/^[a-f0-9-]{36}$/.test(owner.id) || !path.isAbsolute(owner.dataRoot))
    throw Error("工具箱前台登记无效");
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(pipe(owner.id), () => socket.write(Buffer.from([show ? 1 : 0])));
    let state = "";
    socket.setTimeout(2000, () => socket.destroy(Error("工具箱前台未响应")));
    socket.on("data", chunk => {
      state += chunk;
      if (state.length > 36) socket.destroy(Error("工具箱前台状态无效"));
    });
    socket.on("error", error => ["ENOENT", "ECONNREFUSED"].includes(error.code) ? resolve(null) : reject(error));
    socket.once("end", () => {
      if (/^[a-f0-9-]{36}$/.test(state)) resolve({ ...owner, state: "ready", instanceId: state });
      else if (["starting", "disabled", "closing"].includes(state)) resolve({ ...owner, state });
      else reject(Error("工具箱前台状态无效"));
    });
  });
}

module.exports = { defaultRoot, registerForeground, findForeground };
