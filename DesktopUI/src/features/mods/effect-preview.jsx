import { actionImage } from "../actions/action-scene.js";
import * as THREE from "three";
import { SkinViewer } from "skinview3d";
import { buildModel, applyClip, npcModelFor, npcSlotTexture, npcClipsFor, boxFaces, faceRect } from "../skins/npc-model-view.jsx";
import { controllerClip, controllerPose, cueWindow } from "./model-controller-blend.cjs";
import { clipTime, sampleTrack } from "../skins/npc-clip.cjs";
import { createViewCamera, frameViewCamera } from "./model-camera.js";
import { advanceControllerSession, inspectControllerTransitions } from "../../../shared/animation-controller-runtime.cjs";
import { normalizeMesh } from "../../../shared/model-mesh.cjs";
import { faceUvCorners } from "../../../shared/model-edit.cjs";

// 解码前限制 PNG 尺寸，避免压缩后很小的图片分配超大画布。
function pngInfo(source) {
  if (typeof source !== "string" || !/^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/.test(source) || source.length > 28 * 1024 * 1024) throw Error("预览贴图不是有效的 PNG");
  const head = atob(source.slice(22, 66));
  if (head.length < 24 || [...head.slice(0, 8)].map(c => c.charCodeAt(0)).join(",") !== "137,80,78,71,13,10,26,10") throw Error("PNG 头部无效");
  const data = new DataView(Uint8Array.from(head, c => c.charCodeAt(0)).buffer);
  const width = data.getUint32(16), height = data.getUint32(20);
  if (!width || !height || width > 2048 || height > 2048) throw Error("预览 PNG 尺寸超过 2048");
  return { width, height };
}

function validateModel(model) {
  if (!Array.isArray(model?.bones) || model.bones.length > 400 || ![model.tw, model.th].every(n => Number.isInteger(n) && n > 0 && n <= 2048)) throw Error("模型尺寸或骨骼数量无效");
  const names = new Map(); let cubes = 0;
  const vector = value => { if (value !== undefined && (!Array.isArray(value) || value.length !== 3 || value.some(n => !Number.isFinite(n) || Math.abs(n) > 1e6))) throw Error("模型坐标无效或超限"); };
  for (const bone of model.bones) {
    if (!bone || typeof bone.name !== "string" || !bone.name || names.has(bone.name.toLowerCase())) throw Error("模型骨骼名称无效或重复");
    names.set(bone.name.toLowerCase(), bone);
    vector(bone.pivot); vector(bone.rotation);
    if (bone.parent !== undefined && typeof bone.parent !== "string") throw Error("骨骼父级无效");
    if (bone.cubes !== undefined && !Array.isArray(bone.cubes)) throw Error("骨骼立方体数据无效");
    for (const cube of bone.cubes || []) {
      if (!cube || !cube.origin || !cube.size) throw Error("立方体数据无效");
      vector(cube.origin); vector(cube.size); vector(cube.pivot); vector(cube.rotation);
    }
    cubes += bone.cubes?.length || 0;
    if (bone.poly_mesh) normalizeMesh(bone.poly_mesh, bone.dgn_mesh_welds);
  }
  if (cubes > 2000) throw Error("模型立方体数量超限");
  for (const bone of model.bones) {
    const seen = new Set(); let current = bone;
    while (current) {
      if (seen.has(current)) throw Error("骨骼父级形成循环");
      seen.add(current);
      if (!current.parent) break;
      current = names.get(current.parent.toLowerCase());
      if (!current) throw Error("骨骼父级不存在");
    }
  }
}

async function loadImage(source) {
  pngInfo(source);
  const image = new Image(); image.src = source;
  await image.decode();
  return image;
}

function sampled(clip, seconds, queries) {
  const bones = {}, at = clipTime(clip, seconds);
  for (const [name, channels] of Object.entries(clip.bones)) {
    bones[name] = {};
    for (const [channel, keys] of Object.entries(channels)) {
      const value = sampleTrack(keys, at, message => { throw Error(message); }, queries);
      if (value) bones[name][channel] = [[0, ...value]];
    }
  }
  return { bones, length: 1, loop: false };
}

function poseFor(input) {
  if (input.kind === "animation") {
    const clip = controllerClip(input.animation);
    return { clip:sampled(clip,input.time,input.queries), details:{poseTime:input.time, cues:cueWindow(clip,input.time),
      ignoredEffects:["sound_effects","particle_effects","timeline"].filter(key=>input.animation[key])} };
  }
  if (input.kind !== "controller") return { clip: null, details: {} };
  const controller = input.controllers[input.controllerId];
  const state = input.state || controller.initial_state || (controller.states.default ? "default" : Object.keys(controller.states)[0]);
  if (!Object.hasOwn(controller.states, state)) throw Error("控制器起始状态不存在");
  const clips = Object.fromEntries(Object.entries(input.animations).map(([id, animation]) => [id, controllerClip(animation)]));
  let current = { state, time: 0, elapsed: 0, trace: [], clips };
  // 固定步长与界面单步一致，让循环转移的结果可复现。
  const count = Math.ceil(input.time / 0.05);
  for (let i = 0; i < count; i++) current = advanceControllerSession(input.controllers, input.controllerId, current, Math.min(0.05, input.time - i * 0.05), input.queries);
  const pose = controllerPose(controller, current.state, clips, current.time, current.transition, input.queries);
  const ignoredEffects = Object.entries(input.animations).flatMap(([id, animation]) => ["sound_effects", "particle_effects", "timeline"].filter(key => animation[key]).map(key => id + ":" + key));
  return { clip: pose.clip, details: { initialState: state, state: current.state, stateTime: current.time,
    weights: pose.weights, transition: pose.transition, trace: current.trace, cues:pose.cues, ignoredEffects,
    conditions: inspectControllerTransitions(input.controllers, input.controllerId, current, input.queries), simulation: true } };
}

const backgrounds = { transparent: null, dark: "#20242b", light: "#edf0f4" };
function visibleBounds(root) {
  root.updateMatrixWorld(true);
  const box = new THREE.Box3();
  root.traverseVisible(node => {
    if (!node.isMesh || ![].concat(node.material).some(material => material.visible)) return;
    node.geometry.computeBoundingBox();
    box.union(node.geometry.boundingBox.clone().applyMatrix4(node.matrixWorld));
  });
  return box;
}

function renderViews(renderer, scene, root, input, baseBounds) {
  const box = visibleBounds(root);
  if (baseBounds) box.union(baseBounds);
  if (box.isEmpty() || ![...box.min.toArray(), ...box.max.toArray()].every(Number.isFinite)) throw Error("模型没有可渲染的几何体");
  renderer.setSize(input.width, input.height, false);
  renderer.setScissorTest(true);
  const views = input.view === "four" ? ["top", "perspective", "south", "east"] : [input.view];
  views.forEach((view, i) => {
    const columns = views.length === 4 ? 2 : 1;
    const left = Math.floor((i % columns) * input.width / columns), right = Math.floor((i % columns + 1) * input.width / columns);
    const top = Math.floor(Math.floor(i / columns) * input.height / columns), bottom = Math.floor((Math.floor(i / columns) + 1) * input.height / columns);
    const width = right - left, height = bottom - top;
    renderer.setViewport(left, input.height - bottom, width, height);
    renderer.setScissor(left, input.height - bottom, width, height);
    const camera = createViewCamera(view);
    frameViewCamera(camera, { target: new THREE.Vector3(), update() {} }, box, width, height);
    renderer.render(scene, camera);
  });
  return views;
}

async function renderTexture(input) {
  const image = await loadImage(input.image);
  if (input.model) validateModel(input.model);
  const canvas = document.createElement("canvas"); canvas.width = input.width; canvas.height = input.height;
  const ctx = canvas.getContext("2d");
  if (input.background !== "transparent") { ctx.fillStyle = backgrounds[input.background]; ctx.fillRect(0, 0, canvas.width, canvas.height); }
  const scale = Math.min(canvas.width / image.width, canvas.height / image.height);
  ctx.translate((canvas.width - image.width * scale) / 2, (canvas.height - image.height * scale) / 2);
  ctx.scale(scale, scale); ctx.imageSmoothingEnabled = false; ctx.drawImage(image, 0, 0);
  let faces = 0;
  if (input.model) {
    ctx.scale(image.width / input.model.tw, image.height / input.model.th);
    ctx.strokeStyle = "#ff00ce"; ctx.lineWidth = 1 / scale;
    const outline = points => { ctx.beginPath(); points.forEach(([x, y], i) => i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)); ctx.closePath(); ctx.stroke(); faces++; };
    for (const bone of input.model.bones) {
      for (const cube of bone.cubes || []) {
        const boxes = Array.isArray(cube.uv) ? boxFaces(cube.uv, cube.size.map(Math.abs), cube.mirror) : null;
        for (const name of ["east", "west", "up", "down", "south", "north"]) {
          const face = cube.uv?.[name];
          if (!boxes && (!face || (face.dgn_texture && face.dgn_texture !== input.textureKey))) continue;
          const corners = faceUvCorners(boxes ? boxes[name] : faceRect(face), face?.uv_rotation || 0);
          outline([corners[0], corners[1], corners[3], corners[2]]);
        }
      }
      const mesh = bone.poly_mesh;
      mesh?.polys.forEach((poly, i) => { if (!mesh.face_textures?.[i] || mesh.face_textures[i] === input.textureKey) outline(poly.map(index => mesh.uvs[index])); });
    }
  }
  return { dataUrl: canvas.toDataURL("image/png"), details: { uvFaces: faces, textureWidth: image.width, textureHeight: image.height } };
}

async function renderModel(input) {
  let viewer, renderer, built; const maps = [];
  try {
    if (input.kind === "skin" && (!input.skin.targetIdentifier || ["customnpc:alex_npc", "customnpc:steve_npc"].includes(input.skin.targetIdentifier))) {
      pngInfo(input.image);
      viewer = new SkinViewer({ canvas: document.createElement("canvas"), width: input.width, height: input.height, pixelRatio: 1, renderPaused: true, preserveDrawingBuffer: true, enableControls: false });
      await viewer.loadSkin(input.image, { model: input.skin.targetIdentifier === "customnpc:alex_npc" ? "slim" : input.skin.targetIdentifier === "customnpc:steve_npc" ? "default" : "auto-detect" });
      viewer.scene.background = backgrounds[input.background] ? new THREE.Color(backgrounds[input.background]) : null;
      const views = renderViews(viewer.renderer, viewer.scene, viewer.playerObject, input);
      return { dataUrl: viewer.canvas.toDataURL("image/png"), details: { views, textureSource: "saved-skin", pose: "rest" } };
    }
    const model = input.kind === "skin" ? npcModelFor(input.skin.targetIdentifier) : input.model;
    if (!model) throw Error("没有目标 NPC 的几何体，无法生成三维效果图；可用 read_skin 查看贴图");
    validateModel(model);
    renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: true });
    renderer.setPixelRatio(1);
    const scene = new THREE.Scene();
    scene.background = backgrounds[input.background] ? new THREE.Color(backgrounds[input.background]) : null;
    scene.add(new THREE.AmbientLight(0xffffff, 0.85));
    const sun = new THREE.DirectionalLight(0xffffff, 1.1); sun.position.set(3, 5, 4); scene.add(sun);
    built = buildModel(model); scene.add(built.root);
    const alternate = input.kind === "skin" && input.textureSlot && input.textureSlot !== input.skin.textureSlot;
    const image = alternate ? npcSlotTexture(input.skin.targetIdentifier,input.textureSlot) : input.image;
    if (alternate && !image) throw Error("目标槽位缺少内置贴图");
    const sources = input.kind === "skin" ? { "": image } : input.textures;
    const textures = {};
    const pixels = Object.values(sources).reduce((count, source) => { const size = pngInfo(source); return count + size.width * size.height; }, 0);
    if (pixels > 16 * 1024 * 1024) throw Error("效果图贴图总像素超过 1600 万");
    for (const [key, source] of Object.entries(sources)) {
      const image = await loadImage(source);
      const texture = new THREE.Texture(image); maps.push(texture);
      texture.flipY = false; texture.magFilter = THREE.NearestFilter; texture.minFilter = THREE.NearestFilter;
      texture.colorSpace = THREE.SRGBColorSpace; texture.needsUpdate = true; textures[key] = texture;
    }
    let untextured = 0;
    for (const mesh of built.meshes) for (const material of [].concat(mesh.material)) {
      if (!material.visible) continue;
      material.map = textures[material.userData.textureKey || ""] || null;
      if (!material.map) untextured++;
      material.needsUpdate = true;
    }
    const baseBounds = visibleBounds(built.root);
    if (input.display) {
      built.root.rotation.order = "XYZ";
      built.root.rotation.set(...input.display.rotation.map(THREE.MathUtils.degToRad));
      built.root.position.set(...input.display.translation.map(value => value / 16));
      built.root.scale.set(...input.display.scale);
    }
    const pose = poseFor(input);
    const motion = input.animationName && npcClipsFor(input.skin.targetIdentifier)?.clips.find(item=>item.name===input.animationName);
    if (input.animationName && !motion) throw Error("无法读取该 NPC 动作");
    applyClip(built.groups, motion || pose.clip, motion ? clipTime(motion,input.time) : 0);
    const views = renderViews(renderer, scene, built.root, input, baseBounds);
    return { dataUrl: renderer.domElement.toDataURL("image/png"), details: { ...pose.details, views, untexturedMaterials: untextured,
      ...(input.kind === "skin" ? { textureSource: alternate ? "builtin-slot" : "saved-skin", textureSlot:input.textureSlot || input.skin.textureSlot, mapping: "single-texture-geometry-preview", pose: input.animationName || "rest" } : {}) } };
  } finally {
    for (const texture of maps) texture.dispose();
    if (built) for (const mesh of built.meshes) { mesh.geometry.dispose(); for (const material of [].concat(mesh.material)) material.dispose(); }
    if (viewer) { viewer.dispose(); viewer.renderer.forceContextLoss(); }
    if (renderer) { renderer.dispose(); renderer.forceContextLoss(); }
  }
}

(async () => {
  try {
    const input = await window.effectPreview.input();
    const result = input.kind === "action" ? actionImage(input) : input.kind === "texture" ? await renderTexture(input) : await renderModel(input);
    await window.effectPreview.result(result);
  } catch (error) { await window.effectPreview.result({ error: error.message || String(error) }); }
})();
