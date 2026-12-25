// 来自 MCDevTool v1.6.5 的 Windows x64 发布包。工具箱负责会话和隔离，不传 --session 或 --detach。
const MCDK_VERSION = "1.6.5";
const MCDK_HASH = "138761791ae91913e2fdd95eca1ab1d4a6ca214b2eb2de7cfe18e069bf58af29";
const MCDK_TRACY_HASH = "698801488b44793e65a9b067cd62a01ffd2196ddba287603ad8de846baa3ed27";
// CLI 的 --hot-reload 保留原配置中各个热更新开关。省略时 MCDK 强制全部关闭。
const backgroundArgs = Object.freeze(["run", "--background", "--hot-reload"]);
module.exports = { MCDK_VERSION, MCDK_HASH, MCDK_TRACY_HASH, backgroundArgs };
