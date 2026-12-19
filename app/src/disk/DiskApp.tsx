import { setHistoryVisible } from "./adapter";
import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import SectionSidebar from "../components/SectionSidebar";
import { diskNavigation, filterTools } from "./navigation";
import Overview from "./views/Overview";
import DevClean from "./views/DevClean";
import DeepClean from "./views/DeepClean";
import Browsers from "./views/Browsers";
import Uninstaller from "./views/Uninstaller";
import Junk from "./views/Junk";
import RecycleBin from "./views/RecycleBin";
import Projects from "./views/Projects";
import SystemSpace from "./views/SystemSpace";
import AiTools from "./views/AiTools";
import Startup from "./views/Startup";
import GadgetSettings from "./components/GadgetSettings";
import Desktop from "./views/Desktop";
import DriveHealth from "./views/DriveHealth";
import Duplicates from "./views/Duplicates";
import History from "./views/History";
import Models from "./views/Models";
import Python from "./views/Python";
import Sandboxes from "./views/Sandboxes";
import Speed from "./views/Speed";
import Worktrees from "./views/Worktrees";
import { formatBytes, isWindows, isMac } from "./format";
import { dt, useLang } from "./i18n";

const { main, cleanup, system, groups } = diskNavigation(isWindows, isMac);
const NAV = [{ group: "", items: main }];
const moreTools = new Set(groups.flatMap(group => group.items.map(item => item.id)));

function About() {
  return <>
    <div className="view-head">
      <div><h2 className="view-title">{dt("Disk settings")}</h2><p className="view-sub">{dt("Storage monitor and safe cleaning controls")}</p></div>
    </div>
    <GadgetSettings />
    <p className="footnote left">{dt("Application updates remain available in Env-Tools Settings.")}</p>
  </>;
}

function WorkspaceTabs({
  label,
  items,
  value,
  onChange,
}: {
  label: string;
  items: { id: string; label: string; icon: string }[];
  value: string;
  onChange: (id: string) => void;
}) {
  return (
    <nav className="disk-workspace-tabs" aria-label={dt(label)}>
      {items.map(item => (
        <button
          key={item.id}
          type="button"
          className={value === item.id ? "active" : ""}
          aria-pressed={value === item.id}
          onClick={() => onChange(item.id)}
        >
          <span aria-hidden="true">{item.icon}</span>{dt(item.label)}
        </button>
      ))}
    </nav>
  );
}

export default function DiskApp({ active }: { active: boolean }) {
  useLang();
  const [view, setView] = useState("overview");
  const [query, setQuery] = useState("");
  const [cleanupTab, setCleanupTab] = useState("dev");
  const [appsTab, setAppsTab] = useState(system[0].id);
  const [focusDrive, setFocusDrive] = useState<string | undefined>(undefined);
  const scroll = useRef<HTMLDivElement>(null);
  const [moved, setMoved] = useState(0);
  const [released, setReleased] = useState(0);
  const [opened, setOpened] = useState<Set<string>>(() => new Set());
  const activeKey = view === "cleanup" ? `cleanup:${cleanupTab}` : view === "apps" ? `apps:${appsTab}` : view;

  useEffect(() => {
    setHistoryVisible(active && view === "history");
    return () => setHistoryVisible(false);
  }, [active, view]);

  const navigate = (next: string, drive?: string) => {
    let destination = next;
    if (cleanup.some(item => item.id === next)) {
      setCleanupTab(next);
      destination = "cleanup";
    } else if (system.some(item => item.id === next)) {
      setAppsTab(next);
      destination = "apps";
    }
    if (!main.some(item => item.id === destination) && !moreTools.has(destination)) return;
    setFocusDrive(drive);
    setView(destination);
  };

  useLayoutEffect(() => {
    if (scroll.current) scroll.current.scrollTop = 0;
  }, [view, cleanupTab, appsTab]);

  useEffect(() => {
    if (activeKey === "overview") return;
    setOpened(current => current.has(activeKey) ? current : new Set(current).add(activeKey));
  }, [activeKey]);

  const kept = (id: string, element: ReactNode) => (opened.has(id) || activeKey === id) && (
    <div className="disk-workspace-panel" style={{ display: activeKey === id ? undefined : "none" }}>{element}</div>
  );
  const addMoved = (bytes: number) => setMoved(current => current + bytes);
  const addReleased = (bytes: number) => setReleased(current => current + bytes);
  const showCleanup = view === "cleanup" || cleanup.some(item => opened.has(`cleanup:${item.id}`));
  const showApps = view === "apps" || system.some(item => opened.has(`apps:${item.id}`));
  const inTool = moreTools.has(view);
  const matches = view === "more" ? filterTools(groups, query, dt) : [];

  return <div className="disk-shell">
    <SectionSidebar label={dt("Disk")} groups={NAV} view={inTool ? "more" : view} onSelect={navigate} translate={dt}>
      <div className="disk-sidebar-foot">
        {moved > 0 && <div className="disk-recovered">{dt("Moved to Trash this session")}<strong>{formatBytes(moved)}</strong></div>}
        {released > 0 && <div className="disk-recovered">{dt("Recovered this session")}<strong>{formatBytes(released)}</strong></div>}
        <p>{dt("Files go to the {bin} unless stated otherwise.", { bin: dt(isWindows ? "Recycle Bin" : "Trash") })}</p>
      </div>
    </SectionSidebar>
    <div className="jharu-root disk-content">
      <div className="content-scroll" ref={scroll}><main className="content">
        {inTool && <button className="disk-tool-back" onClick={() => navigate("more")}>
          <span aria-hidden="true">←</span> {dt("More tools")}
        </button>}
        {view === "more" && <div className="disk-toolbox">
          <div className="view-head">
            <h2 className="view-title">{dt("More tools")}</h2>
            <input type="search" aria-label={dt("Search tools")} placeholder={dt("Search tools")}
              value={query} onChange={event => setQuery(event.target.value)} />
          </div>
          {matches.map(({ group, items }) => (
            <section key={group}>
              <h3>{dt(group)}</h3>
              <div className="disk-tool-grid">
                {items.map(item => (
                  <button className="disk-tool" key={item.id} data-view={item.id} onClick={() => navigate(item.id)}>
                    <span className="disk-tool-icon" aria-hidden="true">{item.icon}</span>
                    <span><strong>{dt(item.label)}</strong><small>{dt(item.sub)}</small></span>
                  </button>
                ))}
              </div>
            </section>
          ))}
          {!matches.length && <div className="empty-state">
            {dt("No matching tools")}
            <button className="btn-ghost" onClick={() => setQuery("")}>{dt("Clear search")}</button>
          </div>}
        </div>}
        {active && view === "overview" && <Overview onNavigate={navigate} />}
        {showCleanup && <section style={{ display: view === "cleanup" ? undefined : "none" }}>
          <WorkspaceTabs label="Cleanup sections" items={cleanup} value={cleanupTab} onChange={setCleanupTab} />
          {kept("cleanup:dev", <DevClean onRecovered={addMoved} />)}
          {kept("cleanup:projects", <Projects onRecovered={addMoved} />)}
          {kept("cleanup:ai", <AiTools onRecovered={addMoved} />)}
          {kept("cleanup:browsers", <Browsers onRecovered={addMoved} />)}
          {kept("cleanup:junk", <Junk onRecovered={addMoved} />)}
        </section>}
        {active && view === "deep" && <DeepClean onRecovered={addMoved} initialDrive={focusDrive} />}
        {showApps && <section style={{ display: view === "apps" ? undefined : "none" }}>
          {system.length > 1 && <WorkspaceTabs label="System sections" items={system} value={appsTab} onChange={setAppsTab} />}
          {kept("apps:uninstall", <Uninstaller onRecovered={addMoved} />)}
          {kept("apps:startup", <Startup />)}
          {kept("apps:system", <SystemSpace onRecovered={addReleased} />)}
        </section>}
        {view === "bin" && <RecycleBin onRecovered={addReleased} />}
        {kept("dupes", <Duplicates onRecovered={addMoved} />)}
        {kept("desktop", <Desktop onRecovered={addMoved} />)}
        {kept("sandboxes", <Sandboxes onRecovered={addMoved} />)}
        {active && view === "speed" && <Speed />}
        {kept("health", <DriveHealth />)}
        {kept("history", <History onRecovered={addReleased} />)}
        {kept("models", <Models onRecovered={addMoved} />)}
        {kept("python", <Python onRecovered={addMoved} />)}
        {kept("worktrees", <Worktrees onRecovered={addMoved} />)}
        {view === "about" && <About />}
      </main></div>
    </div>
  </div>;
}
