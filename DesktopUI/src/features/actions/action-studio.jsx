import React, { useEffect, useRef, useState } from "react";
import { action, sample, validateProject, clamp, round, defaults } from "../../../shared/action-design.cjs";
import { useWorkspaceState } from "../../app/workspaces.jsx";
import { View, Field, TrackEditor, Events, Timeline } from "./action-tracks.jsx";
import "./action-studio.css";

const call = (method,args={}) => window.toolkit.call(method,args);
const op = status => ({instanceId:status.instanceId,requestId:crypto.randomUUID(),confirmed:true});
const initialTrack = "first.rightArm.rotation";
function nextId(rows) {
  let n=1;
  while(rows.some(a=>a.id==="action_"+n)) n++;
  return "action_"+n;
}
function resize(a,duration) {
  const rescale=t=>round(t*duration/a.duration);
  return {duration, fadeIn:rescale(a.fadeIn), fadeOut:rescale(a.fadeOut),
    events:a.events.map(e=>({...e,time:rescale(e.time)})),
    tracks:Object.fromEntries(Object.entries(a.tracks).map(([k,frames])=>[k,frames.map(([t,...v])=>[rescale(t),...v])]))};
}

export function ActionStudio({onDirty}) {
  const [doc,setDoc]=useWorkspaceState("action.design",null);
  const [index,setIndex]=useState(0), [track,setTrack]=useState(initialTrack);
  const [panel,setPanel]=useState("轨道"), [time,setTime]=useState(0), [playing,play]=useState(false);
  const [notice,say]=useState(""), [error,fail]=useState(""), [busy,lock]=useState(false);
  const [query,search]=useState(""), [target,setTarget]=useState(""), [clients,setClients]=useState([]);
  const [view,setView]=useState("双视角"), [sourceView,setSource]=useState("auto");
  const [copyId,copyFrom]=useState("");
  const [baseFov,setFov]=useState(70), [cue,setCue]=useState("");
  const [confirmReload,setConfirmReload]=useState(false);
  const pending=useRef(false);
  const dirty=doc && doc.project!==doc.saved;
  useEffect(()=>{onDirty(Boolean(dirty));},[dirty,onDirty]);
  const rows=doc?.project.actions || [], a=rows[index];
  const client=clients.find(c=>c.sessionId===target);
  const seek=t=>{play(false);setTime(clamp(t,0,a?.duration||0));setCue("");};
  function choose(i) {
    seek(0);setIndex(i);setTrack(initialTrack);setPanel("轨道");say("");fail("");
  }
  async function run(fn) {
    if(pending.current)return;
    pending.current=true;lock(true);play(false);say("");fail("");
    try {await fn();} catch(e){fail(e.message);} finally {pending.current=false;lock(false);}
  }
  function load() {
    return run(async()=>{
      const {project,revision}=await call("actions.read");
      setDoc({project,revision,saved:project,past:[],future:[]});choose(0);
      search("");setConfirmReload(false);
    });
  }
  useEffect(()=>{if(!doc)load();},[]);
  useEffect(()=>{
    if (!a || !playing) return;
    const start=performance.now(), origin=time>=a.duration?0:time;
    let id,previous=origin===0?-1:origin;
    const tick=now=>{
      const elapsed=origin+(now-start)*a.speed/1000;
      const at=a.loop?elapsed%a.duration:Math.min(a.duration,elapsed);
      const fired=a.events.filter(e=>at<previous?e.time>previous||e.time<=at:e.time>previous&&e.time<=at);
      if(fired.length)setCue(fired.map(e=>e.name).join(" · "));
      previous=at;setTime(round(at));
      if(!a.loop&&at>=a.duration)play(false);
      else id=requestAnimationFrame(tick);
    };
    id=requestAnimationFrame(tick);
    return ()=>cancelAnimationFrame(id);
  },[a,playing]);

  function commit(actions,i=index) {
    try {
      const project=validateProject({format:1,actions});
      setDoc({...doc,project,past:[...doc.past,doc.project].slice(-40),future:[]});
      if(i!==index)choose(i);
      else seek(Math.min(time,actions[i].duration));
      fail("");say("");setConfirmReload(false);
      return true;
    } catch(e){fail(e.message);return false;}
  }
  const update=patch=>commit(rows.map((row,i)=>i===index?{...row,...patch}:row));
  function history(back) {
    const from=back?"past":"future", to=back?"future":"past";
    const project=doc[from].at(-1);
    if(!project)return;
    setDoc({...doc,project,[from]:doc[from].slice(0,-1),[to]:[...doc[to],doc.project].slice(-40)});
    choose(Math.min(index,project.actions.length-1));search("");
  }
  function save() {
    return run(async()=>{
      const status=await call("automation.status");
      const result=await call("actions.save",{...op(status),revision:doc.revision,project:doc.project});
      setDoc({...doc,saved:doc.project,revision:result.revision});
      say(result.backup?"已保存，已备份上一版":"已保存动作库");
    });
  }
  function append(list) {
    const next=[...rows];
    for (const item of list) {
      const id=next.some(r=>r.id===item.id)?nextId(next):item.id;
      const binding=next.some(r=>r.binding===item.binding)?"":item.binding;
      next.push({...item,id,binding,follow:Boolean(binding&&item.follow)});
    }
    search("");return commit(next,rows.length);
  }
  function copyView(view) {
    const other=rows.find(row=>row.id===copyId);
    if(!other||other===a)return;
    const source=resize(other,a.duration);
    const matches=key=>key.startsWith(view+".");
    const keys=Object.keys(source.tracks).filter(matches);
    if(!keys.length){fail("来源动作没有对应轨道");return;}
    const tracks=Object.fromEntries(Object.entries(a.tracks).filter(([k])=>!matches(k)));
    const easing=Object.fromEntries(Object.entries(a.easing).filter(([k])=>!matches(k)));
    for(const key of keys){ tracks[key]=source.tracks[key]; if(other.easing[key])easing[key]=other.easing[key]; }
    if(update({tracks,easing,...(view==="first"?{hands:other.hands}:{})}))say("已按当前时长替换所选轨道，可撤销");
  }
  const importFile=()=>run(async()=>{
    const result=await call("actions.import",{view:sourceView});
    if(result&&append(result.project.actions))say(["已追加 "+result.project.actions.length+" 个动作，重名 ID 已分配新值",...result.warnings].join(" · "));
  });
  const exportFile=()=>run(async()=>{
    const result=await call("actions.export",{revision:doc.revision});
    if(result)say("已导出到 "+result.folder);
  });
  function refresh() {
    return run(async()=>{
      const status=await call("automation.status");
      setClients(status.clients.filter(c=>c.running&&c.worldId&&Number.isInteger(c.generation)).map(c=>({...c,instanceId:status.instanceId})));
      setTarget("");
    });
  }
  function game(method) {
    return run(async()=>{
      const {sessionId,worldId,generation}=client;
      const reply=await call("actions."+method,{sessionId,worldId,generation,...(method==="status"?{}:op(client)),
        ...(method==="play"?{actionId:a.id,revision:doc.revision}:{})});
      if(reply.error)throw Error("动作运行异常 · "+reply.error);
      say((reply.playing?"播放中 · "+reply.actionId+" · "+Number(reply.time).toFixed(2)+" 秒":"已停止")+(reply.nativeHeld?" · 原生手持生效":"")+(reply.following?" · 跟随播放":"")+(reply.revision!==doc.revision?" · 动作包与当前工程版本不同":""));
    });
  }
  if(!a)return <div className="act-studio">{error||"读取动作库…"}{error&&<button onClick={load}>重新读取</button>}</div>;
  const frame=sample(a,time,baseFov);
  const select=key=>{setTrack(key);setPanel("轨道");};
  return <section className="act-studio" aria-label="动作设计工作台" aria-busy={busy}>
    <div className="act-top">
      <strong>{a.name}</strong><span>{dirty?"未保存":doc.revision==="initial"?"内置示例":"已保存"}</span>
      <button disabled={!doc.past.length||busy} onClick={()=>history(true)}>撤销</button>
      <button disabled={!doc.future.length||busy} onClick={()=>history(false)}>重做</button>
      <div className="act-spacer"/>
      <select aria-label="导入视角" value={sourceView} onChange={e=>setSource(e.target.value)}>
        <option value="auto">自动识别</option><option value="third">第三人称</option><option value="first">第一人称</option>
      </select>
      <button disabled={busy} onClick={importFile}>导入</button>
      <button disabled={dirty||busy} title={dirty?"先保存动作库":"导出工程、资源包和行为包"} onClick={exportFile}>导出动作包</button>
      <button className="primary" disabled={busy||(!dirty&&doc.revision!=="initial")} onClick={save}>保存动作库</button>
    </div>
    <div className="act-layout" inert={busy}>
      <aside className="act-library">
        <div className="act-line"><strong>动作库 · {rows.length}</strong><button onClick={()=>append([action(nextId(rows),"新动作")])}>＋ 新建</button></div>
        <input type="search" value={query} aria-label="搜索动作" placeholder="搜索名称或 ID" onChange={e=>search(e.target.value)}/>
        <div className="act-list">{rows.map((row,i)=>(row.name+" "+row.id).toLowerCase().includes(query.toLowerCase())&&
          <button key={row.id} aria-pressed={index===i} onClick={()=>choose(i)}>
            <span>{row.name}</span><small>{row.duration}s</small><small>{row.id}</small>
          </button>)}</div>
        <div className="act-line">
          <button onClick={()=>append([{...a,name:a.name.slice(0,75)+" 副本"}])}>复制</button>
          <button disabled={rows.length===1} onClick={()=>commit(rows.filter((_,i)=>i!==index),Math.min(index,rows.length-2))}>移除</button>
        </div>
        <details><summary>模板与重读</summary>
          {defaults().actions.map(item=><button key={item.id} onClick={()=>append([item])}>＋ {item.name}</button>)}
          <button onClick={()=>dirty?setConfirmReload(true):load()}>重新读取</button>
          {confirmReload&&<><button onClick={load}>丢弃草稿并重读</button><button onClick={()=>setConfirmReload(false)}>取消</button></>}
        </details>
      </aside>
      <div className="act-center">
        <div className="act-views">
          {view!=="第一人称"&&<View frame={frame}/>}
          {view!=="第三人称"&&<View frame={frame} first/>}
        </div>
        <div className="act-transport">
          <button className="primary" onClick={()=>{if(!playing){setCue("");say("");fail("");}play(!playing);}}>{playing?"暂停":"播放"}</button>
          <button onClick={()=>seek(0)}>复位</button>
          <input type="range" aria-label="播放位置" min={0} max={a.duration} step="any" value={time} onChange={e=>seek(Number(e.target.value))}/>
          <Field name="秒" value={time} step={.001} change={seek}/>
          <select aria-label="预览视角" value={view} onChange={e=>setView(e.target.value)}>{["双视角","第三人称","第一人称"].map(v=><option key={v}>{v}</option>)}</select>
        </div>
        <Timeline {...{a,track,time,seek,select,update}} openEvents={()=>setPanel("事件")}/>
      </div>
      <aside className="act-inspector">
        <div className="act-tabs">{["轨道","动作","事件","联调"].map(tab=>
          <button key={tab} aria-pressed={panel===tab} onClick={()=>{setPanel(tab);if(tab==="联调")refresh();}}>{tab}</button>)}</div>
        {panel==="轨道"&&<TrackEditor key={a.id} {...{a,track,time,seek,select,update}}/>}
        {panel==="事件"&&<Events key={a.id} {...{a,time,seek,update}}/>}
        {panel==="动作"&&<>
          <strong>动作属性</strong>
          <Field text name="名称" value={a.name} change={name=>update({name})}/>
          <Field text name="动作 ID" value={a.id} change={id=>update({id})}/>
          <Field text name="关联名" value={a.binding} change={binding=>update({binding})}/>
          <label><input type="checkbox" disabled={!a.binding} checked={!!a.follow} onChange={e=>update({follow:e.target.checked})}/>跟随 NPC 玩家动作</label>
          {a.follow&&<p>按关联名跟随本机玩家的实际进度。已有 NewItem 动作播放时自动让出。</p>}
          <Field name="时长（秒）" value={a.duration} change={v=>update(resize(a,v))}/>
          <p>更改时长会按比例调整所有帧与事件。</p>
          <Field name="播放速度" value={a.speed} step={.1} change={speed=>update({speed})}/>
          <Field name="淡入（秒）" value={a.fadeIn} change={fadeIn=>update({fadeIn})}/>
          <Field name="淡出（秒）" value={a.fadeOut} change={fadeOut=>update({fadeOut})}/>
          <label><input type="checkbox" checked={a.loop} onChange={e=>update({loop:e.target.checked})}/>循环播放</label>
          <Field name="预览基础 FOV" value={baseFov} step={1} change={v=>setFov(clamp(v,30,110))}/>
          <strong>组合轨道</strong>
          <select aria-label="轨道来源动作" value={copyId} onChange={e=>copyFrom(e.target.value)}>
            <option value="">选择已导入的动作</option>
            {rows.filter(row=>row!==a).map(row=><option value={row.id} key={row.id}>{row.name} · {row.id}</option>)}
          </select>
          {["third","first","camera"].map((key,i)=><button key={key} disabled={!copyId||copyId===a.id} onClick={()=>copyView(key)}>替换{["第三人称","第一人称","镜头"][i]}轨道</button>)}
          <p>按当前时长缩放来源关键帧，第一人称会同时复制手部设置。</p>
        </>}
        {panel==="联调"&&<>
          <strong>游戏会话</strong>
          <p>先导出并在测试存档启用同一版 DgnActions 行为包和资源包，再选择已连接的会话。</p>
          <select aria-label="目标会话" value={target} onChange={e=>setTarget(e.target.value)}>
            <option value="">{clients.length?"选择目标会话":"暂无已连接会话"}</option>
            {clients.map(c=><option key={c.sessionId} value={c.sessionId}>{c.worldName} · {c.playerName} · {c.sessionId}</option>)}
          </select>
          {client&&<p>{client.worldId} · 第 {client.generation} 代连接</p>}
          <button onClick={refresh}>刷新会话</button>
          <button className="primary" disabled={!client||dirty} onClick={()=>game("play")}>游戏内播放</button>
          <button disabled={!client} onClick={()=>game("status")}>读取状态</button>
          <button disabled={!client} onClick={()=>game("stop")}>停止游戏动作</button>
          {dirty&&<p>请先保存并更新测试存档中的动作包。</p>}
        </>}
      </aside>
    </div>
    <div className="act-status" role={error?"alert":"status"}>{error||notice||(busy?"处理中…":cue?"触发 · "+cue:"离线预览　·　"+Object.keys(a.tracks).length+" 条轨道　·　"+a.events.length+" 个事件　·　"+a.speed+"×")}</div>
  </section>;
}
