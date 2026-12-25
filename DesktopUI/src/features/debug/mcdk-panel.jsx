import React, { useState } from "react";
import { Button, Empty, ErrorBox, Field, Select } from "../../app/ui.jsx";
import { useRuntimeState } from "../../app/runtime-view.jsx";
import { launchTargetFor } from "../../../shared/runtime-state.cjs";
import { useDebugSession } from "./debug-session.jsx";
import "./mcdk-panel.css";

// 日志和存档控制台可能指定不同的会话，按调用方传入的桥接身份匹配本次启动。
export function useMcdkTarget(context) {
  const { snapshot } = useDebugSession();
  const { sessions } = useRuntimeState();
  const bridge = snapshot.sessions.find((item) =>
    item.id === context.sessionId && item.connectionGeneration === context.generation && item.connected,
  );
  const session = launchTargetFor(bridge, sessions || []);
  const enabled = session?.running && session.mcdkVersion === "1.6.5" && session.mcdkEnabled;
  return { session, enabled };
}

export function McdkPanel({ context, ready, debugApi }) {
  const { session, enabled } = useMcdkTarget(context);
  if (!ready || !enabled) {
    return (
      <Empty icon="gamepad" title={ready ? "当前会话不支持 MCDK 操作" : "等待调试就绪"}>
        {!ready && "请选择已进入世界的游戏会话，再使用后台输入、视角控制和插件工具。"}
        {!enabled && "请在「设置 → 游戏与启动」打开「启用 MCDK 会话工具」，再使用内置 MCDK 1.6.5 启动游戏。"}
      </Empty>
    );
  }
  return <McdkControls session={session} context={context} debugApi={debugApi} />;
}

function McdkControls({ session, context, debugApi }) {
  const [tools, setTools] = useState(null);
  const [pending, setPending] = useState("");
  const [receipt, setReceipt] = useState(null);

  async function request(method, payload, title) {
    if (pending) return;
    const slot = method !== "debug.mcdkInput" ? "tools"
      : ["/state", "/turn"].includes(payload.op) ? payload.op : "input";
    setPending(slot);
    setReceipt(null);
    try {
      const result = await debugApi(method, { ...context, ...payload });
      if (method === "debug.mcdkTools") setTools(result.tools);
      else setReceipt({ slot, title, result });
    } catch (error) {
      if (method === "debug.mcdkTools") setTools(null);
      const message = method === "debug.mcdkTools" ? error.message
        : error.message + " 发生超时或断开时，请先检查游戏状态，避免重复操作。";
      setReceipt({ slot, title, error: message });
    } finally {
      setPending("");
    }
  }
  function feedback(slot) {
    if (pending === slot) return <p className="mcdk-receipt muted" role="status">正在处理…</p>;
    return receipt?.slot === slot && <Receipt {...receipt} />;
  }
  const input = (op, args, title) => request("debug.mcdkInput", { op, args }, title);
  const busy = !!pending;
  return (
    <div className="mcdk-panel">
      <div className="toolbar">
        <span className="muted">
          MCDK {session.mcdkVersion} · {session.background ? "后台启动" : "常规启动"} ·
          已配置 {session.pluginCount} 个 C++ 插件
        </span>
        <Button disabled={busy} onClick={() => input("/state", {}, "窗口状态")}>读取窗口状态</Button>
      </div>
      {feedback("/state")}
      <div className="debug-split">
        <section className="debug-card">
          <header><h2>后台输入</h2><span className="muted">仅向当前窗口投递 · post</span></header>
          <InputControls input={input} busy={busy} />
          {feedback("input")}
          <header><h2>视角控制</h2></header>
          <TurnControls input={input} busy={busy} />
          {feedback("/turn")}
        </section>
        <section className="debug-card">
          <header>
            <h2>C++ 插件工具</h2>
            <Button
              icon="refresh"
              disabled={busy}
              onClick={() => request("debug.mcdkTools", {}, "读取工具")}
            >
              {tools ? "刷新工具" : "读取工具"}
            </Button>
          </header>
          <div className="mcdk-form">
            {tools ? (
              <PluginTools tools={tools} busy={busy} request={request} />
            ) : (
              <p className="muted">读取本次运行实际提供的工具。选择插件工具并核对参数后，点击调用才会执行。</p>
            )}
          </div>
          {feedback("tools")}
        </section>
      </div>
    </div>
  );
}

const inputOptions = [
  { value: "/key", label: "按键或组合键" },
  { value: "/click", label: "原地点击" },
  { value: "point", label: "界面坐标点击" },
  { value: "/scroll", label: "滚动滚轮" },
  { value: "/text", label: "输入文字" },
];

function InputControls({ input, busy }) {
  const [mode, setMode] = useState("/key");
  const [button, setButton] = useState("left");
  const click = mode === "/click" || mode === "point";
  function send(event) {
    const form = event.currentTarget.form;
    if (!form.reportValidity()) return;
    const values = Object.fromEntries(new FormData(form));
    const title = inputOptions.find((option) => option.value === mode).label;
    if (mode === "/text") return input(mode, { value: values.text }, title);
    if (mode === "/scroll") return input(mode, { amount: Number(values.amount) }, title);
    const hold_ms = Number(values.hold);
    if (mode === "/key") return input(mode, { keys: values.keys.trim(), hold_ms }, title);
    const args = { button, hold_ms };
    if (mode === "point") args.at = [Number(values.x), Number(values.y)];
    input("/click", args, title);
  }
  return (
    <form className="mcdk-form" onSubmit={(event) => event.preventDefault()}>
      <div className="mcdk-fields">
        <Field label="输入操作">
          <Select value={mode} options={inputOptions} onChange={setMode} disabled={busy} />
        </Field>
        {mode === "/key" && (
          <Field label="按键" hint="例如 w、space 或 ctrl+r">
            <input name="keys" required pattern=".*\S.*" defaultValue="w" spellCheck={false} />
          </Field>
        )}
        {click && (
          <Field label="鼠标键">
            <Select
              value={button}
              onChange={setButton}
              disabled={busy}
              options={[
                { value: "left", label: "左键" },
                { value: "right", label: "右键" },
                { value: "middle", label: "中键" },
              ]}
            />
          </Field>
        )}
        {(click || mode === "/key") && (
          <Field label="按住时长（毫秒）">
            <input type="number" name="hold" min="0" max="10000" defaultValue="50" required />
          </Field>
        )}
        {mode === "/scroll" && (
          <Field label="滚轮格数" hint="正数向上，负数向下">
            <input type="number" name="amount" min="-30" max="30" defaultValue="1" required />
          </Field>
        )}
        {mode === "/text" && (
          <Field label="输入内容">
            <input name="text" required autoComplete="off" />
          </Field>
        )}
      </div>
      {mode === "point" && (
        <>
          <div className="mcdk-fields">
            <Field label="横坐标 X">
              <input type="number" name="x" min="0" max="1" step="any" defaultValue="0.5" required />
            </Field>
            <Field label="纵坐标 Y">
              <input type="number" name="y" min="0" max="1" step="any" defaultValue="0.5" required />
            </Field>
          </div>
          <p className="muted">游戏画面左上角为 (0, 0)，右下角为 (1, 1)。视角锁定时请选择原地点击。</p>
        </>
      )}
      <div className="mcdk-actions">
        <span className="muted">请保持游戏窗口未最小化。投递后请核对游戏反应。</span>
        <Button type="button" primary disabled={busy} onClick={send}>发送输入</Button>
      </div>
    </form>
  );
}

function TurnControls({ input, busy }) {
  const [mode, setMode] = useState("relative");
  const absolute = mode === "absolute";
  const limit = absolute ? 90 : 180;
  function turn(event) {
    const form = event.currentTarget.form;
    if (!form.reportValidity()) return;
    const { yaw, pitch } = Object.fromEntries(new FormData(form));
    input("/turn", { yaw: Number(yaw), pitch: Number(pitch), absolute }, "视角控制");
  }
  return (
    <form className="mcdk-form" onSubmit={(event) => event.preventDefault()}>
      <div className="mcdk-fields">
        <Field label="转向方式">
          <Select
            value={mode}
            onChange={setMode}
            disabled={busy}
            options={[
              { value: "relative", label: "相对转动" },
              { value: "absolute", label: "绝对朝向" },
            ]}
          />
        </Field>
        <Field label="水平角（°）" hint="±360，正数向右">
          <input type="number" name="yaw" min="-360" max="360" defaultValue="90" required />
        </Field>
        <Field label="俯仰角（°）" hint={"±" + limit + "，正数向下"}>
          <input type="number" name="pitch" min={-limit} max={limit} defaultValue="0" required />
        </Field>
      </div>
      <div className="mcdk-actions">
        <span className="muted">输入整数角度。进入存档后请等待玩家定位完成。</span>
        <Button type="button" primary disabled={busy} onClick={turn}>调整视角</Button>
      </div>
    </form>
  );
}

function PluginTools({ tools, busy, request }) {
  const [name, setName] = useState("");
  const [draft, setDraft] = useState("{}");
  const plugins = tools.filter((tool) => tool.source === "plugin");
  const builtins = tools.filter((tool) => tool.source === "builtin");
  const selected = plugins.find((tool) => tool.name === name);
  let args, error;
  try {
    args = JSON.parse(draft);
    if (!args || typeof args !== "object" || Array.isArray(args)) error = "参数必须是 JSON 对象。";
  } catch {
    error = "请检查 JSON 格式。";
  }
  return (
    <>
      {plugins.length ? (
        <Field label={"插件工具 · " + plugins.length}>
          <Select
            value={name}
            options={plugins.map((tool) => ({ value: tool.name, label: tool.name }))}
            onChange={(value) => { setName(value); setDraft("{}"); }}
            disabled={busy}
            placeholder="选择要调用的工具"
          />
        </Field>
      ) : (
        <p className="muted">本次运行没有发现可调用的插件工具。</p>
      )}
      {selected && (
        <>
          {selected.description && <p>{selected.description}</p>}
          <details open>
            <summary>参数结构</summary>
            <pre className="debug-json">{JSON.stringify(selected.inputSchema, null, 2)}</pre>
          </details>
          <Field label="调用参数（JSON）" error={error}>
            <textarea rows={4} spellCheck={false} value={draft} onChange={(event) => setDraft(event.target.value)} />
          </Field>
          <div className="mcdk-actions">
            <span className="muted">仅调用可信的插件工具。</span>
            <Button
              primary
              disabled={busy || !!error}
              onClick={() => request("debug.mcdkCall", { name, arguments: args }, name)}
            >
              调用插件工具
            </Button>
          </div>
        </>
      )}
      <details className="muted">
        <summary>内置工具 · {builtins.length}（仅查看）</summary>
        <p>{builtins.map((tool) => tool.name).join("、")}</p>
      </details>
    </>
  );
}

function Receipt({ title, error, result }) {
  if (error) return <ErrorBox>{title} · {error}</ErrorBox>;
  return (
    <section className="mcdk-receipt">
      <h3 role={result.isError ? "alert" : "status"} className={result.isError ? "debug-error" : ""}>
        {title} · {result.isError ? "操作失败" : "操作回执"}
      </h3>
      {result.content.map((item, index) =>
        item.type === "image" && ["image/png", "image/jpeg"].includes(item.mimeType)
          ? <img key={index} src={"data:" + item.mimeType + ";base64," + item.data} alt="工具返回的图片" />
          : <pre key={index} className="debug-json">{item.type === "text" ? item.text : JSON.stringify(item, null, 2)}</pre>,
      )}
      {result.structuredContent && (
        <details>
          <summary>查看结构化回执</summary>
          <pre className="debug-json">{JSON.stringify(result.structuredContent, null, 2)}</pre>
        </details>
      )}
    </section>
  );
}
