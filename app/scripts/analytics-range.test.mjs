import test from "node:test";
import assert from "node:assert/strict";
import { calendarYear, readPeriod, trendBuckets, validDates } from "../src/analyticsRange.js";

function data(days) {
  const daily = days.map(([date, input, cache_read]) => ({
    date, input, cache_read, requests: 1, total: input + cache_read,
  }));
  return {
    daily, daily_model: Object.fromEntries(days.map(([date, a, b]) => [date, [a, b]])),
    date_range: [daily[0].date, daily.at(-1).date],
    calendar: { days: daily.map((d) => [d.date, d.total, d.requests]) },
  };
}

test("week and month boundaries belong to the new bucket, including across years", () => {
  const a = data([["2023-12-30", 1, 0], ["2023-12-31", 0, 9], ["2024-01-01", 20, 0], ["2024-01-02", 1, 2]]);
  const monday = trendBuckets(a, "week", "monday");
  assert.deepEqual(monday.labels, ["2023-12-30", "2024-01-01"]);
  assert.deepEqual(monday.buckets.map((d) => d.total), [10, 23]);
  assert.deepEqual(monday.buckets[1].models, [21, 2]);
  assert.equal(monday.buckets[0].cache_hit_rate, 0.9);
  assert.deepEqual(trendBuckets(a, "week", "sunday").buckets.map((d) => d.total), [1, 32]);
  const monthly = trendBuckets(a, "month", "sunday");
  assert.deepEqual(monthly.labels, ["2023-12", "2024-01"]);
  assert.deepEqual(monthly.buckets.map((d) => d.total), [10, 23]);
  assert.equal(monthly.buckets[1].requests, 2);
});

test("heatmap clips both years at the selected range, with leap day included", () => {
  const a = data([["2023-12-30", 1, 0], ["2024-02-29", 1, 1]]);
  const recent = calendarYear(a, "2025");
  assert.equal(recent.year, "2024");
  assert.deepEqual(recent.calendar.range, ["2024-01-01", "2024-02-29"]);
  assert.deepEqual(recent.calendar.days, [["2024-02-29", 2, 1]]);
  const older = calendarYear(a, "2023");
  assert.deepEqual(older.calendar.range, ["2023-12-30", "2023-12-31"]);
  assert.equal(older.calendar.days.length, 1);
});

test("auto granularity respects range length, manual granularity preserves every day", () => {
  const dates = Array.from({length: 730}, (_, i) => [new Date(Date.UTC(2023, 0, i + 1)).toISOString().slice(0, 10), 1, 1]);
  const series = data(dates);
  assert.equal(trendBuckets(data(dates.slice(0, 7)), "auto").unit, "day");
  assert.equal(trendBuckets(data(dates.slice(0, 365)), "auto").unit, "week");
  const monthly = trendBuckets(series, "auto");
  assert.equal(monthly.unit, "month");
  assert.equal(monthly.buckets.reduce((n, r) => n + r.total, 0), 1460);
  assert.equal(trendBuckets(series, "day").buckets.length, 730);
});

test("default history, remembered custom range and invalid date recovery", () => {
  assert.deepEqual(readPeriod(), { range: "all" });
  const custom = { range: "custom", from: "2024-02-29", to: "2024-02-29" };
  globalThis.localStorage = { getItem: () => JSON.stringify(custom) };
  try {
    assert.deepEqual(readPeriod(), custom);
    custom.from = "2023-02-29";
    assert.deepEqual(readPeriod(), { range: "all" });
  } finally {
    delete globalThis.localStorage;
  }
  assert.equal(validDates("2024-02-29", "2024-03-01", "2024-02-29"), false);
  assert.equal(validDates("2024-03-01", "2024-02-29", "2024-03-02"), false);
});
