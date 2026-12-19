import { scanStamps } from "../cleanSelection.js";
import { useEffect, useRef, useState } from "react";
import { invoke, invokeWithPreview, listen, type UnlistenFn } from "../adapter";
import { formatBytes, isWindows } from "../format";
import ConfirmClean from "../components/ConfirmClean";
import type { AppInfo, CleanOutcome, LeftoverEntry } from "../types";
import { dt, useLang } from "../i18n";
import { useDiskScan } from "./useDiskScan";

// User-scoped Windows installs can live directly in AppData, alongside the
// name-matched data folders. Neither the program nor its parent is leftover data.
function overlapsInstall(candidate: string, installPath: string) {
  const normalize = (path: string) => path.replace(/[\\/]+/g, "\\").replace(/\\$/, "").toLowerCase();
  const root = normalize(installPath);
  const data = normalize(candidate);
  return root !== "" && (root === data || root.startsWith(data + "\\") || data.startsWith(root + "\\"));
}

type Operation = { phase: "starting" | "uninstalling" | "error"; message?: string };
type FinishedPayload = { name: string; command: string; removed: boolean; exit_code: number | null };

const appKey = (app: Pick<AppInfo, "name" | "path" | "uninstall_command">) =>
  `${app.name}\n${app.uninstall_command || app.path}`;
const active = (operation?: Operation) => operation?.phase === "starting" || operation?.phase === "uninstalling";

export default function Uninstaller({ onRecovered }: { onRecovered: (bytes: number) => void }) {
  useLang();
  const [apps, setApps] = useState<AppInfo[] | null>(null);
  const [selected, setSelected] = useState<AppInfo | null>(null);
  const [leftovers, setLeftovers] = useState<LeftoverEntry[] | null>(null);
  const [checked, setChecked] = useState<Set<string>>(new Set());
  const [marked, setMarked] = useState<Set<string>>(new Set());
  const [operations, setOperations] = useState<Record<string, Operation>>({});
  const [confirming, setConfirming] = useState<"launch" | "remove" | "batch" | null>(null);
  const [working, setWorking] = useState(false);
  const [uninstallMode, setUninstallMode] = useState<"direct" | "settings" | "searching" | "manual">("direct");
  const selection = useRef(0);
  const selectedRef = useRef<AppInfo | null>(null);
  const removalsDuringScan = useRef<Set<string> | null>(null);
  selectedRef.current = selected;

  const closePanel = () => {
    selection.current++;
    setSelected(null);
    setLeftovers(null);
    setChecked(new Set());
    setConfirming(null);
  };

  const { scanning, error, setError, scan, refreshAfter } = useDiskScan(async () => {
    closePanel();
    if (!isWindows) {
      setApps(await invoke<AppInfo[]>("list_apps"));
      return;
    }
    const removed = new Set<string>();
    removalsDuringScan.current = removed;
    const show = (rows: AppInfo[]) => {
      const visible = rows.filter(app => !removed.has(appKey(app)));
      setApps(visible);
      setSelected(current => current ? visible.find(app => appKey(app) === appKey(current)) ?? null : null);
    };
    try {
      show(await invokeWithPreview("list_apps", "app-list-preview", show));
    } finally {
      removalsDuringScan.current = null;
    }
  });
  const busy = working || scanning || uninstallMode === "searching";
  const detailLocked = working || confirming != null || uninstallMode === "searching";
  const awaitingUninstall = Object.values(operations).some(active);

  useEffect(() => {
    scan();
  }, []);

  useEffect(() => {
    if (!isWindows || !awaitingUninstall) return;
    let disposed = false;
    let unlisten: UnlistenFn | undefined;
    listen("app-uninstall-finished", event => {
      const result = event.payload as FinishedPayload;
      const key = appKey({ name: result.name, path: "", uninstall_command: result.command });
      setMarked(prev => {
        const next = new Set(prev);
        next.delete(key);
        return next;
      });
      if (result.removed) {
        removalsDuringScan.current?.add(key);
        setApps(prev => prev?.filter(app => appKey(app) !== key) ?? null);
        setOperations(prev => {
          const next = { ...prev };
          delete next[key];
          return next;
        });
        if (selectedRef.current && appKey(selectedRef.current) === key) closePanel();
        return;
      }
      const message = result.exit_code
        ? dt("Uninstaller exited with code {code}; the app is still installed.", { code: result.exit_code })
        : dt("Uninstall finished; the app is still installed.");
      setOperations(prev => ({ ...prev, [key]: { phase: "error", message } }));
      setError(`${result.name} · ${message}`);
    }).then(off => { if (disposed) off(); else unlisten = off; });
    return () => { disposed = true; unlisten?.(); };
  }, [awaitingUninstall]);

  const select = async (app: AppInfo) => {
    if (detailLocked) return;
    const token = ++selection.current;
    setSelected(app);
    setUninstallMode(app.uninstall_via_settings || !app.uninstall_command ? "settings" : "direct");
    setLeftovers(null);
    setChecked(new Set());
    setConfirming(null);
    setError(null);
    try {
      const found = await invoke<LeftoverEntry[]>("app_leftovers", {
        bundleId: app.bundle_id,
        name: app.name,
      });
      if (token !== selection.current) return;
      setLeftovers(isWindows ? found.filter(l => !overlapsInstall(l.path, app.path)) : found);
      if (!isWindows) {
        setChecked(new Set([app.path, ...found.filter(l => l.confident).map(l => l.path)]));
      }
    } catch (e) {
      if (token !== selection.current) return;
      setError(String(e));
      setLeftovers([]);
    }
  };

  const toggle = (path: string) => {
    setConfirming(null);
    setChecked(prev => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };

  const toggleApp = (app: AppInfo) => {
    const key = appKey(app);
    if (!app.uninstall_command || active(operations[key])) return;
    setMarked(prev => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const openInstalledApps = async () => {
    if (!isWindows || busy || !selected || active(operations[appKey(selected)])) return;
    setUninstallMode("searching");
    setError(null);
    try {
      const filtered = await invoke<boolean>("open_installed_apps", { name: selected.name });
      setUninstallMode(filtered ? "settings" : "manual");
    } catch {
      setUninstallMode("settings");
      setError(dt("Open Windows Settings → Apps → Installed apps and search for {name}.", { name: selected.name }));
    }
  };

  const startUninstall = async (targets: AppInfo[]) => {
    if (busy) return;
    const eligible = targets.filter(app => app.uninstall_command && !active(operations[appKey(app)]));
    if (!eligible.length) return;
    const keys = new Set(eligible.map(appKey));
    setConfirming(null);
    setError(null);
    setMarked(prev => {
      const next = new Set(prev);
      for (const key of keys) next.delete(key);
      return next;
    });
    setOperations(prev => {
      const next = { ...prev };
      for (const app of eligible) next[appKey(app)] = { phase: "starting" };
      return next;
    });
    await Promise.all(eligible.map(async app => {
      const key = appKey(app);
      try {
        await invoke("run_uninstaller", { name: app.name, command: app.uninstall_command });
        setOperations(prev => {
          if (prev[key]?.phase !== "starting") return prev;
          return { ...prev, [key]: { phase: "uninstalling" } };
        });
      } catch (e) {
        const message = String(e);
        if (message.includes("os error 1223")) {
          setOperations(prev => {
            const next = { ...prev };
            delete next[key];
            return next;
          });
          return;
        }
        const friendly = message.includes("Uninstaller not found in the current app list")
          ? dt("The app or its uninstaller changed. Rescan and try again.")
          : dt("The uninstaller could not start. Try Windows Settings.");
        setOperations(prev => ({ ...prev, [key]: { phase: "error", message: friendly } }));
        if (selectedRef.current && appKey(selectedRef.current) === key) setUninstallMode("settings");
        setError(`${app.name} · ${friendly}`);
      }
    }));
  };

  const launch = () => {
    if (!isWindows || uninstallMode !== "direct" || busy || !selected?.uninstall_command || active(operations[appKey(selected)])) return;
    void startUninstall([selected]);
  };

  const paths = isWindows ? (leftovers ?? []).filter(l => checked.has(l.path)).map(l => l.path) : [...checked];
  const remove = async () => {
    if (busy || !selected || !leftovers || !paths.length || active(operations[appKey(selected)])) return;
    setWorking(true);
    setConfirming(null);
    setError(null);
    try {
      const outcome = await invoke<CleanOutcome>("clean_paths", { stamps: scanStamps([selected, ...leftovers]), paths, source: "Uninstaller" });
      onRecovered(outcome.freed_bytes);
      if (isWindows || outcome.errors.length || !checked.has(selected.path)) {
        await refreshAfter(outcome.errors);
      } else {
        const key = appKey(selected);
        setApps(current => current?.filter(app => appKey(app) !== key) ?? null);
        closePanel();
      }
    } catch (e) {
      setError(String(e));
    } finally {
      setWorking(false);
    }
  };

  const selectedTotal = selected
    ? (!isWindows && checked.has(selected.path) ? selected.size_bytes : 0) +
      (leftovers ?? []).filter(l => checked.has(l.path)).reduce((a, l) => a + l.size_bytes, 0)
    : 0;
  const selectedOperation = selected ? operations[appKey(selected)] : undefined;
  const selectedActive = active(selectedOperation);
  const uninstallable = isWindows ? (apps ?? []).filter(app => app.uninstall_command) : [];
  const selectable = uninstallable.filter(app => !active(operations[appKey(app)]));
  const markedApps = uninstallable.filter(app => marked.has(appKey(app)) && !active(operations[appKey(app)]));
  const allMarked = selectable.length > 0 && selectable.every(app => marked.has(appKey(app)));
  const runningCount = Object.values(operations).filter(active).length;

  return (
    <>
      {isWindows && selected && confirming === "launch" && (
        <div className="modal-backdrop" role="dialog" aria-modal="true" onClick={() => setConfirming(null)}>
          <div className="modal" onClick={e => e.stopPropagation()}>
            <h3 className="modal-title">{dt("Launch uninstaller")} · {selected.name}</h3>
            <div className="modal-actions uninstall-confirm-actions">
              <button type="button" className="btn" onClick={() => setConfirming(null)}>{dt("Cancel")}</button>
              <button type="button" className="btn-danger" disabled={busy} onClick={launch}>{dt("Launch uninstaller")}</button>
            </div>
          </div>
        </div>
      )}
      {isWindows && confirming === "batch" && markedApps.length > 0 && (
        <div className="modal-backdrop" role="dialog" aria-modal="true" onClick={() => setConfirming(null)}>
          <div className="modal" onClick={e => e.stopPropagation()}>
            <h3 className="modal-title">{dt("Uninstall {n} apps?", { n: markedApps.length })}</h3>
            <p className="modal-body">{dt("Each app's uninstaller will open. Complete its prompts; you can keep using this list while they run.")}</p>
            <div className="modal-items">
              {markedApps.map(app => <code className="modal-item" key={appKey(app)}>{app.name}</code>)}
            </div>
            <div className="modal-actions uninstall-confirm-actions">
              <button type="button" className="btn" onClick={() => setConfirming(null)}>{dt("Cancel")}</button>
              <button type="button" className="btn-danger" onClick={() => void startUninstall(markedApps)}>{dt("Launch uninstaller")}</button>
            </div>
          </div>
        </div>
      )}
      {isWindows && selected && confirming === "remove" && (
        <ConfirmClean
          request={{
            kind: "userfile",
            title: dt("Move the selected data to the Recycle Bin?"),
            items: paths,
            bytes: selectedTotal,
            risky: true,
          }}
          busy={busy}
          onConfirm={remove}
          onCancel={() => setConfirming(null)}
        />
      )}
      <div className="view-head">
        <div>
          <h2 className="view-title">{dt("Uninstall apps")}</h2>
          <p className="view-sub">{dt(isWindows ? "Uninstall apps or review related data separately." : "Remove an app together with everything it left behind")}</p>
        </div>
        <button className="btn" onClick={scan} disabled={busy || confirming != null}>
          {dt(scanning ? "Scanning…" : "Rescan")}
        </button>
      </div>

      {runningCount > 0 && (
        <div className="banner-info" role="status">
          {dt("{n} uninstallers running. You can uninstall other apps meanwhile.", { n: runningCount })}
        </div>
      )}

      {error && (
        <div className="banner-error">
          <span>{error}</span>
          <button className="btn-ghost" onClick={() => setError(null)}>{dt("Dismiss")}</button>
        </div>
      )}

      {scanning && !apps && (
        <div className="empty-state">
          <div className="spinner" />
          <p>{dt("Listing installed apps and their sizes…")}</p>
        </div>
      )}
      {scanning && apps && <div className="banner-info" role="status">{dt("Measuring app and data sizes…")}</div>}

      {isWindows && uninstallable.length > 0 && (
        <div className="uninstall-batch">
          <label title={dt("Only apps with a supported uninstaller can be selected.")}>
            <input
              type="checkbox"
              aria-label={dt("Select all uninstallable apps")}
              checked={allMarked}
              disabled={!selectable.length}
              onChange={() => setMarked(allMarked ? new Set() : new Set(selectable.map(appKey)))}
            />
            <span>{markedApps.length ? dt("{n} selected", { n: markedApps.length }) : dt("Select apps to uninstall together")}</span>
          </label>
          <button className="btn-danger" disabled={busy || !markedApps.length || confirming != null} onClick={() => setConfirming("batch")}>
            {dt("Uninstall selected ({n})", { n: markedApps.length })}
          </button>
        </div>
      )}

      <div className={`uninstall-layout ${selected ? "with-panel" : ""}`}>
        <div className="findings">
          {apps?.map(app => {
            const key = appKey(app);
            const operation = operations[key];
            const running = active(operation);
            return (
              <div key={key} className={`app-row ${selected && appKey(selected) === key ? "is-selected" : ""}${running ? " is-uninstalling" : ""}`}>
                {isWindows && (
                  <input
                    className="app-check"
                    type="checkbox"
                    aria-label={dt("Select {name}", { name: app.name })}
                    title={app.uninstall_command ? dt("Select {name}", { name: app.name }) : dt("Only apps with a supported uninstaller can be selected.")}
                    checked={marked.has(key)}
                    disabled={!app.uninstall_command || running}
                    onChange={() => toggleApp(app)}
                  />
                )}
                <button className="app-row-main" disabled={detailLocked} onClick={() => select(app)}>
                  <span className="finding-name">{app.name}</span>
                  {app.version && <span className="badge stale">{dt("v")}{app.version}</span>}
                  {app.last_used_days != null && app.last_used_days > 90 && (
                    <span className="badge safety-caution">{dt("Unused {n} mo", { n: Math.round(app.last_used_days / 30) })}</span>
                  )}
                  {operation && (
                    <span className={`badge app-status ${operation.phase === "error" ? "error" : ""}`} title={operation.message || ""}>
                      {dt(operation.phase === "starting" ? "Starting…" : operation.phase === "uninstalling" ? "Uninstalling…" : "Uninstall incomplete")}
                    </span>
                  )}
                  <span className="app-size">
                    {scanning && app.size_bytes === 0 ? "—" : formatBytes(app.size_bytes)}
                    {app.data_bytes > 0 && (
                      <span className="app-data">{dt(" + {size} data", { size: formatBytes(app.data_bytes) })}</span>
                    )}
                  </span>
                </button>
              </div>
            );
          })}
        </div>

        {selected && (
          <div className="panel">
            <div className="panel-head">
              <span className="finding-name">{selected.name}</span>
              <button className="btn-ghost sm" disabled={working || uninstallMode === "searching"} onClick={closePanel}>{dt("Close")}</button>
            </div>
            {selected.bundle_id && <code className="finding-path">{selected.bundle_id}</code>}

            {isWindows && uninstallMode !== "direct" ? (
              <>
                <button className="btn" disabled={busy || selectedActive} onClick={openInstalledApps}>
                  {uninstallMode === "searching" ? dt("Finding app…")
                    : selected.uninstall_via_settings || selected.uninstall_command
                      ? dt("Uninstall in Windows Settings")
                      : dt("Find in Windows Settings")}
                </button>
                {uninstallMode === "manual" && (
                  <p className="view-sub" role="status" style={{ userSelect: "text", overflowWrap: "anywhere" }}>
                    {dt("Search Installed apps for {name}.", { name: selected.name })}
                  </p>
                )}
              </>
            ) : isWindows ? (
              <button className="btn" disabled={!selected.uninstall_command || busy || selectedActive} onClick={() => setConfirming("launch")}>
                {dt(selectedActive ? "Uninstalling…" : selectedOperation?.phase === "error" ? "Retry uninstaller" : "Launch uninstaller")}
              </button>
            ) : (
              <label className="check-row">
                <input
                  type="checkbox"
                  disabled={busy || !leftovers}
                  checked={checked.has(selected.path)}
                  onChange={() => toggle(selected.path)}
                />
                <span className="child-name">{dt("App bundle")}</span>
                <span className="child-size">{formatBytes(selected.size_bytes)}</span>
              </label>
            )}

            <h3 className="section-title" style={{ marginTop: 14 }}>
              {dt("Related data")} {leftovers ? dt("({p0})", { p0: leftovers.length }) : dt("")}
            </h3>
            {!leftovers && <div className="spinner sm" />}
            {leftovers?.length === 0 && <p className="view-sub">{dt("No leftover data found.")}</p>}
            {leftovers?.map(l => (
              <label key={l.path} className="check-row" title={l.path}>
                <input
                  type="checkbox"
                  disabled={busy || selectedActive}
                  checked={checked.has(l.path)}
                  onChange={() => toggle(l.path)}
                />
                <span className="child-name">{dt(l.label)}</span>
                {!l.confident && <span className="badge safety-caution">{dt("Name match")}</span>}
                <span className="child-size">{formatBytes(l.size_bytes)}</span>
              </label>
            ))}

            <div className="panel-foot">
              {isWindows ? (
                <button className="btn-danger" disabled={busy || selectedActive || !paths.length} onClick={() => setConfirming("remove")}>
                  {dt("Move selected data to the Recycle Bin ({size})", { size: formatBytes(selectedTotal) })}
                </button>
              ) : confirming === "remove" ? (
                <span className="confirm">
                  <button className="btn-danger" onClick={remove} disabled={busy || !paths.length}>
                    {dt(working ? "Removing…" : "Move {size} to Trash", { size: formatBytes(selectedTotal) })}
                  </button>
                  <button className="btn-ghost" onClick={() => setConfirming(null)}>{dt("Cancel")}</button>
                </span>
              ) : (
                <button
                  className="btn-danger"
                  disabled={!paths.length || busy}
                  onClick={() => setConfirming("remove")}
                >
                  {dt("Uninstall ({size})", { size: formatBytes(selectedTotal) })}
                </button>
              )}
            </div>
          </div>
        )}
      </div>
    </>
  );
}
