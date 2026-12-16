import React, {useEffect, useRef, useState} from "react";
import {channels, views, modes, items, sampleTrack, editFrame, round, clamp} from "../../../shared/action-design.cjs";
import {actionView} from "./action-scene.js";

const names = {
  third:"第三人称",first:"第一人称",camera:"镜头",fov:"视野增量",offset:"镜头位移",
  position:"位移",rotation:"旋转",scale:"缩放",root:"全身",body:"躯干",waist:"腰部",head:"头部",
  rightArm:"右臂",leftArm:"左臂",rightLeg:"右腿",leftLeg:"左腿",rightItem:"主手物品",leftItem:"副手物品",
  linear:"线性",smooth:"平滑",step:"阶跃",none:"空手",block:"方块",map:"地图",crystal:"晶石",
  marker:"标记",particle:"粒子",sound:"音效"
};
const title = key => key.split(".").map(k=>names[k]).join(" · ");
const label = key => key.split(".").slice(1).map(k=>names[k]).join(" ");
export function Choice({name,value,values,onChange}) {
  return <select aria-label={name} value={value} onChange={e=>onChange(e.target.value)}>
    {values.map(v=><option key={v} value={v}>{names[v]}</option>)}
  </select>;
}
export function Field({name,value,change,text=false,step=.01}) {
  const [raw,setRaw] = useState(null);
  function commit() {
    if (raw !== null && raw.trim() && (text || Number.isFinite(Number(raw)))) {
      const v = text ? raw.trim() : Number(raw);
      if (v !== value) change(v);
    } else if (raw === "" && text) change("");
    setRaw(null);
  }
  return <label>{name}<input aria-label={name} type={text?"text":"number"} step={text?undefined:step}
    value={raw ?? value} onChange={e=>setRaw(e.target.value)} onBlur={commit}
    onKeyDown={e=>{if(e.key==="Enter") e.target.blur(); if(e.key==="Escape") setRaw(null);}}/></label>;
}

export function View({first=false,frame}) {
  const canvas=useRef(), view=useRef(), pose=useRef(frame);
  const [error,setError]=useState("");
  pose.current=frame;
  useEffect(()=>{
    try { view.current=actionView(canvas.current,first); }
    catch(e) {setError("三维视口初始化失败 · "+e.message);return;}
    const el=canvas.current;
    const observer=new ResizeObserver(()=>view.current?.update(pose.current,el.clientWidth,el.clientHeight));
    observer.observe(el);
    return ()=>{observer.disconnect();view.current.dispose();view.current=null;};
  },[first]);
  useEffect(()=>{const el=canvas.current;view.current?.update(frame,el.clientWidth,el.clientHeight);},[frame]);
  const name=first?"第一人称":"第三人称";
  return <div className="act-view">
    <canvas ref={canvas} aria-label={name+"预览"}/>
    <b>{name}</b>
    {error && <p role="alert">{error}</p>}
    {first?<small>FOV {frame.fov.toFixed(1)}°　Y {frame.offset[1].toFixed(2)}</small>:
      <button onClick={()=>view.current?.reset()}>复位视角</button>}
  </div>;
}

function Curve({a,track,time,seek}) {
  const rows=a.tracks[track] || [], axisCount=sampleTrack(a,track,time).length;
  const values=[...Array.from({length:101},(_,i)=>sampleTrack(a,track,a.duration*i/100)),...rows.map(f=>f.slice(1))];
  const low=Math.min(0,...values.flat()), high=Math.max(0,...values.flat());
  const y=v=>80-(v-low)*68/(high-low||1);
  return <svg className="act-curve" viewBox="0 0 240 92" preserveAspectRatio="none" aria-label="轨道曲线"
    onPointerDown={e=>{e.currentTarget.setPointerCapture(e.pointerId);seek(timeAt(e,a));}}
    onPointerMove={e=>{if(e.currentTarget.hasPointerCapture(e.pointerId)) seek(timeAt(e,a));}}>
    <path d={"M0 "+y(0)+" H240"} stroke="currentColor" opacity=".3"/>
    {Array.from({length:axisCount},(_,i)=><g key={i} fill={["#f47872","#26b598","#559efa"][i]}>
      <polyline fill="none" stroke={["#f47872","#26b598","#559efa"][i]} strokeWidth="1.8"
        points={values.slice(0,101).map((v,j)=>j*2.4+","+y(v[i])).join(" ")}/>
      {rows.map(f=><circle key={f[0]} cx={240*f[0]/a.duration} cy={y(f[i+1])} r="2.8"/>)}
    </g>)}
    <path d={"M"+(240*time/a.duration)+" 0 V92"} stroke="currentColor"/>
  </svg>;
}
function timeAt(e,a) {
  const rect=e.currentTarget.getBoundingClientRect();
  return clamp(round((e.clientX-rect.left)/rect.width*a.duration),0,a.duration);
}
export function TrackEditor({a,track,time,seek,select,update}) {
  const [view,bone,type]=track.split(".");
  const values=sampleTrack(a,track,time);
  const atKey = a.tracks[track]?.some(f=>f[0]===time);
  const set = v=>update(editFrame(a,track,time,v));
  return <>
    <div className="act-fields">
      <Choice name="视角轨道" value={view} values={["third","first","camera"]} onChange={v=>select(v==="camera"?"camera.fov":v+".rightArm.rotation")}/>
      {view==="camera"?<Choice name="镜头轨道" value={bone} values={["fov","offset"]} onChange={k=>select("camera."+k)}/>:
        <Choice name="骨骼" value={bone} values={views[view]} onChange={b=>select([view,b,type].join("."))}/>}
      {type && <Choice name="变换" value={type} values={channels} onChange={c=>select([view,bone,c].join("."))}/>}
      <Choice name="轨道插值" value={a.easing[track]||"linear"} values={modes} onChange={v=>update({easing:{...a.easing,[track]:v}})}/>
    </div>
    <Curve {...{a,track,time,seek}}/>
    <div className="act-line"><strong>{label(track)}</strong><span>{type==="position"?"像素":type==="scale"?"倍率":bone==="offset"?"格":"度"}</span></div>
    <div className="act-vector">{values.map((v,i)=><Field key={track+i} name={values.length===1?"FOV 增量":"XYZ"[i]} value={v} change={n=>set(values.map((x,j)=>j===i?n:x))}/>)}</div>
    <div className="act-line">
      <button className="primary" onClick={()=>set(values)} disabled={atKey}>插入关键帧</button>
      <button disabled={!atKey} onClick={()=>set(null)}>删除帧</button>
    </div>
    <p>改数值会在当前时间写入帧。拖动时间轴上的菱形可移动帧。</p>
    {["right","left"].map(side=>{
      const hand=a.hands[side], name=side==="right"?"主手":"副手";
      const change=patch=>update({hands:{...a.hands,[side]:{...hand,...patch}}});
      return <div className="act-line" key={side}>
        <label><input type="checkbox" checked={hand.show} onChange={e=>change({show:e.target.checked})}/>{name}手臂</label>
        <Choice name={name+"预览物品"} values={items} value={hand.item} onChange={item=>change({item})}/>
      </div>;
    })}
    <p>手臂开关用于第一人称。物品为预览替身，游戏使用实际装备。</p>
  </>;
}
export function Events({a,time,seek,update}) {
  const [type,setType]=useState("marker"), [name,setName]=useState("");
  const apply=events=>update({events:[...events].sort((x,y)=>x.time-y.time)});
  return <>
    <strong>时间事件 · {time.toFixed(3)} s</strong>
    <Choice name="事件类型" values={["marker","sound","particle"]} value={type} onChange={setType}/>
    <input aria-label="事件名称" value={name} onChange={e=>setName(e.target.value)} placeholder={{marker:"自定义标记",particle:"effects/example.json",sound:"random.levelup"}[type]}/>
    <button className="primary" disabled={!name.trim()} onClick={()=>{if(apply([...a.events,{time,type,name:name.trim()}]))setName("");}}>加入事件</button>
    <p>预览时标记触发时刻。音效与粒子由游戏端按资源名播放。</p>
    {a.events.map((e,i)=>{
      const change=patch=>apply(a.events.map((f,j)=>j===i?{...f,...patch}:f));
      return <div className="act-event" key={i+"-"+e.time}>
        <div className="act-line"><button onClick={()=>seek(e.time)}>{names[e.type]} · {e.time} s</button>
        <button onClick={()=>apply(a.events.filter((_,j)=>j!==i))}>移除</button></div>
        <Field name="时间" value={e.time} change={time=>change({time})}/>
        <Field name="名称" text value={e.name} change={name=>change({name})}/>
      </div>;
    })}
  </>;
}

export function Timeline({a,time,seek,track,select,update,openEvents}) {
  const drag=useRef(null);
  const keys=Array.from(new Set([...Object.keys(a.tracks),track])).sort();
  const pct=t=>100*t/a.duration+"%";
  function move(e,key) {
    const from=drag.current;
    drag.current=null;
    if (!from || from.key!==key || Math.abs(e.clientX-from.x)<3) return;
    const to=timeAt(e,a);
    if (a.tracks[key].some(f=>f[0]===to)) return;
    const next=editFrame(editFrame(a,key,from.frame[0],null),key,to,from.frame.slice(1));
    if (update(next)) seek(to);
  }
  return <div className="act-timeline">
    <div className="act-row act-ruler"><span>动作时间 · 秒</span>
      <div onPointerDown={e=>seek(timeAt(e,a))}>{[0,.25,.5,.75,1].map(p=><small key={p}>{round(a.duration*p)}</small>)}</div></div>
    {[...keys,"events"].map(key=>{
      const events=key==="events";
      const frames=events?a.events.map(e=>[e.time,e.name]):a.tracks[key]||[];
      const pick=()=>events?openEvents():select(key);
      return <div className="act-row" key={key} data-track={key.split(".")[0]} data-selected={key===track}>
        <button onClick={pick}>{events?"事件":title(key)}</button>
        <div onPointerDown={e=>{
          const frame=frames[Number(e.target.dataset.index)];
          pick(); e.currentTarget.setPointerCapture(e.pointerId);
          drag.current=frame && !events ? {frame,key,x:e.clientX} : null;
          seek(frame?frame[0]:timeAt(e,a));
        }} onPointerMove={e=>{if(e.currentTarget.hasPointerCapture(e.pointerId)&&(!drag.current||Math.abs(e.clientX-drag.current.x)>=3))seek(timeAt(e,a));}}
          onPointerUp={e=>move(e,key)} onPointerCancel={()=>{drag.current=null;}}>
          <i style={{left:pct(time)}}/>
          {frames.map((f,i)=><button data-index={i} key={i} aria-label={(events?f[1]:title(key))+" "+f[0]+" 秒"} title={f.join(" · ")}
            style={{left:pct(f[0])}} onClick={e=>{if(!e.detail){pick();seek(f[0]);}}}/>)}
        </div>
      </div>;
    })}
  </div>;
}
