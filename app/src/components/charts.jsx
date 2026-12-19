// 图表组件：原生 SVG 手绘（零依赖），从 v0.2.0 的 dashboard.js 移植。
// 数据变化时在 effect 里重建 SVG；hover 提示统一走 utils 的全局 tooltip。

import { useEffect, useRef, useState } from "react";
import {
  abbrev, fmtTokens, bindChartClickTooltip, bindChartTooltip, esc, fmt, fmtPct, groupedBarsScale, niceMax, tipRow, tipTitle,
} from "../utils.js";
import { t } from "../i18n.js";

const NS = "http://www.w3.org/2000/svg";

function svgEl(tag, attrs = {}, parent = null) {
  const node = document.createElementNS(NS, tag);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
  if (parent) parent.appendChild(node);
  return node;
}

// 图表构建 + 容器尺寸跟随：卡片铺开/窗口缩放时按新尺寸重绘（rAF 合并抖动）
function useChartBuild(ref, build, deps) {
  useEffect(() => {
    const container = ref.current;
    if (!container) return;
    let raf = 0;
    const run = () => build(container);
    run();
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(run);
    });
    observer.observe(container);
    return () => { observer.disconnect(); cancelAnimationFrame(raf); };
  }, deps);
}

// x 轴缩放只响应 Ctrl+滚轮或右键横向拖动；普通滚轮继续交给页面滚动。
// 窗口右对齐最新数据，返回可见桶数，null = 全部。
function useXAxisZoom(ref, enabled, total, minCount = 4) {
  const [count, setCount] = useState(null);
  const countRef = useRef(null);
  const dragRef = useRef(null);

  const applyCount = (next) => {
    if (next === countRef.current) return;
    countRef.current = next;
    setCount(next);
  };

  const fromWheel = (current, deltaY) => {
    const visible = Math.min(current || total, total);
    if (deltaY < 0) return Math.max(minCount, Math.floor(visible * 0.8));
    const next = Math.max(visible + 1, Math.ceil(visible * 1.25));
    return next >= total ? null : next;
  };

  const fromDrag = (start, deltaX) => {
    // 每 64px 横向位移对应一次 0.8/1.25 缩放，左拖放大、右拖缩小。
    const scaled = start * Math.pow(1.25, deltaX / 64);
    if (scaled >= total) return null;
    return Math.max(minCount, Math.min(total - 1, Math.round(scaled)));
  };

  // 粒度/数据切换后复位到全量
  useEffect(() => {
    countRef.current = null;
    dragRef.current = null;
    setCount(null);
  }, [total, enabled]);
  useEffect(() => {
    const el = ref.current;
    if (!el || !enabled || !total || total <= minCount) return undefined;
    const onWheel = (event) => {
      if (!event.ctrlKey) return;
      event.preventDefault();
      event.stopPropagation();
      applyCount(fromWheel(countRef.current, event.deltaY));
    };
    const onMouseDown = (event) => {
      if (event.button !== 2) return;
      event.preventDefault();
      event.stopPropagation();
      dragRef.current = {
        startX: event.clientX,
        startCount: Math.min(countRef.current || total, total),
      };
    };
    const onMouseMove = (event) => {
      const drag = dragRef.current;
      if (!drag) return;
      if (!(event.buttons & 2)) {
        dragRef.current = null;
        return;
      }
      event.preventDefault();
      applyCount(fromDrag(drag.startCount, event.clientX - drag.startX));
    };
    const onMouseUp = (event) => {
      if (event.button === 2) dragRef.current = null;
    };
    const onContextMenu = (event) => {
      event.preventDefault();
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    el.addEventListener("mousedown", onMouseDown);
    el.addEventListener("contextmenu", onContextMenu);
    window.addEventListener("mousemove", onMouseMove, { passive: false });
    window.addEventListener("mouseup", onMouseUp);
    return () => {
      el.removeEventListener("wheel", onWheel);
      el.removeEventListener("mousedown", onMouseDown);
      el.removeEventListener("contextmenu", onContextMenu);
      window.removeEventListener("mousemove", onMouseMove);
      window.removeEventListener("mouseup", onMouseUp);
      dragRef.current = null;
    };
  }, [enabled, total, minCount]);
  return count;
}

export const SERIES_DEFS = [
  ["input", "input", "var(--c-input)"],
  ["output", "output", "var(--c-output)"],
  ["cache_read", "cacheRead", "var(--c-cache-read)"],
  ["cache_creation", "cacheCreation", "var(--c-cache-creation)"],
];

export const MODEL_PALETTE = [
  "var(--pie-1)", "var(--pie-2)", "var(--pie-3)", "var(--pie-4)",
  "var(--pie-5)", "var(--pie-6)", "var(--pie-7)", "var(--pie-8)",
];

// Cross-year labels need enough room for the full date.
function tickSpacing(labels, width) {
  const min = labels.some((label) => label.length > 7) ? 78 : 54;
  return Math.max(1, Math.ceil(labels.length / Math.max(1, Math.floor(width / min))));
}

function buildStackedBars(container, labels, series, columnTip) {
  container.textContent = "";
  const width = Math.max(container.clientWidth || 0, 240);
  const height = Math.max(container.clientHeight || 0, 160);
  const margin = { top: 10, right: 10, bottom: 20, left: 52 };
  const innerW = width - margin.left - margin.right;
  const innerH = height - margin.top - margin.bottom;
  const totals = labels.map((_, i) => series.reduce((sum, s) => sum + (s.data[i] || 0), 0));
  const maxVal = niceMax(Math.max(1, ...totals));
  const svg = svgEl("svg", { width, height });

  for (let tick = 0; tick <= 4; tick++) {
    const y = margin.top + innerH - (innerH * tick) / 4;
    svgEl("line", {
      x1: margin.left, x2: margin.left + innerW, y1: y, y2: y,
      stroke: "var(--track)", "stroke-width": 1,
    }, svg);
    if (tick > 0) {
      const text = svgEl("text", {
        x: margin.left - 8, y: y + 3, "text-anchor": "end",
        "font-size": 10.5, fill: "var(--faint)",
      }, svg);
      text.textContent = abbrev((maxVal * tick) / 4);
    }
  }

  const slot = innerW / labels.length;
  const barWidth = Math.min(slot, Math.max(2, Math.min(30, slot * 0.62)));
  const labelStep = tickSpacing(labels, innerW);
  labels.forEach((label, i) => {
    const x = margin.left + slot * i + (slot - barWidth) / 2;
    let acc = 0;
    for (const item of series) {
      const value = item.data[i] || 0;
      if (!value) continue;
      const bottom = margin.top + innerH - (acc / maxVal) * innerH;
      const top = margin.top + innerH - ((acc + value) / maxVal) * innerH;
      svgEl("rect", {
        x, y: top, width: barWidth, height: Math.max(1, bottom - top),
        fill: item.color, rx: Math.min(3, barWidth / 4),
      }, svg);
      acc += value;
    }
    if (i % labelStep === 0) {
      const text = svgEl("text", {
        x: margin.left + slot * i + slot / 2, y: height - 6,
        "text-anchor": "middle", "font-size": 10.5, fill: "var(--faint)",
      }, svg);
      text.textContent = label;
    }
    const hit = svgEl("rect", {
      x: margin.left + slot * i, y: margin.top, width: slot, height: innerH,
      fill: "transparent",
    }, svg);
    hit.dataset.tip = columnTip(i, totals[i]);
  });
  container.appendChild(svg);
}

export function StackedBars({ labels, series, columnTip, className = "", zoomable = false }) {
  const ref = useRef(null);
  // labels/series/columnTip 均为父组件渲染期新建引用，不能直接做依赖（等于每次重建）；
  // 以数据序列化做 key：父组件无关重渲染（如刷新按钮动画）不再重建整棵 SVG
  const total = labels ? labels.length : 0;
  const zoomCount = useXAxisZoom(ref, zoomable, total);
  const from = zoomCount ? Math.max(0, total - zoomCount) : 0;
  const vLabels = labels ? labels.slice(from) : labels;
  const vSeries = series.map((item) => ({ ...item, data: item.data.slice(from) }));
  const vTip = (i, t2) => columnTip(i + from, t2);
  const dataKey = JSON.stringify([vLabels, vSeries.map((s) => [s.color, s.data])]);
  useChartBuild(ref, (container) => {
    if (!vLabels) return;
    buildStackedBars(container, vLabels, vSeries, vTip);
  }, [dataKey]);
  useEffect(() => bindChartClickTooltip(ref), []);
  return <div ref={ref} className={`chart${zoomable ? " chart-zoomable" : ""} ${className}`} />;
}

/** 分组并排柱状图：与 StackedBars 同风格（坐标轴/网格/x 标签/悬浮提示/
 *  滚轮缩放一致），每列内多序列并排——周额度预估（7d vs 5h 上限）
 *  等非可加场景。可见柱与参考线共用同一条 Y 轴。 */
export function GroupedBars({ labels, series, columnTip, className = "", zoomable = false, refLines = [], formatValue = abbrev }) {
  const ref = useRef(null);
  const total = labels ? labels.length : 0;
  const hasBars = total > 0 && series.some((item) => item.data.some(Number.isFinite));
  const validLines = refLines.filter((line) => Number.isFinite(line.value) && line.value > 0);
  const hasData = hasBars || validLines.length > 0;
  const zoomCount = useXAxisZoom(ref, zoomable && hasBars, total);
  const from = zoomCount ? Math.max(0, total - zoomCount) : 0;
  const vLabels = labels?.slice(from) || [];
  const vSeries = series.map((item) => ({ ...item, data: item.data.slice(from) }));
  const vTips = vLabels.map((_, i) => columnTip(i + from,
    vSeries.reduce((max, item) => Math.max(max, item.data[i] || 0), 0)));
  const { maxVal } = groupedBarsScale(vSeries, validLines);
  const dataKey = JSON.stringify([vLabels, vSeries.map((item) => [item.label, item.color, item.data]), vTips, validLines]);
  useChartBuild(ref, (container) => {
    if (hasData) buildGroupedBars(container, vLabels, vSeries, vTips, maxVal, validLines, formatValue);
  }, [hasData, dataKey, formatValue]);
  useEffect(() => bindChartClickTooltip(ref), [hasData]);
  return <>
    <div className="legend">
      {series.map((item) => <span className="item" key={item.label}>
        <span className="swatch" style={{ background: item.color }} />{item.label}
      </span>)}
      {validLines.map((line) => <span className="item" key={line.label} title={line.hint}>
        <svg aria-hidden="true" className="reference-swatch" width="20" height="8">
          <line x1="0" x2="20" y1="4" y2="4" stroke={line.color} strokeWidth="1.5" strokeDasharray={line.dash} />
        </svg>
        {line.summary}
      </span>)}
    </div>
    {hasData ? <div ref={ref} className={`chart${zoomable && hasBars ? " chart-zoomable" : ""} ${className}`} />
      : <div className="table-hint">{t("state.noData")}</div>}
  </>;
}

function buildGroupedBars(container, labels, series, columnTips, maxVal, refLines, formatValue) {
  container.textContent = "";
  const width = Math.max(container.clientWidth || 0, 240);
  const height = Math.max(container.clientHeight || 0, 160);
  const svg = svgEl("svg", { width, height }, container);
  const labelInset = 7;
  const referenceLabels = refLines.map((line) => {
    const amount = `≈ ${fmtTokens(line.value)}`;
    const text = svgEl("text", { fill: line.color, "font-size": 10.5 }, svg);
    text.textContent = `${line.label} ${amount}`;
    return { line, text, amount };
  });
  // Reserve space for the full label, even if the chart is drawn before the
  // font loads or while its tab is hidden.
  const labelWidth = Math.max(0, ...referenceLabels.map(({ text }) =>
    Math.max(text.getComputedTextLength(), text.textContent.length * 7)));
  const axisWidth = formatValue === abbrev ? 52 : Math.max(52, formatValue(maxVal).length * 7 + 12);
  const margin = { top: 10, right: labelWidth ? Math.ceil(labelWidth) + labelInset + 8 : 10, bottom: 20, left: axisWidth };
  const innerW = width - margin.left - margin.right;
  const innerH = height - margin.top - margin.bottom;
  const plotRight = width - margin.right;
  const plotBottom = height - margin.bottom;
  const ticks = Math.max(1, Math.min(4, Math.floor(maxVal)));
  for (let tick = 0; tick <= ticks; tick++) {
    const y = plotBottom - (innerH * tick) / ticks;
    svgEl("line", {
      x1: margin.left, x2: margin.left + innerW, y1: y, y2: y,
      stroke: "var(--track)", "stroke-width": 1,
    }, svg);
    if (tick > 0) {
      const text = svgEl("text", {
        x: margin.left - 8, y: y + 3, "text-anchor": "end",
        "font-size": 10.5, fill: "var(--faint)",
      }, svg);
      text.textContent = formatValue((maxVal * tick) / ticks);
    }
  }

  const slot = innerW / Math.max(1, labels.length);
  const groupWidth = Math.min(slot * 0.72, 48);
  const n = Math.max(1, series.length);
  const barWidth = Math.min(groupWidth / n, Math.max(2, groupWidth / n - 2));
  const labelStep = tickSpacing(labels, innerW);
  labels.forEach((label, i) => {
    const groupX = margin.left + slot * i + (slot - groupWidth) / 2;
    series.forEach((item, k) => {
      const value = item.data[i] || 0;
      if (!value) return;
      const bottom = margin.top + innerH;
      const top = margin.top + innerH - (value / maxVal) * innerH;
      svgEl("rect", {
        x: groupX + k * (groupWidth / n), y: top,
        width: barWidth, height: Math.max(1, bottom - top),
        fill: item.color, rx: Math.min(3, barWidth / 4),
      }, svg);
    });
    if (i % labelStep === 0) {
      const text = svgEl("text", {
        x: margin.left + slot * i + slot / 2, y: height - 6,
        "text-anchor": "middle", "font-size": 10.5, fill: "var(--faint)",
      }, svg);
      text.textContent = label;
    }
    const hit = svgEl("rect", {
      x: margin.left + slot * i, y: margin.top, width: slot, height: innerH,
      fill: "transparent",
    }, svg);
    hit.dataset.tip = columnTips[i];
  });
  // 同高度的 5h / 7d 额度保留真实线位，只错开右侧标签。
  const labelGap = 14;
  const anchors = referenceLabels.map((entry) => ({ ...entry, y: plotBottom - (entry.line.value / maxVal) * innerH }))
    .sort((a, b) => a.y - b.y);
  anchors.forEach((anchor, index) => {
    anchor.labelY = Math.max(anchor.y, index > 0 ? anchors[index - 1].labelY + labelGap : margin.top + 5);
  });
  for (let i = anchors.length - 1; i >= 0; i--) {
    anchors[i].labelY = Math.min(anchors[i].labelY, i === anchors.length - 1 ? plotBottom - 5 : anchors[i + 1].labelY - labelGap);
  }
  for (const { line, text, amount, y, labelY } of anchors) {
    const group = svgEl("g", { class: "chart-reference-line" }, svg);
    svgEl("title", {}, group).textContent = [`${line.summary} ${amount}`, line.hint].filter(Boolean).join("\n");
    svgEl("line", {
      x1: margin.left, x2: plotRight, y1: y, y2: y,
      stroke: line.color, "stroke-width": 1.5, "stroke-dasharray": line.dash,
    }, group);
    svgEl("line", { x1: plotRight, x2: plotRight + 4, y1: y, y2: labelY, stroke: line.color }, group);
    text.setAttribute("x", plotRight + labelInset);
    text.setAttribute("y", labelY + 3);
    group.appendChild(text);
  }
}

function donutArcPath(cx, cy, rInner, rOuter, start, end) {
  const px = (r, a) => cx + r * Math.cos(a);
  const py = (r, a) => cy + r * Math.sin(a);
  const large = end - start > Math.PI ? 1 : 0;
  return [
    `M ${px(rOuter, start)} ${py(rOuter, start)}`,
    `A ${rOuter} ${rOuter} 0 ${large} 1 ${px(rOuter, end)} ${py(rOuter, end)}`,
    `L ${px(rInner, end)} ${py(rInner, end)}`,
    `A ${rInner} ${rInner} 0 ${large} 0 ${px(rInner, start)} ${py(rInner, start)}`,
    "Z",
  ].join(" ");
}

function buildDonut(container, items) {
  container.textContent = "";
    const total = items.reduce((sum, item) => sum + item.value, 0);
    // 常规卡片固定 190；铺满视图（.card-expanded 给 pie-wrap 加了 min-height）
    // 按容器高度放大，避免最大化后甜甜圈缩在角落
    const availH = container.clientHeight || 0;
    const size = availH >= 280 ? Math.min(availH - 24, 520) : 190;
    const k = size / 190;
    const fontK = Math.min(k, 2);
    const cx = size / 2;
    const cy = size / 2;
    const rOuter = 82 * k;
    const rInner = 60 * k;
    const svg = svgEl("svg", { width: size, height: size });
    let angle = -Math.PI / 2;
    for (const item of items) {
      if (!item.value) continue;
      const fraction = total ? item.value / total : 0;
      // 接近整圆时留一个小缺口，避免 arc 起终点重合退化成无填充
      const sweep = Math.min(fraction, 0.9999) * Math.PI * 2;
      const path = donutArcPath(cx, cy, rInner, rOuter, angle, angle + sweep);
      svgEl("path", { d: path, fill: item.color, stroke: "var(--card)", "stroke-width": 1.5 }, svg);
      const hit = svgEl("path", { d: path, fill: "transparent" }, svg);
      hit.dataset.tip = tipTitle(item.name) +
        tipRow("tokens", fmtTokens(item.value)) +
        tipRow("share", fmtPct(fraction));
      angle += sweep;
    }
    const centerValue = svgEl("text", {
      x: cx, y: cy - 2 * fontK, "text-anchor": "middle",
      "font-size": (17 * fontK).toFixed(1), "font-weight": 600, fill: "var(--text)",
    }, svg);
    centerValue.textContent = abbrev(total);
    const centerLabel = svgEl("text", {
      x: cx, y: cy + 14 * fontK, "text-anchor": "middle",
      "font-size": (10.5 * fontK).toFixed(1), fill: "var(--faint)",
    }, svg);
    centerLabel.textContent = "tokens";
    container.appendChild(svg);
    const legend = document.createElement("div");
    legend.className = "pie-legend";
    for (const item of items) {
      const row = document.createElement("div");
      row.className = "row";
      row.innerHTML =
        `<span class="swatch" style="background:${item.color}"></span>` +
        `<span class="name" title="${esc(item.name)}">${esc(item.name)}</span>` +
        `<span class="val">${abbrev(item.value)} · ${fmtPct(total ? item.value / total : 0)}</span>`;
      legend.appendChild(row);
    }
    container.appendChild(legend);
}

export function DonutChart({ items }) {
  const ref = useRef(null);
  useChartBuild(ref, (container) => buildDonut(container, items), [items]);
  useEffect(() => bindChartTooltip(ref), []);
  return <div ref={ref} className="pie-wrap" />;
}

function buildLineChart(container, labels, values) {
  container.textContent = "";
    const width = Math.max(container.clientWidth || 0, 240);
    const height = Math.max(container.clientHeight || 0, 160);
    const margin = { top: 10, right: 10, bottom: 20, left: 44 };
    const innerW = width - margin.left - margin.right;
    const innerH = height - margin.top - margin.bottom;
    const svg = svgEl("svg", { width, height });

    for (let tick = 0; tick <= 4; tick++) {
      const fraction = tick / 4;
      const y = margin.top + innerH * (1 - fraction);
      svgEl("line", {
        x1: margin.left, x2: margin.left + innerW, y1: y, y2: y,
        stroke: "var(--track)", "stroke-width": 1,
      }, svg);
      const text = svgEl("text", {
        x: margin.left - 6, y: y + 3, "text-anchor": "end",
        "font-size": 10.5, fill: "var(--faint)",
      }, svg);
      text.textContent = `${fraction * 100}%`;
    }

    const step = innerW / Math.max(1, labels.length);
    const points = values.map((value, i) => [
      margin.left + step * (i + 0.5),
      margin.top + innerH * (1 - Math.min(1, Math.max(0, value))),
    ]);
    // 无数据时不生成空 d 的 path（SVG 会报 Expected moveto path command）
    if (!points.length) { container.appendChild(svg); return; }
    const linePath = points.map(([x, y], i) => `${i ? "L" : "M"} ${x.toFixed(1)} ${y.toFixed(1)}`).join(" ");
    const first = points[0] || [margin.left, margin.top + innerH];
    const last = points[points.length - 1] || first;
    svgEl("path", {
      d: `${linePath} L ${last[0].toFixed(1)} ${margin.top + innerH} L ${first[0].toFixed(1)} ${margin.top + innerH} Z`,
      fill: "var(--accent)", "fill-opacity": 0.10, stroke: "none",
    }, svg);
    svgEl("path", {
      d: linePath, fill: "none", stroke: "var(--accent)",
      "stroke-width": 2, "stroke-linejoin": "round",
    }, svg);

    if (points.length === 1) {
      svgEl("circle", { cx: first[0], cy: first[1], r: 3.5, fill: "var(--accent)" }, svg);
    }
    const labelStep = tickSpacing(labels, innerW);
    labels.forEach((label, i) => {
      const hit = svgEl("rect", {
        x: margin.left + step * i, y: margin.top, width: step, height: innerH,
        fill: "transparent",
      }, svg);
      hit.dataset.tip = tipTitle(labels[i]) + tipRow(t("charts.hitRate"), fmtPct(values[i]));
      if (i % labelStep === 0) {
        const text = svgEl("text", {
          x: margin.left + step * (i + 0.5), y: height - 6,
          "text-anchor": "middle", "font-size": 10.5, fill: "var(--faint)",
        }, svg);
        text.textContent = label;
      }
    });
    container.appendChild(svg);
}

export function LineChart({ labels, values, zoomable = false }) {
  const ref = useRef(null);
  const total = labels ? labels.length : 0;
  const zoomCount = useXAxisZoom(ref, zoomable, total, 7);
  const from = zoomCount ? Math.max(0, total - zoomCount) : 0;
  const vLabels = labels ? labels.slice(from) : labels;
  const vValues = values ? values.slice(from) : values;
  const dataKey = JSON.stringify([vLabels, vValues]);
  useChartBuild(ref, (container) => buildLineChart(container, vLabels, vValues), [dataKey]);
  useEffect(() => bindChartTooltip(ref), []);
  return <div ref={ref} className={`chart${zoomable ? " chart-zoomable" : ""}`} />;
}

/** 数值折线图（token 趋势）：y 轴按数据自适应刻度，可传入每点的自定义悬浮 HTML */
function buildValueLineChart(container, labels, values, valueLabel, toolTips) {
  container.textContent = "";
    const width = Math.max(container.clientWidth || 0, 240);
    const height = Math.max(container.clientHeight || 0, 170);
    const margin = { top: 10, right: 12, bottom: 20, left: 52 };
    const innerW = width - margin.left - margin.right;
    const innerH = height - margin.top - margin.bottom;
    const maxVal = niceMax(Math.max(1, ...values, 1));
    const svg = svgEl("svg", { width, height });

    for (let tick = 0; tick <= 4; tick++) {
      const fraction = tick / 4;
      const y = margin.top + innerH * (1 - fraction);
      svgEl("line", {
        x1: margin.left, x2: margin.left + innerW, y1: y, y2: y,
        stroke: "var(--track)", "stroke-width": 1,
      }, svg);
      const text = svgEl("text", {
        x: margin.left - 6, y: y + 3, "text-anchor": "end",
        "font-size": 10.5, fill: "var(--faint)",
      }, svg);
      text.textContent = abbrev((maxVal * tick) / 4);
    }

    const step = innerW / Math.max(1, labels.length);
    const points = values.map((value, i) => [
      margin.left + step * (i + 0.5),
      margin.top + innerH * (1 - Math.min(1, (value || 0) / maxVal)),
    ]);
    if (!points.length) { container.appendChild(svg); return; }
    const linePath = points.map(([x, y], i) => `${i ? "L" : "M"} ${x.toFixed(1)} ${y.toFixed(1)}`).join(" ");
    const first = points[0] || [margin.left, margin.top + innerH];
    const last = points[points.length - 1] || first;
    svgEl("path", {
      d: `${linePath} L ${last[0].toFixed(1)} ${margin.top + innerH} L ${first[0].toFixed(1)} ${margin.top + innerH} Z`,
      fill: "var(--accent)", "fill-opacity": 0.1, stroke: "none",
    }, svg);
    svgEl("path", {
      d: linePath, fill: "none", stroke: "var(--accent)",
      "stroke-width": 2, "stroke-linejoin": "round",
    }, svg);
    for (const [x, y] of points) {
      svgEl("circle", { cx: x, cy: y, r: 2.2, fill: "var(--accent)" }, svg);
    }

    const labelStep = tickSpacing(labels, innerW);
    labels.forEach((label, i) => {
      const hit = svgEl("rect", {
        x: margin.left + step * i, y: margin.top, width: step, height: innerH,
        fill: "transparent",
      }, svg);
      hit.dataset.tip = (toolTips && toolTips[i]) ||
        tipTitle(labels[i]) + tipRow(valueLabel, fmtTokens(values[i] || 0));
      if (i % labelStep === 0) {
        const text = svgEl("text", {
          x: margin.left + step * (i + 0.5), y: height - 6,
          "text-anchor": "middle", "font-size": 10.5, fill: "var(--faint)",
        }, svg);
        text.textContent = label;
      }
    });
    container.appendChild(svg);
}

export function ValueLineChart({ labels, values, valueLabel = "tokens", toolTips }) {
  const ref = useRef(null);
  useChartBuild(ref, (container) => buildValueLineChart(container, labels, values, valueLabel, toolTips), [labels, values, valueLabel, toolTips]);
  useEffect(() => bindChartTooltip(ref), []);
  return <div ref={ref} className="chart" />;
}

export function ProjectBars({ items }) {
  const ref = useRef(null);
  useEffect(() => bindChartClickTooltip(ref), []);
  if (!items || !items.length) {
    return <div className="status">{t("state.noData")}</div>;
  }
  const max = Math.max(1, ...items.map((item) => item.total));
  return (
    <div className="projects" ref={ref}>
      {items.map((item) => (
        <div
          key={`${item.name}\u0000${item.path}`}
          className="proj-row"
          data-tip={tipTitle(item.path || item.name) + tipRow("tokens", fmtTokens(item.total))}
        >
          <span className="proj-name" title={item.name}>{item.name}</span>
          <div className="proj-track">
            <div className="proj-fill" style={{ width: `${((item.total / max) * 100).toFixed(1)}%` }} />
          </div>
          <span className="proj-val">{abbrev(item.total)}</span>
        </div>
      ))}
    </div>
  );
}

export function CalendarHeatmap({ calendar }) {
  const ref = useRef(null);
  const prevRangeKey = useRef("");
  useEffect(() => {
    const container = ref.current;
    if (!container || !calendar) return;
    container.textContent = "";
    const byDate = new Map(calendar.days.map(([date, total, requests]) => [date, [total, requests]]));
    // Always use a full calendar grid. A one-day selection should still be
    // recognizable in the year, without stretching one cell across the card.
    const [from, to] = calendar.range;
    const start = new Date(from.slice(0, 4) + "-01-01T00:00:00");
    const end = new Date(to.slice(0, 4) + "-12-31T00:00:00");
    if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return;
    // 对齐到周日开头 / 周六结尾
    const first = new Date(start);
    first.setDate(first.getDate() - first.getDay());
    const last = new Date(end);
    last.setDate(last.getDate() + (6 - last.getDay()));
    const maxVal = Math.max(1, ...calendar.days.map((cell) => cell[1]));
    const totalDays = Math.round((last - first) / 86400000) + 1;

    const weeks = Math.ceil(totalDays / 7);
    const monthNames = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    const monthsRow = document.createElement("div");
    // 网格铺满容器宽度，月份标签与周列一一对应
    monthsRow.className = "cal-months";
    monthsRow.style.display = "grid";
    monthsRow.style.gridTemplateColumns = `repeat(${weeks}, minmax(13px, 1fr))`;
    monthsRow.style.gap = "3px";
    const monthLabels = new Array(weeks).fill("");
    let lastLabeledMonth = -1;
    for (let week = 0; week < weeks; week++) {
      const sunday = new Date(first);
      sunday.setDate(first.getDate() + week * 7);
      // 该周周日进入新月份时标月份名（同月不重复标注）
      if (sunday.getDate() <= 7 && sunday.getMonth() !== lastLabeledMonth) {
        monthLabels[week] = monthNames[sunday.getMonth()];
        lastLabeledMonth = sunday.getMonth();
      }
    }
    for (const label of monthLabels) {
      const span = document.createElement("span");
      span.textContent = label;
      monthsRow.appendChild(span);
    }

    const body = document.createElement("div");
    body.className = "cal-body";
    const weekdays = document.createElement("div");
    weekdays.className = "cal-weekdays";
    const dayNames = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
    for (let day = 0; day < 7; day++) {
      const span = document.createElement("span");
      span.style.lineHeight = "13px";
      span.textContent = [0, 1, 3, 5].includes(day) ? dayNames[day] : "";
      weekdays.appendChild(span);
    }
    const cells = document.createElement("div");
    cells.className = "cal-days";
    cells.style.display = "grid";
    cells.style.gridTemplateRows = "repeat(7, 13px)";
    cells.style.gridAutoFlow = "column";
    cells.style.gridAutoColumns = "minmax(13px, 1fr)";
    cells.style.gap = "3px";
    const now = new Date();
    const todayKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
    for (let index = 0; index < totalDays; index++) {
      const day = new Date(first);
      day.setDate(first.getDate() + index);
      const key = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, "0")}-${String(day.getDate()).padStart(2, "0")}`;
      const entry = byDate.get(key);
      const cell = document.createElement("div");
      cell.className = "cal-cell";
      if (key < from || key > to) {
        cell.classList.add("outside");
        cells.appendChild(cell);
        continue;
      }
      if (key === to) cell.classList.add("range-end");
      if (entry && entry[0] > 0) {
        const level = Math.min(4, Math.ceil((entry[0] / maxVal) * 4));
        cell.classList.add(`l${level}`);
      }
      // 内嵌阴影画高亮圈：outline 画在格子外侧，最右列会被滚动容器截断 1px
      if (key === todayKey) cell.style.boxShadow = "inset 0 0 0 1px var(--marker)";
      cell.dataset.tip = tipTitle(key) +
        tipRow("tokens", fmtTokens(entry ? entry[0] : 0)) +
        tipRow("requests", fmt(entry ? entry[1] : 0));
      cells.appendChild(cell);
    }
    body.appendChild(weekdays);
    body.appendChild(cells);
    container.appendChild(monthsRow);
    container.appendChild(body);
    // 单元格随卡片宽度同时调整宽和高；窄窗口保留 13px 并横向滚动。
    const resize = () => {
      const available = Math.max(0, container.clientWidth - 34);
      const cellSize = Math.max(13, Math.floor((available - (weeks - 1) * 3) / weeks));
      monthsRow.style.gridTemplateColumns = `repeat(${weeks}, ${cellSize}px)`;
      weekdays.style.gridTemplateRows = `repeat(7, ${cellSize}px)`;
      cells.style.gridTemplateRows = `repeat(7, ${cellSize}px)`;
      cells.style.gridAutoColumns = `${cellSize}px`;
      for (const span of weekdays.children) span.style.lineHeight = `${cellSize}px`;
    };
    resize();
    let resizeRaf = 0;
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(resizeRaf);
      resizeRaf = requestAnimationFrame(resize);
    });
    observer.observe(container);
    // 默认滚动到最右：优先展示最近月份（有数据的区域），往左滚动查看历史。
    // 仅在时间范围变化（切换范围/目标/筛选）时重新定位；同范围的周期刷新
    // 不打断用户已手动滚到的位置
    const rangeKey = calendar.range ? calendar.range.join("|") : "";
    if (prevRangeKey.current !== rangeKey) {
      prevRangeKey.current = rangeKey;
      requestAnimationFrame(() => {
        const last = cells.querySelector(".range-end");
        if (!last || !container.isConnected) return;
        const delta = last.getBoundingClientRect().right - container.getBoundingClientRect().right;
        container.scrollLeft += delta + 12;
      });
    }
    return () => {
      observer.disconnect();
      cancelAnimationFrame(resizeRaf);
    };
  }, [calendar]);
  useEffect(() => bindChartTooltip(ref), []);
  return <div className="calendar-scroll" ref={ref} />;
}
