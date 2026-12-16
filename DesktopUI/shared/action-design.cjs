// 所有时间都用动作秒。手持物是手臂的子节点，镜头位移单位为格。
const bodyBones = ["root", "waist", "body", "head", "rightArm", "leftArm", "rightLeg", "leftLeg", "rightItem", "leftItem"];
const firstBones = ["rightArm", "leftArm", "rightItem", "leftItem"];
const channels = ["position", "rotation", "scale"];
const views = { third: bodyBones, first: firstBones };
const tracks = ["camera.fov", "camera.offset", ...Object.entries(views).flatMap(([view, bones]) =>
  bones.flatMap(bone => channels.map(channel => [view, bone, channel].join("."))))];
const modes = ["linear", "smooth", "step"];
const items = ["none", "block", "map", "crystal"];
const round = n => Math.round(n * 1e6) / 1e6;
const clamp = (n, min, max) => Math.min(max, Math.max(min, n));
const rest = key => key === "camera.fov" ? [0] : key.endsWith(".scale") ? [1, 1, 1] : [0, 0, 0];
const check = (ok, message) => { if (!ok) throw Error(message); };
const number = (n, lo, hi) => Number.isFinite(n) && n >= lo && n <= hi;
const record = x => x && typeof x === "object" && !Array.isArray(x);
const only = (obj, keys) => check(record(obj) && Object.keys(obj).every(key => keys.includes(key)), "动作字段不受支持");
const token = s => typeof s === "string" && /^[a-z][a-z0-9_]{0,39}$/.test(s);
const label = s => typeof s === "string" && s.trim().length && s.length <= 80 && !/[\x00-\x1f]/.test(s);
function validateProject(doc) {
  only(doc, ["format", "actions"]);
  check(doc.format === 1 && Array.isArray(doc.actions) && doc.actions.length >= 1 && doc.actions.length <= 100, "工程须含 1–100 个动作");
  const ids = new Set(), bindings = new Set();
  let count = 0;
  for (const a of doc.actions) {
    only(a, ["id","name","binding","follow","duration","speed","loop","fadeIn","fadeOut","hands","tracks","easing","events"]);
    check(token(a.id) && !ids.has(a.id) && label(a.name), "动作 ID 须以小写字母开头且唯一，名称不能为空");
    ids.add(a.id);
    check(a.binding === "" || (label(a.binding) && !bindings.has(a.binding)), "关联动作名无效或重复");
    check(a.follow === undefined || (typeof a.follow === "boolean" && (!a.follow || a.binding)), "跟随播放需要填写关联名");
    if (a.binding) bindings.add(a.binding);
    check(number(a.duration, .05, 60) && number(a.speed, .1, 4) && typeof a.loop === "boolean", "时长须为 0.05–60 秒，速度须为 0.1–4 倍");
    check(number(a.fadeIn, 0, a.duration) && number(a.fadeOut, 0, a.duration), "淡入或淡出超出动作时长");
    only(a.hands, ["right","left"]);
    for (const hand of [a.hands.right, a.hands.left]) {
      only(hand, ["show","item"]);
      check(typeof hand.show === "boolean" && items.includes(hand.item), "手部参数无效");
    }
    only(a.tracks, tracks);
    only(a.easing, tracks);
    check(Object.values(a.easing).every(mode => modes.includes(mode)), "插值模式无效");
    for (const [key, frames] of Object.entries(a.tracks)) {
      check(Array.isArray(frames) && frames.length, "关键帧轨道不能为空");
      const limit = key === "camera.fov" ? 80 : key === "camera.offset" ? 8 : key.endsWith(".rotation") ? 1440 : key.endsWith(".scale") ? 16 : 256;
      let previous = -1;
      for (const frame of frames) {
        check(++count <= 12000 && Array.isArray(frame) && frame.length === rest(key).length + 1, "帧格式错误或超出 12000 帧");
        check(number(frame[0], 0, a.duration) && frame[0] > previous, key + " 的时间须递增且不能超出动作时长");
        check(frame.slice(1).every(n => number(n, key.endsWith(".scale") ? .001 : -limit, limit)), key + " 数值超出范围");
        previous = frame[0];
      }
    }
    check(Array.isArray(a.events) && a.events.length <= 128, "每个动作最多 128 个事件");
    for (const e of a.events) {
      only(e, ["time","type","name"]);
      check(number(e.time, 0, a.duration) && ["sound","particle","marker"].includes(e.type) && label(e.name), "事件时间、类型或名称无效");
      if (e.type === "particle") check(/^effects\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+\.json$/.test(e.name), "粒子路径应为 effects/名称.json");
      check(e.type === "marker" || /^[a-z0-9_:.\/-]+$/i.test(e.name), "音效和粒子请使用资源标识符");
    }
  }
  return doc;
}
function sampleTrack(a, key, time) {
  const frames = a.tracks[key];
  if (!frames) return rest(key);
  const i = frames.findIndex(f => f[0] > time);
  if (i < 1) return frames[i === 0 ? 0 : frames.length - 1].slice(1);
  const left = frames[i - 1], right = frames[i], t = (time - left[0]) / (right[0] - left[0]);
  const factor = a.easing[key] === "step" ? 0 : a.easing[key] === "smooth" ? t * t * (3 - 2 * t) : t;
  return left.slice(1).map((v, axis) => round(v + (right[axis + 1] - v) * factor));
}
function sample(a, time, baseFov = 70) {
  const t = clamp(time, 0, a.duration);
  const weight = Math.min(1, a.fadeIn ? t / a.fadeIn : 1, a.fadeOut ? (a.duration - t) / a.fadeOut : 1);
  const pose = {};
  for (const key of Object.keys(a.tracks)) {
    const zero = rest(key);
    pose[key] = sampleTrack(a, key, t).map((v, i) => round(zero[i] + (v - zero[i]) * weight));
  }
  return { time: t, weight: round(weight), pose, hands: a.hands, fov: clamp(baseFov + (pose["camera.fov"]?.[0] || 0), 30, 110),
    offset: pose["camera.offset"] || [0,0,0], events: a.events.filter(e => Math.abs(e.time - t) < 1e-6) };
}
function editFrame(a, key, time, values) {
  const frames = (a.tracks[key] || []).filter(f => f[0] !== time);
  if (values) frames.push([time, ...values]);
  const changed = { ...a.tracks };
  if (frames.length) changed[key] = frames.sort((x,y) => x[0] - y[0]);
  else delete changed[key];
  return { ...a, tracks: changed };
}
function action(id, name, duration = 1) {
  return { id, name, binding: "", follow:false, duration, speed: 1, loop: false, fadeIn: 0, fadeOut: 0,
    hands: { right: { show:true, item:"crystal" }, left: { show:true, item:"none" } },
    tracks: {}, easing: {}, events: [] };
}
function defaults() {
  const roll = action("roll", "翻滚", .78), dash = action("dash", "冲刺", .48), guard = action("guard", "格挡", .55);
  const motion = (length, ...keys) => [[0,0,0,0], ...keys, [length,0,0,0]];
  roll.tracks = {
    "third.root.rotation": [[0,0,0,0],[.39,180,0,0],[.78,360,0,0]],
    "third.root.position": motion(.78,[.22,0,-4,0],[.52,0,-4,0]),
    "third.rightLeg.rotation": motion(.78,[.34,-72,0,0]),
    "third.leftLeg.rotation": motion(.78,[.34,-60,0,0]),
    "third.rightArm.rotation": motion(.78,[.25,-125,0,-15]),
    "third.leftArm.rotation": motion(.78,[.25,-125,0,15]),
    "first.rightArm.position": motion(.78,[.10,-1.5,-2.5,-1],[.19,-3.5,2,3],[.30,-1,-11,-2],[.47,-1,-11,-2],[.62,-2.5,1,1]),
    "first.rightArm.rotation": motion(.78,[.19,-25,-8,15],[.32,15,0,-8],[.55,-12,0,8]),
    "first.leftArm.position": motion(.78,[.19,.5,-2,1],[.32,0,-12,0],[.49,0,-12,0]),
    "camera.fov": [[0,0],[.1,-1],[.23,-3],[.37,1.5],[.63,0]],
    "camera.offset": [[0,0,0,0],[.08,0,0,0],[.23,0,-.32,0],[.42,0,-.32,0],[.69,0,0,0]]
  };
  dash.tracks = {
    "third.body.rotation": motion(.48,[.15,28,0,0]),
    "third.leftLeg.rotation": motion(.48,[.15,-60,0,0]),
    "third.rightLeg.rotation": motion(.48,[.15,50,0,0]),
    "third.rightArm.rotation": motion(.48,[.17,-78,0,0]),
    "third.leftArm.rotation": motion(.48,[.17,48,0,0]),
    "first.rightArm.position": motion(.48,[.09,-2.5,-2,-2],[.16,4,-5,-3],[.30,4,-5,-3],[.4,1.5,-1.5,0]),
    "first.rightArm.rotation": motion(.48,[.09,-16,-12,10],[.17,20,12,-17],[.30,18,10,-14]),
    "first.leftArm.position": motion(.48,[.10,.5,-2,0],[.20,-3,-5,-2],[.34,-2,-4,-2]),
    "camera.fov": [[0,0],[.09,-2],[.145,0],[.22,6],[.30,5],[.48,0]]
  };
  guard.tracks = {
    "third.rightArm.rotation": motion(.55,[.13,-86,-38,12],[.32,-86,-38,12]),
    "third.leftArm.rotation": motion(.55,[.13,-80,36,-15],[.32,-80,36,-15]),
    "first.rightArm.position": motion(.55,[.07,-1.2,1.5,.5],[.13,-3,5,1.5],[.36,-3,4.8,1.5]),
    "first.rightArm.rotation": motion(.55,[.13,-28,6,-32],[.36,-27,6,-31]),
    "first.leftArm.position": [[0,-17,-28,10],[.035,-14,-19,11],[.13,-10.4,-5,13.5],[.36,-10.4,-5.2,13.5],[.51,-14,-22,11],[.55,-17,-28,10]],
    "first.leftArm.rotation": [[0,95,45,-115],[.13,67,55,-101],[.36,68,55,-101],[.55,95,45,-115]],
    "first.rightItem.rotation": motion(.55,[.13,0,0,30],[.33,0,0,30]),
    "camera.fov": [[0,0],[.11,-2],[.33,-2],[.55,0]]
  };
  for (const a of [roll,dash,guard]) {
    a.binding = "ccdl_action_" + a.id;
    a.easing = { "camera.fov":"smooth", "camera.offset":"smooth" };
  }
  return { format:1, actions:[roll,dash,guard] };
}
module.exports = { validateProject, sampleTrack, sample, editFrame, action, defaults, views, channels, modes, items, tracks, rest, clamp, round };
