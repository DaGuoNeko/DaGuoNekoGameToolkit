import React, { useEffect, useState } from "react";
import { Button, Field, Section } from "../../app/ui.jsx";

function PluginRow({ plugin, run }) {
  const [editing, setEditing] = useState(false);
  const [priority, setPriority] = useState("");
  const [configText, setConfigText] = useState("");
  const { id, enabled } = plugin;
  function open() {
    setPriority(String(plugin.priority));
    setConfigText(JSON.stringify(plugin.config, null, 2) ?? "");
    setEditing(true);
  }
  const validPriority = /^-?\d+$/.test(priority) &&
    Number(priority) >= -2147483648 && Number(priority) <= 2147483647;
  const label = plugin.name + (plugin.version ? " · " + plugin.version : "");
  return (
    <div style={{ borderTop: "1px solid var(--line)", paddingTop: 14, marginTop: 14 }}>
      <div className="toolbar">
        <strong className="break-all">{label}</strong>
        <span className="muted">{enabled ? "已启用" : "已停用"} · 优先级 {plugin.priority}</span>
        <span className="toolbar-spacer" />
        {!editing && <>
          <Button onClick={open}>{enabled ? "查看配置" : "配置"}</Button>
          <Button onClick={() => run("update", { id, enabled: !enabled })}>
            {enabled ? "停用" : "启用"}
          </Button>
          <Button danger title="只移除本机记录，保留原文件" onClick={() => run("remove", { id })}>
            移除
          </Button>
        </>}
      </div>
      <p className="muted break-all" style={{ marginTop: 6 }}>
        {plugin.manifest ? plugin.pluginId + " · " : "直接加载 DLL · "}{plugin.library}
      </p>
      {editing && (
        <div style={{ marginTop: 12 }}>
          {plugin.manifest && <>
            <p className="muted break-all">清单文件　{plugin.manifest}</p>
            <p className="muted break-all">清单 SHA-256　{plugin.manifestHash}</p>
            <p className="muted break-all">声明权限　{plugin.permissions.join("、") || "无"}</p>
            <p className="muted break-all">MCP 工具　{plugin.tools.join("、") || "无"}</p>
          </>}
          <p className="muted break-all" style={{ marginBottom: 12 }}>DLL SHA-256　{plugin.libraryHash}</p>
          <Field
            label="加载优先级"
            hint="数值越小越先加载，同级按添加顺序。依赖关系优先。"
            error={validPriority ? "" : "请输入 −2147483648 至 2147483647 的整数"}
          >
            <input type="number" step="1" readOnly={enabled} value={priority}
              onChange={e => setPriority(e.target.value)} />
          </Field>
          <Field label="插件配置（JSON）" hint="支持任意 JSON 值，留空省略此项。配置通过启动环境传给 MCDK，请勿填写密钥。">
            <textarea rows={5} spellCheck={false} readOnly={enabled} value={configText}
              onChange={e => setConfigText(e.target.value)} />
          </Field>
          <div className="toolbar">
            {enabled ? <span className="muted">停用后可修改配置。</span> :
              <Button primary disabled={!validPriority} onClick={async () => {
                if (await run("update", { id, priority: Number(priority), configText })) setEditing(false);
              }}>保存配置</Button>}
            <Button onClick={() => setEditing(false)}>{enabled ? "收起" : "取消"}</Button>
          </div>
        </div>
      )}
    </div>
  );
}

export function McdkPluginsSettings({ report }) {
  const [state, setState] = useState(null);
  const [busy, setBusy] = useState(false);
  async function run(action, args = {}) {
    setBusy(true);
    try {
      const result = await window.toolkit.call("mcdk-plugins." + action, {
        revision: state?.revision, ...args,
      });
      if (result) setState(result);
      return result;
    } catch (error) {
      report(error);
    } finally {
      setBusy(false);
    }
  }
  useEffect(() => {
    run("list");
  }, []);
  return (
    <Section
      title="MCDK 原生插件（C++）"
      description="原生插件可使用启动器的全部权限。仅添加可信插件，变更从下次使用内置 MCDK 启动时生效。"
      descriptionInline
      action={<Button icon="plus" disabled={!state || busy} onClick={() => run("add")}>添加插件</Button>}
    >
      <fieldset className="workspace-fieldset" disabled={busy}>
        <div className="toolbar">
          <span className="muted">
            {state ? "已启用 " + state.plugins.filter(p => p.enabled).length + " / " + state.plugins.length
              : busy ? "正在读取本机插件…" : "无法读取本机插件"}
          </span>
          <Button icon="refresh" compact onClick={() => run("list")}>刷新插件列表</Button>
        </div>
        <p className="muted" style={{ marginTop: 8 }}>
          选择插件目录中的 plugin.json 或入口 DLL，添加后默认停用。清单或入口 DLL 更新后，请移除记录并重新添加。移除记录会保留原文件。
        </p>
        <p className="muted">仅内置启动器的配置启动、存档和 AI 调试客户端会加载。普通空白客户端、联机来宾和主机兼容性验证不加载。</p>
        {state?.plugins.map(plugin => <PluginRow key={plugin.id} plugin={plugin} run={run} />)}
      </fieldset>
    </Section>
  );
}
