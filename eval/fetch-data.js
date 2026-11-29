// Downloads the data for the backtest into eval/data/ (run once; the files are committed so
// the evaluation is reproducible offline).
//
// For every site within the default drive limit of Cambridge, MA:
//   forecasts-<site>.json  hourly cloud cover as it was forecast 1, 2 and 3 days ahead
//                          (Open-Meteo Previous Runs API) by GFS, ECMWF and ICON
//   observed-<site>.json   hourly cloud cover that actually occurred (Open-Meteo Historical
//                          Weather API, ERA5 reanalysis)
//
// Usage: node eval/fetch-data.js [startDate] [endDate]

import { mkdirSync, writeFileSync } from "node:fs";

import { DEFAULT_START, sitesWithin } from "../js/sites.js";
import { MODELS } from "../js/weather.js";

export const START = process.argv[2] || "2025-11-15";
export const END = process.argv[3] || "2026-11-14";
const LEADS = [1, 2, 3];
const DIR = new URL("./data/", import.meta.url).pathname;
mkdirSync(DIR, { recursive: true });

async function get(url) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    const resp = await fetch(url);
    if (resp.ok) return resp.json();
    if (attempt === 3) throw new Error(`${resp.status} ${await resp.text()}`);
    await new Promise((r) => setTimeout(r, 2000 * attempt));
  }
}

// Store hourly series compactly: first timestamp, then one value per hour.
const pack = (hourly, keys) => ({
  start: hourly.time[0],
  step: 3600,
  hours: hourly.time.length,
  series: Object.fromEntries(keys.map((k) => [k, hourly[k].map((v) => (v == null ? null : Math.round(v)))])),
});

const sites = sitesWithin(DEFAULT_START.lat, DEFAULT_START.lon, 120);
console.log(`${sites.length} sites, ${START} to ${END}`);

for (const s of sites) {
  const common = { latitude: s.lat, longitude: s.lon, start_date: START, end_date: END, timezone: "GMT", timeformat: "unixtime" };
  const vars = LEADS.map((d) => `cloud_cover_previous_day${d}`);
  const f = await get(`https://previous-runs-api.open-meteo.com/v1/forecast?${new URLSearchParams({
    ...common, hourly: vars.join(","), models: MODELS.join(","),
  })}`);
  const keys = Object.keys(f.hourly).filter((k) => k !== "time");
  writeFileSync(`${DIR}forecasts-${s.id}.json`, JSON.stringify(pack(f.hourly, keys)));

  const o = await get(`https://archive-api.open-meteo.com/v1/archive?${new URLSearchParams({ ...common, hourly: "cloud_cover" })}`);
  writeFileSync(`${DIR}observed-${s.id}.json`, JSON.stringify(pack(o.hourly, ["cloud_cover"])));
  console.log(s.id, f.hourly.time.length, "forecast hours,", o.hourly.time.length, "observed hours,", keys.length, "forecast series");
}

writeFileSync(`${DIR}meta.json`, JSON.stringify({
  start: START, end: END, leads_days: LEADS, models: MODELS, origin: DEFAULT_START, max_drive_minutes: 120,
  sites: sites.map((s) => s.id), fetched: new Date().toISOString(),
  sources: {
    forecasts: "https://previous-runs-api.open-meteo.com/v1/forecast (cloud_cover_previous_dayN)",
    observed: "https://archive-api.open-meteo.com/v1/archive (ERA5 reanalysis)",
  },
}, null, 2));
