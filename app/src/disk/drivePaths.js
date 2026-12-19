export function driveRoot(mount, windows) {
  if (!windows) return mount;
  const value = mount.trim();
  return /^[A-Za-z]:$/.test(value) ? `${value}\\` : value;
}

export function mountKey(mount, windows) {
  const root = driveRoot(mount, windows);
  return windows ? root.replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase()
    : root === "/" ? root : root.replace(/\/+$/, "");
}
