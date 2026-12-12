// Keep page ids stable for shortcuts in Overview and AI tools.
export function diskNavigation(windows) {
  const main = [
    { id: "overview", label: "Overview", icon: "◎", sub: "Used and free space" },
    { id: "junk", label: "Junk files", icon: "▤", sub: "Temp files and logs" },
    { id: "deep", label: "Space analysis", icon: "◉", sub: "Find large folders" },
    { id: "dupes", label: "Duplicates", icon: "⧉", sub: "Find identical files" },
    { id: "uninstall", label: "Uninstall apps", icon: "✕", sub: "Apps and leftovers" },
    { id: "bin", label: windows ? "Recycle Bin" : "Trash", icon: "♻", sub: "Restore or empty" },
    { id: "more", label: "More tools", icon: "▦", sub: "Tools and settings" },
  ];
  const groups = [
    { group: "Files and caches", items: [
      { id: "browsers", label: "Browser caches", icon: "◍", sub: "Cached website files" },
      { id: "desktop", label: "Organize desktop", icon: "▢", sub: "Screenshots and clutter" },
      { id: "sandboxes", label: "App data", icon: "▣", sub: windows ? "Hidden Store-app data" : "Containers of removed apps", alias: "App sandboxes" },
    ] },
    { group: "System tools", items: [
      { id: "startup", label: "Startup apps", icon: "⏻", sub: "What starts at sign-in" },
      { id: "speed", label: "Performance", icon: "↯", sub: "CPU, memory and processes", alias: "Speed" },
      { id: "system", label: "System space", icon: "▦", sub: windows ? "Hibernation, restore points, Docker" : "Snapshots, sleep image, Docker" },
    ] },
    { group: "Drives and settings", items: [
      { id: "health", label: "Drive health", icon: "♥", sub: "Capacity and SMART" },
      { id: "history", label: "Space history", icon: "◔", sub: "What grew, forecast, alerts" },
      { id: "about", label: "Disk settings", icon: "⚙", sub: "Floating gadget" },
    ] },
    { group: "Developer", items: [
      { id: "dev", label: "Dev clean", icon: "⌘", sub: "ML and dev caches" },
      { id: "projects", label: "Build folders", icon: "▥", sub: "node_modules, target, venvs" },
      { id: "ai", label: "AI tools", icon: "✦", sub: "Agent caches and history" },
      { id: "models", label: "ML models", icon: "◈", sub: "Per-model, used or not" },
      { id: "python", label: "Python", icon: "◐", sub: "Envs and duplicates" },
      { id: "worktrees", label: "Git worktrees", icon: "⑂", sub: "Merged spare checkouts" },
    ] },
  ];
  const tools = new Set(groups.flatMap(group => group.items.map(item => item.id)));
  return { main, groups, tools };
}

// Include both on-screen names and English terms such as "Docker" and "Git".
export function filterTools(groups, query, translate) {
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return groups;
  return groups.map(({ group, items }) => ({
    group,
    items: items.filter(({ label, sub, alias }) => {
      const fields = [group, label, sub, alias].filter(Boolean);
      const text = [...fields, ...fields.map(key => translate(key))].join(" ").toLowerCase();
      return terms.every(term => text.includes(term));
    }),
  })).filter(({ items }) => items.length);
}
