const path = require("node:path");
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
module.exports = { LIBRARY_NAME, ID, managedId, folderFor, overlappingPaths };
