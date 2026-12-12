import { useEffect, useMemo, useRef, useState } from "react";
import { invoke, listen, type UnlistenFn } from "../adapter";
import { formatBytes, isWindows } from "../format";
import ConfirmClean from "../components/ConfirmClean";
import Select from "../../components/Select.jsx";
import { cleanJunk, junkBytes, junkView } from "../junkModel";
import type { JunkGroup, JunkItem } from "../types";
import { dt, useLang } from "../i18n";

const BIN = isWindows ? "Recycle Bin" : "Trash";
const PAGE = 30;
const LABELS = { all: "All", recommended: "Recommended", review: "Review", info: "View only" };
type Tier = keyof typeof LABELS;
type Row = JunkItem & { tier: Exclude<Tier, "all"> };
type Progress = { label: string; done: number; total: number };

function resultText(result: Awaited<ReturnType<typeof cleanJunk>>) {
  const parts = [];
  if (result.moved) {
    parts.push(dt(result.moved === 1 ? "Moved {n} item ({size}) to the {bin}." : "Moved {n} items ({size}) to the {bin}.", {
      n: result.moved.toLocaleString(), size: formatBytes(result.bytes), bin: dt(BIN),
    }));
  }
  const loc = result.locations;
  if (loc?.recent) parts.push(dt(loc.recent === 1 ? "Kept 1 recently modified item." : "Kept {n} recently modified items.", { n: loc.recent }));
  if (loc?.left) {
    parts.push(dt(loc.left === 1 ? "Skipped 1 busy or unreadable item." : "Skipped {n} busy or unreadable items.", { n: loc.left }));
    if (loc.left_names?.length) parts.push(loc.left_names.join(", ") + (loc.left > loc.left_names.length ? "…" : ""));
  }
  if (loc?.admin_declined) parts.push(dt("Administrator access declined. System files were kept."));
  if (!parts.length && !result.errors.length) parts.push(dt("Nothing was moved."));
  return parts.join(" ");
}

function errorText(message: string) {
  const separator = message.lastIndexOf(": ");
  if (separator < 0) return message;
  const reason = message.slice(separator + 2);
  return message.slice(0, separator + 2) + dt(reason);
}

export default function Junk({ onRecovered }: { onRecovered: (bytes: number) => void }) {
  const [lang] = useLang();
  const view = useRef<HTMLDivElement>(null);
  const [groups, setGroups] = useState<JunkGroup[] | null>(null);
  const [scanning, setScanning] = useState(true);
  const [cleaning, setCleaning] = useState(false);
  const [errors, setErrors] = useState<string[]>([]);
  const [notice, setNotice] = useState("");
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<Tier>("all");
  const [order, setOrder] = useState("size");
  const [limits, setLimits] = useState<Record<string, number>>({});
  const [checked, setChecked] = useState<Set<string>>(new Set());
  const [pending, setPending] = useState<Row[] | null>(null);
  const [progress, setProgress] = useState<Progress | null>(null);
  const activeToken = useRef<string | null>(null);
  const busy = scanning || cleaning;

  const scan = async (afterClean = false) => {
    setScanning(true);
    if (!afterClean) { setNotice(""); setErrors([]); }
    setChecked(new Set());
    setLimits({});
    try {
      setGroups(await invoke<JunkGroup[]>("junk_scan"));
    } catch (e) {
      setGroups(null);
      setErrors(prev => [...prev, String(e)]);
    } finally {
      setScanning(false);
    }
  };

  useEffect(() => {
    scan();
    let disposed = false;
    let off: UnlistenFn | undefined;
    listen<Progress & { token: string }>("clean-progress", ({ payload }) => {
      if (payload.token === activeToken.current) setProgress(payload);
    }).then(stop => { if (disposed) stop(); else off = stop; });
    return () => { disposed = true; off?.(); };
  }, []);

  const { rows, counts, candidates, recommended } = useMemo(
    () => junkView(groups || [], query, filter, order, dt), [groups, query, filter, order, lang],
  );
  const selected: Row[] = candidates.filter((item: Row) => checked.has(item.path));
  const batch: Row[] = selected.length ? selected : recommended;
  const changeView = () => {
    setChecked(new Set());
    setLimits({});
  };
  const toggle = (items: Row[]) => setChecked(prev => {
    const next = new Set(prev);
    const remove = items.every(i => prev.has(i.path));
    for (const item of items) {
      if (remove) next.delete(item.path);
      else next.add(item.path);
    }
    return next;
  });

  const confirm = async () => {
    if (!pending?.length || activeToken.current || busy) return;
    const token = `clean:${Math.random()}`;
    activeToken.current = token;
    view.current?.closest(".content-scroll")?.scrollTo(0, 0);
    setCleaning(true);
    setPending(null);
    setNotice("");
    setErrors([]);
    try {
      const result = await cleanJunk(pending, invoke, token, (label: string) => setProgress({ label, done: 0, total: 0 }));
      if (result.bytes) onRecovered(result.bytes);
      setNotice(resultText(result));
      setErrors(result.errors);
    } finally {
      activeToken.current = null;
      setProgress(null);
      await scan(true);
      setCleaning(false);
    }
  };
  const admin = pending?.filter(i => i.needs_admin).map(i => dt(i.label));
  const hasLocations = pending?.some(i => i.location);
  const hasFiles = pending?.some(i => !i.location);
  const progressLabel = progress?.label === "admin"
    ? dt("Waiting for the administrator helper — approve the Windows prompt if it is showing")
    : dt(groups?.flatMap(g => g.items).find(i => i.location === progress?.label)?.label || "");

  return (
    <div className="junk-view" ref={view}>
      {pending && (
        <ConfirmClean
          request={{
            kind: hasLocations ? hasFiles ? "mixed" : "system" : "userfile",
            title: dt(pending.length === 1 ? "Move the selected item to the {bin}?" : "Move {n} selected items to the {bin}?", { n: pending.length, bin: dt(BIN) }),
            items: pending.map(i => i.location ? dt("Eligible contents of {path}", { path: i.path }) : i.path),
            bytes: junkBytes(pending), partial: pending.some(i => i.read_error),
            risky: pending.some(i => i.tier === "review"), admin,
          }}
          busy={busy} onConfirm={confirm} onCancel={() => setPending(null)}
        />
      )}
      <div className="view-head">
        <div>
          <h2 className="view-title">{dt("Junk files")}</h2>
          <p className="view-sub">{dt("Review personal files before moving them to the {bin}.", { bin: dt(BIN) })}</p>
        </div>
        <button className="btn" onClick={() => scan()} disabled={busy || !!pending}>
          {dt(scanning ? "Scanning…" : "Rescan")}
        </button>
      </div>

      {groups && (
        <div className="junk-tools">
          <div className="junk-controls">
            <input type="search" value={query} placeholder={dt("Search names, paths or categories")}
              aria-label={dt("Search names, paths or categories")} disabled={busy}
              onChange={e => { setQuery(e.target.value); changeView(); }} />
            <Select ariaLabel={dt("Sort by")} value={order} disabled={busy}
              onChange={value => { setOrder(value); changeView(); }}
              options={[["size", dt("Largest first")], ["oldest", dt("Oldest first")]]} />
          </div>
          <div className="junk-tabs">
            {(Object.keys(LABELS) as Tier[]).map(key => (
              <button key={key} aria-pressed={filter === key} disabled={busy}
                onClick={() => { if (key !== filter) { setFilter(key); changeView(); } }}>
                {dt(LABELS[key])} <span>{counts[key]}</span>
              </button>
            ))}
          </div>
          <div className="junk-selection">
            <span aria-live="polite">{selected.length
              ? dt("Selected {n} · {size}", { n: selected.length, size: formatBytes(junkBytes(selected)) })
              : dt("Candidates {n} · {size}", { n: candidates.length, size: formatBytes(junkBytes(candidates)) })}</span>
            {selected.length > 0 && <button className="btn-ghost sm" disabled={busy}
              onClick={() => setChecked(new Set())}>{dt("Clear selection")}</button>}
            {batch.length > 0 && <button className="btn-clean" disabled={busy} onClick={() => setPending(batch)}>
              {cleaning ? dt("Cleaning…") : selected.length
                ? dt("Clean selected ({n})", { n: batch.length })
                : dt("Clean recommended ({size})", { size: formatBytes(junkBytes(batch)) })}
            </button>}
          </div>
        </div>
      )}

      {(progress || notice || errors.length > 0) && (
        <div className="junk-status" aria-live="polite">
          {progress && <div className="banner-info">
            {progressLabel}
            {progress.total > 0 && <progress max={progress.total} value={progress.done} />}
          </div>}
          {notice && <div className="banner-info" role="status">{notice}</div>}
          {errors.length > 0 && <div className="banner-error" role="alert">
            <div>{errors.map((e, i) => <div key={i}>{errorText(e)}</div>)}</div>
            <button className="btn-ghost" onClick={() => setErrors([])}>{dt("Dismiss")}</button>
          </div>}
        </div>
      )}
      {scanning && !groups && <div className="empty-state"><div className="spinner" />{dt("Scanning…")}</div>}
      {groups && !rows.length && <div className="empty-state">
        {groups.length ? dt("No matching items") : dt("No junk found — nice and tidy.")}
        {groups.length > 0 && <button className="btn-ghost" onClick={() => { setFilter("all"); setQuery(""); changeView(); }}>
          {dt("Reset filters")}
        </button>}
      </div>}

      {rows.map(g => {
        const shown: Row[] = g.items.slice(0, limits[g.id] || PAGE);
        const selectable = shown.filter(i => i.tier !== "info");
        const allChecked = selectable.every(i => checked.has(i.path));
        return (
          <section key={g.id} className="browser-card junk-group">
            <div className="browser-head">
              <div>
                <span className="finding-name">{dt(g.title)}</span>
                <span className="junk-count">{g.items.length} · {formatBytes(g.total_bytes)}</span>
                <p className="view-sub">{dt(g.note)}</p>
              </div>
              {selectable.length > 1 && <button className="btn-ghost sm" disabled={busy} onClick={() => toggle(selectable)}>
                {dt(allChecked ? "Deselect shown" : "Select shown")}
              </button>}
            </div>
            {shown.map(i => (
              <div className="junk-item" key={i.path} data-selected={checked.has(i.path)}>
                <label className="junk-file">
                  {i.tier !== "info" && <input type="checkbox" checked={checked.has(i.path)}
                    aria-label={dt("Select {name}", { name: i.path })} disabled={busy} onChange={() => toggle([i])} />}
                  <span className="junk-name">
                    <strong title={i.path}>{i.location || i.tier === "info" ? dt(i.label) : i.label}</strong>
                    <span title={i.path}>{i.path}</span>
                  </span>
                </label>
                <div className="junk-badges">
                  {i.stale_days != null && <span className="junk-age">{i.stale_days === 0 ? dt("Today") :
                    dt(i.stale_days === 1 ? "Modified 1 day ago" : "Modified {n} days ago", { n: i.stale_days })}</span>}
                  {i.needs_admin && <span className="badge stale">{dt("Admin")}</span>}
                  <span className={`badge ${i.read_error ? "safety-risky" : i.tier === "recommended" ? "safety-safe" : i.tier === "review" ? "safety-caution" : ""}`}
                    title={i.read_error || undefined}>{dt(i.read_error ? "Partly unreadable" : LABELS[i.tier])}</span>
                </div>
                <span className="child-size">{!i.size_bytes && i.read_error ? "—" : formatBytes(i.size_bytes)}</span>
                <div className="junk-actions">
                  <button className="btn-ghost sm" onClick={() => invoke("reveal_path", { path: i.path }).catch(e => setErrors([String(e)]))}>
                    {dt("Show")}
                  </button>
                  {i.tier !== "info" && <button className="btn-clean sm" disabled={busy} onClick={() => setPending([i])}>
                    {dt("Clean")}
                  </button>}
                </div>
              </div>
            ))}
            {shown.length < g.items.length && <button className="btn-ghost sm junk-more"
              onClick={() => setLimits(prev => ({ ...prev, [g.id]: shown.length + PAGE }))}>
              {dt("Show more ({n} left)", { n: g.items.length - shown.length })}
            </button>}
          </section>
        );
      })}
    </div>
  );
}
