const { _electron: electron } = require("playwright");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { artifactPath } = require("./fixtures/artifacts.cjs");
const { bedrockMap } = require("./fixtures/map-world.cjs");
const { WorkspaceStore } = require("../electron/services.cjs");
const { Profiles } = require("../electron/domains/profiles/profiles.cjs");
const { WorldLibrary } = require("../electron/domains/worlds/worlds.cjs");

(async () => {
  const data = artifactPath("removal/data");
  const source = artifactPath("removal/source"), linked = artifactPath("removal/linked");
  const store = new WorkspaceStore(data);
  await store.load();
  await new Profiles(store).initialize();
  const profile = store.value.projects[0].id;
  const library = new WorldLibrary(store, path.join(data, "game-data/MinecraftPE_Netease/minecraftWorlds"));
  await bedrockMap(source);
  await bedrockMap(linked);
  const original = await fs.readFile(path.join(linked, "level.dat"));
  const pack = path.join(source, "behavior_packs", "demo");
  await fs.mkdir(pack, { recursive: true });
  const manifest = JSON.stringify({
    format_version: 1, header: { uuid: randomUUID(), name: "Demo", version: [1, 0, 0] },
    modules: [{ type: "data", uuid: randomUUID(), version: [1, 0, 0] }],
  });
  await fs.writeFile(path.join(pack, "manifest.json"), manifest);
  // 真实复制到校验阶段才会因缺加载清单失败，保留未完成的库内副本。
  for (const name of ["单个残留", "所选残留"]) {
    await assert.rejects(library.importWorld(profile, name, source, "copy"), /缺少 world_behavior_packs.json/);
  }
  const partial = (await library.list(null, true)).worlds;
  assert(partial.every(w => w.copying && w.packCheckFailed && w.error.includes("world_behavior_packs.json")));
  await library.importWorld(profile, "所选原目录", linked, "linked");
  await library.create(profile, { name: "所选正常" });
  await library.create(profile, { name: "未选择" });
  const other = await library.create(profile, { name: "保留的回收站记录" });
  await library.recycle(null, other.id, true);
  const env = { ...process.env, DGN_GAME_DATA_DIR: data };
  delete env.ELECTRON_RUN_AS_NODE;
  const exe = process.env.DGN_GAME_TEST_EXE;
  const app = await electron.launch({ executablePath: exe || undefined, args: exe ? [] : ["."], env });
  try {
    const page = await app.firstWindow();
    page.setDefaultTimeout(15000);
    await page.emulateMedia({ reducedMotion: "reduce" });
    const errors = [];
    page.on("pageerror", e => errors.push(e.message));
    const role = (type, name) => page.getByRole(type, { name, exact: true });
    const card = name => role("article", "存档 " + name);
    const button = name => role("button", name);
    const dialog = page.getByRole("dialog");
    const search = role("textbox", "搜索存档");
    const waitDone = async () => {
      await page.getByText(/正在处理删除任务/).waitFor({ state: "hidden" });
      assert.deepEqual(await page.evaluate(async () => (await window.toolkit.call("activity.snapshot")).tasks
        .filter(t => t.status === "failed").map(t => t.error)), []);
    };
    await button("列表").click();
    const single = card("单个残留");
    await single.getByText(/缺少 world_behavior_packs.json/).waitFor();
    assert(await single.getByRole("button", { name: "启动此存档" }).isDisabled());
    await single.getByRole("button", { name: "删除存档" }).click();
    await button("移入回收站").click();
    await single.waitFor({ state: "hidden" });
    await waitDone();
    await role("tab", "回收站").click();
    await single.getByRole("button", { name: "永久删除" }).click();
    await button("确认永久删除").click();
    await single.waitFor({ state: "hidden" });
    await waitDone();
    await role("tab", "存档").click();
    await search.fill("所选");
    await role("checkbox", "全选当前存档").check();
    await button("删除所选").click();
    assert.equal(await dialog.getByRole("listitem").count(), 3);
    await dialog.getByText(/保留原目录/).waitFor();
    await button("取消").click();
    await card("所选残留").waitFor();
    await page.screenshot({ path: artifactPath("outputs/removal-list.png") });
    await button("卡片").click();
    await button("删除所选").click();
    await dialog.getByText(/复制未完成/).waitFor();
    await page.screenshot({ path: artifactPath("outputs/removal-confirm.png") });
    await button("移入回收站").click();
    await page.getByText("没有匹配的存档", { exact: true }).waitFor();
    await waitDone();
    await role("tab", "回收站").click();
    await card("所选残留").waitFor();
    await role("checkbox", "全选当前存档").check();
    await button("永久删除所选").click();
    assert.equal(await dialog.getByRole("listitem").count(), 3);
    assert.equal(await dialog.getByText("保留的回收站记录").count(), 0);
    await button("确认永久删除").click();
    await page.getByText("没有匹配的存档", { exact: true }).waitFor();
    await waitDone();
    await search.fill("");
    await card("保留的回收站记录").waitFor();
    await role("tab", "存档").click();
    await card("未选择").waitFor();
    const final = await page.evaluate(() => window.toolkit.call("worlds.list"));
    assert.deepEqual(final.worlds.map(w => w.name), ["未选择", "保留的回收站记录"]);
    for (const record of partial) {
      await assert.rejects(fs.stat(library.location(record.id)), { code: "ENOENT" });
      await assert.rejects(fs.stat(library.location(record.id, true)), { code: "ENOENT" });
    }
    assert.deepEqual(await fs.readFile(path.join(linked, "level.dat")), original);
    assert.equal(await fs.readFile(path.join(pack, "manifest.json"), "utf8"), manifest);
    assert.deepEqual(errors, []);
    console.log("PASS incomplete copies, selection, cancellation, mixed removal, scoped purge and source preservation", artifactPath("outputs"));
  } catch (error) {
    await (await app.firstWindow()).screenshot({ path: artifactPath("outputs/removal-failure.png") });
    console.error(artifactPath("outputs/removal-failure.png"));
    throw error;
  } finally { await app.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
