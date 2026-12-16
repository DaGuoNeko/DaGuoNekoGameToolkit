function actionTools(tool, text, target, operation) {
  const revision = text(64), actionId = text(40), source = {type:"object"};
  const ref = { revision, actionId };
  const moment = { ...ref, time:{type:"number", minimum:0, maximum:60}, baseFov:{type:"number",minimum:30,maximum:110} };
  const session = {...target,worldId:text()};
  const write = Object.keys(operation);
  return [
    tool("list_actions", "列出动作库、版本和可用轨道。时间为动作秒，位置为像素，镜头偏移为格。", {}, [], true),
    tool("read_action_project", "读取动作库完整工程。修改 actions 数组即可增删、复制、重排动作。轨道帧为 [秒,X,Y,Z]，camera.fov 为 [秒,角度增量]。", {}, [], true),
    tool("import_action_project", "将内嵌工程或 Bedrock 数值动画转换为草稿，返回 project 和警告。检查后用 save_action_project 保存。", {source, view:{enum:["auto","first","third"]}}, ["source"], true),
    tool("save_action_project", "保存完整动作库，校验 revision、时间、双视角轨道、手持、镜头与事件，留备份。", {...operation,revision,project:source}, [...write,"revision","project"]),
    tool("export_action_project", "生成工程及网易资源包、行为包文件内容。返回相对路径到文本的映射，不写入存档。", {revision}, ["revision"], true),
    tool("sample_action", "按动作秒采样双视角、手持物、视野、相机位移和该时刻事件。", moment, ["revision","actionId","time"], true),
    tool("capture_action_preview", "生成动作离线效果图，默认左右双视角，支持单视角。", {...moment,view:{enum:["first","third","both"]},width:{type:"integer",minimum:192,maximum:1280},height:{type:"integer",minimum:128,maximum:1024}}, ["revision","actionId","time"], true),
    tool("play_client_action", "在已加载同版动作包的指定游戏会话播放，先核对 list_clients。结果不明时读取状态。", {...operation,...session,...ref}, [...write,...Object.keys(session),"actionId","revision"]),
    tool("stop_client_action", "停止本动作包在指定会话的动作并释放镜头。", {...operation,...session}, [...write,...Object.keys(session)]),
    tool("client_action_status", "查询指定会话动作包播放状态、版本和时间。", session, Object.keys(session), true)
  ];
}
module.exports = { actionTools };
