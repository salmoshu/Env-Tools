import { useEffect, useState } from "react";
import { fetchAnalytics } from "./analyticsRange.js";

function groupKey(session, group) {
  return group === "project" ? session.project || "(unknown)" : session.agent || "?";
}

export function sessionGroups(rows, group) {
  if (group === "none") return [];
  const groups = new Map();
  for (const row of rows) {
    const key = groupKey(row, group);
    if (!groups.has(key)) groups.set(key, {
      key, workDir: row.work_dir, count: row.group_count, total: row.group_total, shown: [],
    });
    groups.get(key).shown.push(row);
  }
  return [...groups.values()];
}

// Older SSH agents ship up to 500 rows in the overview itself. Only use those
// rows on old agents, where the header also identifies the limited range.
function legacyPage(analytics, sort, group, speed, page) {
  const rows = [...(analytics.sessions || [])];
  const value = (s) => sort.key === "rate" && speed === "gen" ? s.gen_rate ?? s.rate ?? 0 : s[sort.key] || 0;
  const groups = new Map();
  let total = 0;
  for (const row of rows) {
    const key = groupKey(row, group);
    const stats = groups.get(key) || { group_count: 0, group_total: 0 };
    stats.group_count++;
    stats.group_total += row.total;
    groups.set(key, stats);
    total += row.total;
  }
  rows.sort((a, b) => (group === "none" ? 0 : groupKey(a, group).localeCompare(groupKey(b, group)))
    || (value(a) - value(b)) * sort.dir);
  page = Math.min(page, Math.ceil(rows.length / 100) || 1);
  return {
    sessions: rows.slice((page - 1) * 100, page * 100).map((s) => ({ ...s, ...groups.get(groupKey(s, group)) })),
    session_total: total, session_count: rows.length, page, page_size: 100,
  };
}

export function useSessionPage(analytics, period, agent, target, sort, group, speed) {
  const scope = JSON.stringify([period, agent, target, sort, group, speed]);
  const [cursor, setCursor] = useState(null);
  const [result, setResult] = useState(null);
  const page = cursor?.scope === scope ? cursor.page : 1;
  useEffect(() => { setCursor(null); }, [scope]);
  const key = scope + "|" + page;

  useEffect(() => {
    if (!analytics) return;
    let cancelled = false;
    const query = { page, sort: sort.key, order: sort.dir < 0 ? "desc" : "asc", group, speed };
    async function load() {
      try {
        const data = analytics.history_version
          ? (await fetchAnalytics(period, agent, target, query))?.analytics
          : legacyPage(analytics, sort, group, speed, page);
        if (!cancelled) setResult({ key, data, failed: !data });
      } catch {
        if (!cancelled) setResult({ key, failed: true });
      }
    }
    load();
    return () => { cancelled = true; };
  }, [analytics, period, agent, target, key, page, sort, group, speed]);

  const current = analytics && result?.key === key ? result : null;
  const data = current?.data;
  const count = data?.session_count || 0;
  return {
    rows: data?.sessions || [], total: data?.session_total || 0, count,
    loading: !current, failed: current?.failed, page: data?.page || page,
    pages: Math.ceil(count / (data?.page_size || 100)) || 1,
    go: (next) => setCursor({ scope, page: next }),
  };
}
