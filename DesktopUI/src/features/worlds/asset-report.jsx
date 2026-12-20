import React, { useState } from "react";
import { Button, ErrorBox, Field, Select } from "../../app/ui.jsx";

const reasons = {
  empty_resource_path:"资源路径为空", missing_resource_reference:"找不到资源引用",
  invalid_png:"图片损坏", png_decode_limit:"图片过大，未解压验证",
  png_trailing_data:"图片末尾含额外数据", image_format_mismatch:"扩展名与图片格式不一致",
  invalid_json:"文件无法解析", asset_scan_failed:"无法安全扫描资源目录",
  atlas_frame_out_of_bounds:"图集裁切超出图片范围",
  missing_entities_directory:"行为包根目录缺少 entities/ 目录",
};

export function AssetReport({ worldId }) {
  const [report,setReport] = useState(null);
  const [error,setError] = useState("");
  const [checking, setChecking] = useState(false);
  const [pack, setPack] = useState("");
  const [filter, setFilter] = useState("all");
  const [limit, setLimit] = useState(60);
  async function inspect() {
    setChecking(true);
    setReport(null); setError(""); setPack(""); setFilter("all"); setLimit(60);
    try {
      setReport(await window.toolkit.call("worlds.inspect-assets", {worldId}));
    } catch (reason) {
      setError(reason.message);
    } finally {
      setChecking(false);
    }
  }
  const missing = report?.warnings.filter(item => item.type === "missing_entities_directory") || [];
  const filters = [{value:"all",label:"全部"},{value:"error",label:"错误"},{value:"warning",label:"提示"}];
  if (missing.length) filters.push({value:"missing_entities_directory",label:"缺少 entities/ 目录"});
  const rows = report ? [
    ...report.errors.map(item => ({...item, severity:"error"})),
    ...report.warnings.map(item => ({...item, severity:"warning"})),
  ].filter(row => (!pack || row.pack === pack) && (filter === "all" || row.severity === filter || row.type === filter)) : [];
  return <section className="section" aria-label="资源诊断">
    <h2>资源诊断</h2>
    <p>按绑定配置检查启用的内置包和外部模组，包括图片、资源引用和行为包的 entities/ 目录。启动存档时不会自动检查。</p>
    <Button primary disabled={checking} onClick={inspect}>{checking ? "检查中…" : report || error ? "重新检查" : "开始检查"}</Button>
    <ErrorBox>{error}</ErrorBox>
    {checking && <p role="status">正在检查启用的资源…</p>}
    {report && <>
      <p role="status">{report.profileName} · {report.packs.length} 个包 · {report.errors.length} 项错误 · {report.warnings.length} 项提示</p>
      {missing.length > 0 && <p><strong>{missing.length} 个行为包缺少 entities/ 目录。</strong>{missing[0].reason}</p>}
      <details><summary>查看资源来源及文件统计</summary>
        {report.packs.map(item => <p key={item.root} className="break-all"><strong>{item.label}</strong> · {item.files} 个文件 · {item.pngs} 张 PNG · {item.references} 个引用<br/>{item.root}</p>)}
      </details>
      <Field label="资源包"><Select value={pack} options={[{value:"",label:"所有来源"},...report.packs.map(p=>({value:p.label,label:p.label}))]} onChange={value=>{setPack(value);setLimit(60);}}/></Field>
      <Field label="检查结果"><Select value={filter} options={filters} onChange={value=>{setFilter(value);setLimit(60);}}/></Field>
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
