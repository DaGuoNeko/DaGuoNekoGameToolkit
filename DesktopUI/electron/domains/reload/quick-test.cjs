function validateModIds(ids) {
  if (
    !Array.isArray(ids) ||
    ids.length > 1000 ||
    new Set(ids).size !== ids.length ||
    ids.some((id) => typeof id !== "string" || !/^[a-f0-9-]{36}$/.test(id))
  )
    throw Error("快速测试模组选择无效，请刷新后重试");
  return [...ids];
}
// 快速测试清单独立于启动方式。普通启动保留清单，[] 表示曾明确选择不加载外部模组。
function worldLaunchInfo(world) {
  const hasQuickTest = Array.isArray(world.quickTestModIds);
  return {
    lastLaunchMode: ["profile", "quick"].includes(world.lastLaunchMode) ? world.lastLaunchMode : null,
    hasQuickTest,
    quickTestModIds: hasQuickTest ? [...world.quickTestModIds] : null,
  };
}
function resolveWorldMode(world, mode) {
  if (mode === "last") {
    // 旧索引只保存了勾选清单，没有最后启动方式。
    mode = world.lastLaunchMode ?? (world.quickTestModIds == null ? "profile" : "quick");
  }
  if (mode !== "quick" && mode !== "profile")
    throw Error("存档启动方式无效，请指定 profile 或 quick");
  if (mode === "quick" && world.quickTestModIds == null)
    throw Error("此存档还没有快速测试记录，请先在工具箱中选择模组并启动一次快速测试");
  return mode;
}
function assertLaunchSelection(world, expected) {
  if ((world.profileId || world.projectId) !== (expected.profileId || expected.projectId) ||
      world.lastLaunchMode !== expected.lastLaunchMode ||
      JSON.stringify(world.quickTestModIds) !== JSON.stringify(expected.quickTestModIds))
    throw Error("存档的配置绑定、启动方式或快速测试清单已变化，请刷新后核对");
}
async function savedQuickTest(library, ids) {
  const modIds = validateModIds(ids);
  if (!library) throw Error("模组库尚未就绪");
  const catalog = await library.list({ initialize: false });
  if (modIds.length && catalog.revision == null) throw Error("未找到原模组库，请在工具箱重新勾选快速测试模组");
  return { selection: { modIds, revision: catalog.revision }, mods: selectedMods(catalog, modIds) };
}
async function quickTestMods(library, selection) {
  const ids = validateModIds(selection.modIds);
  if (!library) throw Error("模组库尚未就绪");
  const snapshot = await library.list({ initialize: false });
  if (selection.revision !== snapshot.revision)
    throw Error("模组库已变化，请关闭并重新打开快速测试后再选择");
  return selectedMods(snapshot, ids);
}
function selectedMods(snapshot, ids) {
  const byId = new Map(snapshot.mods.map(mod => [mod.id, mod]));
  return ids.map((id) => {
    const mod = byId.get(id);
    if (!mod) throw Error("选择的模组已移出模组库，请刷新");
    if (!mod.available || mod.error) throw Error(`模组目录不可用：${mod.name}`);
    return { path: mod.path, enabled: true, hot_reload: true };
  });
}
module.exports = { validateModIds, quickTestMods, worldLaunchInfo, resolveWorldMode, savedQuickTest, assertLaunchSelection };
