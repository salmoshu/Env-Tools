import { scanStamps, cleanKind } from "../cleanSelection.js";
import { useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "../adapter";
import { formatBytes, isWindows } from "../format";
import ConfirmClean from "../components/ConfirmClean";
import type { CleanOutcome, Finding, ScanResult, Category, Safety } from "../types";
import { dt, useLang } from "../i18n";

const CATEGORY_LABEL: Record<Category, string> = {
  ml_models: "ML models",
  dev_cache: "Dev cache",
  app_data: "App data",
};

const SAFETY_LABEL: Record<Safety, string> = {
  safe: "Safe to clear",
  caution: "Re-downloadable",
  risky: "Review first",
};

/**
 * What to do next when Docker's disk was left in place. Says what is actually
 * true: after Docker Desktop quits, its disk can stay attached to the WSL 2
 * virtual machine for as long as another distro keeps that machine running.
 */
function dockerInUseText(outcome: CleanOutcome, isWindows: boolean) {
  const distros = (outcome.wsl_running ?? []).join(", ");
  switch (outcome.docker_reason) {
    case "docker_running":
      return dt("Docker is running right now, so its disk may be in use. Quit Docker Desktop (or stop the Docker service), then try again.");
    case "distro_running":
      return dt("Docker's WSL distro is still running. Quit Docker Desktop, or stop the distro with `wsl --terminate docker-desktop`, then try again.");
    case "file_locked_wsl_vm":
      return dt("Docker Desktop is not running and its WSL distro is stopped, but a file inside is still open in another program, so nothing was moved. The usual holder is the WSL 2 virtual machine: it stays up, with Docker's disk still attached, while another distro is running (now: {distros}). Run `wsl --shutdown` in a terminal (it stops those distros too) and try again right away, before anything restarts WSL.", { distros });
    case "file_locked":
      return dt("Docker Desktop is not running, but a file inside is still open in another program, so nothing was moved. Close programs that may be using it (an antivirus scan, a backup tool) and try again.");
    default:
      // A backend that predates the reason field.
      return isWindows
        ? dt("Docker is using this disk. Quit Docker Desktop and, if its WSL distro is still running, stop that distro before retrying.")
        : dt("Docker is using this disk. Quit Docker Desktop (or stop the Docker service) and try again.");
  }
}

export default function DevClean({ onRecovered }: { onRecovered: (bytes: number) => void }) {
  useLang();
  const [result, setResult] = useState<ScanResult | null>(null);
  const [scanning, setScanning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<Finding | null>(null);
  const [cleaning, setCleaning] = useState<string | null>(null);
  const scanId = useRef(0);

  const runScan = async (force = false) => {
    const id = ++scanId.current;
    setScanning(true);
    setError(null);
    try {
      const scanned = await invoke<ScanResult>("scan_system", { force });
      if (scanId.current !== id) return;
      setResult(scanned);
    } catch (e) {
      if (scanId.current === id) setError(String(e));
    } finally {
      if (scanId.current === id) setScanning(false);
    }
  };

  useEffect(() => {
    runScan();
  }, []);

  // Opening details or the confirmation sheet warrants a full hard-link walk.
  // All other rows keep the inexpensive estimate.
  const detail = confirming?.path ?? expanded;
  const selected = result?.findings.find(f => f.path === detail);
  useEffect(() => {
    if (!selected?.stamp || selected.reclaimable_exact || scanning) return;
    let current = true;
    const { path, stamp } = selected;
    invoke<{ bytes: number; exact: boolean }>("reclaimable_details", { path, stamp })
      .then(({ bytes, exact }) => {
        if (!current || !exact) return;
        const updated = { ...selected, reclaimable_bytes: bytes, reclaimable_exact: true, unchecked_files: 0 };
        setResult(prev => prev && { ...prev, findings: prev.findings.map(f => f === selected ? updated : f) });
        setConfirming(prev => prev === selected ? updated : prev);
      }).catch(() => {});
    return () => { current = false; };
  }, [selected, scanning]);

  const stats = useMemo(() => {
    if (!result) return null;
    const sum = (f: (x: Finding) => boolean) =>
      result.findings.filter(f).reduce((a, x) => a + x.size_bytes, 0);
    const total = sum(() => true);
    // What clearing really frees, not the folders' size: a uv cache linked
    // into virtualenvs is large but frees little.
    const reclaimable = result.findings
      .filter((x) => x.safety !== "risky")
      .reduce((a, x) => a + x.reclaimable_bytes, 0);
    const ml = sum((x) => x.category === "ml_models");
    const dev = sum((x) => x.category === "dev_cache");
    const appData = sum((x) => x.category === "app_data");
    const used = result.disk_total - result.disk_free;
    const real = Math.max(0, used - total);
    return { total, reclaimable, ml, dev, appData, used, real };
  }, [result]);

  const clean = async (finding: Finding) => {
    setCleaning(finding.path);
    setError(null);
    setConfirming(null);
    setExpanded(null);
    try {
      const outcome = await invoke<CleanOutcome>("clean_paths", { stamps: scanStamps([finding]),
        paths: [finding.path],
        // The Recycle Bin tab calls only what was rated safe here a safe cache.
        source: finding.safety === "safe" ? "Dev clean" : "Dev clean (not rated safe)",
      });
      if (outcome.errors.length) {
        setError(outcome.docker_in_use?.includes(finding.path)
          ? dockerInUseText(outcome, isWindows)
          : outcome.errors.join("; "));
        return;
      }
      onRecovered(outcome.freed_bytes);
      setResult((r) =>
        r ? { ...r, findings: r.findings.filter((f) => f.path !== finding.path) } : r
      );
    } catch (e) {
      setError(String(e));
    } finally {
      setCleaning(null);
    }
  };

  const reveal = (path: string) =>
    invoke("reveal_path", { path }).catch((e) => setError(String(e)));

  const segments =
    stats && result
      ? [
          { label: "Your data and apps", size: stats.real, cls: "seg-real" },
          { label: "ML models", size: stats.ml, cls: "seg-ml" },
          { label: "Dev caches", size: stats.dev, cls: "seg-dev" },
          { label: "App data found", size: stats.appData, cls: "seg-app" },
          { label: "Free", size: result.disk_free, cls: "seg-free" },
        ]
      : [];

  return (
    <>
      {confirming && (
        <ConfirmClean
          request={{
            kind: cleanKind(confirming),
            title: dt("Clean {name}?", { name: confirming.name }),
            items: [confirming.path],
            bytes: confirming.reclaimable_bytes,
            risky: confirming.safety === "risky",
          }}
          busy={cleaning === confirming.path}
          onConfirm={() => clean(confirming)}
          onCancel={() => setConfirming(null)}
        />
      )}

      <div className="view-head">
        <div>
          <h2 className="view-title">{dt("Dev clean")}</h2>
          <p className="view-sub">{dt("Known developer and ML cache locations")}</p>
        </div>
        <button className="btn" onClick={() => runScan(true)} disabled={scanning || !!cleaning || !!confirming}>
          {dt(scanning ? "Scanning…" : "Rescan")}
        </button>
      </div>

      {error && (
        <div className="banner-error">
          <span>{error}</span>
          <button className="btn-ghost" onClick={() => setError(null)}>{dt("Dismiss")}</button>
        </div>
      )}

      {scanning && !result && (
        <div className="empty-state">
          <div className="spinner" />
          <p>{dt("Scanning known cache and model locations…")}</p>
        </div>
      )}

      {result && stats && (
        <>
          <section className="metrics">
            <div className="metric accent">
              <span className="metric-label">{dt("Reclaimable now")}</span>
              <span className="metric-value">{result.findings.some(f => !f.reclaimable_exact && f.safety !== "risky") ? "≈ " : ""}{formatBytes(stats.reclaimable)}</span>
            </div>
            <div className="metric">
              <span className="metric-label">{dt("ML model data")}</span>
              <span className="metric-value">{formatBytes(stats.ml)}</span>
            </div>
            <div className="metric">
              <span className="metric-label">{dt("Dev caches")}</span>
              <span className="metric-value">{formatBytes(stats.dev)}</span>
            </div>
            <div className="metric">
              <span className="metric-label">{dt("Disk used")}</span>
              <span className="metric-value">
                {formatBytes(stats.used)}
                <span className="metric-sub"> / {formatBytes(result.disk_total)}</span>
              </span>
            </div>
          </section>

          <section>
            <h2 className="section-title">{dt("Storage breakdown")}</h2>
            <div className="breakdown">
              {segments.map((s) => (
                <div
                  key={s.label}
                  className={`seg ${s.cls}`}
                  style={{ width: `${(s.size / result.disk_total) * 100}%` }}
                  title={dt("{p0} · {p1}", { p0: dt(s.label), p1: formatBytes(s.size) })}
                />
              ))}
            </div>
            <div className="legend">
              {segments.map((s) => (
                <span key={s.label} className="legend-item">
                  <i className={`dot ${s.cls}`} />
                  {dt(s.label)} · {formatBytes(s.size)}
                </span>
              ))}
            </div>
          </section>

          <section>
            <h2 className="section-title">
              {dt("Findings")} <span className="count">{result.findings.length}</span>
            </h2>
            <div className="findings">
              {result.findings.length === 0 && (
                <div className="empty-state"><p>{dt("Nothing found — your disk is already clean.")}</p></div>
              )}
              {result.findings.map((f) => (
                <div key={f.path} className="finding">
                  <div className="finding-row">
                    <button
                      className="expander"
                      onClick={() => setExpanded(expanded === f.path ? null : f.path)}
                      aria-label={dt("Toggle details")}
                    >
                      {expanded === f.path ? dt("▾") : dt("▸")}
                    </button>
                    <div className="finding-main">
                      <div className="finding-title">
                        <span className="finding-name">{f.name}</span>
                        <span className={`badge cat-${f.category}`}>{dt(CATEGORY_LABEL[f.category])}</span>
                        <span className={`badge safety-${f.safety}`}>{dt(SAFETY_LABEL[f.safety])}</span>
                        {f.stale_days != null && f.stale_days > 90 && (
                          <span className="badge stale">{dt("Unused {n} mo", { n: Math.round(f.stale_days / 30) })}</span>
                        )}
                        {f.read_error && (
                          <span className="badge safety-risky" title={f.read_error}>{dt("Partly unreadable")}</span>
                        )}
                      </div>
                      <code className="finding-path">{f.path}</code>
                      <ul className="safety-reasons">
                        {f.reasons.map((r) => (
                          <li key={r.text} className={`reason-${r.level}`}>
                            <span className="reason-mark" aria-hidden>
                              {r.level === "ok" ? dt("✓") : r.level === "warn" ? dt("!") : dt("✕")}
                            </span>
                            {dt(r.text)}
                          </li>
                        ))}
                      </ul>
                      {!f.reclaimable_exact && (
                        <p className="finding-desc">{dt("Estimated savings. Hard links unchecked for {n} of {total} files. Expand for a full check.", { n: f.unchecked_files, total: f.file_count })}</p>
                      )}
                      {f.size_bytes - f.reclaimable_bytes >= 1e8 && (
                        <p className="finding-desc">
                          {dt(f.reclaimable_exact ? "Clearing it frees {size}." : "Estimated savings up to {size}.", { size: formatBytes(f.reclaimable_bytes) })}{dt(" ")}
                          {dt(f.reclaimable_exact ? "{size} of these files are also used elsewhere through hard links (usually your virtual environments or projects), so they stay on disk until those are removed too." : "At least {size} of these files are also used elsewhere through hard links (usually your virtual environments or projects), so they stay on disk until those are removed too.", { size: formatBytes(f.size_bytes - f.reclaimable_bytes) })}
                        </p>
                      )}
                    </div>
                    <div className="finding-size">
                      <span className="size">{formatBytes(f.size_bytes)}</span>
                      <span className="files">{dt("{n} files", { n: f.file_count.toLocaleString() })}</span>
                    </div>
                    <div className="finding-actions">
                      <button className="btn-ghost" onClick={() => reveal(f.path)}>{dt("Explore")}</button>
                      <button
                        className="btn-clean"
                        disabled={scanning || !!cleaning || !f.stamp}
                        onClick={() => setConfirming(f)}
                      >
                        {dt(cleaning === f.path ? "Cleaning…" : "Clean")}
                      </button>
                    </div>
                  </div>
                  {expanded === f.path && (
                    <div className="finding-detail">
                      <p className="finding-desc">{dt(f.description)}</p>
                      {f.children.length > 0 && (
                        <div className="children">
                          {f.children.map((c) => (
                            <div key={c.path} className="child">
                              <span className="child-name">{c.name}</span>
                              <div className="child-bar">
                                <div
                                  className="child-fill"
                                  style={{ width: `${(c.size_bytes / f.size_bytes) * 100}%` }}
                                />
                              </div>
                              <span className="child-size">{formatBytes(c.size_bytes)}</span>
                              <button className="btn-ghost sm" onClick={() => reveal(c.path)}>{dt("Show")}</button>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              ))}
            </div>
          </section>
        </>
      )}
    </>
  );
}
