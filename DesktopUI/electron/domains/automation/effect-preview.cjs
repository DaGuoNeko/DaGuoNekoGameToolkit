const fs = require("node:fs/promises");
const path = require("node:path");
const crypto = require("node:crypto");
const { resolveWorld } = require("../profiles/content-commands.cjs");
const { ownedFile, readGeometry, readTexture, readAnimation, readController, listAnimations } = require("../profiles/content-files.cjs");
const { assignedTextures } = require("../../../shared/model-materials.cjs");
const { previewAnimationIds } = require("../../../shared/animation-controller-runtime.cjs");
const { validateMolangContext } = require("../../../shared/molang-context.cjs");
const { displayPose } = require("../../../shared/model-display.cjs");
const sha = bytes => crypto.createHash("sha256").update(bytes).digest("hex");

async function captureEffect(name, args, services, render) {
  const kind = name.slice("capture_".length, -"_preview".length);
  const payload = { kind, width: args.width ?? 640, height: args.height ?? 640,
    view: args.view || "perspective", background: args.background || "transparent", time: args.time ?? 0,
    queries: validateMolangContext(args.queries) };
  const metadata = { kind, source: "saved", width: payload.width, height: payload.height,
    view: kind === "texture" ? "texture" : payload.view, background: payload.background, time: payload.time,
    gameValidated: false, effectsExecuted: false, queries: payload.queries || null };
  let verify;
  if (kind === "skin") {
    const snapshot = async () => {
      const skin = (await services.skins.list()).items.find(item => item.id === args.id);
      if (!skin) throw Error("找不到这个皮肤");
      const image = await services.skins.image(args.id);
      return { skin, image };
    };
    const read = await snapshot(), revision = sha(JSON.stringify(read));
    Object.assign(payload, read);
    if (args.animation || args.textureSlot || args.time !== undefined) {
      const target = services.skins.targets().find(item => item.identifier === read.skin.targetIdentifier);
      if (!target || target.human || !target.hasGeometry) throw Error("目标没有可用的 NPC 几何体");
      if (args.animation && !target.animations.some(item => item.name === args.animation)) throw Error("目标没有这个动作");
      if (args.time !== undefined && !args.animation) throw Error("指定时间时请选择动作");
      if (args.textureSlot && !target.slots.includes(args.textureSlot)) throw Error("目标没有这个贴图槽位");
      payload.animationName = args.animation;
      payload.textureSlot = args.textureSlot || read.skin.textureSlot;
    }
    Object.assign(metadata, { id: args.id, targetIdentifier: read.skin.targetIdentifier, textureSlot: read.skin.textureSlot, revision });
    verify = async () => { if (sha(JSON.stringify(await snapshot())) !== revision) throw Error("皮肤已变化，请重新截取效果图"); };
  } else {
    const world = await resolveWorld(services.worlds, args.worldId), root = world?.root || null;
    const library = services.modLibrary, studio = services.studioRoot, files = new Map();
    let totalBytes = 0;
    async function record(file, limit) {
      const real = await ownedFile(library, file, root, studio);
      const size = (await fs.stat(real)).size;
      if (size > limit) throw Error("预览来源文件超过读取上限");
      if (!files.has(real)) totalBytes += size;
      if (totalBytes > 20 * 1024 * 1024) throw Error("效果图来源合计超过 20MB");
      const bytes = await fs.readFile(real);
      if (bytes.length > limit) throw Error("预览来源文件超过读取上限");
      const revision = sha(bytes);
      if (files.has(real) && files.get(real).revision !== revision) throw Error("预览来源已变化");
      files.set(real, { revision, limit });
      return real;
    }
    const geometryPath = kind === "texture" ? args.modelPath : args.path;
    if (geometryPath) {
      const real = await record(geometryPath, 2 * 1024 * 1024);
      const geometry = (await readGeometry(library, real, root, studio)).geometries.find(item => item.identifier === args.identifier);
      if (!geometry) throw Error("文件里没有指定模型");
      payload.model = { bones: geometry.bones, tw: geometry.textureWidth, th: geometry.textureHeight, faceTextures: true };
      if (args.displaySlot) {
        payload.display = displayPose(geometry.display, args.displaySlot);
        Object.assign(metadata, { displaySlot: args.displaySlot, display: payload.display });
      }
      Object.assign(metadata, { path: real, identifier: args.identifier, worldId: args.worldId || null });
    }
    async function texture(file) {
      const real = await record(file, 4 * 1024 * 1024);
      return (await readTexture(library, real, root, studio)).dataUrl;
    }
    if (kind === "texture") {
      payload.image = await texture(args.path);
      payload.textureKey = geometryPath ? path.relative(path.dirname(geometryPath), args.path).split(path.sep).join("/") : "";
      metadata.texturePath = args.path;
      metadata.uvOverlay = !!geometryPath;
    } else {
      payload.textures = {};
      if (args.texturePath) payload.textures[""] = await texture(args.texturePath);
      for (const relative of assignedTextures(payload.model.bones)) payload.textures[relative] = await texture(path.join(path.dirname(geometryPath), relative));
      metadata.texturePath = args.texturePath || null;
    }
    async function animation(file, id) {
      const real = await record(file, 2 * 1024 * 1024);
      const read = await readAnimation(library, real, id, root, studio);
      if (read.id !== id) throw Error("文件里没有指定动画");
      return read.animation;
    }
    if (kind === "animation") {
      payload.animation = await animation(args.animationPath, args.animationId);
      Object.assign(metadata, { animationPath: args.animationPath, animationId: args.animationId });
    }
    if (kind === "controller") {
      const file = await record(args.controllerPath, 1024 * 1024);
      payload.controllers = (await readController(library, file, root, studio)).document.animation_controllers;
      payload.controllerId = args.controllerId;
      payload.state = args.state;
      const ids = previewAnimationIds(payload.controllers, args.controllerId);
      const entries = (await listAnimations(library, geometryPath, root, studio)).animations;
      payload.animations = {};
      for (const id of ids) {
        const matches = entries.filter(item => item.id === id);
        if (matches.length !== 1) throw Error("控制器引用动画缺失或重复：" + id);
        payload.animations[id] = await animation(matches[0].path, id);
      }
      Object.assign(metadata, { controllerPath: file, controllerId: args.controllerId, initialState: args.state || null, stepSeconds: 0.05 });
    }
    metadata.revisions = Object.fromEntries([...files].map(([file, value]) => [file, value.revision]));
    verify = async () => {
      for (const [file, before] of files) {
        await record(file, before.limit);
      }
      if (args.worldId) {
        const current = await resolveWorld(services.worlds, args.worldId);
        if (current.root !== root) throw Error("存档来源已变化，请重新截取效果图");
      }
    };
  }
  if (Buffer.byteLength(JSON.stringify(payload)) > 20 * 1024 * 1024) throw Error("效果图输入超过 20MB，请减少贴图或动画");
  await verify();
  const rendered = await render(payload);
  await verify();
  return { content: [
    { type: "image", mimeType: "image/png", data: rendered.dataUrl.slice("data:image/png;base64,".length) },
    { type: "text", text: JSON.stringify({ ...metadata, ...rendered.details, capturedAt: new Date().toISOString() }) },
  ] };
}

module.exports = { captureEffect };
