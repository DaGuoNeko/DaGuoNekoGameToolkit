const test = require("node:test"), assert = require("node:assert/strict"), fs = require("node:fs/promises"), path = require("node:path");
const { artifactPath } = require("./fixtures/artifacts.cjs");
const { AutomationRouter } = require("../electron/domains/automation/automation-router.cjs");
const { validate } = require("../electron/domains/automation/automation-tools.cjs");
const { createModel } = require("../electron/domains/profiles/content-files.cjs");

test("preview schemas bound rendering work and only allow supported simulated queries", () => {
  validate("capture_skin_preview", { id: "skin", view: "four" });
  for (const extra of [{ width: 8192 }, { view: "unknown" }, { path: "external" }]) assert.throws(() => validate("capture_skin_preview", { id: "skin", ...extra }));
  const args = { path: "a", identifier: "geometry.a", animationPath: "b", animationId: "animation.a" };
  assert.throws(() => validate("capture_animation_preview", { ...args, time: 61 }));
  assert.throws(() => validate("capture_animation_preview", { ...args, queries: { "query.health": 20 } }));
  validate("capture_animation_preview", { ...args, queries: { "query.ground_speed": 2 } });
});

test("preview uses owned saved data, refuses mismatches and detects changes during rendering", async () => {
  const studio = artifactPath("data/models"), outside = artifactPath("outside.geo.json");
  const made = await createModel({ identifier: "geometry.preview" }, studio);
  await fs.copyFile(made.path, outside);
  let rendered = 0;
  const router = new AutomationRouter({ modLibrary: { list: async () => ({ mods: [] }) }, studioRoot: studio,
    renderPreview: async payload => { rendered++; assert.equal(payload.model.bones[0].name, "body"); return { dataUrl: "data:image/png;base64,AQID", details: {} }; } });
  const args = { path: made.path, identifier: made.identifier };
  const result = await router.call("capture_model_preview", args);
  assert.equal(result.content[0].type, "image");
  assert.equal(JSON.parse(result.content[1].text).source, "saved");
  await assert.rejects(router.call("capture_model_preview", { ...args, identifier: "geometry.missing" }), /指定模型/);
  await assert.rejects(router.call("capture_model_preview", { ...args, path: outside }), /只能修改/);
  await assert.rejects(router.call("capture_texture_preview", { path: made.path, modelPath: made.path }), /同时提供/);
  assert.equal(rendered, 1);
  router.renderPreview = async () => { await fs.appendFile(made.path, "\n"); return { dataUrl: "data:image/png;base64,AQID" }; };
  await assert.rejects(router.call("capture_model_preview", args), /来源已变化/);
});
