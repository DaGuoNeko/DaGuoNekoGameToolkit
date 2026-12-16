const fs = require("node:fs/promises");
const path = require("node:path");
const { createHash, randomUUID } = require("node:crypto");
const jsonc = require("jsonc-parser");
const { inspectSelection, verifySelection, readSelectedFile } = require("../../file-selection.cjs");
const { defaults, validateProject } = require("../../../shared/action-design.cjs");
const { importActions, resources } = require("./action-resources.cjs");
const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const decode = bytes => new TextDecoder("utf8",{fatal:true}).decode(bytes);
async function readFile(file) {
  return readSelectedFile(await inspectSelection(file,"file"), 2 * 1024 * 1024, "动作工程");
}
async function importFile(file, view) {
  if (!/\.jsonc?$/i.test(file)) throw Error("请使用 JSON 文件");
  const errors = [], data = jsonc.parse(decode(await readFile(file)), errors, {allowTrailingComma:true});
  if (errors.length) throw Error("动作文件 JSON 格式错误");
  return importActions(data,view);
}
async function readLibrary(root, revision) {
  if (!root) throw Error("实例缺少动作目录");
  const file = path.join(root, "library.json");
  let original;
  try { await inspectSelection(root, "directory"); original = await readFile(file); }
  catch (e) { if (e.code !== "ENOENT") throw e; }
  const current = original ? hash(original) : "initial";
  if (revision !== undefined && revision !== current) throw Error("动作工程已变化，请重新读取");
  return { project:original ? validateProject(JSON.parse(decode(original))) : defaults(), revision:current };
}
async function saveLibrary(root, project, revision) {
  validateProject(project);
  const bytes = Buffer.from(JSON.stringify(project) + "\n");
  if (bytes.length > 512 * 1024) throw Error("动作工程超过 512KB");
  await fs.mkdir(root,{recursive:true});
  const dir = await inspectSelection(root,"directory");
  const current = await readLibrary(root,revision);
  const dest = path.join(root,"library.json"), temp = path.join(root,randomUUID()+".tmp");
  let backup = null;
  if (current.revision !== "initial") {
    const original = await readFile(dest);
    if (hash(original) !== current.revision) throw Error("动作工程已变化");
    backup = path.join(root, "library-" + randomUUID() + ".bak");
    await fs.writeFile(backup,original,{flag:"wx"});
  }
  await fs.writeFile(temp,bytes,{flag:"wx"});
  try {
    await verifySelection(dir);
    await readLibrary(root,current.revision);
    await fs.rename(temp,dest);
  } catch (error) {
    await fs.unlink(temp).catch(()=>{});
    throw error;
  }
  return {revision:hash(bytes), backup:!!backup};
}
async function exportFolder(root, revision, parent) {
  const {project} = await readLibrary(root,revision);
  const files = resources(project,revision);
  const selected = await inspectSelection(parent,"directory");
  const folder = path.join(selected.path, "DgnActions-" + randomUUID().slice(0,8));
  await fs.mkdir(folder);
  for (const [name,content] of Object.entries(files)) {
    const file = path.join(folder,name);
    await verifySelection(selected);
    await fs.mkdir(path.dirname(file),{recursive:true});
    await inspectSelection(path.dirname(file),"directory");
    await fs.writeFile(file,content,{flag:"wx"});
  }
  await readLibrary(root,revision);
  return {folder,revision};
}
module.exports = { importFile, readLibrary, saveLibrary, exportFolder };
