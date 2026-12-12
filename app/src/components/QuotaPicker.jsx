import { AGENT_ACCOUNTS, agentProviderKey, quotaProviderNames } from "../agentAccounts.js";
import { t } from "../i18n.js";
import { mergeDisplayOrder } from "../utils.js";
import BrandIcon from "./BrandIcon.jsx";

export function openQuotaSettings(providerKey) {
  try { if (providerKey) localStorage.setItem("env-tools.settings-focus-agent", providerKey); } catch {}
  window.location.hash = "#/settings";
}

export function QuotaStart({ onAdd }) {
  return (
    <button type="button" className="quota-start" onClick={onAdd}>
      <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
        <path d="M5 12h14M12 5v14" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
      </svg>
      <strong>{t("dash.quotaAdd")}</strong>
      <span>{t("dash.quotaChoose")}</span>
    </button>
  );
}

export default function QuotaPicker({ data, selected, onChange }) {
  const names = mergeDisplayOrder(quotaProviderNames(data, selected));
  const toggle = (name) => {
    const next = new Set(selected);
    if (next.has(name)) next.delete(name); else next.add(name);
    onChange(next);
  };
  return (
    <div className="quota-picker" role="group" aria-label={t("dash.quotaChoose")}>
      {names.map((name) => {
        const key = agentProviderKey(name);
        const provider = AGENT_ACCOUNTS[key];
        const active = selected.has(name);
        const api = provider?.credential === "apiKey";
        const setup = t(api ? "dash.quotaConfigureApi" : "dash.quotaConfigureAgent");
        return (
          <div key={name} className="quota-choice">
            <button type="button" className={`display-card${active ? " on" : ""}`} aria-pressed={active}
              onClick={() => toggle(name)}>
              <BrandIcon of={name} size={17} />
              <span className="display-card-name">{provider?.label || name}</span>
              <span className={`cb${active ? " on" : ""}`} aria-hidden="true" />
            </button>
            {provider && (
              <button type="button" className="quota-link" aria-label={`${name} · ${setup}`} onClick={() => {
                if (!active) toggle(name);
                openQuotaSettings(key);
              }}>{setup}<span aria-hidden="true"> ↗</span></button>
            )}
          </div>
        );
      })}
    </div>
  );
}
