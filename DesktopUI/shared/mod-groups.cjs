function stem(pack) {
  return String(pack.packName || pack.name || "")
    .replace(/[._-]?(behavior_packs?|resource_packs?|behavior|resource|bp|rp)$/i, "")
    .replace(/[BR]$/, "")
    .toLowerCase();
}

// 行为包和资源包是同一个模组的两半。只在文件夹名或显示名能唯一对上时合并。
function groupMods(packs) {
  const list = Array.isArray(packs) ? packs : [];
  const used = new Set();
  const resources = list.filter(pack => pack.kind === "resource");
  const behaviors = list.filter(pack => pack.kind === "behavior");
  const matches = new Map();
  // 先按目录、再按显示名做双向唯一匹配，冲突时保留独立包供用户判断。
  for (const key of [stem, item => String(item.name || "").trim().toLowerCase()]) {
    const candidates = new Map();
    for (const pack of list) {
      if (used.has(pack) || matches.has(pack) || !["behavior","resource"].includes(pack.kind)) continue;
      const name = key(pack);
      if (!name) continue;
      const id = JSON.stringify([pack.sourceId || "",name]);
      if (!candidates.has(id)) candidates.set(id, {behavior:[],resource:[]});
      candidates.get(id)[pack.kind].push(pack);
    }
    for (const {behavior,resource} of candidates.values()) {
      if (behavior.length !== 1 || resource.length !== 1) continue;
      matches.set(behavior[0],resource[0]);
      used.add(resource[0]);
    }
  }
  const mods = [];
  const push = (name, behavior, resource) => {
    const halves = [behavior, resource].filter(Boolean);
    mods.push({
      name: name || halves[0]?.packName || "未命名模组",
      behavior: behavior || null,
      resource: resource || null,
      packIds: halves.map(pack => pack.packId).filter(Boolean),
    });
  };
  for (const pack of behaviors) {
    const match = matches.get(pack);
    push(pack.name || match?.name, pack, match);
  }
  for (const pack of resources) if (!used.has(pack)) push(pack.name, null, pack);
  for (const pack of list) {
    if (pack.kind === "behavior" || pack.kind === "resource") continue;
    mods.push({ name: pack.name || pack.packName || "未命名模组", behavior: null, resource: null, packIds: [pack.packId].filter(Boolean) });
  }
  return mods;
}

module.exports = { groupMods, stem };
