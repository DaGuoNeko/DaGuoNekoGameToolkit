const { _electron: electron } = require("playwright");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { artifactPath } = require("./fixtures/artifacts.cjs");
const { bedrockMap } = require("./fixtures/map-world.cjs");
const { WorkspaceStore } = require("../electron/services.cjs");
const { Profiles } = require("../electron/domains/profiles/profiles.cjs");
const { WorldLibrary } = require("../electron/domains/worlds/worlds.cjs");

async function writeJson(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify(value));
}

(async () => {
  const data = artifactPath("world-list/data"), studio = artifactPath("world-list/studio");
  const root = path.join(data, "game-data/MinecraftPE_Netease/minecraftWorlds");
  const store = new WorkspaceStore(data);
  await store.load();
  await new Profiles(store).initialize();
  // 模拟还没有显示方式字段的旧设置，切换视图时应保留扩展字段和备份。
  const settings = JSON.parse(await fs.readFile(store.file, "utf8"));
  delete settings.settings.WorldListView;
  settings.settings.futureOption = { keep: true };
  await writeJson(store.file, settings);
  const worlds = new WorldLibrary(store, root);
  for (const name of ["海岸建筑测试", "生存世界", "地形备份", "群落测试", "城市设计"]) {
    const world = await worlds.create(store.value.projects[0].id, { name });
    if (name === "海岸建筑测试") await bedrockMap(worlds.location(world.id));
    if (name === "地形备份") await worlds.recycle(null, world.id, true);
  }
  await writeJson(path.join(data, "local/Netease/MCStudio/config/app/app.conf"),
    { X64EditorPath: path.join(studio, "MCX64Editor/editor.exe") });
  await writeJson(path.join(studio, "work/account/Cpp/AddOn/fixture/work.mcscfg"),
    { Name: "建筑工具", UID: "demo" });
  for (const [id, name] of [["one", "高塔开发测试"], ["two", "群岛开发测试"]]) {
    const dir = path.join(root, id);
    await bedrockMap(dir);
    await fs.writeFile(path.join(dir, "levelname.txt"), name);
    await writeJson(path.join(studio, "game/config/account/Cpp/MC_GAME", id + ".cppconfig"),
      { MainComponentId: "demo", world_info: { level_id: id } });
  }
  const local = artifactPath("world-list/local-user");
  await fs.mkdir(local, { recursive: true });
  const env = { ...process.env, LOCALAPPDATA: local, DGN_GAME_DATA_DIR: data };
  delete env.ELECTRON_RUN_AS_NODE;
  const exe = process.env.DGN_GAME_TEST_EXE;
  const errors = [];
  let app, page;
  async function open() {
    app = await electron.launch({ executablePath: exe || undefined, args: exe ? [] : ["."], env });
    page = await app.firstWindow();
    page.setDefaultTimeout(12000);
    page.on("pageerror", error => errors.push(error.message));
    await page.emulateMedia({ reducedMotion: "reduce" });
  }
  try {
    await open();
    const role = (type, name) => page.getByRole(type, { name, exact: true });
    const chooseView = async name => {
      await role("button", name).click();
      await page.getByRole("button", { name, exact: true, pressed: true }).waitFor();
    };
    const world = role("article", "存档 海岸建筑测试");
    const library = page.locator(".world-library");
    const summary = library.locator(".studio-worlds summary");
    const search = role("textbox", "搜索存档");
    await world.waitFor();
    assert.equal(await role("button", "卡片").getAttribute("aria-pressed"), "true");
    assert.match(await summary.innerText(), /MCStudio.*2/s);
    assert.equal(await library.getByText("高塔开发测试", { exact: true }).count(), 0);
    const height = (await world.boundingBox()).height;
    await chooseView("列表");
    const saved = JSON.parse(await fs.readFile(store.file, "utf8"));
    assert.equal(saved.settings.WorldListView, true);
    assert.deepEqual(saved.settings.futureOption, { keep: true });
    assert.deepEqual(JSON.parse(await fs.readFile(store.file + ".bak", "utf8")), settings);
    await assert.rejects(page.evaluate(() => window.toolkit.call("worlds.set-view", { list: "invalid" })), /无效设置/);
    assert.deepEqual(JSON.parse(await fs.readFile(store.file, "utf8")), saved);
    assert((await world.boundingBox()).height < height * 0.7);
    assert((await role("article", "存档 生存世界").boundingBox()).x === (await world.boundingBox()).x);
    for (const name of ["启动此存档", "快速测试", "复制存档", "打开目录", "删除存档", "打开存档控制台"])
      assert(await world.getByRole("button", { name, exact: true }).isVisible(), name);
    await search.fill("高塔");
    assert.match(await summary.innerText(), /MCStudio.*1/s);
    await summary.press("Enter");
    await role("article", "MCStudio 存档 高塔开发测试").waitFor();
    await search.fill("");
    await role("article", "MCStudio 存档 群岛开发测试").waitFor();
    await page.screenshot({ path: artifactPath("outputs/studio-open.png") });
    await role("article", "MCStudio 存档 高塔开发测试").getByRole("button", { name: "从外部导入" }).click();
    const imported = role("article", "存档 高塔开发测试");
    await imported.getByText(/来自 MCStudio · 建筑工具/).waitFor();
    await imported.getByText(/启动配置：.*自动匹配/).waitFor();
    await imported.locator(".button.primary:enabled").waitFor();
    assert(await imported.getByRole("button", { name: "启动此存档" }).isEnabled());
    assert.match(await summary.innerText(), /MCStudio.*1/s);
    const result = await page.evaluate(() => window.toolkit.call("worlds.list"));
    assert.equal(result.worlds.find(w => w.name === "高塔开发测试").linkedPath, path.join(root, "one"));
    await summary.click();
    const card = name => role("article", "存档 " + name);
    const select = name => card(name).getByRole("checkbox");
    const all = role("checkbox", "全选当前存档");
    const waitOrder = async names => {
      await page.waitForFunction(expected => {
        const displayed = [...document.querySelectorAll(".world-home .world-name-button")].map(el => el.textContent);
        return JSON.stringify(displayed) === JSON.stringify(expected);
      }, names);
      assert.equal(await page.getByRole("dialog").count(), 0);
    };
    const [a, b, c, d, e] = ["海岸建筑测试", "生存世界", "群落测试", "城市设计", "高塔开发测试"];
    await waitOrder([a, b, c, d, e]);
    assert((await world.boundingBox()).height <= 68, "普通宽屏列表项应保持两行");
    await select(a).check();
    await select(c).click({ modifiers: ["Shift"] });
    assert.equal(await library.locator(".world-card.selected").count(), 3);
    await select(b).uncheck();
    await page.screenshot({ path: artifactPath("outputs/list-selected.png") });
    await role("button", "上移所选存档").click();
    await waitOrder([a, c, b, d, e]);
    await page.getByText("存档顺序已保存", { exact: true }).waitFor();
    await role("button", "下移所选存档").click();
    await waitOrder([b, a, c, d, e]);
    await card(c).locator(".world-grip").dragTo(card(d));
    await waitOrder([b, d, a, c, e]);
    await chooseView("卡片");
    assert(await select(a).isChecked() && await select(c).isChecked());
    await page.screenshot({ path: artifactPath("outputs/cards-selected.png") });
    await card(a).locator(".world-grip").dragTo(card(b));
    await waitOrder([a, c, b, d, e]);
    await role("button", "取消选择").click();
    await all.press("Control+a");
    assert.equal(await library.locator(".world-card.selected").count(), 5);
    await all.press("Escape");
    assert.equal(await library.locator(".world-card.selected").count(), 0);
    await select(a).check();
    await card(b).getByRole("button", { name: b, exact: true }).click({ modifiers: ["Control"] });
    assert.equal(await library.locator(".world-card.selected").count(), 2);
    await chooseView("列表");
    await search.fill("测试");
    await waitOrder([a, c, e]);
    assert.equal(await library.locator(".world-card.selected").count(), 1);
    await role("button", "下移所选存档").click();
    await waitOrder([c, a, e]);
    await all.click();
    assert.equal(await library.locator(".world-card.selected").count(), 3);
    await all.uncheck();
    await search.fill("");
    await waitOrder([c, a, b, d, e]);
    await card(b).locator(".world-grip").dragTo(card(a));
    await waitOrder([c, b, a, d, e]);
    const stored = await page.evaluate(() => window.toolkit.call("worlds.list"));
    assert.deepEqual(stored.worlds.map(w => w.name), [c, b, "地形备份", a, d, e]);
    await page.reload();
    await waitOrder([c, b, a, d, e]);
    assert.equal(await role("button", "列表").getAttribute("aria-pressed"), "true");
    for (const [mode, width] of [["Light", 1280], ["Dark", 900]]) {
      await page.evaluate(AppearanceMode => window.toolkit.call("settings.update", { AppearanceMode }), mode);
      await app.evaluate(({ BrowserWindow }, width) => BrowserWindow.getAllWindows()[0].setSize(width, 800), width);
      await page.waitForFunction(theme => document.documentElement.dataset.theme === theme, mode.toLowerCase());
      await page.evaluate(() => { document.querySelector(".main-shell > main").scrollTop = 0; });
      await page.screenshot({ path: artifactPath("outputs/list-" + mode + ".png") });
      assert(await library.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
    }
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(1.25));
    await page.waitForFunction(() => document.querySelector(".world-list").clientWidth < 640);
    assert(await page.locator(".world-list .world-card").evaluateAll(rows => rows.every(row => row.scrollWidth <= row.clientWidth + 1)));
    const view = await library.evaluate(el => ({
      right: el.getBoundingClientRect().right, width: innerWidth,
      tools: [...el.querySelectorAll("button")].every(button => button.getBoundingClientRect().right <= innerWidth + 1),
    }));
    assert(view.right <= view.width + 1 && view.tools, JSON.stringify(view));
    const zoomShot = await app.evaluate(async ({ BrowserWindow }) =>
      (await BrowserWindow.getAllWindows()[0].webContents.capturePage()).toPNG().toString("base64"));
    await fs.writeFile(artifactPath("outputs/list-zoom.png"), Buffer.from(zoomShot, "base64"));
    await role("tab", "回收站").click();
    await role("article", "存档 地形备份").getByRole("button", { name: "恢复存档" }).waitFor();
    assert.equal(await summary.count(), 0);
    await role("tab", "存档").click();
    await world.getByRole("button", { name: "打开存档控制台" }).click();
    await role("button", "返回存档列表").click();
    assert.equal(await role("button", "列表").getAttribute("aria-pressed"), "true");
    // 完整退出主进程，使用同一份测试数据再次启动，不重新设置视图或排序。
    await app.close();
    await open();
    await waitOrder([c, b, a, d, e]);
    assert.equal(await role("button", "列表").getAttribute("aria-pressed"), "true");
    assert.equal(await page.locator(".world-list .world-card").count(), 5);
    await role("tab", "回收站").click();
    await page.locator(".world-list").getByRole("article", { name: "存档 地形备份" }).waitFor();
    await chooseView("卡片");
    await app.close();
    await open();
    await waitOrder([c, b, a, d, e]);
    assert.equal(await role("button", "卡片").getAttribute("aria-pressed"), "true");
    assert.equal(await page.locator(".world-grid .world-card").count(), 5);
    assert.deepEqual(errors, []);
    console.log("PASS compact worlds, selection, group drag, filtered order, reload, list and card restarts, trash and MCStudio import", artifactPath("outputs"));
  } catch (error) {
    if (page && !page.isClosed()) await page.screenshot({ path: artifactPath("outputs/failure.png") });
    throw error;
  } finally {
    await app?.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
