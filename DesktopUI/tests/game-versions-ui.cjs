const { _electron: electron } = require("playwright");
const fs = require("node:fs/promises"),
  path = require("node:path"),
  os = require("node:os"),
  assert = require("node:assert/strict");
const { WorkspaceStore } = require("../electron/services.cjs");
const { profilesForDiscovery } = require("../electron/domains/client/engine-profiles.cjs");
const { testResultsRoot } = require("./fixtures/artifacts.cjs");
(async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "dgn-versions-ui-"));
  let app;
  try {
    const games = [];
    for (const version of ["3.10.0.436581", "3.10.0.420447"]) {
      const exe = path.join(root, "games", version, "Minecraft.Windows.exe");
      await fs.mkdir(path.dirname(exe), { recursive: true });
      await fs.writeFile(exe, "fixture unknown build " + version);
      games.push(exe);
    }
    const data = path.join(root, "data"),
      store = new WorkspaceStore(data);
    await store.load();
    await store.updateSettings({ GamePath: games[0] });
    app = await electron.launch({
      args: ["tests/fixtures/game-versions-ui-entry.cjs"],
      env: {
        ...process.env,
        LOCALAPPDATA: path.join(root, "local"),
        APPDATA: path.join(root, "roaming"),
        DGN_GAME_HEADLESS: "1",
        DGN_GAME_DATA_DIR: data,
        DGN_GAME_VERSIONS_ROOT: path.join(root, "games"),
      },
    });
    const page = await app.firstWindow();
    page.setDefaultTimeout(20000);
    await page.emulateMedia({ reducedMotion: "reduce" });
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page
      .locator(".sidebar")
      .getByRole("button", { name: "设置", exact: true })
      .click();
    await page
      .getByText("当前筛选下没有可用版本，可切换到“普通启动”查看已安装程序。", {
        exact: true,
      })
      .waitFor();
    await page.getByText("查看已登记游戏版本的能力", { exact: true }).click();
    const registered = profilesForDiscovery();
    const rows = page.locator(".engine-capabilities tbody tr");
    assert.equal(await rows.count(), registered.length);
    for (const profile of registered) {
      const row = rows.filter({
        has: page.getByRole("cell", { name: profile.version, exact: true }),
      });
      assert.equal(await row.count(), 1);
      assert.deepEqual(await row.locator("td").allTextContents(), [
        profile.version,
        profile.autoJoin ? "已验证" : "待验证",
        profile.isolatedHost ? "已验证" : "待验证",
        profile.isolatedClient ? "已验证" : "待验证",
      ]);
    }
    await page
      .getByRole("combobox", { name: "版本筛选", exact: true })
      .click();
    await page.getByRole("option", { name: "独立主机：仅显示已验证版本", exact: true }).click();
    await page.getByText("当前筛选下没有可用版本，可切换到“普通启动”查看已安装程序。", { exact: true }).waitFor();
    await page.getByRole("combobox", { name: "版本筛选", exact: true }).click();
    await page
      .getByRole("option", {
        name: "普通启动：显示全部版本",
        exact: true,
      })
      .click();
    await page
      .getByRole("combobox", { name: "发现结果", exact: true })
      .click();
    await page
      .getByRole("option", { name: /^3\.10\.0\.420447 · 未验证/ })
      .click();
    await page.waitForFunction(
      (p) =>
        [...document.querySelectorAll("input")].some(
          (input) => input.value === p,
        ),
      games[1],
    );
    await page.getByText(/^当前选择：.*未验证构建/).waitFor();
    assert.equal(await page.getByRole("button", { name: "立即验证", exact: true }).count(), 0);
    const unsupported = await page.evaluate(
      (p) => window.toolkit.call("games.inspect", { path: p }),
      games[1],
    );
    assert.equal(unsupported.profile, null);
    assert.equal(unsupported.version, null);
    await fs.mkdir(testResultsRoot, { recursive: true });
    await page.screenshot({ path: path.join(testResultsRoot, "game-versions.png") });
    await page
      .locator(".sidebar")
      .getByRole("button", { name: "存档", exact: true })
      .click();
    await page
      .locator(".sidebar")
      .getByRole("button", { name: "设置", exact: true })
      .click();
    assert.equal(
      await page
        .getByRole("textbox", { name: "游戏程序", exact: true })
        .inputValue(),
      games[1],
    );
    // 未登记的 MCStudio 构建只做只读检查，不运行测试 EXE。
    const candidate = path.join(root, "MCStudioDownload", "game", "MinecraftPE_Netease", "9.9.9.999999", "Minecraft.Windows.exe");
    await fs.mkdir(path.dirname(candidate), { recursive: true });
    await fs.writeFile(candidate, "fixture pending host verification");
    const settings = patch => page.evaluate(args => window.toolkit.call("settings.update", args), patch);
    await settings({ GamePath: candidate });
    const verify = page.getByRole("button", { name: "立即验证", exact: true });
    await verify.waitFor();
    assert(await verify.isEnabled());
    await page.getByText(/首次启动存档时.*两个临时存档.*关闭.*指纹.*共享兼容模式/).waitFor();
    await page.getByRole("button", { name: "查找已安装版本", exact: true }).click();
    const results = page.getByRole("combobox", { name: "发现结果", exact: true });
    await results.filter({ hasText: /9\.9\.9\.999999 · 独立主机待验证 · 本机联机需探测/ }).waitFor();
    await page.getByRole("combobox", { name: "版本筛选", exact: true }).click();
    await page.getByRole("option", { name: "独立主机：仅显示已验证版本", exact: true }).click();
    assert(await results.isDisabled());
    const isolation = page.getByLabel("启用独立主机", { exact: true });
    await isolation.uncheck();
    await verify.waitFor({ state: "hidden" });
    await isolation.check();
    await verify.waitFor();
    await settings({ LauncherPath: games[0] });
    await verify.waitFor({ state: "hidden" });
    await page.getByRole("button", { name: "使用内置启动器", exact: true }).click();
    await verify.waitFor();
    const pending = await page.evaluate(p => window.toolkit.call("games.inspect", { path: p }), candidate);
    assert.equal(pending.profile.hostVerification.status, "pending");
    assert.equal(pending.profile.isolatedHost, false);
    assert.deepEqual(errors, []);
    console.log(
      "PASS game version UI/IPC: matrix, filters, saved selection and host verification eligibility",
    );
  } finally {
    if (app) await app.close();
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    assert.equal(await fs.realpath(root), root);
    await fs.rm(root, { recursive: true, force: true });
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
