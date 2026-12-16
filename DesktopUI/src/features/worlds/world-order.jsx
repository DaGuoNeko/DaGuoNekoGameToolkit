import React, { useEffect, useRef, useState } from "react";
import { Button, Icon } from "../../app/ui.jsx";

const dragType = "application/x-dgn-world-order";

export function useWorldOrder({ items, revision, disabled, onSort, onDelete, trash }) {
  const ids = items.map(item => item.id);
  const [checked, setChecked] = useState(new Set());
  const anchor = useRef(null);
  const drag = useRef(null);
  const [marker, setMarker] = useState(null);
  const selected = ids.filter(id => checked.has(id));
  const all = selected.length === ids.length;
  const locked = disabled || !revision || ids.length < 2;
  const visibleKey = ids.join(",");

  function reset() {
    drag.current = null;
    setMarker(null);
  }
  useEffect(() => {
    reset();
    if (!ids.includes(anchor.current)) anchor.current = null;
    setChecked(previous => {
      const keep = ids.filter(id => previous.has(id));
      return keep.length === previous.size ? previous : new Set(keep);
    });
  }, [visibleKey, revision]);

  function toggle(id, range) {
    const next = new Set(checked);
    const start = ids.indexOf(anchor.current), end = ids.indexOf(id);
    if (range && start >= 0) {
      for (const item of ids.slice(Math.min(start, end), Math.max(start, end) + 1)) next.add(item);
    } else {
      if (checked.has(id)) next.delete(id);
      else next.add(id);
      anchor.current = id;
    }
    setChecked(next);
  }
  function selectAll(value) {
    anchor.current = null;
    setChecked(new Set(value ? ids : []));
  }
  function onKeyDown(event) {
    if (event.target.closest("input:not([type=checkbox]), textarea, [contenteditable], dialog")) return;
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "a") {
      event.preventDefault();
      selectAll(true);
    } else if (event.key === "Escape" && !drag.current) selectAll(false);
  }
  function step(direction) {
    const next = [...ids];
    // 每个连续选区移动一格，已到边界的选区留在原位。
    for (let i = direction > 0 ? ids.length - 2 : 1; i >= 0 && i < ids.length; i -= direction) {
      const to = i + direction;
      if (checked.has(next[i]) && !checked.has(next[to])) [next[i], next[to]] = [next[to], next[i]];
    }
    if (!locked && next.some((id, i) => id !== ids[i])) onSort(next);
  }
  function move(group, target, after) {
    if (locked || group.has(target)) return;
    const rest = ids.filter(id => !group.has(id));
    const at = rest.indexOf(target);
    if (at < 0) return;
    rest.splice(at + Number(after), 0, ...ids.filter(id => group.has(id)));
    if (rest.some((id, i) => id !== ids[i])) onSort(rest);
  }
  // 只接受本页面发起的排序，外部拖入文件仍交给 FileDropZone。
  function destination(event, id) {
    const source = drag.current;
    if (locked || !source || source.revision !== revision || source.visibleKey !== visibleKey ||
        !event.dataTransfer.types.includes(dragType) || source.group.has(id)) return;
    const el = event.currentTarget;
    const box = el.getBoundingClientRect();
    const across = el.parentElement.clientWidth > box.width * 1.5;
    const delta = across ? event.clientX - box.left - box.width / 2 : event.clientY - box.top - box.height / 2;
    const after = Math.abs(delta) < 2 ? ids.indexOf(source.id) < ids.indexOf(id) : delta > 0;
    const edge = across ? (after ? "right" : "left") : (after ? "bottom" : "top");
    return { id, edge, after };
  }
  function rowProps(id) {
    return {
      className: "world-card" + (checked.has(id) ? " selected" : ""),
      tabIndex: -1,
      "data-drop": marker?.id === id ? marker.edge : undefined,
      draggable: !locked,
      onClick(event) {
        if (event.target.closest("input, button, label, a")) return;
        event.currentTarget.focus({ preventScroll: true });
        toggle(id, event.shiftKey);
      },
      onDragStart(event) {
        if (locked || event.target.closest("input, .world-card-actions")) {
          event.preventDefault();
          return;
        }
        const group = checked.has(id) ? new Set(selected) : new Set([id]);
        drag.current = { id, group, revision, visibleKey };
        event.dataTransfer.effectAllowed = "move";
        event.dataTransfer.setData(dragType, "move");
      },
      onDragOver(event) {
        const target = destination(event, id);
        if (!target) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "move";
        if (marker?.id !== id || marker.edge !== target.edge) setMarker(target);
      },
      onDragLeave(event) {
        if (!event.currentTarget.contains(event.relatedTarget)) setMarker(null);
      },
      onDrop(event) {
        const target = destination(event, id);
        if (!target) return;
        event.preventDefault();
        event.stopPropagation();
        move(drag.current.group, id, target.after);
        reset();
      },
      onDragEnd: reset,
    };
  }
  function controls(w) {
    return <div className="world-pick">
      <span className="world-grip" title="拖动排序，勾选多项可一起移动">
        <Icon name="grip" size={16} />
      </span>
      <input type="checkbox" aria-label={"选择存档 " + w.name} checked={checked.has(w.id)}
        onChange={event => toggle(w.id, event.nativeEvent.shiftKey)} />
    </div>;
  }
  const canStep = direction => !locked && ids.some((id, i) =>
    checked.has(id) && ids[i + direction] && !checked.has(ids[i + direction]));
  const toolbar = !!ids.length && (
    <div className="world-selection" role="group" aria-label="存档多选">
      <label>
        <input type="checkbox" aria-label="全选当前存档" checked={all}
          ref={el => { if (el) el.indeterminate = !!selected.length && !all; }}
          onChange={() => selectAll(!all)} />
        {selected.length ? "已选 " + selected.length : "全选"}
      </label>
      {!!selected.length && <>
        <Button compact icon="up" disabled={!canStep(-1)} onClick={() => step(-1)}>上移所选存档</Button>
        <Button compact icon="down" disabled={!canStep(1)} onClick={() => step(1)}>下移所选存档</Button>
        <Button danger icon="trash" disabled={disabled} onClick={() => onDelete(items.filter(w => checked.has(w.id)))}>
          {trash ? "永久删除所选" : "删除所选"}
        </Button>
        <Button compact icon="close" onClick={() => selectAll(false)}>取消选择</Button>
      </>}
    </div>
  );
  return { toolbar, rowProps, controls, toggle, onKeyDown };
}
