// Personal files always require an explicit choice. An unreadable or elevated
// location must also be selected by hand, even when its cache is rebuildable.
export function junkTier(group, item) {
  if (!group.cleanable || (!item.location && !item.stamp)) return "info";
  return item.location && item.safe && !item.read_error && !item.needs_admin && item.size_bytes > 0
    ? "recommended" : "review";
}

export function junkBytes(items) {
  return items.reduce((total, item) => total + item.size_bytes, 0);
}

export function junkView(groups, query, filter, order, translate) {
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const rows = [];
  const counts = { all: 0, recommended: 0, review: 0, info: 0 };
  const seen = new Set();
  for (const group of groups) {
    const items = [];
    for (const item of group.items) {
      if (seen.has(item.path)) continue;
      seen.add(item.path);
      const tier = junkTier(group, item);
      const text = [translate(group.title), translate(item.label), item.path].join(" ").toLowerCase();
      if (!terms.every(term => text.includes(term))) continue;
      counts.all++;
      counts[tier]++;
      if (filter === "all" || tier === filter) items.push({ ...item, tier });
    }
    if (items.length) {
      items.sort((a, b) => (order === "oldest" && (b.stale_days ?? -1) - (a.stale_days ?? -1))
        || b.size_bytes - a.size_bytes || a.path.localeCompare(b.path));
      rows.push({ ...group, items, total_bytes: junkBytes(items) });
    }
  }
  rows.sort((a, b) => Number(b.cleanable) - Number(a.cleanable) ||
    (order === "oldest" && (b.items[0].stale_days ?? -1) - (a.items[0].stale_days ?? -1)) ||
    b.total_bytes - a.total_bytes);
  const candidates = rows.flatMap(group => group.items).filter(row => row.tier !== "info");
  return { rows, counts, candidates, recommended: candidates.filter(row => row.tier === "recommended") };
}

// Keep each result even if the next command or the subsequent rescan fails.
export async function cleanJunk(items, invoke, token, onLocation) {
  const files = items.filter(item => !item.location && item.stamp && item.tier === "review");
  const locations = items.filter(item => item.location && item.tier !== "info");
  const result = { bytes: 0, moved: 0, errors: [], locations: null };
  const run = async (command, args) => {
    try {
      const outcome = await invoke(command, args);
      result.bytes += outcome.freed_bytes;
      result.moved += outcome.moved;
      result.errors.push(...outcome.errors);
      return outcome;
    } catch (e) {
      result.errors.push(String(e));
      return null;
    }
  };
  if (files.length) {
    await run("clean_paths", {
      paths: files.map(item => item.path),
      stamps: Object.fromEntries(files.map(item => [item.path, item.stamp])),
      source: "Junk files",
    });
  }
  if (locations.length) {
    onLocation(locations[0].location);
    result.locations = await run("clean_locations", { ids: locations.map(item => item.location), token });
  }
  return result;
}
