import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import SectionSidebar from "../components/SectionSidebar";
import { diskNavigation, filterTools } from "./navigation";
import Overview from "./views/Overview";
import DevClean from "./views/DevClean";
import DeepClean from "./views/DeepClean";
import Browsers from "./views/Browsers";
import Uninstaller from "./views/Uninstaller";
import DriveHealth from "./views/DriveHealth";
import Junk from "./views/Junk";
import Models from "./views/Models";
import Python from "./views/Python";
import Desktop from "./views/Desktop";
import Worktrees from "./views/Worktrees";
import RecycleBin from "./views/RecycleBin";
import Projects from "./views/Projects";
import SystemSpace from "./views/SystemSpace";
import Duplicates from "./views/Duplicates";
import History from "./views/History";
import Sandboxes from "./views/Sandboxes";
import AiTools from "./views/AiTools";
import Speed from "./views/Speed";
import Startup from "./views/Startup";
import GadgetSettings from "./components/GadgetSettings";
import { formatBytes, isWindows } from "./format";
import { dt, useLang } from "./i18n";

const { main, groups, tools } = diskNavigation(isWindows);
const NAV = [{ group: "", items: main }];
const KEPT = [
  "worktrees", "projects", "system", "dupes", "sandboxes", "ai", "speed", "junk",
  "dev", "models", "python", "browsers", "desktop", "uninstall", "startup",
  "health", "history",
];

function About() {
  useLang();
  return <>
    <div className="view-head">
      <div><h2 className="view-title">{dt("Disk settings")}</h2><p className="view-sub">{dt("Storage monitor and safe cleaning controls")}</p></div>
    </div>
    <GadgetSettings />
    <p className="footnote left">{dt("Application updates remain available in Env-Tools Settings.")}</p>
  </>;
}

export default function DiskApp() {
  useLang();
  const [view, setView] = useState("overview");
  const [focusDrive, setFocusDrive] = useState<string | undefined>(undefined);
  const [query, setQuery] = useState("");
  const scroll = useRef<HTMLDivElement>(null);
  const returnTo = useRef<string | null>(null);
  const inTool = tools.has(view);
  const matches = view === "more" ? filterTools(groups, query, dt) : [];
  const [moved, setMoved] = useState(0);
  const [released, setReleased] = useState(0);
  const [opened, setOpened] = useState<Set<string>>(() => new Set());

  const navigate = (next: string, drive?: string) => {
    if (!tools.has(next) && !main.some(item => item.id === next)) return;
    if (view !== "more" || next === "more") setQuery("");
    setFocusDrive(drive);
    setView(next);
  };

  useLayoutEffect(() => {
    const container = scroll.current;
    if (!container) return;
    container.scrollTop = 0;
    if (view === "more" && returnTo.current) {
      container.querySelector<HTMLButtonElement>(`[data-view="${returnTo.current}"]`)?.focus();
      returnTo.current = null;
    }
  }, [view]);

  useEffect(() => {
    if (KEPT.includes(view)) setOpened(current => current.has(view) ? current : new Set(current).add(view));
  }, [view]);

  const kept = (id: string, element: ReactNode) => (opened.has(id) || view === id) && (
    <div style={{ display: view === id ? undefined : "none" }}>{element}</div>
  );
  const addMoved = (bytes: number) => setMoved(current => current + bytes);
  const addReleased = (bytes: number) => setReleased(current => current + bytes);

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
        {inTool && <button className="disk-tool-back" onClick={() => {
          returnTo.current = view;
          setView("more");
        }}>
          <span aria-hidden="true">←</span> {dt("More tools")}
        </button>}
        {view === "more" && <div className="disk-toolbox">
          <div className="view-head">
            <h2 className="view-title">{dt("More tools")}</h2>
            <input type="search" aria-label={dt("Search tools")} placeholder={dt("Search tools")}
              value={query} onChange={e => setQuery(e.target.value)} />
          </div>
          {matches.map(({ group, items }) => (
            <section key={group}>
              <h3>{dt(group)}</h3>
              <div className="disk-tool-grid">
                {items.map(item => (
                  <button className="disk-tool" key={item.id} data-view={item.id} onClick={() => navigate(item.id)}>
                    <span className="disk-tool-icon" aria-hidden="true">{item.icon}</span>
                    <span>
                      <strong>{dt(item.label)}</strong>
                      <small>{dt(item.sub)}</small>
                    </span>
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
        {view === "overview" && <Overview onNavigate={navigate} />}
        {kept("dev", <DevClean onRecovered={addMoved} />)}
        {kept("models", <Models onRecovered={addMoved} />)}
        {kept("python", <Python onRecovered={addMoved} />)}
        {kept("projects", <Projects onRecovered={addMoved} />)}
        {kept("worktrees", <Worktrees onRecovered={addMoved} />)}
        {kept("ai", <AiTools onRecovered={addMoved} onOpen={navigate} />)}
        {view === "deep" && <DeepClean onRecovered={addMoved} initialDrive={focusDrive} />}
        {kept("dupes", <Duplicates onRecovered={addMoved} />)}
        {kept("sandboxes", <Sandboxes onRecovered={addMoved} />)}
        {kept("system", <SystemSpace onRecovered={addReleased} />)}
        {kept("junk", <Junk onRecovered={addMoved} />)}
        {kept("desktop", <Desktop onRecovered={addMoved} />)}
        {kept("browsers", <Browsers onRecovered={addMoved} />)}
        {view === "bin" && <RecycleBin onRecovered={addReleased} />}
        {kept("uninstall", <Uninstaller onRecovered={addMoved} />)}
        {kept("speed", <Speed />)}
        {kept("startup", <Startup />)}
        {kept("health", <DriveHealth />)}
        {kept("history", <History onRecovered={addMoved} />)}
        {view === "about" && <About />}
      </main></div>
    </div>
  </div>;
}
