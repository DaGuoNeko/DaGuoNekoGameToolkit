const { views, channels, action, defaults, validateProject, sampleTrack, round } = require("../../../shared/action-design.cjs");
const { clientFiles } = require("./action-runtime.cjs");

// 只提取支持的数值骨骼通道，外部时间、脚本与未知字段不作为可执行内容导入。
function importActions(source, target = "auto") {
  if (!["auto","first","third"].includes(target)) throw Error("导入视角无效");
  if (source?.format === 1) return { project:validateProject(source), warnings:[] };
  if (!source?.animations || typeof source.animations !== "object" || Array.isArray(source.animations)) throw Error("请选择动作工程或 Bedrock 动画 JSON");
  const actions = new Map(), warnings = new Set();
  const preset = defaults();
  for (const [name, clip] of Object.entries(source.animations)) {
    const ccdl = /^animation\.ccdl\.player_fp\.(roll|guard|dash)$/.exec(name);
    const dgn = /^animation\.dgn\.(\w+)\.(first|third)$/.exec(name);
    const view = target === "auto" ? (ccdl ? "first" : dgn?.[2] || "third") : target;
    const id = ccdl?.[1] || dgn?.[1] || "clip_" + (actions.size + 1);
    const a = actions.get(id) || (ccdl ? preset.actions.find(row => row.id === id) : action(id, name));
    if (!ccdl && !dgn && view === "third") a.binding = name;
    if (!clip?.bones || typeof clip.bones !== "object") throw Error("动画缺少骨骼");
    if (Object.keys(clip).some(k => !["animation_length","bones","loop"].includes(k))) warnings.add("只导入数值骨骼，外部时间、表达式及其他附加字段不执行。");
    if (ccdl) warnings.add("第一人称使用导入帧，第三人称与镜头取自动作模板，可单独调整。");
    if (actions.has(id) && a.duration !== clip.animation_length) throw Error("双视角的动画长度不一致");
    a.duration = clip.animation_length;
    a.loop = !ccdl && clip.loop === true;
    if (actions.has(id) && Object.keys(a.tracks).some(k=>k.startsWith(view + "."))) throw Error("重复的视角轨道，请分别导入");
    for (const key of Object.keys(a.tracks)) if (key.startsWith(view + ".")) delete a.tracks[key];
    let loaded = false;
    for (const [boneName, data] of Object.entries(clip.bones)) {
      const bone = views[view].find(b => b.toLowerCase() === boneName.toLowerCase());
      if (!bone) { warnings.add("跳过未映射骨骼 " + boneName.slice(0, 64)); continue; }
      for (const channel of channels) {
        const values = data?.[channel];
        if (values === undefined) continue;
        const entries = Array.isArray(values) || typeof values === "number" ? [[0,values]] : Object.entries(values);
        const frames = entries.map(([time,value]) => {
          const v = channel === "scale" && typeof value === "number" ? [value,value,value] : value;
          if (!Array.isArray(v) || v.length !== 3 || !v.every(Number.isFinite)) throw Error("当前仅支持数值 XYZ 关键帧，请先烘焙表达式或插值");
          return [Number(time), ...v];
        }).sort((a,b) => a[0] - b[0]);
        a.tracks[[view,bone,channel].join(".")] = frames;
        loaded = true;
      }
    }
    if (!loaded) throw Error("所选视角没有可映射的玩家骨骼");
    actions.set(id, a);
  }
  return {project:validateProject({format:1, actions:[...actions.values()]}), warnings:[...warnings]};
}

function baked(a,key) {
  const points = a.tracks[key];
  const times = new Set(points.map(f => f[0]));
  if (a.easing[key] === "smooth") {
    for (let tick = 1; tick < a.duration * 60; tick++) times.add(round(tick / 60));
  } else if (a.easing[key] === "step") {
    for (let i = 1; i < points.length; i++) {
      const before = round(points[i][0] - .0001);
      if (before > points[i - 1][0]) times.add(before);
    }
  }
  return Object.fromEntries([...times].sort((x,y) => x-y).map(t => [String(t),sampleTrack(a,key,t)]));
}
function resources(project, revision) {
  validateProject(project);
  const animations = {}, controllers = {}, clips = {};
  let budget = 0;
  for (const a of project.actions) {
    for (const view of Object.keys(views)) {
      const bones = {};
      for (const key of Object.keys(a.tracks)) {
        const [mode,bone,channel] = key.split(".");
        if (mode !== view) continue;
        budget += a.tracks[key].length * 2 + (a.easing[key] === "smooth" ? a.duration * 60 : 0);
        if (budget > 40000) throw Error("烘焙帧数过多，请减少平滑轨道或拆分工程");
        (bones[view === "first" ? bone.toLowerCase() : bone] ||= {})[channel] = baked(a, key);
      }
      if (!Object.keys(bones).length) continue;
      const clipId = view === "third" ? a.binding || a.id : "animation.ccdl.player_fp." + a.id;
      clips["clips/" + a.id + "." + view + ".animation.json"] = JSON.stringify({
        format_version:"1.8.0", animations:{ [clipId]:{ animation_length:a.duration, loop:a.loop, bones } }
      });
      animations["animation.dgn." + a.id + "." + view] = {
        animation_length: a.duration, loop: "hold_on_last_frame", anim_time_update:"query.mod.dgn_time",
        blend_weight:"query.mod.dgn_weight", bones
      };
    }
    const show = side => a.hands[side].show ? "query.get_equipped_item_name(0, 1) != 'filled_map' && query.get_equipped_item_name('off_hand') != 'filled_map' && !(variable.item_use_normalized > 0 && variable.item_use_normalized < 1)" : false;
    controllers["controller.render.dgn." + a.id] = { geometry:"Geometry.default", materials:[{"*":"Material.default"}], textures:["Texture.default"],
      part_visibility:[{"*":false},{leftArm:show("left")},{leftSleeve:show("left")},{rightArm:show("right")},{rightSleeve:show("right")}] };
  }
  return {
    ...clips,
    "actions.dgn.json":JSON.stringify(project,null,2),
    "DgnActionsR/animations/dgn.animation.json":JSON.stringify({ format_version:"1.8.0", animations }),
    "DgnActionsR/render_controllers/dgn.render_controllers.json":JSON.stringify({ format_version:"1.8.0", render_controllers:controllers }),
    ...clientFiles(project, revision)
  };
}
module.exports = { importActions, resources };
