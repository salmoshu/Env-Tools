// Only send identities from the exact rows the user reviewed. Missing identities fail closed in Rust.
export function scanStamps(rows) {
  return Object.fromEntries(rows.flatMap(row => row?.stamp ? [[row.path, row.stamp]] : []));
}

/** @returns {"docker" | "environment" | "cache" | "manual" | "model" | "userfile"} */
export function cleanKind(finding) {
  if (finding.rule_id === "docker") return "docker";
  if (finding.rule_id === "conda-envs") return "environment";
  if (finding.restore === "never") return "userfile";
  if (finding.category === "ml_models" || finding.restore === "download") return "model";
  if (finding.restore === "manual") return "manual";
  return finding.restore === "automatic" ? "cache" : "userfile";
}
