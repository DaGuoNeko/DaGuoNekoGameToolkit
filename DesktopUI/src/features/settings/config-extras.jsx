import React, { useEffect, useRef, useState } from "react";
import { Button, Field, Section, Select } from "../../app/ui.jsx";
import { useRuntimeState } from "../../app/runtime-view.jsx";

const hostStatus = {
  pending: "独立主机待验证",
  running: "独立主机验证中",
  passed: "独立主机本机已验证",
  failed: "独立主机验证失败",
};
function profileLabel(profile) {
  if (!profile) return "未验证 · 仅手动启动";
  if (profile.hostVerification)
    return `${hostStatus[profile.hostVerification.status]} · 本机联机需探测`;
  return profile.adaptive ? "本机联机需探测 · 共享兼容模式" : `内置登记 · ${profile.label}`;
}

function hostHint(profile, independentWorlds, customLauncher, progress) {
  if (progress) return progress;
  if (!independentWorlds) return "已关闭独立主机，存档使用共享兼容模式。";
  if (customLauncher) return "自定义启动器使用共享兼容模式。";
  const verification = profile?.hostVerification;
  switch (verification?.status) {
    case "pending":
      return "首次启动存档时会自动打开两个临时存档实测独立主机，完成后关闭。通过后按游戏程序指纹在本机缓存结果，失败时仍可使用共享兼容模式。";
    case "failed":
      return `保留共享兼容模式。可在此重新验证，或重启工具箱后再次启动存档。\n${verification.message}`;
    case "passed":
      return "本机已按游戏程序指纹缓存验证结果，仅适用于独立主机。独立来宾和远程联机未验证。";
    default:
      return profile?.isolatedHost ? "使用默认游戏程序的存档可以启动独立主机。" : "此构建使用共享兼容模式。";
  }
}

export function GameDiscovery({ value, change, report, independentWorlds, customLauncher, savingIsolation }) {
  const [games, setGames] = useState([]),
    [busy, setBusy] = useState(false),
    [message, setMessage] = useState(""),
    [scope, setScope] = useState("auto"),
    [inspection, setInspection] = useState(null),
    [matrix, setMatrix] = useState([]),
    [verifying, setVerifying] = useState("");
  const alive = useRef(false);
  const { hostVerification, sessions, starting, stopping } = useRuntimeState();
  const current = inspection && inspection.path === value ? inspection.engine : null;
  const verification = current?.profile?.hostVerification;
  const progress = hostVerification && hostVerification.digest === current?.digest ? hostVerification.message
    : verification?.status === "running" ? verification.message
    : verifying && verifying === value ? "正在准备验证独立主机…" : "";
  const canVerify = independentWorlds && !customLauncher && !savingIsolation;
  const gameBusy = starting || stopping || sessions?.some(session => session.running);
  // 验证期间可能切换默认程序，结束时也要刷新原版本在筛选列表中的状态。
  const verifyingGame = games.find(game => game.engineProfile?.hostVerification &&
    (game.engineProfile.digest === hostVerification?.digest || game.engineProfile.hostVerification.status === "running"));
  const visibleGames = games.filter(game =>
    scope === "all" || (scope === "host" ? game.engineProfile?.isolatedHost : game.engineProfile?.autoJoin),
  );
  useEffect(() => {
    alive.current = true;
    window.toolkit.call("games.supported").then((rows) => {
      if (alive.current) setMatrix(rows);
    }).catch((error) => { if (alive.current) report(error); });
    discover();
    return () => { alive.current = false; };
  }, []);
  function refreshGame(path, engine) {
    setGames(entries => entries.map(game => game.path === path ||
      (engine.profile?.hostVerification && game.engineProfile?.digest === engine.digest && game.engineVersion === engine.version)
      ? { ...game, engineVersion: engine.version, engineProfile: engine.profile }
      : game));
  }
  useEffect(() => {
    let active = true, timer;
    async function inspect(path) {
      try {
        const engine = await window.toolkit.call("games.inspect", { path });
        if (!active) return;
        refreshGame(path, engine);
        if (path === value) {
          setInspection({ path, engine });
          if (engine.profile?.hostVerification?.status === "running" || verifying === path)
            timer = setTimeout(() => inspect(path), 1200);
        }
      } catch (error) {
        if (!active) return;
        refreshGame(path, { version: null, profile: null });
        if (path === value) setInspection({ path, engine: { error: error.message } });
      }
    }
    if (value) inspect(value);
    else setInspection(null);
    if (verifyingGame && verifyingGame.path !== value) inspect(verifyingGame.path);
    return () => { active = false; clearTimeout(timer); };
  }, [value, verifying, hostVerification?.digest, verifyingGame?.path]);
  async function verifyHost() {
    setVerifying(value);
    try {
      const engine = await window.toolkit.call("games.verifyHost", { path: value });
      if (!alive.current) return;
      setInspection(previous => previous?.path === value ? { path: value, engine } : previous);
      refreshGame(value, engine);
    } catch (error) {
      if (alive.current) report(error);
    } finally {
      if (alive.current) setVerifying("");
    }
  }
  async function discover() {
    return discoverFrom();
  }
  async function discoverFrom(roots) {
    setBusy(true);
    try {
      const result = await window.toolkit.call(
        "games.discover",
        roots?.length ? { roots } : {},
      );
      if (!alive.current) return;
      setGames(result.games);
      const source = roots?.length ? "所选目录下" : "本机安装目录下";
      if (result.games.length === 1 && roots?.length) {
        change(result.games[0].path);
        setMessage(`已从所选目录找到并选择 ${result.games[0].version}。`);
      } else {
        setMessage(
          result.games.length
            ? `${source}找到 ${result.games.length} 个版本，请在下方选择。`
            : `${source}没有找到 Minecraft.Windows.exe，请选择 MCStudioDownload 或其下的游戏目录。`,
        );
      }
      if (result.warnings.length)
        setMessage((old) => old + "\n" + result.warnings.join("\n"));
    } catch (error) {
      if (alive.current) report(error);
    } finally {
      if (alive.current) setBusy(false);
    }
  }
  async function pickInstallDirectory() {
    try {
      const directory = await window.toolkit.call("files.directory");
      if (directory) await discoverFrom([directory]);
    } catch (error) {
      if (alive.current) report(error);
    }
  }
  return (
    <div className="discovery-row">
      <Button disabled={busy} onClick={discover}>
        {busy ? "正在查找…" : "查找已安装版本"}
      </Button>
      <Button disabled={busy} onClick={pickInstallDirectory}>
        选择安装目录
      </Button>
      <Field label="版本筛选">
        <Select value={scope} onChange={setScope} options={[
            { value: "auto", label: "自动联机：显示已验证及可探测版本" },
            { value: "host", label: "独立主机：仅显示已验证版本" },
          { value: "all", label: "普通启动：显示全部版本" },
        ]} />
      </Field>
      {!!games.length && (
        <Field label="发现结果">
          <Select
            value={value}
            placeholder="请选择游戏版本"
            options={visibleGames.map((game) => ({
              value: game.path,
              label: `${game.engineVersion || game.version} · ${profileLabel(game.engineProfile)} · ${game.path}`,
            }))}
            onChange={change}
          />
        </Field>
      )}
      {!busy && games.length > 0 && !visibleGames.length && (
        <p className="muted">当前筛选下没有可用版本，可切换到“普通启动”查看已安装程序。</p>
      )}
      {value && (
        <p className="muted" role="status">
          当前选择：{!current ? "正在校验版本…" : current.error || (current.version
            ? `${current.version} · ${profileLabel(current.profile)}`
            : "未验证构建；保留手动启动，不能自动联机。")}
        </p>
      )}
      {current && !current.error && independentWorlds !== undefined && (
        <p className="muted notice-text" role="status">
          {hostHint(current.profile, independentWorlds, customLauncher, progress)}
        </p>
      )}
      {canVerify && verification && verification.status !== "passed" && <>
        <Button disabled={gameBusy || !!verifying || !!hostVerification || !!progress} onClick={verifyHost}>
          {progress ? "正在验证…" : verification.status === "failed" ? "重新验证" : "立即验证"}
        </Button>
        {gameBusy && !progress && <span className="muted">请在游戏全部退出后再单独验证。</span>}
      </>}
      {matrix.length > 0 && (
        <details className="engine-capabilities">
          <summary>查看已登记游戏版本的能力</summary>
          <p className="muted">下表只列出内置登记的构建。本机实测结果单独显示在版本选择中。独立主机和独立来宾需要内置启动器。</p>
          <table>
            <thead><tr><th>游戏版本</th><th>自动入房</th><th>独立主机</th><th>独立来宾</th></tr></thead>
            <tbody>{matrix.map(p => (
              <tr key={p.digest}>
                <td>{p.version}</td>
                <td>{p.autoJoin ? "已验证" : "待验证"}</td>
                <td>{p.isolatedHost ? "已验证" : "待验证"}</td>
                <td>{p.isolatedClient ? "已验证" : "待验证"}</td>
              </tr>
            ))}</tbody>
          </table>
        </details>
      )}
      {message && (
        <p className="muted" role="status">
          {message}
        </p>
      )}
    </div>
  );
}

export function ConfigExtras({ form, change, profileOnly = false }) {
  const experiments = [
    ["data_driven_biomes", "自定义生物群系"],
    ["upcoming_creator_features", "即将推出的创作者功能"],
    ["experimental_creator_cameras", "实验性摄像机"],
    ["gametest", "GameTest"],
    ["deferred_technical_preview", "延迟渲染技术预览"],
  ];
  return (
    <>
      <Section title="更多运行选项">
        <div className="checks">
          {[
            ["do_weather_cycle", "天气变化"],
            ["do_daylight_cycle", "昼夜循环"],
            ["auto_hot_reload_shaders", "自动热更新 Shader"],
            ["auto_hot_reload_materials", "自动热更新材质"],
            ["auto_hot_reload_particles", "自动热更新粒子"],
          ]
            .filter(
              ([key]) =>
                !profileOnly ||
                !["do_weather_cycle", "do_daylight_cycle"].includes(key),
            )
            .map(([key, label]) => (
              <label className="check-row" key={key}>
                <input
                  type="checkbox"
                  checked={form[key]}
                  onChange={(e) => change(key, e.target.checked)}
                />
                {label}
              </label>
            ))}
        </div>
        <Field label="游戏日志协议">
          <Select
            value={form.log_protocol}
            options={[
              { value: 0, label: "标准输出" },
              { value: 1, label: "Safaia（实验性）" },
            ]}
            onChange={(value) => change("log_protocol", value)}
          />
        </Field>
      </Section>
      {!profileOnly && (
        <Section
          title="实验性功能"
          description="这些选项交给 MCDK 创建或部署测试世界时使用；现有世界的实际效果需在游戏内核对。"
        >
          <label className="check-row">
            <input
              type="checkbox"
              checked={form.experiment_options !== undefined}
              onChange={(e) =>
                change("experiment_options", e.target.checked ? {} : undefined)
              }
            />
            配置实验性功能
          </label>
          {form.experiment_options !== undefined && (
            <div className="checks">
              {experiments.map(([key, label]) => (
                <label className="check-row" key={key}>
                  <input
                    type="checkbox"
                    checked={form.experiment_options[key] ?? false}
                    onChange={(e) =>
                      change("experiment_options", {
                        ...form.experiment_options,
                        [key]: e.target.checked,
                      })
                    }
                  />
                  {label}
                </label>
              ))}
            </div>
          )}
        </Section>
      )}
    </>
  );
}
