import React, { useEffect, useRef, useState } from "react";
import {
  Button,
  Intro,
  Field,
  Select,
  Modal,
  Empty,
  ErrorBox,
  Icon,
  FileDropZone,
} from "../../app/ui.jsx";
import "./worlds.css";
import { WorldDashboard } from "./world-actions.jsx";
import { QuickTestDialog } from "./quick-test.jsx";
import { LocalJoinDialog } from "./local-join.jsx";
import { WorldWorkspace } from "./world-workspace.jsx";
import { useWorldOrder } from "./world-order.jsx";
import { useWorkspaceState } from "../../app/workspaces.jsx";
import { createActivityInvalidator } from "../../../shared/resource-refresh.cjs";
import {
  AUTO_IMPORT_PROFILE,
  AUTO_IMPORT_LABEL,
} from "../../../shared/world-import-model.cjs";

const studioKey = (value) => String(value || "").toLowerCase();
function studioWorld(world, studio) {
  const keys = new Set([world?.path, world?.linkedPath].filter(Boolean).map(studioKey));
  return (studio?.worlds || []).find((item) => keys.has(studioKey(item.directory))) || null;
}
const call = (method, args = {}) => window.toolkit.call(method, args);
const defaults = {
  game_mode: 1,
  world_type: 1,
  world_seed: null,
  enable_cheats: true,
  keep_inventory: true,
  do_weather_cycle: true,
  do_daylight_cycle: true,
};
const experiments = [
  ["data_driven_biomes", "自定义生物群系"],
  ["upcoming_creator_features", "创作者功能"],
  ["experimental_creator_cameras", "实验性摄像机"],
  ["gametest", "GameTest"],
  ["deferred_technical_preview", "延迟渲染技术预览"],
];
function StudioWorlds({ worlds, disabled, onImport }) {
  const [open, setOpen] = useState(false);
  return (
    <details className="studio-worlds" onToggle={event => setOpen(event.currentTarget.open)}>
      <summary>
        <Icon name="import" />
        可从 MCStudio 导入
        <span>{worlds.length}</span>
        <Icon name="down" />
      </summary>
      {open && <>
        <p className="muted">导入后直接使用原目录，游戏进度会写回原存档。导入不会复制世界或更改 MCStudio 工程。</p>
        {worlds.map(item => (
          <article key={item.id} aria-label={"MCStudio 存档 " + item.name}>
            <div>
              <h3>{item.name}</h3>
              <span>{item.projectName}</span>
              <small title={item.directory}>{item.directory}</small>
            </div>
            <Button disabled={disabled} onClick={() => onImport(item)}>从外部导入</Button>
          </article>
        ))}
      </>}
    </details>
  );
}
export function WorldHome({
  view,
  onViewChange,
  projectId,
  profiles,
  runtimeState,
  busy,
  launchSettingsKey,
  onConfigure,
  onAddProfile,
  onProfiles,
  importDraft,
  onImportDraft,
  onStart,
  onQuickStart,
  onStartBlank,
  onStartJoined,
  onLogs,
  onStop,
  onBrowseContent,
  onRuntime,
  onActivity,
  onNotice,
  openRequest,
  onOpenRequestHandled,
  onEditProfile,
}) {
  const [focusId, setFocusId] = useWorkspaceState("world-focus", "");
  const [workspaceRequest, setWorkspaceRequest] = useState(null);
  const openWorkspace = (world, tab = "overview", fromLaunch = false) => {
    setFocusId(world.id);
    setWorkspaceRequest({ tab, id: crypto.randomUUID(), worldId: world.id, fromLaunch });
  };
  const [external, setExternal] = useWorkspaceState("world-external-open", false);
  const [quickWorld, setQuickWorld] = useState(null);
  const [joinTarget, setJoinTarget] = useState(null);
  const [{ worlds, revision, scanId }, setLibrary] = useState({ worlds: [] });
  const [removalId, setRemovalId] = useState("");
  const [sorting, setSorting] = useState(false),
    [studio, setStudio] = useState(null),
    [loaded, setLoaded] = useState(false),
    [error, setError] = useState(""),
    [working, setWorking] = useState(false),
    [dialog, setDialog] = useState(null),
    [trash, setTrash] = useWorkspaceState("world-trash", false),
    [query, setQuery] = useWorkspaceState("world-query", "");
  const [name, setName] = useState(""),
    [profileId, setProfileId] = useState(""),
    [options, setOptions] = useState(defaults),
    [source, setSource] = useState(""),
    [importMode, setImportMode] = useState("linked"),
    [sourceDirectory, setSourceDirectory] = useState(true),
    [playerName, setPlayerName] = useState("");
  useEffect(() => {
    if (!openRequest || !loaded) return;
    const target = worlds.find(world => world.id === openRequest.worldId && !world.deleted);
    setExternal(false);
    if (target) openWorkspace(target, openRequest.tab || "overview");
    else { setFocusId(""); setError("关联存档已移除或不可用，请从存档库重新选择。"); }
    onOpenRequestHandled?.();
  }, [openRequest?.id, loaded]);
  useEffect(() => {
    if (importDraft) {
      setFocusId("");
      setDialog({ kind: "import", targets: [] });
      setName(importDraft.name);
      setSource(importDraft.source);
      setImportMode(importDraft.importMode || "linked");
      setSourceDirectory(importDraft.sourceDirectory ?? true);
      setProfileId(importDraft.profileId);
      onImportDraft(null);
    }
  }, []);
  function randomName() {
    const bytes = crypto.getRandomValues(new Uint8Array(8));
    return (
      "Player" +
      Array.from(bytes, (n) => String.fromCharCode(97 + (n % 26))).join("")
    );
  }
  const ticket = useRef(0);
  const refresh = async () => {
    const t = ++ticket.current;
    try {
      const v = await call("worlds.list", { includePackChecks: true });
      const found = await call("mcstudio.scan").catch(() => null);
      if (t === ticket.current) { setLibrary({ ...v, scanId: t }); setStudio(found); setLoaded(true); }
    } catch (e) {
      setError(e.message); setLoaded(true);
    }
  };
  useEffect(() => {
    refresh();
    const offAutomation = window.toolkit.onAutomationData(() => refresh());
    const invalidatesResources = createActivityInvalidator();
    const offActivity = window.toolkit.onActivity(value => { if (invalidatesResources(value)) refresh(); });
    return () => {
      offAutomation();
      offActivity();
      ticket.current++;
    };
  }, [
    runtimeState.revision > 0
      // 等启动方式及清单落盘后刷新，避免启动器先发布 running 时读取旧索引版本。
      ? runtimeState.sessions?.filter(s => !s.running || s.role === "menu" || s.launchMode)
          .map(s => s.id + ":" + s.running).join("|")
      : "",
  ]);
  useEffect(() => {
    if (!removalId) return;
    let active = true;
    function check(value) {
      const task = value.tasks?.find(item => item.id === removalId);
      if (!active || !task || task.status === "running") return;
      active = false;
      setRemovalId("");
      if (task.status !== "success") setError(task.error || task.message);
      refresh();
    }
    const off = window.toolkit.onActivity(check);
    // 小任务可能在订阅前完成，查询回执即可，不重复提交删除。
    call("activity.snapshot").then(check).catch(e => {
      if (active) { setRemovalId(""); setError(e.message); }
    });
    return () => { active = false; off(); };
  }, [removalId]);
  function open(kind, w) {
    setDialog({
      kind,
      w,
      returnFocusId: focusId,
      revision,
      targets:
        kind === "purge"
          ? [w]
          : kind === "empty"
            ? worlds.filter((item) => item.deleted)
            : [],
    });
    setName(kind === "clone" ? w.name.slice(0, 76) + "（副本）" : w?.name || (kind === "import" ? "导入的存档" : "新的存档"));
    setProfileId(
      kind === "import"
        ? AUTO_IMPORT_PROFILE
        : w?.profileId || profiles[0]?.id || "",
    );
    setOptions({ ...defaults, ...w?.options });
    setSource("");
    setImportMode("linked");
    setSourceDirectory(true);
    if (kind === "menu") setPlayerName(randomName());
    setError("");
  }
  const update = (key, value) =>
    setOptions((old) => ({ ...old, [key]: value }));
  function importFiles(files, show = true) {
    if (files.length !== 1) throw Error("请一次拖入一个存档文件夹或 ZIP");
    const file = files[0];
    if (!file.directory && !/\.(zip|mcworld)$/i.test(file.path))
      throw Error("只支持存档文件夹或 ZIP");
    if (busy || working) throw Error("正在处理存档，请稍后再导入");
    if (show) open("import");
    setSource(file.path);
    setSourceDirectory(file.directory);
    if (!file.directory) setImportMode("copy");
    else if (show || !sourceDirectory) setImportMode("linked");
    const previousName = source
      .split(/[\\/]/)
      .filter(Boolean)
      .at(-1)
      ?.replace(/\.(zip|mcworld)$/i, "");
    if (show || !name.trim() || name === "导入的存档" || name === previousName)
      setName(
        file.path
          .split(/[\\/]/)
          .filter(Boolean)
          .at(-1)
          .replace(file.directory ? /$^/ : /\.(zip|mcworld)$/i, "")
          .slice(0, 80),
      );
    setError("");
  }
  async function submit() {
    setWorking(true);
    setError("");
    const action = dialog;
    if (action.kind !== "edit") setDialog(null);
    try {
      const kind = action.kind,
        w = action.w;
      const background = ["import", "delete", "restore", "purge", "empty"].includes(kind);
      if (kind === "menu") {
        onStartBlank(playerName);
        return;
      }
      if (kind === "create")
        await call("worlds.create", {
          projectId: profileId,
          name,
          seed: options.world_seed,
          worldType: options.world_type,
          gameMode: options.game_mode,
          options,
        });
      if (kind === "edit")
        await call("worlds.update", {
          worldId: w.id,
          profileId,
          name,
          options,
        });
      if (kind === "edit") setFocusId(action.returnFocusId || "");
      if (kind === "import") {
        await call("worlds.import", {
          profileId,
          name,
          source,
          mode: importMode,
          ...(background ? { background: true } : {}),
        });
      }
      if (kind === "clone") await call("worlds.clone", { worldId: w.id, name, confirmed: true });
      if (kind === "delete" || kind === "purge" || kind === "empty") {
        const method = kind === "delete" ? "worlds.recycle" : "worlds.purge";
        const target = kind === "delete" && w
          ? { worldId: w.id }
          : { worldIds: action.targets.map(item => item.id), revision: action.revision };
        const result = await call(method, { ...target, confirmed: true, background });
        setRemovalId(result.operationId);
        return;
      }
      if (kind === "restore") await call("worlds.restore", { worldId: w.id, background });
      await refresh();
    } catch (e) {
      setError(e.message);
      if (["import", "edit", "delete", "restore"].includes(action.kind)) await refresh();
      if (action.kind === "purge" || action.kind === "empty") {
        await refresh();
      }
    } finally {
      await call("profiles.list").then(onProfiles).catch(e => setError(e.message));
      if (action.kind === "edit") setDialog(null);
      setWorking(false);
    }
  }
  async function importStudio(item) {
    setWorking(true);
    setError("");
    try {
      await call("mcstudio.import-world", { directory: item.directory });
    } catch (e) {
      setError(e.message);
    } finally {
      await refresh();
      await call("profiles.list").then(onProfiles).catch(e => setError(e.message));
      setWorking(false);
    }
  }
  const items = worlds.filter(
    (w) =>
      !!w.deleted === trash &&
      w.name.toLowerCase().includes(query.toLowerCase()),
  );
  function blockedReason(w) {
    if (runtimeState.sessions?.some(s => s.running && s.worldId === w.id)) return "请先保存并退出该存档";
    if (pending(w.id)) return "该存档正在准备启动";
    return w.error && !w.packCheckFailed ? w.error : "";
  }
  const removing = !!removalId;
  const order = useWorldOrder({
    items, revision, trash, disabled: busy || working || sorting || removing,
    onDelete: selected => {
      setError("");
      const targets = selected.filter(w => !blockedReason(w));
      const skipped = selected.filter(w => blockedReason(w));
      setDialog({ kind: trash ? "purge" : "delete", targets, skipped, revision });
    },
    onSort: async worldIds => {
      if (sorting) return;
      setSorting(true);
      setError("");
      const before = ticket.current;
      try {
        const saved = await call("worlds.reorder", { worldIds, revision });
        if (before !== ticket.current) {
          await refresh();
        } else {
          // 使用主进程核对过的完整顺序，复用已扫描的存档和启动预览。
          ++ticket.current;
          const records = new Map(worlds.map(w => [w.id, w]));
          setLibrary({
            revision: saved.revision, scanId,
            worlds: saved.worldIds.map(id => records.get(id)),
          });
        }
        onNotice("存档顺序已保存");
      } catch (e) {
        onNotice("未能确认存档顺序，请核对列表");
        setError(e.message);
        await refresh();
      } finally {
        setSorting(false);
      }
    },
  });
  const registeredWorlds = new Set(worlds.flatMap((w) => [w.path, w.linkedPath]).filter(Boolean).map(studioKey));
  const externalWorlds = trash ? [] : (studio?.worlds || []).filter((item) => !registeredWorlds.has(studioKey(item.directory)) && item.name.toLowerCase().includes(query.toLowerCase()));
  const focused = worlds.find((w) => w.id === focusId && !w.deleted);
  const focusedSession = runtimeState.sessions?.find(s => s.running && s.worldId === focused?.id);
  const [launchPreviews, setLaunchPreviews] = useState({});
  const { hostVerification } = runtimeState;
  const canPreview = w => !w.deleted && !w.copying && !w.error && w.profileId;
  const currentHosts = (runtimeState.sessions || []).filter(s => s.running && s.worldId).map(s => s.id).join(",");
  useEffect(() => {
    let current = true;
    setLaunchPreviews({});
    // 纯排序沿用本轮扫描的启动预览，避免每次拖动都重新读取所有启动配置。
    const ids = (focused ? [focused] : items).filter(canPreview).map(w => w.id);
    async function inspect() {
      for (let i = 0; current && i < ids.length; i += 30) {
        const batch = await call("launch.preview-worlds", { worldIds: ids.slice(i, i + 30) });
        if (current) setLaunchPreviews(previous => ({ ...previous, ...Object.fromEntries(batch.map(value => [value.worldId, value])) }));
      }
    }
    inspect().catch(e => { if (current) setError(e.message); });
    return () => { current = false; };
  }, [scanId, focused?.id, trash, query, currentHosts, launchSettingsKey, profiles, hostVerification?.digest]);
  const pending = id => runtimeState.pendingStarts?.find(s => s.worldId === id);
  const launchState = (world, active) => {
    const queued = pending(world.id);
    if (queued?.phase === "queued") return "排队启动";
    if (queued) return hostVerification?.message || "正在准备启动";
    if (active) return active.storageMode === "isolated" ? "独立主机运行中"
      : ["共享兼容主机运行中", active.isolationReason].filter(Boolean).join(" · ");
    const plan = launchPreviews[world.id];
    if (!plan) return "";
    if (plan.mode === "blocked") return plan.reason;
    const version = plan.engineVersion || "未登记构建";
    const source = plan.gameSource === "global" ? "默认游戏程序" : "启动配置";
    const verification = plan.hostVerification;
    let mode = plan.reason || "将以共享兼容模式启动";
    if (plan.mode === "isolated")
      mode = verification?.status === "passed" ? "将以独立主机启动（本机已验证）" : "将以独立主机启动";
    else if (verification?.status === "pending") mode = "首次启动时自动验证独立主机";
    else if (verification?.status === "running") mode = verification.message;
    else if (verification?.status === "failed") mode = `共享兼容模式 · ${verification.message}`;
    return `${mode} · ${source} · ${version}`;
  };
  const needsVerification = Object.values(launchPreviews).some(plan => plan.hostVerification?.status === "pending");
  const verificationHint = hostVerification
    ? `正在验证独立主机 · ${hostVerification.version} · ${hostVerification.message}`
    : needsVerification
      ? "待验证版本首次启动时会自动打开两个临时存档实测独立主机，完成后关闭。通过后按游戏程序指纹在本机缓存结果，失败时保留共享兼容模式。"
      : focused && (focusedSession?.isolationReason || launchPreviews[focused.id]?.hostVerification?.status === "failed")
        ? launchState(focused, focusedSession) : "";
  const joinDialog = joinTarget && (
    <LocalJoinDialog
      initialHostId={joinTarget.hostSessionId}
      onClose={() => setJoinTarget(null)}
      onStart={async args => {
        await onStartJoined(args);
        setJoinTarget(null);
      }}
    />
  );
  const quickDialog = quickWorld && (
    <QuickTestDialog
      world={quickWorld}
      onClose={() => setQuickWorld(null)}
      onStart={async (args) => {
        await onQuickStart(args);
        openWorkspace(quickWorld, "overview", true);
        setQuickWorld(null);
        await refresh();
      }}
    />
  );
  if (external) return <WorldWorkspace worlds={worlds} initialTab="map" onBack={() => setExternal(false)} onActivity={onActivity} />;
  if (focusId && !loaded) return <Empty title="正在读取存档工作区">正在恢复上次浏览位置。</Empty>;
  const workspace = focused && (
      <>
        <WorldWorkspace key={focused.id} world={focused} worlds={worlds} request={workspaceRequest?.worldId === focused.id ? workspaceRequest : null} running={!!focusedSession || !!pending(focused.id) || !!runtimeState.sessions?.some(s => s.running && s.storageMode !== "isolated")} onChanged={refresh} onActivity={onActivity} onBrowseContent={onBrowseContent}
          deferPreload={!!focusedSession || !!pending(focused.id) || (workspaceRequest?.worldId === focused.id && workspaceRequest.fromLaunch)}
          primaryAction={<Button primary title={launchState(focused, focusedSession)} disabled={busy || !!pending(focused.id) || !focusedSession && (!profiles.some(p => p.id === focused.profileId) || !!focused.error || focused.copying)} onClick={() => focusedSession ? onRuntime(focusedSession.id) : onStart(focused.profileId, focused.id)}>{focusedSession ? "查看会话控制台" : "启动此存档"}</Button>}
          actions={<WorldDashboard mode="settings" world={focused} profiles={profiles} runtimeState={runtimeState} busy={busy} onBack={() => openWorkspace(focused)} onStart={onStart} onStop={onStop} onSettings={() => open("edit", focused)} onLogs={onLogs} onPacks={() => openWorkspace(focused, "packs")} onMapPreview={() => openWorkspace(focused, "map")} onQuickTest={() => setQuickWorld(focused)} onJoinClient={hostSessionId => setJoinTarget({ hostSessionId })} />}
          onBack={() => { setWorkspaceRequest(null); setFocusId(""); }} onImport={() => { setFocusId(""); open("import"); }} onSettings={() => open("edit", focused)} overview={
        <WorldDashboard
          mode="overview"
          key={focused.id}
          world={focused}
          profiles={profiles}
          runtimeState={runtimeState}
          busy={busy}
          onBack={() => setFocusId("")}
          onStart={onStart}
          onQuickTest={() => setQuickWorld(focused)}
          onPacks={() => openWorkspace(focused, "packs")}
          onMapPreview={() => openWorkspace(focused, "map")}
          onJoinClient={hostSessionId => setJoinTarget({ hostSessionId })}
          onLogs={onLogs}
          onStop={onStop}
          onEditProfile={() => onEditProfile?.(focused)}
          onSwitchWorld={setFocusId}
          onSettings={() => openWorkspace(focused, "settings")}
        />
        } />
        <ErrorBox>{!dialog && error}</ErrorBox>
        {working && <p className="muted" role="status">正在处理存档操作…</p>}
      </>
    );
  return (
    <>
    {verificationHint && <div className="world-hint break-all" role="status">{verificationHint}</div>}
    {workspace}
    {!focused && <FileDropZone
      className="world-library world-home"
      onKeyDown={order.onKeyDown}
      onFiles={importFiles}
      report={(e) => setError(e.message)}
      disabled={busy || working}
      blockWhenModal
      hint="松开以导入存档文件夹或 ZIP"
    >
      <Intro
        title="存档"
        subtitle="管理已登记世界，或只读查看外部存档。导入时可选择原目录或独立副本；复制和原目录模式的数据影响不同。"
      >
        <Button primary disabled={busy || working} onClick={() => open("import")}>
          导入旧存档
        </Button>
        <Button
          disabled={busy || !profiles.length}
          onClick={() => open("create")}
        >
          新建存档
        </Button>
         <Button disabled={busy} onClick={() => setExternal(true)}>打开外部存档</Button>
        <Button
          icon="folder" compact
          onClick={() =>
            call("worlds.folder").catch((e) => setError(e.message))
          }
        >
          打开存档库
        </Button>
      </Intro>
      {!profiles.length && (
        <Empty
          title="可直接导入存档并自动匹配配置"
          action={
            <Button primary onClick={onConfigure}>
              新建启动配置
            </Button>
          }
        >
          导入时可自动创建使用存档自带模组的配置，也可以先添加自己的启动配置。
        </Empty>
      )}
      <div className="world-filters">
        <div role="tablist" aria-label="存档分类">
          <button
            role="tab"
            aria-selected={!trash}
            onClick={() => setTrash(false)}
          >
            存档
          </button>
          <button
            role="tab"
            aria-selected={trash}
            onClick={() => setTrash(true)}
          >
            回收站
          </button>
        </div>
        {order.toolbar}
        <div className="world-toolbar">
          <input
            aria-label="搜索存档"
            placeholder="搜索存档…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <Button onClick={refresh}>刷新</Button>
          <div role="group" aria-label="存档显示方式" className="world-view">
            <button aria-pressed={view === "cards"} onClick={() => onViewChange("cards")}>
              <Icon name="grid" size={16} />卡片
            </button>
            <button aria-pressed={view === "list"} onClick={() => onViewChange("list")}>
              <Icon name="list" size={16} />列表
            </button>
          </div>
          {trash && (
            <Button
              danger
              disabled={busy || working || removing || !worlds.some((w) => w.deleted)}
              onClick={() => open("empty")}
            >
              清空回收站
            </Button>
          )}
        </div>
      </div>
      <ErrorBox>{!dialog && error}</ErrorBox>
      {working && <p className="muted" role="status">正在处理存档操作…</p>}
      {removing && <p className="muted" role="status">正在处理删除任务，可在“任务与记录”查看进度。</p>}
      <div className={view === "list" ? "world-list" : "world-grid"}>
        {items.map((w) => {
          const config = profiles.find((p) => p.id === w.profileId),
            activeSession = runtimeState.sessions?.find(
              (s) => s.running && s.worldId === w.id,
            );
          const active = !!activeSession;
          const blocked = blockedReason(w);
          const launchLabel = launchState(w, activeSession);
          const showReason = activeSession?.isolationReason || launchPreviews[w.id]?.hostVerification?.status === "failed";
          const origin = studioWorld(w, studio);
          const compact = view === "list";
          const mode = ["生存", "创造", "冒险"][w.options?.game_mode ?? w.gameMode];
          const type = ["有限世界", "无限世界", "超平坦"][w.options?.world_type ?? w.worldType];
          const modified = w.modifiedAt ? "更新 " + new Date(w.modifiedAt).toLocaleString() : "尚未生成世界数据";
          const packCounts = w.embeddedPacks && w.embeddedPacks.behavior.length + " 个行为包 · " + w.embeddedPacks.resource.length + " 个资源包";
          const status = (
            <div className="world-cover">
              {!compact && <>{order.controls(w)}<Icon name="cube" size={38} /></>}
              <span>
                {active
                  ? "运行中"
                  : w.deleted
                    ? w.purging
                      ? "删除未完成"
                      : "回收站"
                    : w.copying
                      ? "复制未完成"
                      : w.error
                        ? "需检查"
                        : w.ready
                          ? "已生成"
                          : "首次启动时创建"}
              </span>
            </div>
          );
          return (
            <article
              {...order.rowProps(w.id)}
              data-state={active ? "running" : w.error || w.packIssues?.length || w.copying ? "warning" : w.deleted ? "archived" : "ready"}
              key={w.id}
              aria-label={"存档 " + w.name}
            >
              {compact ? order.controls(w) : status}
              <div className="world-card-content">
                <div className="world-identity">
                  <div className="world-title">
                    <h3><button className="world-name-button" title={w.name} disabled={w.copying || w.deleted} onClick={event => {
                      if (event.ctrlKey || event.metaKey || event.shiftKey) order.toggle(w.id, event.shiftKey);
                      else { setWorkspaceRequest(null); setFocusId(w.id); }
                    }}>{w.name}</button></h3>
                    {compact && status}
                  </div>
                  <div className="world-origin">
                    {w.linkedPath && <p className="muted break-all" title={w.linkedPath}>
                      {compact ? "原目录" : "直接使用原目录：" + w.linkedPath}
                    </p>}
                    {origin && <p title={origin.projectName}>来自 MCStudio · {origin.projectName}</p>}
                    {w.testCopy && <p title="可用于高度探针">{compact ? "测试副本" : "测试副本 · 可用于高度探针"}</p>}
                    {compact && !origin && <small>{mode} · {type}</small>}
                    {compact && w.modifiedAt && <small className="world-date" title={modified}>
                      {new Date(w.modifiedAt).toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })}
                    </small>}
                  </div>
                </div>
                <div className="world-info">
                  <p title={config?.name || "请重新选择配置"}>启动配置：{config?.name || "请重新选择配置"}
                    {compact && packCounts && <span title={"自动加载 " + packCounts}> · {packCounts}</span>}
                  </p>
                  {(launchLabel || canPreview(w)) && (
                    <p className="muted world-plan" title={showReason ? undefined : launchLabel}>{launchLabel}</p>
                  )}
                  {!config && !w.deleted && (
                    <p className="muted">
                      原启动配置已不存在；可重新选择，或使用快速测试。
                    </p>
                  )}
                  {!compact && packCounts && <p>地图模组清单：{packCounts}（自动加载）</p>}
                  {!compact && <>
                    <p>{mode} · {type}</p>
                    <small>{modified}</small>
                  </>}
                </div>
                <ErrorBox>{w.error}</ErrorBox>
                {w.packIssues?.length > 0 && (
                  <div className="world-hint">
                    <strong>地图内置模组版本需要检查</strong>
                    <p>
                      {w.packIssues.length} 个包与导入时清单不一致。启动前请查看详情并重新导入一致副本，或仅在确认代码来源一致时同步清单版本。
                    </p>
                    <Button
                      onClick={() => openWorkspace(w, "packs")}
                      disabled={busy || working}
                    >
                      查看并处理
                    </Button>
                  </div>
                )}
                <div className="world-card-actions">
                  {w.deleted ? (
                    <>
                      <Button
                        disabled={
                          busy || active || working || !!w.purging || !!w.error
                        }
                        onClick={() => open("restore", w)}
                      >
                        恢复存档
                      </Button>
                      <Button
                        danger
                        disabled={busy || working || removing || !!blocked}
                        title={blocked || undefined}
                        onClick={() => open("purge", w)}
                      >
                        {w.linkedPath
                          ? "移除登记"
                          : w.purging
                            ? "重试永久删除"
                            : "永久删除"}
                      </Button>
                    </>
                  ) : (
                    <div className="world-card-primary-actions">
                      <Button
                        primary
                        title={
                          !config
                            ? "请先在存档设置中选择启动配置"
                            : w.packIssues?.length > 0
                              ? "请先处理地图内置模组版本问题"
                              : active
                              ? "该存档正在运行"
                              : undefined
                        }
                        disabled={
                          busy ||
                          working ||
                          active ||
                          !!pending(w.id) ||
                          !config ||
                          !!w.error ||
                          w.copying
                        }
                        onClick={() => {
                          openWorkspace(w, "overview", true);
                          onStart(w.profileId, w.id);
                        }}
                      >
                        启动此存档
                      </Button>
                      <Button disabled={busy || working || !!active || !!pending(w.id) || !!w.error || w.copying} onClick={() => setQuickWorld(w)}>快速测试</Button>
                    </div>
                  )}
                  <div className="world-card-tools">
                  {!w.deleted && <Button
                    icon="terminal" compact
                    disabled={busy || working || w.copying}
                    onClick={() => openWorkspace(w)}
                  >
                    打开存档控制台
                  </Button>}
                  <Button
                    icon="folder" compact
                    onClick={() =>
                      call("worlds.folder", { worldId: w.id }).catch((e) =>
                        setError(e.message),
                      )
                    }
                  >
                    打开目录
                  </Button>
                  {!w.deleted && <>
                      <Button
                        icon="copy" compact
                        disabled={busy || active || working || !!pending(w.id) || !!w.error || w.copying || !w.ready}
                        onClick={() => open("clone", w)}
                      >
                        复制存档
                      </Button>
                      <Button
                        icon="trash" compact
                        danger
                        disabled={busy || working || removing || !!blocked}
                        title={blocked || undefined}
                        onClick={() => open("delete", w)}
                      >
                        {w.linkedPath ? "移除存档" : "删除存档"}
                      </Button>
                  </>}
                  </div>
                </div>
              </div>
            </article>
          );
        })}
      </div>
      {!!externalWorlds.length && (
        <StudioWorlds worlds={externalWorlds} disabled={busy || working} onImport={importStudio} />
      )}
      {!items.length && !externalWorlds.length && (query ? (
        <Empty title="没有匹配的存档">试试其他名称，或清空搜索框。</Empty>
      ) : (
        <Empty title={trash ? "回收站为空" : "还没有存档"}>
          {trash
            ? "删除的存档可在这里恢复，也可永久删除以释放空间。"
            : "新建一个世界，或导入已有存档目录。"}
        </Empty>
      ))}
    </FileDropZone>}
      {dialog && (
        <Modal
          busy={working}
          onFiles={
            dialog.kind === "import"
              ? (files) => importFiles(files, false)
              : undefined
          }
          dropReport={(e) => setError(e.message)}
          dropHint="松开以选择存档文件夹或 ZIP"
          title={
            {
              menu: "启动空白客户端",
              create: "新建存档",
              edit: "存档设置",
              import: "导入旧存档",
              clone: "复制存档",
              delete: dialog.skipped ? "删除所选存档？" : dialog.w?.linkedPath ? "移除存档？" : "删除存档？",
              restore: "恢复存档？",
              purge: dialog.skipped ? "永久删除所选存档？" : dialog.w?.linkedPath ? "移除存档登记？" : "永久删除存档？",
              empty: "清空回收站？",
            }[dialog.kind]
          }
          onClose={() => { if (!working) { setFocusId(dialog.returnFocusId || ""); setDialog(null); } }}
          footer={
            <>
              <Button disabled={working} onClick={() => { setFocusId(dialog.returnFocusId || ""); setDialog(null); }}>
                取消
              </Button>
              <Button
                primary
                danger={["purge", "empty"].includes(dialog.kind)}
                disabled={
                  working ||
                  (dialog.skipped && (!dialog.targets.length || revision !== dialog.revision ||
                    dialog.targets.some(w => !!blockedReason(w)))) ||
                  (dialog.kind === "menu" && !playerName.trim()) ||
                  (dialog.kind === "clone" && !name.trim()) ||
                  (["create", "edit", "import"].includes(dialog.kind) &&
                    !(
                      dialog.kind === "import" &&
                      profileId === AUTO_IMPORT_PROFILE
                    ) &&
                    !profiles.some((p) => p.id === profileId)) ||
                  (dialog.kind === "import" && !source)
                }
                onClick={submit}
              >
                {working
                  ? "处理中…"
                  : {
                      menu: "启动客户端",
                      create: "创建存档",
                      edit: "保存存档设置",
                      import: "开始导入",
                      clone: "创建副本",
                      delete: "移入回收站",
                      restore: "确认恢复",
                      purge: dialog.w?.linkedPath
                        ? "确认移除登记"
                        : "确认永久删除",
                      empty: "确认清空回收站",
                    }[dialog.kind]}
              </Button>
            </>
          }
        >
          <fieldset className="workspace-fieldset" disabled={working}>
            {dialog.skipped && <>
              {dialog.skipped.length > 0 && <div className="world-hint">
                以下 {dialog.skipped.length} 项会跳过
                <ul className="purge-targets">
                  {dialog.skipped.map(w => <li key={w.id}>{w.name} · {blockedReason(w) || "状态已变化"}</li>)}
                </ul>
              </div>}
              {(revision !== dialog.revision || dialog.targets.some(w => !!blockedReason(w))) &&
                <ErrorBox>存档状态已变化，请取消后重新选择。</ErrorBox>}
              {dialog.kind === "delete" && !!dialog.targets.length && <p>
                将以下 {dialog.targets.length} 个存档移入回收站，可恢复。仅由这些存档使用、未经修改的自动匹配配置会一并回收。
              </p>}
            </>}
            {["purge", "empty"].includes(dialog.kind) && !!dialog.targets.length && (
              <>
                <p>
                  将永久删除以下 {dialog.targets.length}{" "}
                  个存档的卡片记录。复制导入及新建存档的数据会被永久删除；直接使用原目录的存档只移除登记，原目录及数据保留。此操作无法恢复卡片。
                </p>
                {dialog.kind === "empty" && (
                  <p className="muted">
                    包括被搜索条件隐藏的回收站存档。仅由这些存档使用、未经修改的自动匹配配置会一并移除登记；手动配置和模组文件保留。
                  </p>
                )}
              </>
            )}
            {!!dialog.targets.length && <ul className="purge-targets">
              {dialog.targets.map(w => <li key={w.id}>
                <span>{w.name}</span>
                {w.linkedPath && <small> · 仅移除登记，保留原目录和游戏进度</small>}
                {w.copying && <small> · 复制未完成</small>}
              </li>)}
            </ul>}
            {["create", "edit", "import"].includes(dialog.kind) && (
              <Field label="使用启动配置">
                <Select
                  value={profileId}
                  options={[
                    ...(dialog.kind === "import"
                      ? [
                          {
                            value: AUTO_IMPORT_PROFILE,
                            label: AUTO_IMPORT_LABEL,
                          },
                        ]
                      : []),
                    ...profiles.map((p) => ({
                      value: p.id,
                      label: p.name,
                    })),
                  ]}
                  onChange={setProfileId}
                />
                {dialog.kind === "import" && (
                  <>
                    <div className="world-toolbar">
                      <Button
                        icon="plus"
                        onClick={() => {
                          onAddProfile({
                            name,
                            source,
                            profileId,
                            importMode,
                            sourceDirectory,
                          });
                        }}
                      >
                        前去添加配置
                      </Button>
                    </div>
                    {profileId === AUTO_IMPORT_PROFILE && (
                      <small className="muted">
                        导入成功后自动创建并绑定一套独立配置，使用全局游戏程序和存档自带模组；之后可在启动配置页编辑。
                      </small>
                    )}
                  </>
                )}
              </Field>
            )}
            {dialog.kind === "menu" && (
              <>
                <Field label="玩家名字">
                  <div className="world-toolbar">
                    <input
                      autoFocus
                      value={playerName}
                      maxLength={32}
                      onChange={(e) => setPlayerName(e.target.value)}
                    />
                    <Button onClick={() => setPlayerName(randomName())}>
                      随机英文名
                    </Button>
                  </div>
                </Field>
                <p>
                  直接打开游戏菜单，不加载启动配置中的模组。优先使用设置中的默认游戏程序；要沿用某个房主的版本，请使用「启动联机客户端」。
                </p>
              </>
            )}
            {["create", "edit", "import", "clone"].includes(dialog.kind) && (
              <Field label="存档名称">
                <input
                  value={name}
                  maxLength={80}
                  onChange={(e) => setName(e.target.value)}
                />
              </Field>
            )}
            {dialog.kind === "clone" && (
              <p className="muted">副本有自己的存档目录和启动配置。外部模组源码需要在新配置中另行选择。</p>
            )}
            {dialog.kind === "import" && (
              <>
                <Button
                  onClick={() =>
                    call("worlds.pick-import")
                      .then(
                        (value) =>
                          value &&
                          importFiles(
                            [{ path: value, directory: true }],
                            false,
                          ),
                      )
                      .catch((e) => setError(e.message))
                  }
                >
                  选择旧存档目录
                </Button>
                <Button
                  onClick={() =>
                    call("worlds.pick-import", { kind: "zip" })
                      .then(
                        (value) =>
                          value &&
                          importFiles(
                            [{ path: value, directory: false }],
                            false,
                          ),
                      )
                      .catch((e) => setError(e.message))
                  }
                >
                  选择存档 ZIP
                </Button>
                <p className="break-all">
                  {source || "拖入或选择包含 level.dat 的存档文件夹/ZIP"}
                </p>
                <Field label="存档使用方式">
                  <Select
                    value={importMode}
                    disabled={!sourceDirectory}
                    options={[
                      { value: "linked", label: "直接使用原目录（推荐）" },
                      { value: "copy", label: "复制导入（独立副本）" },
                    ]}
                    onChange={setImportMode}
                  />
                </Field>
                <p>
                  {importMode === "linked"
                    ? "游戏直接读写所选存档，进度保存到原目录；移除卡片不会删除原目录。首次启动会将自带模组整理到原目录内的 .toolbox-packs，之后请在该目录编辑。开启配置中的 Python 自动热更新后，保存脚本即可更新已加载代码，也可使用“热更新脚本”按钮。"
                    : "复制或解压到专属存档库，原文件保留。以后请修改副本中的模组，原目录的修改不会同步。ZIP 可包含外层文件夹；一次导入一份存档。"}
                </p>
                <p>
                  地图自带的行为包和资源包会按原加载清单自动启用，无需逐个添加。选择“自动匹配”即可使用这些模组；需要额外模组或其他参数时，可选择自己的配置。
                </p>
              </>
            )}
            {["create", "edit"].includes(dialog.kind) && (
              <>
                <div className="world-form">
                  <Field label="游戏模式">
                    <Select
                      value={options.game_mode}
                      options={["生存", "创造", "冒险"].map((label, value) => ({
                        label,
                        value,
                      }))}
                      onChange={(value) => update("game_mode", value)}
                    />
                  </Field>
                  <Field label="世界类型">
                    <Select
                      disabled={dialog.w?.ready}
                      value={options.world_type}
                      options={["有限世界", "无限世界", "超平坦"].map(
                        (label, value) => ({ label, value }),
                      )}
                      onChange={(value) => update("world_type", value)}
                    />
                  </Field>
                  <Field
                    label="世界种子"
                    hint="留空随机生成；世界生成后不可修改"
                  >
                    <input
                      disabled={dialog.w?.ready}
                      type="number"
                      value={options.world_seed ?? ""}
                      onChange={(e) =>
                        update(
                          "world_seed",
                          e.target.value === "" ? null : Number(e.target.value),
                        )
                      }
                    />
                  </Field>
                </div>
                <div className="checks">
                  {[
                    ["enable_cheats", "允许作弊"],
                    ["keep_inventory", "死亡不掉落"],
                    ["do_weather_cycle", "天气变化"],
                    ["do_daylight_cycle", "昼夜循环"],
                  ].map(([key, label]) => (
                    <label className="check-row" key={key}>
                      <input
                        type="checkbox"
                        checked={!!options[key]}
                        onChange={(e) => update(key, e.target.checked)}
                      />
                      {label}
                    </label>
                  ))}
                </div>
                <details>
                  <summary>实验性世界选项</summary>
                  <div className="checks">
                    {experiments.map(([key, label]) => (
                      <label className="check-row" key={key}>
                        <input
                          type="checkbox"
                          checked={!!options.experiment_options?.[key]}
                          onChange={(e) =>
                            update("experiment_options", {
                              ...options.experiment_options,
                              [key]: e.target.checked,
                            })
                          }
                        />
                        {label}
                      </label>
                    ))}
                  </div>
                </details>
                <p className="muted">
                  世界选项仅用于这个存档，下次启动生效。名称用于卡片显示。
                </p>
              </>
            )}
            {dialog.kind === "delete" && dialog.w && (
              <p>
                {dialog.w.linkedPath
                  ? `将“${dialog.w.name}”的登记移入回收站，可恢复；原目录、游戏进度和模组文件保留。`
                  : `将“${dialog.w.name}”移入库内回收站，可恢复，模组文件保留。`}
                仅由此存档使用、未经修改的自动匹配配置随存档回收，恢复存档时一并恢复。
              </p>
            )}
            {dialog.kind === "restore" && (
              <p>恢复“{dialog.w.name}”及随它回收的自动匹配配置，不覆盖其他存档。</p>
            )}
            <ErrorBox>{error}</ErrorBox>
          </fieldset>
        </Modal>
      )}
      {quickDialog}
      {joinDialog}
    </>
  );
}
