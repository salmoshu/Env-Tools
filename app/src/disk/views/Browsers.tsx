import { scanStamps } from "../cleanSelection.js";
import { useEffect, useState } from "react";
import { invoke } from "../adapter";
import { formatBytes } from "../format";
import ConfirmClean from "../components/ConfirmClean";
import type { BrowserReport, CleanOutcome } from "../types";
import { dt, useLang } from "../i18n";
import { useDiskScan } from "./useDiskScan";

export default function Browsers({ onRecovered }: { onRecovered: (bytes: number) => void }) {
  useLang();
  const [reports, setReports] = useState<BrowserReport[] | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [cleaning, setCleaning] = useState<string | null>(null);

  const { scanning, error, setError, scan, refreshAfter } = useDiskScan(async () => {
    setReports(await invoke<BrowserReport[]>("browser_scan"));
  });
  const busy = scanning || cleaning != null;

  useEffect(() => {
    scan();
  }, []);

  const cleanPaths = async (key: string, paths: string[]) => {
    if (busy || !paths.length) return;
    setCleaning(key);
    setError(null);
    setConfirming(null);
    try {
      const outcome = await invoke<CleanOutcome>("clean_paths", { stamps: scanStamps(pendingSafe), paths, source: "Browsers" });
      onRecovered(outcome.freed_bytes);
      await refreshAfter(outcome.errors);
    } catch (e) {
      setError(String(e));
    } finally {
      setCleaning(null);
    }
  };

  const pending = reports?.find((b) => b.name === confirming);
  const pendingSafe = pending?.items.filter((i) => i.safe) ?? [];

  return (
    <>
      {pending && (
        <ConfirmClean
          request={{
            kind: "cache",
            title: dt("Clear {name} cache?", { name: pending.name }),
            items: pendingSafe.map((i) => i.path),
            bytes: pendingSafe.reduce((a, i) => a + i.size_bytes, 0),
          }}
          busy={busy}
          onConfirm={() => cleanPaths(pending.name, pendingSafe.map((i) => i.path))}
          onCancel={() => setConfirming(null)}
        />
      )}

      <div className="view-head">
        <div>
          <h2 className="view-title">{dt("Browsers")}</h2>
          <p className="view-sub">{dt("Cache data per installed browser")}</p>
        </div>
        <button className="btn" onClick={scan} disabled={busy || confirming != null}>
          {dt(scanning ? "Scanning…" : "Rescan")}
        </button>
      </div>

      <div className="banner-info">{dt("Quit a browser before cleaning its caches — open browsers may recreate or lock files.")}</div>

      {error && (
        <div className="banner-error">
          <span>{error}</span>
          <button className="btn-ghost" onClick={() => setError(null)}>{dt("Dismiss")}</button>
        </div>
      )}

      {scanning && !reports && (
        <div className="empty-state"><div className="spinner" /><p>{dt("Detecting browsers…")}</p></div>
      )}

      {reports && reports.length === 0 && (
        <div className="empty-state"><p>{dt("No browser cache data found.")}</p></div>
      )}

      {reports?.map((b) => {
        const safeItems = b.items.filter((i) => i.safe);
        const safeTotal = safeItems.reduce((a, i) => a + i.size_bytes, 0);
        return (
          <div key={b.name} className="browser-card">
            <div className="browser-head">
              <div>
                <span className="finding-name">{b.name}</span>
                <span className="view-sub" style={{ marginLeft: 10 }}>
                  {dt("{size} cache", { size: formatBytes(b.total_bytes) })}
                </span>
              </div>
              {safeItems.length > 0 && (
                <button
                  className="btn-clean"
                  disabled={busy}
                  onClick={() => setConfirming(b.name)}
                >
                  {dt(cleaning === b.name ? "Cleaning…" : "Clean all safe ({size})", { size: formatBytes(safeTotal) })}
                </button>
              )}
            </div>
            <div className="browser-items">
              {b.items.map((i) => (
                <div key={i.path} className="browser-item">
                  <span className="child-name" title={i.path}>{dt(i.label)}</span>
                  <span className={`badge ${i.safe ? "safety-safe" : "safety-caution"}`}>
                    {dt(i.safe ? "Safe" : "Review")}
                  </span>
                  <div className="child-bar">
                    <div
                      className="child-fill"
                      style={{ width: `${Math.max(1, (i.size_bytes / b.total_bytes) * 100)}%` }}
                    />
                  </div>
                  <span className="child-size">{formatBytes(i.size_bytes)}</span>
                </div>
              ))}
            </div>
          </div>
        );
      })}
    </>
  );
}
