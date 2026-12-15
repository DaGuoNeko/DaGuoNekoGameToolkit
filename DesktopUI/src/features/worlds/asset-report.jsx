import React, { useEffect, useState } from "react";
import { Button, ErrorBox, Field, Select } from "../../app/ui.jsx";

const reasons = {
  empty_resource_path:"资源路径为空", missing_resource_reference:"找不到资源引用",
  invalid_png:"图片损坏", png_decode_limit:"图片过大，未解压验证",
  png_trailing_data:"图片末尾含额外数据", image_format_mismatch:"扩展名与图片格式不一致",
  invalid_json:"文件无法解析", asset_scan_failed:"无法安全扫描资源目录",
  atlas_frame_out_of_bounds:"图集裁切超出图片范围",
};

export function AssetReport({ worldId }) {
  const [report,setReport] = useState(null);
  const [error,setError] = useState("");
  const [version, refresh] = useState(0);
  const [pack, setPack] = useState("");
  const [filter, setFilter] = useState("all");
  const [limit, setLimit] = useState(60);
  useEffect(() => {
    let active = true;
    setReport(null); setError(""); setPack(""); setLimit(60);
    window.toolkit.call("worlds.inspect-assets", {worldId}).then(value => {
      if (active) setReport(value);
    }).catch(reason => { if (active) setError(reason.message); });
    return () => { active = false; };
  }, [worldId,version]);
  const rows = report ? [
    ...report.errors.map(item => ({...item, severity:"error"})),
    ...report.warnings.map(item => ({...item, severity:"warning"})),
  ].filter(row => (!pack || row.pack === pack) && (filter === "all" || row.severity === filter)) : [];
  return <section className="section" aria-label="资源诊断">
    <h2>资源诊断</h2>
    <p>按存档绑定的启动配置检查内置包和外部模组。原版别名、界面占位等提示需要结合游戏日志判断。</p>
    <Button disabled={!report && !error} onClick={() => refresh(version+1)}>重新检查</Button>
    <ErrorBox>{error}</ErrorBox>
    {!report && !error && <p role="status">正在检查启用的资源…</p>}
    {report && <>
      <p role="status">{report.profileName} · {report.packs.length} 个包 · {report.errors.length} 项错误 · {report.warnings.length} 项提示</p>
      <details><summary>查看资源来源及文件统计</summary>
        {report.packs.map(item => <p key={item.root} className="break-all"><strong>{item.label}</strong> · {item.files} 个文件 · {item.pngs} 张 PNG · {item.references} 个引用<br/>{item.root}</p>)}
      </details>
      <Field label="资源包"><Select value={pack} options={[{value:"",label:"所有来源"},...report.packs.map(p=>({value:p.label,label:p.label}))]} onChange={value=>{setPack(value);setLimit(60);}}/></Field>
      <Field label="检查结果"><Select value={filter} options={[{value:"all",label:"全部"},{value:"error",label:"错误"},{value:"warning",label:"提示"}]} onChange={value=>{setFilter(value);setLimit(60);}}/></Field>
      {!rows.length && <p>当前范围没有需要处理的项目。</p>}
      {rows.slice(0,limit).map((row,i)=><p key={i} className="break-all">
        <strong>{row.severity==="error"?"错误":"提示"} · {reasons[row.type] || row.type}</strong>
        <br/>{[row.pack,row.file,row.key,row.value].filter(Boolean).join(" → ")}
        {row.error && <><br/>{row.error}</>}
      </p>)}
      {rows.length>limit && <Button onClick={()=>setLimit(limit+60)}>继续查看剩余 {rows.length-limit} 项</Button>}
    </>}
  </section>;
}
