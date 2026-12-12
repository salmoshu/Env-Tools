export const RANGE_KEY = "ai-usage-monitor.analytics-range";
export const RANGE_OPTIONS = ["all", "7", "30", "90", "365", "custom"];

export function localDay(now = new Date()) {
  return [now.getFullYear(), String(now.getMonth() + 1).padStart(2, "0"), String(now.getDate()).padStart(2, "0")].join("-");
}

function validDay(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value + "T00:00:00Z");
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export function validDates(from, to, today = localDay()) {
  return validDay(from) && validDay(to) && from >= "2000-01-01" && from <= to && to <= today;
}

export function readPeriod() {
  try {
    const { range, from, to } = JSON.parse(localStorage.getItem(RANGE_KEY));
    if (range === "custom") {
      if (validDates(from, to)) return { range, from, to };
    } else if (RANGE_OPTIONS.includes(range)) return { range };
  } catch {}
  return { range: "all" };
}

// Old remote agents only understand a trailing number of days.
export function fetchAnalytics(period, agent, target, page) {
  return window.api.getAnalytics(Number(period.range) || 365, agent, target, { ...period, ...page });
}

function bucketStart(day, unit, weekStart) {
  if (unit === "month") return day.slice(0, 7);
  if (unit !== "week") return day;
  // Treat the local date as a calendar day, independent of DST and the renderer's timezone.
  const date = new Date(day + "T00:00:00Z");
  const offset = (date.getUTCDay() + (weekStart === "sunday" ? 0 : 6)) % 7;
  date.setUTCDate(date.getUTCDate() - offset);
  return date.toISOString().slice(0, 10);
}

export function trendBuckets(analytics, choice, weekStart) {
  const rows = analytics?.daily || [];
  const unit = ["day", "week", "month"].includes(choice) ? choice
    : rows.length <= 90 ? "day" : rows.length <= 540 ? "week" : "month";
  const buckets = [];
  const crossYear = rows[0]?.date.slice(0, 4) !== rows.at(-1)?.date.slice(0, 4);
  for (const row of rows) {
    const start = bucketStart(row.date, unit, weekStart);
    let bucket = buckets.at(-1);
    if (!bucket || bucket.start !== start) {
      bucket = {
        start, first: row.date, last: row.date,
        label: unit === "month" ? start : crossYear ? row.date : row.date.slice(5),
        input: 0, output: 0, cache_read: 0, cache_creation: 0, total: 0, requests: 0, models: [],
      };
      buckets.push(bucket);
    }
    bucket.last = row.date;
    for (const key of ["input", "output", "cache_read", "cache_creation", "total", "requests"]) {
      bucket[key] += row[key] || 0;
    }
    analytics.daily_model?.[row.date]?.forEach((n, i) => {
      bucket.models[i] = (bucket.models[i] || 0) + n;
    });
  }
  for (const b of buckets) {
    b.date = b.first === b.last ? b.first : b.first + " – " + b.last;
    const denominator = b.input + b.cache_read + b.cache_creation;
    b.cache_hit_rate = denominator ? b.cache_read / denominator : 0;
  }
  return { unit, buckets, labels: buckets.map((b) => b.label) };
}

export function calendarYear(analytics, selected) {
  const calendar = analytics?.calendar;
  if (!calendar) return { years: [], calendar: null };
  const [from, to] = analytics.date_range || calendar.range;
  const years = [];
  for (let year = Number(to.slice(0, 4)); year >= Number(from.slice(0, 4)); year--) years.push(String(year));
  const recent = calendar.days.findLast(([day]) => day >= from && day <= to)?.[0].slice(0, 4);
  const year = years.includes(selected) ? selected : recent || years[0];
  const start = year === years.at(-1) ? from : year + "-01-01";
  const end = year === years[0] ? to : year + "-12-31";
  const days = calendar.days.filter(([date]) => date >= start && date <= end);
  return { years, year, calendar: { range: [start, end], days } };
}
