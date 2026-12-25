// 此替身没有 Minecraft 的原生玩家名接口。只替换该接口，保留启动、调试桥、IPC 及进程校验。
const path = require("node:path");
const Module = require("node:module");
const root = process.env.DGN_UI_BUNDLE_DIR || path.resolve(__dirname,"../..");
const game = process.env.DGN_CONTROLS_FIXTURE;
if (!game || !path.isAbsolute(game) || path.basename(game) !== "DgnControlsFixture.exe" ||
    path.dirname(game) !== process.env.DGN_GAME_DATA_DIR) throw Error("必须指定独立的模拟游戏");
require("electron").app.setAppPath(root);
const entry = path.join(root, process.env.DGN_UI_BUNDLE_DIR ? "app.asar/dist/main.cjs" : "dist/main.cjs");
const compile = Module.prototype._compile;
Module.prototype._compile = function(code,file) {
  if (path.resolve(file) === entry) {
    const marker = "new MenuName(runtimeRoot)";
    if (code.split(marker).length !== 2) throw Error("MCDK UI fixture marker changed");
    code = code.replace(marker, `new MenuName(runtimeRoot, {request:async (_,args)=>{
      if(args[2]!==process.env.DGN_CONTROLS_FIXTURE)throw Error('不允许加载非测试程序');
    }})`);
  }
  return compile.call(this,code,file);
};
require(entry);
