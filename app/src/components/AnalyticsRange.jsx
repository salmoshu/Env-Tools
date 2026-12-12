import { useRef, useState } from "react";
import Select from "./Select.jsx";
import { t } from "../i18n.js";
import { localDay, RANGE_KEY, RANGE_OPTIONS, validDates } from "../analyticsRange.js";

export default function AnalyticsRange({ period, dateRange, onChange }) {
  const dialog = useRef(null);
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const today = localDay();
  const apply = (next) => {
    try { localStorage.setItem(RANGE_KEY, JSON.stringify(next)); } catch {}
    onChange(next);
  };
  return (
    <>
      <Select
        value={period.range}
        ariaLabel={t("dash.period")}
        options={RANGE_OPTIONS.map((key) => [key, t("dash.period." + key)])}
        onChange={(range) => {
          if (range !== "custom") return apply({ range });
          setFrom(period.from || dateRange?.[0] || today);
          setTo(period.to || dateRange?.[1] || today);
          dialog.current.showModal();
        }}
      />
      <dialog className="date-dialog" ref={dialog} aria-label={t("dash.period.custom")}>
        <form onSubmit={(event) => {
          event.preventDefault();
          if (!validDates(from, to, today)) return;
          apply({ range: "custom", from, to });
          dialog.current.close();
        }}>
          <h2>{t("dash.period.custom")}</h2>
          <div className="date-fields">
            <label>{t("dash.from")}
              <input type="date" min="2000-01-01" max={today} value={from} onChange={(e) => setFrom(e.target.value)} required />
            </label>
            <label>{t("dash.to")}
              <input type="date" min={from || "2000-01-01"} max={today} value={to} onChange={(e) => setTo(e.target.value)} required />
            </label>
          </div>
          <div className="date-actions">
            <button type="button" className="tool-btn ghost" onClick={() => dialog.current.close()}>{t("dash.rangeCancel")}</button>
            <button type="submit" className="tool-btn" disabled={!validDates(from, to, today)}>{t("dash.rangeApply")}</button>
          </div>
        </form>
      </dialog>
    </>
  );
}
