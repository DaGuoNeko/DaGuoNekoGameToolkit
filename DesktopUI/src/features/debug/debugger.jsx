import React, { useEffect, useRef, useState } from "react";
import {
  Button,
  Intro,
  Field,
  Select,
  ErrorBox,
  Empty,
  Section,
  Modal,
  Icon,
} from "../../app/ui.jsx";
import { useDebugSession, DebugSessionBar } from "./debug-session.jsx";
import { ProfilerPanel } from "./debug-profiler.jsx";
import { McdkPanel, useMcdkTarget } from "./mcdk-panel.jsx";
import "./debugger.css";
import { useWorkspaceState } from "../../app/workspaces.jsx";
import { TracyPage } from "../performance/tracy-profiler.jsx";
export const debugApi = (method, args = {}) =>
  window.toolkit.call(method, args);
const debugTabs = [
  ["code", "代码执行", "terminal"],
  ["functions", "调试函数", "tools"],
  ["mcdk", "MCDK 操作", "gamepad"],
];
const performanceTabs = [
  ["python", "Python 性能", "activity"],
  ["memory", "Python 内存", "activity"],
  ["native", "Native 性能", "activity"],
  ["tracy", "Tracy", "activity"],
];
export function DebugPage({ projectId, draft, setDraft, performance = false }) {
  const { snapshot, session, ready, context } = useDebugSession();
  const [tab, setTab] = useWorkspaceState(performance ? "performance-tab" : "debug-tab", performance ? "python" : "code");
  const visibleTabs = performance ? performanceTabs : debugTabs;
  return (
    <div className="debug-page">
      {performance ? (
        <details className="performance-tools">
          <summary>
            <h1>性能分析</h1>
            <span>会话操作与说明</span>
          </summary>
          <p>
            按当前会话采样 Python、内存、Native 或使用 Tracy。采样和重载都作用于上方选中的游戏会话。
          </p>
          <ReloadActions context={context} ready={ready} compact />
        </details>
      ) : (
        <>
          <Intro
            title="游戏调试"
            subtitle="在当前会话执行代码、调用调试函数或使用 MCDK 操作游戏。"
          />
          <DebugSessionBar />
          <ReloadActions context={context} ready={ready} />
        </>
      )}
      <div className="debug-tabs" role="tablist" aria-label="调试工具">
        {visibleTabs.map(([id, label, icon]) => (
          <button
            role="tab"
            aria-selected={tab === id}
            key={id}
            onClick={() => {
              setTab(id);
            }}
          >
            <Icon name={icon} size={16} />{label}
          </button>
        ))}
      </div>
      <div
        key={`${session?.id || "offline"}:${session?.connectionGeneration || 0}`}
      >
        {tab === "tracy" && <TracyPage />}
        {tab === "code" && (
          <CodePanel
            context={context}
            ready={ready}
            draft={draft}
            setDraft={setDraft}
          />
        )}
        {tab === "functions" && (
          <FunctionsPanel
            context={context}
            ready={ready}
            projectId={session?.projectId || projectId}
          />
        )}
        {tab === "mcdk" && (
          <McdkPanel context={context} ready={ready} debugApi={debugApi} />
        )}
        {["python", "memory", "native"].includes(tab) && (
          <ProfilerPanel
            key={tab}
            kind={tab}
            context={context}
            ready={ready}
            snapshot={snapshot}
          />
        )}
      </div>
    </div>
  );
}

export function ReloadActions(props) {
  // 精确重载可能需要数十秒，切换目标时一并隔离等待状态、确认框和回执。
  return <ReloadControls key={JSON.stringify(props.context)} {...props} />;
}

function ReloadControls({ context, ready, compact = false }) {
  const { enabled: mcdkEnabled } = useMcdkTarget(context);
  const [pendingAction, setPendingAction] = useState(""),
    [confirm, setConfirm] = useState(null),
    [sources, setSources] = useState(null),
    [saved, setSaved] = useState(false),
    [report, setReport] = useState(null),
    [message, setMessage] = useState(""),
    [error, setError] = useState("");
  const [sourceRefresh, setSourceRefresh] = useState(0);
  const pending = !!pendingAction;
  useEffect(() => {
    let active = true,
      timer;
    setSources(null);
    const refresh = async () => {
      try {
        const value = await debugApi("debug.sources", context);
        if (active) setSources(value);
      } catch (e) {
        if (active) setSources({ error: e.message });
      } finally {
        if (active) timer = setTimeout(refresh, 2500);
      }
    };
    if (context?.sessionId) refresh();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [ready, sourceRefresh]);
  async function run(action, target = context, token = confirm?.token) {
    setPendingAction(action);
    setReport(null);
    setMessage("");
    setError("");
    try {
      const result =
        action === "restart"
          ? await debugApi("debug.restartLatest", {
              ...target,
              token,
              confirmed: saved,
            })
          : await debugApi("debug.reload", {
              ...target,
              action,
              confirmed: action === "world" || action === "addons",
            });
      if (action === "mcdk_scripts") {
        setReport(result);
        return;
      }
      setMessage(
        action === "restart"
          ? "已按最新配置重新启动目标存档，请等待游戏就绪。"
          : action === "scripts"
            ? result.updated
              ? `已增量更新 ${result.updated} 个脚本模块。`
              : "没有检测到已加载脚本的改动。"
            : "重载请求已接收，请等待游戏重新就绪。",
      );
    } catch (e) {
      setError(e.message + "；超时或断开时请先检查游戏状态，不要连续重试。");
      setSourceRefresh((revision) => revision + 1);
    } finally {
      setPendingAction("");
      setConfirm(null);
      setSaved(false);
    }
  }
  return (
    <>
      <div className="toolbar reload-toolbar">
        <Button disabled={!ready || pending} onClick={() => run("scripts")}>
          热更新脚本
        </Button>
        {mcdkEnabled && (
          <Button
            disabled={!ready || pending}
            title="检查 MCDK 跟踪的脚本，逐模块返回结果。自动热更新后再点可能重复执行。地图自带包请用“热更新脚本”。"
            onClick={() => run("mcdk_scripts")}
          >
            {pendingAction === "mcdk_scripts" ? "等待模块回执…" : "MCDK 精确重载"}
          </Button>
        )}
        <Button
          disabled={!ready || pending}
          onClick={() => setConfirm({ action: "world", target: context })}
        >
          重载游戏
        </Button>
        <Button
          disabled={!ready || pending}
          onClick={() => setConfirm({ action: "addons", target: context })}
        >
          重载资源和游戏
        </Button>
        {!compact && (
          <span className="muted">
            {pending ? "正在发送…" : "作用于上方选中的游戏会话"}
          </span>
        )}
      </div>
      {report && (
        <details open className="mcdk-reload-report">
          <summary className={report.isError ? "debug-error" : ""}>
            <span role={report.isError ? "alert" : "status"}>
              MCDK 脚本重载{report.isError ? "出现错误" : "完成"} · 逐模块回执
            </span>
          </summary>
          <pre className="debug-json">{report.report}</pre>
        </details>
      )}
      {sources && (
        <div className="reload-sources">
          <p
            className={sources.changed || sources.error ? "notice" : "muted"}
            role={sources.changed || sources.error ? "status" : undefined}
          >
            {sources.error || sources.message}
          </p>
          {!!sources.sharedSources?.length && <details className="notice"><summary>本次运行与其他会话共用源码，修改文件会影响这些会话</summary>
            {sources.sharedSources.map(row=><p key={row.sessionId + row.path}>{row.name || row.sessionId} · <code>{row.path}</code></p>)}
          </details>}
          {!!sources.activeSources?.length && (
            <details>
              <summary>查看本次运行的模组来源</summary>
              <ul>
                {sources.activeSources.map((dir, i) => (
                  <li key={i}>
                    <code>{dir}</code>
                  </li>
                ))}
              </ul>
              {sources.configFile && (
                <p>
                  启动配置：<code>{sources.configFile}</code>
                </p>
              )}
            </details>
          )}
          {sources.changed && (
            <>
              <p>已保存配置中的模组：</p>
              <ul>
                {sources.savedSources.map((m, i) => (
                  <li key={i}>
                    {m.enabled ? "启用" : "停用"} · <code>{m.path}</code>
                  </li>
                ))}
              </ul>
              {sources.canRestart ? (
                <Button
                  primary
                  disabled={pending}
                  onClick={() => {
                    setSaved(false);
                    setConfirm({
                      action: "restart",
                      target: context,
                      token: sources.token,
                    });
                  }}
                >
                  按最新配置重启
                </Button>
              ) : (
                <p>请保存并退出当前客户端，再从原启动入口启动。</p>
              )}
            </>
          )}
        </div>
      )}
      {message && <p role="status">{message}</p>}
      <ErrorBox>{error}</ErrorBox>
      {confirm && (
        <Modal
          title={
            confirm.action === "restart"
              ? "按最新配置重启目标存档？"
              : "重载当前游戏世界？"
          }
          onClose={() => !pending && setConfirm(null)}
          footer={
            <>
              <Button disabled={pending} onClick={() => setConfirm(null)}>
                取消
              </Button>
              <Button
                primary
                disabled={
                  pending || (confirm.action === "restart" ? !saved : !ready)
                }
                onClick={() => {
                  const action = confirm;
                  setConfirm(null);
                  run(action.action, action.target, action.token);
                }}
              >
                {confirm.action === "restart" ? "确认重启" : "确认重载"}
              </Button>
            </>
          }
        >
          {confirm.action === "restart" ? (
            <>
              <p>
                将停止此存档的游戏进程，重新读取已保存的配置并启动同一存档。其他页面未保存的配置草稿不会应用。
              </p>
              <p>
                请先在游戏中保存进度。此操作会断开当前来宾，恢复情况取决于其联机方式。
              </p>
              <label>
                <input
                  type="checkbox"
                  checked={saved}
                  onChange={(e) => setSaved(e.target.checked)}
                />{" "}
                我已保存游戏进度
              </label>
            </>
          ) : (
            <p>
              将重新加载当前世界运行环境，调试连接会暂时断开。请先保存游戏进度，运行时修改的
              UI 属性会失效；不会重建或删除存档。
            </p>
          )}
          {confirm.action === "addons" && <p>同时重新加载 Add-on 资源数据。</p>}
        </Modal>
      )}
    </>
  );
}

function CodePanel({ context, ready, draft, setDraft }) {
  const [busy, setBusy] = useState(false),
    [side, setSide] = useState("client");
  const alive = useRef(true);
  useEffect(
    () => () => {
      alive.current = false;
    },
    [],
  );
  async function execute() {
    if (busy || !ready) return;
    setBusy(true);
    const entry = {
      id: crypto.randomUUID(),
      time: new Date().toLocaleTimeString(),
      sessionId: context.sessionId,
      side,
      code: draft.code,
    };
    try {
      entry.result = await debugApi("debug.execute", {
        ...context,
        code: draft.code,
        isClient: side === "client",
      });
    } catch (error) {
      entry.error = error.message;
    } finally {
      setDraft((old) => ({
        ...old,
        records: [entry, ...old.records].slice(0, 30),
      }));
      if (alive.current) setBusy(false);
    }
  }
  return (
    <div className="debug-split">
      <section className="debug-card">
        <header>
          <h2>Python 代码</h2>
          <Select
            aria-label="代码执行端"
            value={side}
            options={[
              { value: "client", label: "客户端" },
              { value: "server", label: "服务端" },
            ]}
            onChange={setSide}
          />
        </header>
        <textarea
          aria-label="Python 代码"
          className="debug-editor"
          spellCheck={false}
          value={draft.code}
          onChange={(e) =>
            setDraft((old) => ({ ...old, code: e.target.value }))
          }
          onKeyDown={(e) => {
            if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
              e.preventDefault();
              execute();
            }
          }}
        />
        <footer>
          <span className="muted">
            Python 2.7 · 用 _result 返回值；print 输出见运行日志。
          </span>
          <Button
            primary
            disabled={!ready || busy || !draft.code.trim()}
            onClick={execute}
          >
            {busy ? "执行中…" : "执行"}
          </Button>
        </footer>
      </section>
      <section className="debug-card">
        <header>
          <h2>执行结果</h2>
          <Button onClick={() => setDraft((old) => ({ ...old, records: [] }))}>
            清空记录
          </Button>
        </header>
        <div className="debug-results">
          {draft.records.length ? (
            draft.records.map((entry) => (
              <article key={entry.id} className="debug-result">
                <small>
                  {entry.time} · {entry.side === "client" ? "客户端" : "服务端"}
                </small>
                <pre className={entry.error ? "debug-error" : ""}>
                  {entry.error ||
                    JSON.stringify(entry.result, null, 2) ||
                    "执行完成，无返回值"}
                </pre>
              </article>
            ))
          ) : (
            <Empty title="暂无执行记录">
              连接游戏后运行代码，结果会显示在这里。
            </Empty>
          )}
        </div>
      </section>
    </div>
  );
}

function FunctionsPanel({ context, ready, projectId }) {
  const [discovered, setDiscovered] = useState([]),
    [saved, setSaved] = useState([]),
    [filter, setFilter] = useState("");
  const [editing, setEditing] = useState(null),
    [values, setValues] = useState({}),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [result, setResult] = useState(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    if (projectId)
      debugApi("debug.functions.list", { projectId })
        .then((v) => alive.current && setSaved(v))
        .catch((e) => alive.current && setError(e.message));
    return () => {
      alive.current = false;
    };
  }, [projectId]);
  async function run(action) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await action();
    } catch (error) {
      if (alive.current) setError(error.message);
    } finally {
      if (alive.current) setBusy(false);
    }
  }
  function choose(item) {
    setEditing({
      ...item,
      label: item.label || item.functionName,
      target: item.target || "client",
      argumentConfigs: item.argumentConfigs || {},
    });
    setValues({});
    setResult(null);
  }
  const visible = discovered.filter((item) =>
    `${item.modulePath}.${item.functionName}`
      .toLowerCase()
      .includes(filter.toLowerCase()),
  );
  return (
    <>
      <div className="toolbar">
        <Button
          disabled={!projectId || busy}
          onClick={() =>
            run(async () => {
              const result = await debugApi("debug.functions.discover", {
                projectId,
              });
              if (alive.current) setDiscovered(result);
            })
          }
        >
          {busy ? "处理中…" : "扫描模组函数"}
        </Button>
        <input
          aria-label="搜索调试函数"
          placeholder="按函数名或模块搜索"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
        />
      </div>
      <p className="muted">
        扫描 modMain.py
        所在脚本包中的顶层函数；不会导入或执行源码。收藏保存在工具箱配置目录。
      </p>
      <ErrorBox>{error}</ErrorBox>
      <div className="debug-split">
        <section className="debug-card">
          <header>
            <h2>函数列表</h2>
          </header>
          <div className="debug-function-list">
            <h3>收藏</h3>
            {saved.map((item) => (
              <button
                key={item.id}
                className={editing?.id === item.id ? "selected" : ""}
                onClick={() => choose(item)}
              >
                {item.label}
                <small>
                  {item.modulePath}.{item.functionName}
                </small>
              </button>
            ))}
            <h3>扫描结果 · {visible.length}</h3>
            {visible.slice(0, 200).map((item) => (
              <button key={item.key} onClick={() => choose(item)}>
                {item.functionName}
                <small>
                  {item.relativeFilePath}:{item.line}
                </small>
              </button>
            ))}
            {visible.length > 200 && (
              <p className="muted">显示前 200 项，请搜索缩小范围。</p>
            )}
          </div>
        </section>
        <section className="debug-card">
          <header>
            <h2>参数与调用</h2>
          </header>
          <div className="debug-form">
            {editing ? (
              <>
                <Field label="收藏名称">
                  <input
                    value={editing.label}
                    onChange={(e) =>
                      setEditing({ ...editing, label: e.target.value })
                    }
                  />
                </Field>
                <Field label="函数执行端">
                  <Select
                    value={editing.target}
                    options={[
                      { value: "client", label: "客户端" },
                      { value: "server", label: "服务端" },
                    ]}
                    onChange={(target) => setEditing({ ...editing, target })}
                  />
                </Field>
                <p className="muted break-all">
                  {editing.modulePath}.{editing.functionName}
                </p>
                {editing.parameters.map((parameter) => {
                  const config = editing.argumentConfigs[parameter.name] || {
                    mode: parameter.required ? "required" : "optional",
                    value: "",
                  };
                  return (
                    <Field
                      key={parameter.name}
                      label={`${parameter.name}${parameter.required ? "（必填）" : ""}`}
                      hint={
                        parameter.defaultValue
                          ? `Python 默认值：${parameter.defaultValue}`
                          : '值使用 JSON，例如 1、true、"文字"、[] 或 {}'
                      }
                    >
                      <div className="debug-argument">
                        <Select
                          aria-label={`${parameter.name} 参数方式`}
                          value={config.mode}
                          options={[
                            { value: "required", label: "每次必填" },
                            { value: "optional", label: "可选参数" },
                            { value: "fixed", label: "固定值" },
                          ]}
                          onChange={(mode) =>
                            setEditing({
                              ...editing,
                              argumentConfigs: {
                                ...editing.argumentConfigs,
                                [parameter.name]: { ...config, mode },
                              },
                            })
                          }
                        />
                        <input
                          aria-label={`${parameter.name} 参数值`}
                          value={
                            config.mode === "fixed"
                              ? config.value
                              : values[parameter.name] || ""
                          }
                          onChange={(e) =>
                            config.mode === "fixed"
                              ? setEditing({
                                  ...editing,
                                  argumentConfigs: {
                                    ...editing.argumentConfigs,
                                    [parameter.name]: {
                                      ...config,
                                      value: e.target.value,
                                    },
                                  },
                                })
                              : setValues({
                                  ...values,
                                  [parameter.name]: e.target.value,
                                })
                          }
                        />
                      </div>
                    </Field>
                  );
                })}
                <div className="toolbar">
                  <Button
                    disabled={busy}
                    onClick={() =>
                      run(async () => {
                        const next = await debugApi("debug.functions.save", {
                          projectId,
                          function: editing,
                        });
                        setSaved(next);
                        setEditing(
                          next.find((item) => item.id === editing.id) ||
                            next.at(-1),
                        );
                      })
                    }
                  >
                    保存收藏
                  </Button>
                  <Button
                    primary
                    disabled={
                      !ready ||
                      busy ||
                      !editing.id ||
                      JSON.stringify(editing) !==
                        JSON.stringify(
                          saved.find((item) => item.id === editing.id),
                        )
                    }
                    onClick={() =>
                      run(async () =>
                        setResult(
                          await debugApi("debug.functions.invoke", {
                            ...context,
                            projectId,
                            id: editing.id,
                            arguments: values,
                          }),
                        ),
                      )
                    }
                  >
                    调用函数
                  </Button>
                  {editing.id && (
                    <Button
                      danger
                      disabled={busy}
                      onClick={() =>
                        run(async () => {
                          setSaved(
                            await debugApi("debug.functions.delete", {
                              projectId,
                              id: editing.id,
                            }),
                          );
                          setEditing(null);
                        })
                      }
                    >
                      移除收藏
                    </Button>
                  )}
                  <Button
                    onClick={() =>
                      debugApi("debug.source", {
                        projectId,
                        file:
                          editing.absoluteFilePath || editing.relativeFilePath,
                      }).catch((e) => setError(e.message))
                    }
                  >
                    定位源文件
                  </Button>
                </div>
                <pre className="debug-json">
                  {result === null
                    ? "保存收藏后可调用；参数或执行端修改后请先保存。"
                    : JSON.stringify(result, null, 2)}
                </pre>
              </>
            ) : (
              <Empty title="选择一个函数">
                先扫描当前配置的模组或选择已有收藏。
              </Empty>
            )}
          </div>
        </section>
      </div>
    </>
  );
}
