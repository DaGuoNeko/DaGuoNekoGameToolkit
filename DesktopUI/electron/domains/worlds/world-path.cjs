const path = require("node:path");
const fs = require("node:fs/promises");
const LIBRARY_NAME = "DaGuoNekoGameToolkit";
const ID = /^w_[a-f0-9]{32}$/;
function managedId(folder) {
  if (typeof folder !== "string") return null;
  const parts = folder.split("/");
  return parts.length === 2 && parts[0] === LIBRARY_NAME && ID.test(parts[1])
    ? parts[1]
    : null;
}
const folderFor = (id) => `${LIBRARY_NAME}/${id}`;
function overlappingPaths(a, b) {
  const from = path.resolve(a).toLowerCase(), to = path.resolve(b).toLowerCase();
  return from === to || from.startsWith(path.join(to, path.sep)) || to.startsWith(path.join(from, path.sep));
}
// 启动只检查目录边界，不读取资源内容。手动诊断在同一次遍历中收集文件和空目录。
async function walkPackDirectory(root, visit) {
  const stat = await fs.lstat(root);
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw Error("资源根目录被重定向或不是文件夹：" + root);
  const queue = [root];
  while (queue.length) {
    const dir = queue.pop();
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) throw Error("资源目录含链接：" + path.join(dir,entry.name));
      if (entry.isDirectory()) queue.push(path.join(dir,entry.name));
      visit?.(dir, entry);
    }
  }
}
module.exports = { LIBRARY_NAME, ID, managedId, folderFor, overlappingPaths, walkPackDirectory };
