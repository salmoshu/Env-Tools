export function diskNavigation(windows, mac = false) {
  const main = [
    { id: "overview", label: "Overview", icon: "◎" },
    { id: "cleanup", label: "Cleanup center", icon: "✦" },
    { id: "deep", label: "Space analysis", icon: "◉" },
    { id: "apps", label: "Apps & system", icon: "▦" },
    { id: "bin", label: windows ? "Recycle Bin" : "Trash", icon: "♻" },
    { id: "more", label: "More tools", icon: "⋯" },
  ];
  const cleanup = [
    { id: "dev", label: "Dev clean", icon: "⌘" },
    { id: "projects", label: "Build folders", icon: "▥" },
    { id: "ai", label: "AI tools", icon: "✦" },
    { id: "browsers", label: "Browser caches", icon: "◍" },
    { id: "junk", label: "Junk files", icon: "▤" },
  ];
  const system = [
    { id: "uninstall", label: "Uninstall apps", icon: "✕" },
    { id: "startup", label: "Startup apps", icon: "⏻" },
    { id: "system", label: "System space", icon: "▦" },
  ];
  const groups = [
    { group: "Files and caches", items: [
      { id: "dupes", label: "Duplicates", icon: "⧉", sub: "Find identical files" },
      { id: "desktop", label: "Organize desktop", icon: "▢", sub: "Screenshots and clutter" },
      { id: "sandboxes", label: "App data", icon: "▣", sub: windows ? "Hidden Store-app data" : "Containers of removed apps", alias: "App sandboxes" },
    ] },
    { group: "Drives and settings", items: [
      { id: "speed", label: "Performance", icon: "↯", sub: "CPU, memory and processes", alias: "Speed" },
      { id: "health", label: "Drive health", icon: "♥", sub: "Capacity and SMART" },
      { id: "history", label: "Space history", icon: "◔", sub: "What grew, forecast, alerts" },
      { id: "about", label: "Disk settings", icon: "⚙", sub: "Floating gadget" },
    ] },
    { group: "Developer", items: [
      { id: "models", label: "ML models", icon: "◈", sub: "Per-model, used or not" },
      { id: "python", label: "Python", icon: "◐", sub: "Envs and duplicates" },
      { id: "worktrees", label: "Git worktrees", icon: "⑂", sub: "Merged spare checkouts" },
    ] },
  ];
  if (windows || mac) return { main, cleanup, system, groups };
  // The Linux backend supports moving to Trash, but cannot list/restore it or manage app registrations.
  return {
    main: main.filter(item => item.id !== "bin").map(item =>
      item.id === "apps" ? { ...item, label: "System space" } : item),
    cleanup, system: system.filter(item => item.id === "system"),
    groups: groups.map(group => ({
      ...group,
      items: group.items
        .filter(item => !["sandboxes", "speed"].includes(item.id))
        .map(item => item.id === "health" ? { ...item, sub: "Capacity and forecast" } : item),
    })),
  };
}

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
