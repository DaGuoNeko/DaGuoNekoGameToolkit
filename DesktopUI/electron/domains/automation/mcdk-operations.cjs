// v1.6.5 先注册内置工具，再注册插件工具，重名会被拒绝。
// tools/list 不返回 owner，只有校验过的内置版本可以按此名单区分来源。
const builtinTools = new Set([
  "read_logs", "get_latest_logs", "get_log_range", "get_latest_error_logs",
  "execute_code", "jsonui_debugger", "reload_game", "reload_scripts",
  "capture_game_window", "mc_input", "mc_profiler",
]);
const inputCommands = ["/help", "/state", "/release-all"];
const backgroundInputOps = [
  ...inputCommands, "/run", "/move", "/click", "/drag", "/scroll",
  "/turn", "/key", "/text", "/wait",
];
function toolSource(session, name) {
  if (session.mcdkVersion !== "1.6.5") return undefined;
  return builtinTools.has(name) ? "builtin" : "plugin";
}
function requireMcdk165(worker) {
  if (worker.session.mcdkVersion !== "1.6.5")
    throw Error("此操作需要使用内置 MCDK 1.6.5 启动的客户端");
  if (!worker.sourceSnapshot.config.mcp_server_config?.enabled)
    throw Error("此客户端未开启 MCDK MCP");
}
function prepareInput(envelope, postOnly) {
  const { op, args = {} } = envelope;
  if (!args || typeof args !== "object" || Array.isArray(args))
    throw Error("mc_input 的 args 必须是对象");
  if (!backgroundInputOps.includes(op) && op !== "/look")
    throw Error("未知的 mc_input 操作，请用 /help 查看用法");
  const desktop = args.delivery === "sendinput";
  if ((postOnly || !desktop) && args.delivery !== undefined && args.delivery !== "post")
    throw Error("后台输入仅支持 delivery=post，不允许系统键鼠输入");
  if (desktop && args.focus === "keep")
    throw Error("sendinput 不允许关闭前台窗口检查，请用 delivery=post");
  if (desktop && args.leave_held)
    throw Error("桌面输入不允许跨请求保持按键，请在同一个 /run 中按下并释放");
  // 查询与释放各有严格的参数约定，不能附加 /run 的投递选项。
  if (inputCommands.includes(op)) return { envelope };
  if (!desktop && args.restore_if_minimized !== undefined && args.restore_if_minimized !== false)
    throw Error("后台输入不会还原最小化窗口，请移除 restore_if_minimized 或设为 false");
  const steps = op === "/run" && Array.isArray(args.steps) ? args.steps : [];
  if (!desktop && (op === "/look" || steps.some(step => step?.do === "look")))
    throw Error("后台投递不支持 look，请使用 turn 按角度转动视角");
  const turns = op === "/turn" ? [args] : steps.filter(step => step?.do === "turn");
  for (const { yaw = 0, pitch = 0, absolute } of turns) {
    // 上游接收数字后转为 int，避免用户的小数角度被截断。
    if (!Number.isInteger(yaw) || Math.abs(yaw) > 360 ||
        !Number.isInteger(pitch) || Math.abs(pitch) > (absolute === true ? 90 : 180))
      throw Error("turn 使用整数角度，yaw 范围 ±360，pitch 相对范围 ±180、绝对范围 ±90");
  }
  return {
    envelope: desktop ? envelope : {
      ...envelope,
      args: { ...args, delivery: "post", restore_if_minimized: false },
    },
    ready: turns.length > 0 && args.dry_run !== true,
    desktop,
  };
}
module.exports = { backgroundInputOps, prepareInput, requireMcdk165, toolSource };
