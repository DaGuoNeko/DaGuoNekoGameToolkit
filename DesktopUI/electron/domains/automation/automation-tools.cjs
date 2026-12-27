const Ajv = require("ajv");
const { settingsSchema, projectSchema } = require("./automation-config.cjs");
const { backgroundInputOps } = require("./mcdk-operations.cjs");
const text = (maxLength = 128) => ({ type: "string", minLength: 1, maxLength });
const dimensionId = { type: "integer", minimum: 0, maximum: 2147483647 };
const target = {
  sessionId: text(),
  generation: { type: "integer", minimum: 0 },
};
const background = {
  type: "boolean",
  description: "仅本次启动覆盖工具箱的后台启动设置。true 使用内置 MCDK 后台模式，不激活游戏窗口，mc_input 只允许 post。省略时沿用全局设置。",
};
const launch = { instanceId: text(), requestId: text(), playerName: text(64), background };
const worldLaunchModes = ["profile", "quick", "last"];
const worldLaunchMode = {
  type: "string",
  enum: worldLaunchModes,
  default: "last",
  description: "profile 使用存档绑定的启动配置。quick 使用已保存的快速测试模组清单，无需绑定配置，未保存清单时报错。默认 last 沿用上次启动方式。旧存档没有方式记录时，有清单（含空清单）就用 quick，否则用 profile。",
};
const operation = {
  instanceId: text(),
  requestId: text(),
  confirmed: { const: true },
};
const previewSize = { width: { type: "integer", minimum: 128, maximum: 1024 }, height: { type: "integer", minimum: 128, maximum: 1024 }, background: { enum: ["transparent", "dark", "light"] } };
const previewView = { ...previewSize, view: { enum: ["perspective", "south", "north", "east", "west", "top", "bottom", "four"] } };
const previewModel = { ...previewView, path: text(4096), worldId: text(), identifier: text(128), texturePath: text(4096), displaySlot: { enum: require("../../../shared/model-display.cjs").displaySlots.map(([key]) => key) } };
const previewTime = { time: { type: "number", minimum: 0, maximum: 60 }, queries: { type: "object", additionalProperties: false, properties: Object.fromEntries(require("../../../shared/molang-context.cjs").queryFields.map(field => ["query." + field.key, field.type === "boolean" ? { enum: [0, 1] } : { type: "number", minimum: field.min, maximum: field.max }])) } };
const terrainTask = { instanceId: text(), requestId: text(), taskId: text(), externalDataRoot: text(4096), confirmed: { const: true } };
const terrainSession = { ...terrainTask, ...target };
const terrainRegion = {
  ...terrainSession,
  sourceDimension: dimensionId,
  x1: { type: "integer", minimum: -30000000, maximum: 30000000 },
  y1: { type: "integer", minimum: -4096, maximum: 4096 },
  z1: { type: "integer", minimum: -30000000, maximum: 30000000 },
  x2: { type: "integer", minimum: -30000000, maximum: 30000000 },
  y2: { type: "integer", minimum: -4096, maximum: 4096 },
  z2: { type: "integer", minimum: -30000000, maximum: 30000000 },
};
const terrainPlacement = {
  ...terrainSession,
  targetDimension: dimensionId,
  targetX: { type: "integer", minimum: -30000000, maximum: 30000000 },
  targetY: { type: "integer", minimum: -4096, maximum: 4096 },
  targetZ: { type: "integer", minimum: -30000000, maximum: 30000000 },
  offset: { type: "array", minItems: 3, maxItems: 3, items: { type: "integer", minimum: -30000000, maximum: 30000000 } },
  policy: { enum: ["overwrite", "keep"] },
  includeAir: { type: "boolean" },
};
const vector = {type:"array",minItems:3,maxItems:3,items:{type:"number",minimum:-30000000,maximum:30000000}};
const scene = {type:"object",additionalProperties:false,properties:{
  position:vector,dimension:dimensionId,
  rotation:{...vector,items:{type:"number",minimum:-360,maximum:360}},
  fov:{type:"number",minimum:30,maximum:110},perspective:{enum:[0,1,2]},
  timeOfDay:{type:"integer",minimum:0,maximum:23999},weather:{enum:["clear","rain","thunder"]},
  hudHidden:{type:"boolean"},chunkRadius:{type:"integer",minimum:0,maximum:4},
},dependencies:{dimension:["position"]}};
const localMultiplayer = {
  scope: "local_host_and_clients",
  steps: [
    "toolbox_status",
    "list_clients",
    "list_worlds",
    "launch_world",
    "wait_client_ready",
    "launch_joined_client",
    "list_clients",
  ],
  guidance:
    "本地多人测试默认使用存档房主 + 多开客户端。先复用明确匹配的运行房主，或 launch_world 启动目标 worldId，再用 wait_client_ready 核对世界与玩家；game_ready 只表示调试状态。随后 launch_joined_client 指定 hostSessionId 和不同玩家名。每个新增客户端使用独立 requestId，同一次请求重试复用原 ID。轮询 autoJoin.phase，只有 joined 才算入房成功。多个主机必须逐个核对 worldId/sessionId，禁止默认连接主游戏。",
  remoteRooms:
    "联机房间页面用于邀请异地朋友，通过 EasyTier/樱花建立远程网络。本地同机测试不创建分享房间、邀请码、隧道或虚拟网卡；只有用户明确要求远程联机时才使用此页。",
};
function tool(
  name,
  description,
  properties = {},
  required = [],
  readOnly = false,
) {
  return {
    name,
    description,
    inputSchema: {
      type: "object",
      properties,
      required,
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: readOnly,
      destructiveHint: !readOnly,
      idempotentHint: readOnly,
      openWorldHint: false,
    },
  };
}
const tools = [
  ...require("./action-schema.cjs").actionTools(tool, text, target, operation),
  tool("capture_skin_preview", "截取已保存皮肤的三维预览。可指定 list_skin_targets 中的动作名和秒数，或用 textureSlot 对照内置槽位贴图。每次展示一个槽位，不模拟游戏材质叠加。", { ...previewView, id: text(160), animation: text(128), time: previewTime.time, textureSlot:text(80) }, ["id"], true),
  tool("capture_model_preview", "截取已保存模型及分面贴图的效果图。texturePath 可指定默认贴图，省略时未绑定面显示无贴图材质；view=four 为顶/透视/前/右。包含来源摘要，不读取编辑器未保存草稿。", previewModel, ["path", "identifier"], true),
  tool("capture_texture_preview", "截取已保存 PNG 的合成效果；同时提供 modelPath 和 identifier 可叠加该模型的 UV 轮廓，保留透明度。", { ...previewSize, path: text(4096), worldId: text(), modelPath: text(4096), identifier: text(128) }, ["path"], true),
  tool("capture_animation_preview", "按指定时间截取已保存模型的动画姿势。queries 为显式模拟 Molang 查询；不播放声音、不发射粒子、不执行指令。未知查询或不支持的动画字段明确失败。", { ...previewModel, ...previewTime, animationPath: text(4096), animationId: text(128) }, ["path", "identifier", "animationPath", "animationId"], true),
  tool("capture_controller_preview", "从初始或指定 state 按 0.05 秒固定步长模拟至 time，截取模型姿势并返回实际状态、过渡、权重和转移记录。动画来自模型同目录；最多 60 秒。只做本地模拟，不执行效果事件。", { ...previewModel, ...previewTime, controllerPath: text(4096), controllerId: text(128), state: text(32) }, ["path", "identifier", "controllerPath", "controllerId"], true),
  tool("capture_toolbox_window", "截取当前工具箱主窗口界面，可能包含未保存草稿。不会切页或抢焦点，不包含独立原生编辑器/游戏窗口；最小化时拒绝。", {}, [], true),
  tool(
    "toolbox_status",
    "工具箱运行状态与 instanceId，返回支持的存档启动方式 capabilities.worldLaunchModes 和本地联机测试指引 localMultiplayer。本地测试默认使用房主 + 多开客户端，不使用远程联机房间页面。工具箱离线时也可调用。",
    {},
    [],
    true,
  ),
  tool("open_toolbox", "显示并还原唯一的前台工具箱。没有实例时打开已登记的工具箱；不会启动游戏。"),
  tool(
    "list_clients",
    "列出本工具箱拥有的客户端、内置 mcdkVersion、后台模式 background 和配置的插件数 pluginCount。存档主机的 launchMode 是实际启动方式 profile 或 quick，其他客户端为 null。quickTest 标记快速测试。launchHistoryError 表示启动后未能保存方式，勿重复启动。后续操作必须指定 sessionId；generation 变化后先重新确认目标。",
    {},
    [],
    true,
  ),
  tool(
    "list_launch_profiles",
    "列出已保存的启动配置 ID 和名称。",
    {},
    [],
    true,
  ),
  tool("list_worlds", "只读列出存档、绑定配置、上次启动方式 lastLaunchMode（无记录为 null）和快速测试清单。hasQuickTest 表示已保存清单，quickTestModIds 为模组 ID 数组，空数组表示未勾选模组，null 表示未保存。", {}, [], true),
  tool("scan_world_data", "离线只读扫描已登记存档的已保存对象与业务数据；不启动游戏，不写数据库。最长 120 秒，结果含覆盖和失败信息。使用 requestId 查询或取消；返回后用 read_world_data 分页查看。", { worldId: text(), requestId: text(80), scope: { enum: ["all", "gameplay", "world", "entities"] } }, ["worldId", "requestId"], true),
  tool("read_world_data", "分页查询已有扫描快照。objects 返回业务摘要；relations 可按 id 和 direction 查双向引用；fields 按 id 和 JSON Pointer field 分页读原始字段。未找到不代表不存在。", { requestId: text(80), view: { enum: ["objects", "relations", "fields"] }, kind: text(32), query: { type: "string", maxLength: 256 }, id: text(4096), field: { type: "string", maxLength: 8192 }, direction: { enum: ["both", "incoming", "outgoing"] }, status: { enum: ["resolved", "not-found", "ambiguous", "unknown"] }, offset: { type: "integer", minimum: 0 }, limit: { type: "integer", minimum: 1, maximum: 100 }, includeData: { type: "boolean" } }, ["requestId"], true),
  tool("world_data_scan_state", "查询或取消指定只读扫描任务，取消不影响其他扫描或游戏会话。", { requestId: text(80), cancel: { type: "boolean" } }, ["requestId"], true),
  tool("compare_world_data", "按稳定身份比较两份已有只读扫描快照；partial 表示扫描不完整，不能断言对象已删除。", { left: text(80), right: text(80) }, ["left", "right"], true),
  tool(
    "launch_client",
    "启动到主菜单，之后手动联机。本地自动多人测试优先使用 launch_joined_client；仅当需要停留菜单/手动加入时使用本工具。mode=blank 无模组；debug 仅调试模组；profile 使用 profileId 配置。调试能力需进入世界后就绪。先取 instanceId；返回 pending:true 时用相同参数和 requestId 重查，不能因超时换新 ID。",
    {
      ...launch,
      mode: { enum: ["blank", "debug", "profile"] },
      profileId: text(),
    },
    ["instanceId", "requestId", "playerName", "mode"],
  ),
  tool(
    "launch_joined_client",
    "新开指定名字的客户端并自动加入 hostSessionId 指定的本机存档主房间，继承房主本次运行配置。返回后在后台加入，请用 list_clients 轮询 autoJoin；仅 joined 表示房主验证成功。waiting_assertion 表示断言弹窗待用户处理，关闭弹窗后在本次约120秒期限内继续；needs_attention 表示自动流程已结束但客户端保留，需手动处理，不要换 requestId 重开。仅具备 autoJoinAssertionPolicy=pause_preserve 的后端支持此行为，旧后端仍会停止断言客户端。其他 failed 会停止本次新客户端。通过官方 OreUI 数据与接口选房，不使用截图或 OCR；支持构建及隔离能力见 toolbox_status.capabilities.gameVersions，双方必须匹配房主启动时的同一 EXE 指纹。房主必须加载开发辅助模组；不会接管旧客户端。相同启动重试必须复用 instanceId/requestId。",
    { ...launch, hostSessionId: text() },
    ["instanceId", "requestId", "playerName", "hostSessionId"],
  ),
  tool(
    "launch_world",
    "启动存档主机。默认 mode=last 沿用上次方式，也可指定 profile 或 quick。先用 list_worlds 查看记录，启动后核对 client.launchMode。若有 client.launchHistoryError，游戏已启动但记录保存失败，请核对现有会话，禁止重复启动。本次运行开启调试模组与 MCP，不改配置模板。启动不检查资源内容，validate_world_assets 仅检查绑定配置。内置 MCDK 配合具备 isolatedHost 能力的构建支持多个不同存档同时运行；同一存档禁止重复启动。未登记开发版首次启动会用两个临时存档验证，进度见 toolbox_status.hostVerification。返回 pending:true 时继续用相同参数和 requestId 重查，直到收到 client 或错误。按返回的 sessionId/generation 分别控制；list_clients.storageMode 是本次实际隔离模式。sharedSources 提示共用源码；若需要独立修改源码，请使用不同目录或工作副本。",
    { instanceId: text(), requestId: text(), worldId: text(), mode: worldLaunchMode, background },
    ["instanceId", "requestId", "worldId"],
  ),
  tool(
    "client_logs",
    "读取指定会话脚本日志，channel=game 读取原版游戏日志与采集状态。afterId 可用于增量读取，环形缓存最多 2000 条。",
    {
      sessionId: text(),
      channel: {enum:["script","game"]},
      afterId: { type: "integer", minimum: 0 },
      limit: { type: "integer", minimum: 1, maximum: 500 },
    },
    ["sessionId"],
    true,
  ),
  tool(
    "execute_client_code",
    "通过对应 Host Bridge 执行游戏 Python 2.7 代码。客户端代码只影响指定进程，服务端代码影响其连接的服务器。超时结果未知，禁止自动重放。",
    { ...target, code: text(262144), side: { enum: ["client", "server"] } },
    ["sessionId", "generation", "code", "side"],
  ),
  tool(
    "reload_client",
    "scripts 用工具箱原有热更新，适用于地图自带包。mcdk_scripts 通过内置 MCDK 1.6.5 和会话 MCP 重载已跟踪、已导入且修改过的 Python 模块，返回模块名和失败堆栈。自动热更新后再次重载可能重复执行。world/addons 需要 confirmed=true；接收不代表重新进世界。启动来源变化时拒绝。超时禁止自动重试。",
    {
      ...target,
      action: { enum: ["scripts", "mcdk_scripts", "world", "addons"] },
      confirmed: { type: "boolean" },
    },
    ["sessionId", "generation", "action"],
  ),
  tool(
    "close_client",
    "停止指定工具箱会话及其拥有的游戏进程；保存游戏后调用，必须 confirmed=true。不操作其他客户端。",
    { sessionId: text(), confirmed: { const: true } },
    ["sessionId", "confirmed"],
  ),
  tool(
    "remove_client",
    "从会话列表移除已结束客户端，保留历史日志和存档。运行中拒绝。",
    { sessionId: text() },
    ["sessionId"],
  ),
  tool(
    "client_input",
    "定向调用内置 MCDK 1.6.5 的 mc_input，始终后台投递，不抢焦点、不移动真实鼠标、不还原最小化窗口。先 /help 或 /state。/key 的 args 如 {keys:'w',hold_ms:500}，/click 如 {at:[0.5,0.5]}，/turn 如 {yaw:90,pitch:-20,absolute:false}，整数度，正数向右/下。/run 用 steps 数组，如 [{do:'key',keys:'esc'},{do:'wait',ms:200}]。可附 dry_run 或 capture:'end'。跨调用按住后用 /release-all 释放。投递成功仍需截图或日志确认，超时禁止自动重放。",
    {
      ...target,
      op: { enum: backgroundInputOps },
      args: { type: "object" },
    },
    ["sessionId", "generation", "op"],
  ),
  tool(
    "list_client_mcdk_tools",
    "读取该客户端实际发布的 MCDK 工具及参数。内置 1.6.5 以 source=builtin/plugin 标记原生工具和插件工具。验证端口属于该会话，绝不回退主游戏。",
    target,
    ["sessionId", "generation"],
    true,
  ),
  tool(
    "call_client_mcdk_tool",
    "先 list_client_mcdk_tools，按该客户端实际 schema 调用原生或插件工具，保留结构化结果与图片。重载用 reload_client。mc_input 默认后台 post，推荐使用 client_input；仅非后台客户端可显式指定 sendinput 使用桌面键鼠。服务端操作仍作用于房主。超时结果未知，禁止自动重放。",
    {
      ...target,
      name: text(),
      arguments: { type: "object" },
      confirmed: { type: "boolean" },
    },
    ["sessionId", "generation", "name", "arguments"],
  ),
  tool(
    "client_readiness",
    "读取指定客户端的分层就绪状态。不会点击、恢复或切换窗口；generation 可用于拒绝过期会话。",
    {
      sessionId: text(),
      generation: { type: "integer", minimum: 0 },
    },
    ["sessionId"],
    true,
  ),
  tool(
    "wait_client_ready",
    "在有限期限内等待客户端进入可执行世界状态，返回最后一次完整观察；不会重启、重载或重放输入。",
    {
      sessionId: text(),
      generation: { type: "integer", minimum: 0 },
      timeoutMs: { type: "integer", minimum: 100, maximum: 60000 },
      pollMs: { type: "integer", minimum: 100, maximum: 5000 },
    },
    ["sessionId"],
    true,
  ),
  tool(
    "list_client_assertions",
    "读取指定客户端当前所属的引擎断言弹窗。只检查进程、窗口和已有自动入房状态，不抢焦点。",
    {
      sessionId: text(),
      generation: { type: "integer", minimum: 0 },
    },
    ["sessionId", "generation"],
    true,
  ),
  tool(
    "resolve_client_assertion",
    "按 list_client_assertions/client_readiness 最新返回的断言 ID，向所属弹窗发送一次忽略按钮通知（等同忽略助记键，不抢焦点）。用户明确授权 confirmed=true 后，同类再次出现也可逐次尝试；次数仅提示，不禁止继续。一次请求只处理一个弹窗，超时或结果未知先重新读取，已发送的同一次操作不重放；忽略不代表资源修复或世界就绪。",
    {
      sessionId: text(),
      generation: { type: "integer", minimum: 0 },
      assertionId: text(256),
      action: { const: "ignore" },
      confirmed: { const: true },
    },
    ["sessionId", "generation", "assertionId", "action", "confirmed"],
  ),
  tool(
    "capture_client_window",
    "通过 Windows Graphics Capture 按所属窗口句柄捕获原始客户区 PNG，支持被遮挡的窗口，不切换焦点。返回会话、尺寸、捕获时间、QPC 帧时间戳、窗口状态和帧摘要。系统不支持、最小化、无窗口、尺寸不符或空白帧明确失败。freshness=unknown 表示未验证游戏渲染推进；requireChanged 仅要求相对基准图发生变化。",
    {
      sessionId: text(),
      generation: { type: "integer", minimum: 0 },
      requireChanged: { type: "boolean" },
    },
    ["sessionId", "generation"],
    true,
  ),
  tool("list_projects", "列出启动配置及其项目目录。", {}, [], true),
  tool(
    "read_project",
    "读取指定启动配置的当前内容和 revision。",
    { projectId: text() },
    ["projectId"],
    true,
  ),
  tool(
    "update_project",
    "按 revision 局部更新启动配置白名单字段，保留 JSONC 与未知字段；不会改写运行快照。",
    {
      projectId: text(),
      revision: text(128),
      patch: projectSchema,
    },
    ["projectId", "revision", "patch"],
  ),
  tool("read_settings", "读取工具箱设置。", {}, [], true),
  tool(
    "update_settings",
    "按 read_settings 的 revision 更新公开设置白名单，不允许通过当前连接关闭 MCP。",
    { patch: settingsSchema, revision:text(128) },
    ["patch", "revision"],
  ),
  tool(
    "import_world",
    "从绝对路径导入存档。支持文件夹、ZIP、MCWORLD、linked 原目录和 copy 独立副本；必须确认，重复请求复用 instanceId/requestId。",
    {
      ...operation,
      profileId: text(),
      name: text(80),
      source: text(4096),
      mode: { enum: ["copy", "linked"] },
    },
    ["instanceId", "requestId", "name", "source", "confirmed"],
  ),
  tool("read_game_options", "读取游戏设置覆盖模板和当前 options.txt 摘要。", {}, [], true),
  tool(
    "update_game_options",
    "按 revision 更新游戏设置覆盖模板；运行中的游戏不会被直接改写。",
    {
      revision: { type: ["string", "null"] },
      overrides: { type: "object" },
    },
    ["revision", "overrides"],
  ),
  tool(
    "capture_scene",
    "固定指定存档主机的拍摄参数：位置、维度、相机角度、FOV、视角、时间和天气。先检测 API，再设置、等区块加载及回读匹配，截图前后复核。当前 HUD 无可靠回读，传 hudHidden 会在修改前明确拒绝。时间/天气会暂停对应周期，参数保留；失败可能部分生效，不自动恢复或重放。",
    {
      sessionId: text(),
      generation: { type: "integer", minimum: 0 },
      ...operation,
      settings: scene,
      timeoutMs: { type: "integer", minimum: 1000, maximum: 60000 },
      requireChanged: { type: "boolean" },
    },
    ["sessionId", "generation", "instanceId", "requestId", "confirmed", "settings"],
  ),
  tool("create_project", "新建或复制启动配置；模组目录再用 update_project 设置。", {...operation,name:text(80),copyId:text()}, ["instanceId","requestId","confirmed","name"]),
  tool("inspect_world_source", "手动检查导入来源、包和元数据。文件夹来源还返回目录内的资源诊断。只读，不登记存档或创建配置。", {source:text(4096)}, ["source"], true),
  tool("validate_world_assets", "按绑定配置手动检查启用包的 PNG、资源引用和行为包根目录下的 entities/，返回错误、提示及 digest。空目录有效。不会启动游戏或修改文件。", {worldId:text()}, ["worldId"], true),
  tool("inspect_world_packs", "只读浏览存档内置模组、清单启用状态及 UUID/版本/依赖静态诊断，不代表游戏实际加载成功。编辑和重绑在工具箱存档模组窗口确认。", {worldId:text()}, ["worldId"], true),
  tool("clone_world", "复制已登记且停止的存档，默认创建干净配置，外部模组源码不会被复制。仅在明确允许高度探针临时写入的新副本上指定 testCopy:true。", {...operation,worldId:text(),name:text(80),profileId:text(),testCopy:{type:"boolean"}}, ["instanceId","requestId","confirmed","worldId","name"]),
  tool("recycle_world", "将指定存档移入回收站。原目录模式只移除登记入口，原存档不移动。", {...operation,worldId:text()}, ["instanceId","requestId","confirmed","worldId"]),
  tool("restore_world", "恢复指定回收站登记，目标已占用或原位置冲突时停止。", {...operation,worldId:text()}, ["instanceId","requestId","confirmed","worldId"]),
  tool("purge_world", "永久删除指定回收站副本。原目录只移除登记。必须确认清单中的存档 ID 和名称。", {...operation,worldId:text(),name:text(80)}, ["instanceId","requestId","confirmed","worldId","name"]),
  tool("preview_world_launch", "按与 launch_world 相同的方式只读预览。launchMode 表示本次启动方式，lastLaunchMode 表示上次记录。返回的 mode 表示主机隔离或阻塞状态。另含快速测试清单、有效版本和版本来源。实际启动仍核对存档占用、配置、目录安全和模组清单。", {worldId:text(), mode:worldLaunchMode}, ["worldId"], true),
  tool("probe_dimension_runtime", "读取游戏当前或指定维度的实际运行边界。GetChunkMinPos/GetChunkMaxPos 绑定玩家所在维度，并返回候选 Y 的方块读取；指定 dimension 时会尝试传送并在结束时恢复原维度和位置。", {
    ...target, instanceId: text(), requestId: text(), confirmed: { const: true }, dimension: dimensionId,
    candidateY: { type: "array", maxItems: 32, items: { type: "integer", minimum: -4096, maximum: 4096 } },
  }, ["sessionId", "generation", "instanceId", "requestId", "confirmed"], true),
  tool("probe_build_height", "仅接受 clone_world(testCopy:true) 新建的测试副本 worldId 和对应 isolated 主机。先保存全部原状态，再逐点试写、回读并核验恢复。含方块实体或流体时拒绝。仅 ok:true 表示全部通过，失败请核查 restored，结果不明不得自动重放。", {
    ...target, worldId: text(), instanceId: text(), requestId: text(), confirmed: { const: true }, dimension: dimensionId,
    candidateY: { type: "array", uniqueItems: true, minItems: 1, maxItems: 16, items: { type: "integer", minimum: -4096, maximum: 4096 } },
  }, ["sessionId", "generation", "worldId", "instanceId", "requestId", "confirmed", "dimension", "candidateY"], false),
  tool("terrain_prepare", "建立地形导入任务并准备 Java、基岩或旧版 Alpha .schematic 来源副本。Java 和 schematic 需要 Chunker CLI JAR；schematic 的来源坐标从 0,0,0 开始，维度为 0。可用 externalDataRoot 指定独立任务目录。", {
    instanceId: text(), requestId: text(), confirmed: { const: true }, kind: { enum: ["java", "bedrock", "schematic"] }, name: text(60), source: text(4096), targetWorldId: text(), chunkerJar: text(4096), externalDataRoot: text(4096),
  }, ["instanceId", "requestId", "confirmed", "kind", "name", "source", "targetWorldId"]),
  tool("terrain_start_source", "启动当前任务的来源副本。轮询 terrain_status 至 source-running，按 sourceSessionId 确认玩家和 generation。", terrainTask, ["instanceId","requestId","taskId","confirmed"]),
  tool("terrain_capture_source", "在来源会话的实际 sourceDimension 读取指定区域，持久化快照和写入前数据，供后续预览和导入使用。", terrainRegion, ["instanceId", "requestId", "taskId", "confirmed", "sessionId", "generation", "sourceDimension", "x1", "y1", "z1", "x2", "y2", "z2"]),
  tool("terrain_source_done", "采集完成后停止本任务来源会话，等待 source-saved。", terrainSession, ["instanceId", "requestId", "taskId", "confirmed", "sessionId", "generation"]),
  tool("terrain_start_target", "来源停止后备份并启动目标存档。轮询 terrain_status 至 target-running，再核对 targetSessionId 和 generation。", terrainTask, ["instanceId","requestId","taskId","confirmed"]),
  tool("terrain_preview", "在目标会话的实际 targetDimension 生成导入预览，支持目标坐标或 offset、覆盖/保留和是否导入空气；未确认前不写入目标。", terrainPlacement, ["instanceId", "requestId", "taskId", "confirmed", "sessionId", "generation", "targetDimension", "policy", "includeAir"]),
  tool("terrain_apply", "应用当前地形预览。写入前检查目标会话、维度和预览身份，结果不确定时保留批次记录且不自动重放。", {...terrainSession, previewId: text()}, ["instanceId", "requestId", "taskId", "confirmed", "sessionId", "generation", "previewId"]),
  tool("terrain_verify_target", "保存退出并用 terrain_start_target 重新启动后，逐项比对本次写入或撤销的状态。等待 busy:false 后查看 verification，不重放写入。", terrainSession, ["instanceId","requestId","taskId","confirmed","sessionId","generation"]),
  tool("terrain_rollback", "撤销当前地形批次，按写入前快照逆序恢复；需要目标仍在导入时维度并明确确认。", terrainSession, ["instanceId", "requestId", "taskId", "confirmed", "sessionId", "generation"]),
  tool("terrain_status", "读取架构导入任务状态、阶段、进度、预览计数、备份位置和 externalDataRoot；不会启动游戏或修改存档。", { instanceId: text(), taskId: text(), externalDataRoot: text(4096) }, ["instanceId", "taskId"], true),
  tool("list_content", "只读扫描已登记模组或指定存档的包内容，返回摘要、来源、包和问题，不含贴图预览。", { worldId: text(), packId: text(256) }, [], true),
  tool("read_content", "分页读取内容扫描。view=entries 是物品、方块、实体、模型、动画和粒子；view=files 是内容文件。每次都重新扫描。", {
    worldId: text(), packId: text(256), view: { enum: ["entries", "files"] }, type: text(32),
    query: { type: "string", maxLength: 256 }, offset: { type: "integer", minimum: 0 }, limit: { type: "integer", minimum: 1, maximum: 100 },
  }, [], true),
  tool("import_bbmodel", "将内嵌的 Blockbench 工程 JSON 导入独立草稿，保留原始工程。受 MCP 请求大小限制，大工程请用界面导入。", {...operation,project:{type:"object"}}, ["instanceId","requestId","confirmed","project"]),
  tool("export_bbmodel", "导出已保存的指定几何、动画、控制器和可选默认贴图，返回工程 JSON。只读取已登记来源。", {path:text(4096),identifier:text(128),worldId:text(),texturePath:text(4096),revision:text(64)}, ["path","identifier","revision"], true),
  tool("list_models", "列出工具箱模型草稿和已登记模组中的几何文件。只在存档里的模型用 read_content 查找，再带 worldId 读取。", {}, [], true),
  tool("read_geometry", "读取 list_models 或内容扫描返回的几何文件，包含骨骼、立方体、定位器、网格、分面贴图和显示槽位。不能读取未登记路径。", { path: text(4096), worldId: text() }, ["path"], true),
  tool("save_geometry", "使用 read_geometry 返回的文件 revision 和标识符写回骨骼、贴图尺寸和 dgn_display，并留下 .bak。面级 dgn_texture 只允许 list_textures 返回的模型内 PNG 相对路径，尺寸须一致。不新建几何文件。", {
    ...operation, path: text(4096), worldId: text(), identifier: text(128), revision: text(64),
    bones: { type: "array", maxItems: 400, items: { type: "object" } },
    textureWidth: { type: "integer" }, textureHeight: { type: "integer" }, display: { type: "object" },
  }, ["instanceId", "requestId", "confirmed", "path", "identifier", "bones", "revision"]),
  tool("create_model", "在工具箱模型草稿目录新建几何文件，不写入已登记模组。同一次重试必须复用 requestId。", { ...operation, identifier: text(80) }, ["instanceId", "requestId", "confirmed"]),
  tool("delete_model", "删除 list_models 返回的整个几何文件，确认 geometryCount 和 revision。保留独立备份、草稿及贴图。", { ...operation, path:text(4096), revision:text(64) }, ["instanceId","requestId","confirmed","path","revision"]),
  tool("list_textures", "列出模型附近已登记的 PNG 贴图，最多 40 张。relative 字段只在模型目录内提供，可用于面级 dgn_texture 分配。", { path: text(4096), worldId: text() }, ["path"], true),
  tool("read_texture", "读取 PNG。图片在 image 内容里，文本含 path、revision 和图层。保存时把图片重新组成 data:image/png;base64 数据。", { path: text(4096), worldId: text() }, ["path"], true),
  tool("save_texture", "按 read_texture 的 revision 写回 PNG 和图层。revision 不符时不覆盖文件。", {
    ...operation, path: text(4096), worldId: text(), revision: { type: "string", pattern: "^[a-f0-9]{64}$" },
    dataUrl: { type: "string", maxLength: 6291456 }, layers: { type: "object" },
  }, ["instanceId", "requestId", "confirmed", "path", "revision", "dataUrl"]),
  tool("create_texture", "在模型旁边的 textures 目录新建空白或 UV 模板 PNG，拒绝覆盖同名文件。", {
    ...operation, modelPath: text(4096), worldId: text(), name: text(64),
    width: { type: "integer" }, height: { type: "integer" },
    templateBones: { type: "array", maxItems: 400, items: { type: "object" } },
  }, ["instanceId", "requestId", "confirmed", "modelPath", "width", "height"]),
  tool("list_animations", "列出模型同目录的动画文件。", { path: text(4096), worldId: text() }, ["path"], true),
  tool("list_controllers", "列出模型同目录可解析的动画控制器及其标识符。", { path: text(4096), worldId: text() }, ["path"], true),
  tool("read_controller", "读取动画控制器完整 JSON 和 revision；保存前必须使用这次读取的 revision。", { path: text(4096), worldId: text() }, ["path"], true),
  tool("save_controller", "按 revision 原子保存动画控制器，保留 .bak；文件已被外部修改时拒绝覆盖。", {
    ...operation, path: text(4096), worldId: text(), revision: { type: "string", pattern: "^[a-f0-9]{64}$" }, document: { type: "object" },
  }, ["instanceId", "requestId", "confirmed", "path", "revision", "document"]),
  tool("create_controller", "在模型同目录创建或追加一个动画控制器文件；同一次重试复用 requestId。", {
    ...operation, modelPath: text(4096), worldId: text(), name: text(80),
  }, ["instanceId", "requestId", "confirmed", "modelPath"]),
  tool("read_animation", "读取一个动画及其骨骼、声音、粒子和指令效果轨道。省略 id 时返回文件中的第一个。", { path: text(4096), worldId: text(), id: text(128) }, ["path"], true),
  tool("save_animation", "使用 read_animation 返回的文件 revision 和动画 ID 写回动画对象，保留文件中的其他动画，并留下 .bak。", {
    ...operation, path: text(4096), worldId: text(), id: text(128), revision: text(64), animation: { type: "object" },
  }, ["instanceId", "requestId", "confirmed", "path", "id", "animation", "revision"]),
  tool("create_animation", "在模型同目录新建动画文件。同名文件已存在时拒绝。", { ...operation, modelPath: text(4096), worldId: text(), name: text(64) }, ["instanceId", "requestId", "confirmed", "modelPath"]),
  tool("delete_animation", "按 read_animation 的 revision 删除一个动画，保留独立备份。最后一个动画会移除整个动画文件。", { ...operation, path:text(4096), worldId:text(), id:text(128), revision:text(64) }, ["instanceId","requestId","confirmed","path","id","revision"]),
  tool("rename_animation", "重命名动画 ID，并同步同一目录里的客户端实体和动画控制器引用。", {
    ...operation, path: text(4096), worldId: text(), id: text(128), name: text(64),
  }, ["instanceId", "requestId", "confirmed", "path", "id", "name"]),
  tool("duplicate_animation", "在同一动画文件里复制一个动画，并生成不冲突的 ID。", { ...operation, path: text(4096), worldId: text(), id: text(128) }, ["instanceId", "requestId", "confirmed", "path", "id"]),
  tool("save_manifest", "写回已登记包清单的名称和三段版本，保留其他字段并留下 .bak。", {
    ...operation, worldId: text(), directory: text(4096), manifestFile: text(64), name: text(80),
    version: { type: "array", minItems: 3, maxItems: 3, items: { type: "integer", minimum: 0 } },
  }, ["instanceId", "requestId", "confirmed", "directory", "manifestFile", "name", "version"]),
  tool("list_skins", "列出工具箱里的 NPC 皮肤草稿，不含图片。", {}, [], true),
  tool("list_skin_targets", "列出 NPC 目标模型、全部贴图槽、几何与默认贴图可用性，以及可预览的动作名称、时长与循环信息。", {}, [], true),
  tool("read_skin", "读取一张 NPC 皮肤 PNG。过大的图片会拒绝，请在界面查看。", { id: text(160) }, ["id"], true),
  tool("create_skin", "按名称、作者和目标模型新建一张空白 NPC 皮肤。不导入外部图片或 ZIP。", {
    ...operation, name: text(120), author: text(120), targetIdentifier: text(160), textureSlot: text(80),
  }, ["instanceId", "requestId", "confirmed", "name", "author"]),
  tool("update_skin", "修改皮肤名称、作者、目标模型、贴图槽，或用 data:image/png;base64 替换图片。", {
    ...operation, id: text(160), name: text(120), author: text(120), targetIdentifier: text(160), textureSlot: text(80),
    image: { type: "string", maxLength: 29360128 },
  }, ["instanceId", "requestId", "confirmed", "id"]),
  tool("remove_skin", "删除一张 NPC 皮肤草稿及其图片。", { ...operation, id: text(160) }, ["instanceId", "requestId", "confirmed", "id"]),
];
const ajv = new Ajv({ allErrors: true, strict: false });
const validators = new Map(
  tools.map((t) => [t.name, ajv.compile(t.inputSchema)]),
);
function validate(name, args) {
  const check = validators.get(name);
  if (!check || !check(args))
    throw Error(
      "MCP 工具参数无效：" +
        name +
        " " +
        (check ? ajv.errorsText(check.errors) : "未知工具"),
    );
}
const result = (value) => ({
  content: [{ type: "text", text: JSON.stringify(value) }],
});
module.exports = { tools, validate, result, localMultiplayer, worldLaunchModes };
