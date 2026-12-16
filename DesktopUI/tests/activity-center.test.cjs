const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { ActivityCenter } = require("../electron/activity-center.cjs");

test("activity center persists events and task state", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "dgn-activity-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const center = new ActivityCenter(root);
  await center.load();
  const task = center.start("worlds.import", { projectId: "p", message: "准备" });
  center.update(task.id, { completed: 1, total: 2, message: "复制中" });
  center.finish(task.id, "success");
  assert.equal(task.completed, 2);
  assert.equal(task.total, 2);
  await center.queue;
  const reopened = new ActivityCenter(root);
  await reopened.load();
  const snapshot = reopened.snapshot({ projectId: "p" });
  assert.equal(snapshot.tasks[0].status, "success");
  assert(snapshot.events.some(event => event.operationId === task.id));
});

test("activity center completes unknown progress and exports backend log lines", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "dgn-activity-export-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const center = new ActivityCenter(root);
  const task = center.start("worlds.recycle", { message: "等待删除任务开始" });
  center.finish(task.id, "success");
  const target = path.join(root, "project.log");
  await center.export(target);
  assert.equal(task.completed, 1);
  assert.equal(task.total, 1);
  assert.match(await fs.readFile(target, "utf8"), /\[task\] \[success\] worlds\.recycle/);
});

test("preflight reports keep counts without packing filenames into the journal or re-exporting legacy details", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "dgn-activity-preflight-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const center = new ActivityCenter(root);
  const marker = "WORLD_ASSET_PREFLIGHT_FAILED：";
  const errors = [{ file: "private-test-path.png" }];
  await fs.mkdir(center.directory, { recursive: true });
  const event = { id: "old", method: "launch.start", message: marker + JSON.stringify({ errors, warnings: [] }) };
  await fs.writeFile(center.file, JSON.stringify({ kind: "event", event }) + "\n");
  await center.load();
  assert.match(center.events[0].message, /1 项错误/);
  const payload = JSON.stringify({ errorCount: 33, warningCount: 2, errors });
  center.event({ method: "launch.start", message: "失败：launch.start：" + marker + payload });
  center.event({ method: "mcp.launch_world", source: "background", message: marker + payload.slice(0, -1) });
  const task = center.start("world-data.scan");
  center.finish(task.id, "failed", "扫描异常");
  const target = path.join(root, "project.log");
  await center.export(target, {}, "1.2.3");
  const output = await fs.readFile(target, "utf8");
  assert.match(output, /导出时工具箱版本 1\.2\.3/);
  assert.match(output, /33 项错误，2 项提示/);
  assert.match(output, /mcp\.launch_world 资源预检未通过/);
  assert.doesNotMatch(output, /private-test-path|扫描异常 \| 扫描异常/);
  assert.doesNotMatch((await fs.readFile(center.file, "utf8")).split("\n").slice(1).join("\n"), /private-test-path/);
});

test("activity center folds repeated errors and compacts its journal", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "dgn-activity-fold-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const center = new ActivityCenter(root, { dedupeWindowMs: 60000, maxFileBytes: 400 });
  await center.load();
  center.event({ method: "rooms.state", level: "error", source: "ui", message: "连接失败" });
  center.event({ method: "rooms.state", level: "error", source: "ui", message: "连接失败" });
  center.event({ method: "rooms.state", level: "error", source: "ui", message: "连接失败" });
  await center.flush();
  const events = center.snapshot().events;
  assert.equal(events.length, 1);
  assert.equal(events[0].repeatCount, 3);
  assert((await fs.stat(center.file)).size < 4000);
  const reopened = new ActivityCenter(root, { dedupeWindowMs: 60000, maxFileBytes: 400 });
  await reopened.load();
  assert.equal(reopened.snapshot().events[0].repeatCount, 3);
});

test("journal noise cannot evict tasks or lose repeated updates on compaction", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "dgn-journal-"));
  t.after(() => fs.rm(root,{recursive:true,force:true}));
  const c = new ActivityCenter(root);
  await fs.mkdir(c.directory,{recursive:true});
  const rows = Array.from({length:72},(_,i)=>({kind:"task",task:{id:String(i),status:"success"}}));
  rows.push({kind:"event",event:{id:"e",method:"game.logs",level:"error"}});
  for(let i=2;i<=5500;i++) rows.push({kind:"event-update",event:{id:"e",repeatCount:i}});
  await fs.writeFile(c.file,rows.map(row=>JSON.stringify(row)).join("\n"));
  await c.load(); await c.compact();
  const reopened = new ActivityCenter(root);
  await reopened.load();
  assert.equal(reopened.snapshot().tasks.length,72);
  assert.equal(reopened.snapshot().events[0].repeatCount,5500);
});
