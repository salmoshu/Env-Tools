// Kimi 品牌规范的自定义下拉框（docs：Brand/12-下拉框与弹出菜单.md）。
// 触发器沿用原生 select 的形态（30–32px 高、1px 细边、8px 圆角 + 16px 灰色
// caret）；点击展开的浮层按规范实现：容器 12px 圆角 + 4px 内边距 + 0.5px
// 细边 + 弥散阴影，菜单项 36px 高 + 10px 圆角，hover Fills-F1，选中项唯一
// 彩色元素为品牌蓝对勾——替换浏览器默认菜单，观感与 AgentAccountPicker 一致。
import { useEffect, useLayoutEffect, useRef, useState } from "react";

function Chevron() {
  return (
    <svg className="kselect-caret" width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path d="m6 9 6 6 6-6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function Check() {
  return (
    <svg className="kselect-check" width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path d="M20 6 9 17l-5-5" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

export default function Select({ value, onChange, options, className = "", ariaLabel, align = "left", disabled = false, onOpenChange = undefined }) {
  const entries = (options || []).map((option) =>
    Array.isArray(option) ? { value: option[0], label: option[1] } : option);
  const selected = entries.find((entry) => entry.value === value) || entries[0];
  const [open, setOpen] = useState(false);
  const [openUp, setOpenUp] = useState(false);
  const [highlight, setHighlight] = useState(0);
  const rootRef = useRef(null);
  const buttonRef = useRef(null);
  const listRef = useRef(null);

  useLayoutEffect(() => {
    if (!open) return;
    const rect = buttonRef.current?.getBoundingClientRect();
    const menuHeight = Math.min(280, entries.length * 36 + 10);
    setOpenUp(Boolean(rect && rect.bottom + menuHeight > window.innerHeight && rect.top > menuHeight));
    const selectedIndex = entries.findIndex((entry) => entry.value === selected?.value && !entry.disabled);
    setHighlight(selectedIndex >= 0 ? selectedIndex : Math.max(0, entries.findIndex((entry) => !entry.disabled)));
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    onOpenChange?.(open);
  }, [open, onOpenChange]);

  useEffect(() => {
    if (disabled && open) setOpen(false);
  }, [disabled, open]);

  useEffect(() => {
    if (!open) return;
    const onDocMouseDown = (event) => {
      if (!rootRef.current?.contains(event.target)) setOpen(false);
    };
    document.addEventListener("mousedown", onDocMouseDown);
    return () => document.removeEventListener("mousedown", onDocMouseDown);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    listRef.current?.querySelector('[data-highlight="1"]')?.scrollIntoView({ block: "nearest" });
  }, [open, highlight]);

  const choose = (entry) => {
    // 选中即关闭（含"全部 Agent"等重复选中当前值的场景），并避免聚焦触发整页滚动
    if (!entry || entry.disabled) return;
    onChange?.(entry.value);
    setOpen(false);
    buttonRef.current?.focus({ preventScroll: true });
  };

  const moveHighlight = (current, delta) => {
    if (!entries.length) return 0;
    let next = current;
    for (let count = 0; count < entries.length; count++) {
      next = (next + delta + entries.length) % entries.length;
      if (!entries[next].disabled) return next;
    }
    return current;
  };

  const onKeyDown = (event) => {
    if (disabled) return;
    if (!open) {
      if (event.key === "ArrowDown" || event.key === "ArrowUp" || event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        setOpen(true);
      }
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      setOpen(false);
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      setHighlight((prev) => moveHighlight(prev, event.key === "ArrowDown" ? 1 : -1));
    } else if (event.key === "Home" || event.key === "End") {
      event.preventDefault();
      const enabled = entries.map((entry, index) => entry.disabled ? -1 : index).filter((index) => index >= 0);
      if (enabled.length) setHighlight(event.key === "Home" ? enabled[0] : enabled.at(-1));
    } else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      choose(entries[highlight]);
    }
  };

  return (
    <div className={`kselect${open ? " open" : ""}`} ref={rootRef} onKeyDown={onKeyDown}>
      <button
        type="button"
        ref={buttonRef}
        className={`kselect-trigger${className ? ` ${className}` : ""}`}
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        disabled={disabled}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="kselect-label">{selected ? selected.label : ""}</span>
        <Chevron />
      </button>
      {open ? (
        <div className={`kselect-menu${openUp ? " up" : ""}${align === "right" ? " right" : ""}`} role="listbox" ref={listRef}>
          {entries.map((entry, index) => (
            <button
              type="button"
              role="option"
              aria-selected={entry.value === selected?.value}
              disabled={entry.disabled}
              data-highlight={index === highlight ? "1" : undefined}
              key={String(entry.value)}
              className={`kselect-item${entry.value === selected?.value ? " selected" : ""}${index === highlight ? " active" : ""}`}
              onMouseEnter={() => { if (!entry.disabled) setHighlight(index); }}
              onClick={() => choose(entry)}
            >
              <span className="kselect-item-label">{entry.label}</span>
              {entry.value === selected?.value ? <Check /> : null}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}
