const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { artifactRoot } = require("./fixtures/artifacts.cjs");
const { McdkPlugins } = require("../electron/domains/profiles/mcdk-plugins.cjs");

const windows = { skip: process.platform !== "win32" || process.arch !== "x64" };

async function fixture() {
  const root = await fs.mkdtemp(path.join(artifactRoot, "plugins-"));
  const folder = path.join(root, "插件");
  const manifest = path.join(folder, "plugin.json");
  const library = path.join(folder, "bin", "入口.dll");
  await fs.mkdir(path.dirname(library), { recursive: true });
  await fs.writeFile(library, "fixture DLL");
  const writeManifest = (patch = {}) => fs.writeFile(manifest, JSON.stringify({
    schema: 1,
    id: "org.example.fixture",
    name: "测试插件",
    version: "0.1.0",
    abi: { major: 1, minor: 0 },
    libraries: {
      "windows.x86_64": "bin/入口.dll",
      "windows.x86_64.debug": "missing-debug.dll",
      "linux.x86_64": "missing-linux.so",
    },
    permissions: ["fs.project_write"],
    mcpTools: [{ name: "fixture_tool", inputSchema: { type: "object" } }],
    ...patch,
  }));
  await writeManifest();
  await fs.writeFile(path.join(root, ".mcdev.json"), JSON.stringify({
    plugins: [{ enable: true, path: library }],
  }));
  // 仅验证服务是否经主进程的保护接口往返。此处不使用系统钥匙串或可加载的二进制。
  const protection = {
    encryptString: text => Buffer.from("fixture:" + Buffer.from(text).toString("base64")),
    decryptString: bytes => {
      assert.ok(bytes.toString().startsWith("fixture:"));
      return Buffer.from(bytes.toString().slice(8), "base64").toString();
    },
  };
  const create = () => new McdkPlugins(root, protection);
  const store = create();
  const { revision } = await store.list();
  return { root, folder, manifest, library, writeManifest, create, store, revision };
}

test("空列表不扫描目录或导入工程声明，无法读取的本机记录不授予权限", async () => {
  const { store, revision, library } = await fixture();
  assert.deepEqual(await store.list(), { revision, plugins: [] });
  assert.deepEqual(await store.declarations(), []);
  await assert.rejects(fs.stat(store.file), { code: "ENOENT" });
  if (windows.skip) await assert.rejects(store.add(revision, library), /Windows x64/);
  const text = JSON.stringify({ plugins: [{ enabled: true, library }] });
  await fs.writeFile(store.file, text);
  await assert.rejects(store.declarations(), /无法读取本机插件记录/);
  await assert.rejects(store.add(revision, library), /无法读取本机插件记录/);
  assert.equal(await fs.readFile(store.file, "utf8"), text);
});

test("清单插件选用 Windows 发行库，确认前不启用，受保护记录重启后按上游格式输出", windows, async () => {
  const { store, create, folder, manifest, library, revision } = await fixture();
  const added = await store.add(revision, manifest);
  const [plugin] = added.plugins;
  assert.equal(plugin.library, library);
  assert.equal(plugin.enabled, false);
  assert.match(plugin.libraryHash, /^[a-f0-9]{64}$/);
  assert.match(plugin.manifestHash, /^[a-f0-9]{64}$/);
  const config = { tags: ["测试", true, null], type: "fixture_parameter" };
  const configured = await store.update({
    id: plugin.id, revision: added.revision, priority: -3, configText: JSON.stringify(config),
  });
  const args = { id: plugin.id, revision: configured.revision, enabled: true };
  assert.equal(await store.update(args, () => false), null);
  assert.deepEqual(await store.list(), configured);
  assert.deepEqual(await store.declarations(), []);
  const before = await fs.readFile(store.file);
  const enabled = await store.update(args, async detail => {
    assert.ok(detail.includes(library));
    assert.ok(detail.includes(plugin.libraryHash));
    assert.match(detail, /fs\.project_write/);
    assert.match(detail, /fixture_tool/);
    assert.doesNotMatch(detail, /fixture_parameter/);
    return true;
  });
  assert.deepEqual(await fs.readFile(store.file + ".bak"), before);
  assert.deepEqual(await create().list(), enabled);
  assert.deepEqual(await create().declarations(), [{
    enable: true, path: folder, id: "org.example.fixture", priority: -3, config,
  }]);
  await assert.rejects(store.update({
    revision: enabled.revision, id: plugin.id, priority: 0, configText: "",
  }), /先停用插件/);
});

test("直接 DLL 不跟随同目录清单，按声明分别传递标量、数组、null 和未配置", windows, async () => {
  const { store, library, revision } = await fixture();
  await fs.writeFile(path.join(path.dirname(library), "plugin.json"), "invalid");
  let current = revision;
  const expected = [];
  for (const value of [false, [1, "测试"], null, undefined]) {
    const added = await store.add(current, library);
    const { id } = added.plugins.at(-1);
    const saved = await store.update({
      revision: added.revision, id, priority: 0, configText: JSON.stringify(value) ?? "",
    });
    const enabled = await store.update({
      revision: saved.revision, id, enabled: true, library: "not-selected.dll",
    }, () => true);
    current = enabled.revision;
    expected.push({ enable: true, path: library, priority: 0, ...(value === undefined ? {} : {config:value}) });
  }
  assert.deepEqual(await store.declarations(), expected);
  const first = (await store.list()).plugins[0];
  const next = await store.remove({ id: first.id, revision: current });
  assert.equal(next.plugins.length, 3);
  assert.equal(await fs.readFile(library, "utf8"), "fixture DLL");
  assert.deepEqual(await store.declarations(), expected.slice(1));
});

test("无效清单、架构、绝对路径、父目录、替代数据流和链接都不能授权", windows, async t => {
  const { store, root, folder, manifest, library, revision, writeManifest } = await fixture();
  await assert.rejects(store.add(revision, path.join(root, ".mcdev.json")), /plugin.json/);
  await assert.rejects(store.add(revision, "relative.dll"), /本机磁盘/);
  await assert.rejects(store.add(revision, "\\\\example.invalid\\share\\plugin.dll"), /本机磁盘/);
  await fs.writeFile(manifest, "{");
  await assert.rejects(store.add(revision, manifest), /有效的 JSON/);
  for (const patch of [{ schema: 2 }, { id: "" }, { abi: { major: 2 } },
    { libraries: { "windows.x86_64.debug": "bin/入口.dll", "linux.x86_64": "bin/入口.dll" } }]) {
    await writeManifest(patch);
    await assert.rejects(store.add(revision, manifest), /schema|ABI|windows.x86_64/);
  }
  for (const relative of [library, "..\\outside.dll", "../outside.dll", "C:relative.dll", "bin/入口.dll:other.dll"]) {
    await writeManifest({ libraries: { "windows.x86_64": relative } });
    await assert.rejects(store.add(revision, manifest), /相对路径/);
  }
  await writeManifest({ mcpTools: [{ name: "incomplete" }] });
  await assert.rejects(store.add(revision, manifest), /inputSchema/);
  const outside = path.join(root, "outside");
  await fs.mkdir(outside);
  await fs.writeFile(path.join(outside, "test.dll"), "other DLL");
  const link = path.join(folder, "link");
  await fs.symlink(outside, link, "junction");
  t.after(() => fs.unlink(link));
  await writeManifest({ libraries: { "windows.x86_64": "link/test.dll" } });
  await assert.rejects(store.add(revision, manifest), /联接/);
  await assert.rejects(store.add(revision, path.join(link, "test.dll")), /联接/);
  const hardLink = path.join(folder, "hard.dll");
  await fs.link(path.join(outside, "test.dll"), hardLink);
  t.after(() => fs.unlink(hardLink));
  await assert.rejects(store.add(revision, hardLink), /硬链接/);
  assert.deepEqual(await store.list(), { revision, plugins: [] });
});

test("授权前后及启动时均复核原文件，失效插件仍可停用或移除", windows, async () => {
  const { store, manifest, library, revision, writeManifest } = await fixture();
  const added = await store.add(revision, manifest);
  const id = added.plugins[0].id;
  const args = { revision: added.revision, id, enabled: true };
  await writeManifest({ name: "新名称" });
  await assert.rejects(store.update(args, assert.fail), /plugin.json 已变化/);
  await writeManifest();
  await assert.rejects(store.update(args, async () => {
    await fs.writeFile(library, "replacement");
    return true;
  }), /DLL 已变化/);
  assert.deepEqual(await store.declarations(), []);
  await fs.writeFile(library, "fixture DLL");
  const enabled = await store.update(args, () => true);
  await writeManifest({ version: "0.1.1" });
  await assert.rejects(store.declarations(), /plugin.json 已变化/);
  await writeManifest();
  await fs.writeFile(library, "replacement");
  await assert.rejects(store.declarations(), /DLL 已变化/);
  const disabled = await store.update({ id, revision: enabled.revision, enabled: false });
  assert.deepEqual(await store.declarations(), []);
  const removed = await store.remove({ id, revision: disabled.revision });
  assert.deepEqual(removed.plugins, []);
});

test("配置格式、优先级、授权操作和 MCDEV_PLUGINS 长度分别校验", windows, async () => {
  const { store, revision, library } = await fixture();
  const added = await store.add(revision, library);
  const args = { revision: added.revision, id: added.plugins[0].id };
  await assert.rejects(store.update({ ...args, priority: 2 ** 31, configText: "" }), /优先级/);
  await assert.rejects(store.update({ ...args, priority: 0, configText: "[1,]" }), /有效的 JSON/);
  await assert.rejects(store.update({ ...args, priority: 0, configText: "1e999" }), /有效的 JSON/);
  await assert.rejects(store.update({ ...args, enabled: true, configText: "{}" }, assert.fail), /单独/);
  const saved = await store.update({ ...args, priority: 0, configText: JSON.stringify("长".repeat(32767)) });
  await assert.rejects(store.update({ ...args, revision: saved.revision, enabled: true }, assert.fail), /过长/);
  assert.deepEqual(await store.declarations(), []);
});

test("过期 revision 和确认期间的外部修改不会覆盖本机插件列表", windows, async () => {
  const { store, revision, library, create } = await fixture();
  const added = await store.add(revision, library);
  const args = { revision: added.revision, id: added.plugins[0].id };
  await assert.rejects(store.remove({ ...args, revision }), /列表已变化/);
  await assert.rejects(store.update({ ...args, enabled: true }, async () => {
    await assert.rejects(store.remove(args), /正在修改/);
    await create().remove(args);
    return true;
  }), /列表已变化/);
  assert.deepEqual((await store.list()).plugins, []);
});
