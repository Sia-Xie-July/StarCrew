// Deterministic ranking of (night, site) pairs. No LLM here; the agent calls these.

import { nightReport } from "./astronomy.js";
import { SITES_BY_ID, estimateDriveMinutes, nearLimit, sitesWithin } from "./sites.js";
import { addDays, hhmm, tonight, weekday } from "./time.js";
import { WeatherUnavailableError, cloudsInWindows, fetchCloudCover } from "./weather.js";

const BORTLE_FACTOR = { 1: 1, 2: 1, 3: 1, 4: 0.9, 5: 0.75, 6: 0.55, 7: 0.4, 8: 0.25, 9: 0.15 };

export const NO_WEATHER = "no weather data";

export function verdict(cloudPct, conf, usableHours, weatherAvailable = true) {
  if (usableHours < 1) return "no-go (Moon or twilight)";
  if (!weatherAvailable) return NO_WEATHER;
  if (cloudPct == null) return "too far out to forecast";
  if (cloudPct <= 30 && conf !== "low") return "go";
  if (cloudPct <= 60) return "maybe";
  return "no-go (clouds)";
}

/** A night worth recommending: clear enough, or at least possibly clear. */
export const isGood = (row) => row.verdict === "go" || row.verdict === "maybe";

export function score(usableHours, cloudPct, bortle) {
  if (cloudPct == null) return 0;
  return Math.round(usableHours * (1 - cloudPct / 100) * (BORTLE_FACTOR[bortle] ?? 0.5) * 100) / 100;
}

/** 30-minute steps across the night: darkness, Moon and mean cloud cover (all models). */
export function timelineWithClouds(timeline, series) {
  return timeline.map((step) => {
    const hour = step.t - (step.t % 3600e3);
    const vals = Object.values(series).filter((m) => m.has(hour)).map((m) => m.get(hour));
    return { ...step, t: hhmm(step.t), cloud_pct: vals.length ? Math.round(vals.reduce((s, v) => s + v, 0) / vals.length) : null };
  });
}

export function evaluate(site, night, series, withTimeline = false, weatherAvailable = true) {
  const { _usableWindows, _timeline, ...astro } = nightReport(site.lat, site.lon, night);
  const clouds = cloudsInWindows(series, _usableWindows);
  if (withTimeline) astro.timeline = timelineWithClouds(_timeline, series);
  return {
    date: night,
    weekday: weekday(night),
    site_id: site.id,
    site_name: site.name,
    town: site.town,
    bortle: site.bortle,
    drive_minutes_est: site.drive_minutes_est ?? null,
    near_limit: site.near_limit ?? false,
    ...astro,
    ...clouds,
    score: score(astro.usable_hours, clouds.cloud_pct, site.bortle),
    verdict: verdict(clouds.cloud_pct, clouds.confidence, astro.usable_hours, weatherAvailable),
  };
}

/** Cloud series for the given sites, or empty series if the forecast service is down. */
export async function seriesFor(sites) {
  try {
    return { series: await fetchCloudCover(sites.map((s) => [s.lat, s.lon])), weatherAvailable: true };
  } catch (err) {
    if (!(err instanceof WeatherUnavailableError)) throw err;
    return { series: sites.map(() => ({})), weatherAvailable: false, weatherError: err.message };
  }
}

const SUMMARY_KEYS = ["date", "weekday", "site_name", "usable_hours", "moon_illumination_pct",
  "cloud_pct", "confidence", "score", "verdict"];

/** Sort rows (best first) and summarize the best option per night. */
export function summarize(rows) {
  rows.sort((a, b) => b.score - a.score || b.usable_hours - a.usable_hours);
  const best = {};
  for (const r of rows) if (!best[r.date] || r.score > best[r.date].score) best[r.date] = r;
  return Object.keys(best).sort().map((d) => Object.fromEntries(SUMMARY_KEYS.map((k) => [k, best[d][k]])));
}

/**
 * Rank every (night, site) pair within the drive limit.
 * Never throws for a weather outage: astronomy still works, and `weather_available` is false.
 */
export async function rankNights(startLat, startLon, maxDriveMinutes = 120, nights = 7, firstNight = tonight(), { exclude = [] } = {}) {
  const sites = sitesWithin(startLat, startLon, maxDriveMinutes, exclude);
  if (!sites.length) {
    return { options: [], nights: [], sites_considered: 0, good_options: 0, weather_available: true, excluded: exclude };
  }
  const { series, weatherAvailable, weatherError } = await seriesFor(sites);
  const rows = [];
  sites.forEach((site, j) => {
    for (let i = 0; i < nights; i++) rows.push(evaluate(site, addDays(firstNight, i), series[j], false, weatherAvailable));
  });
  const nightSummary = summarize(rows);
  return {
    options: rows,
    nights: nightSummary,
    sites_considered: sites.length,
    good_options: rows.filter(isGood).length,
    weather_available: weatherAvailable,
    ...(weatherError ? { weather_error: weatherError } : {}),
    excluded: exclude,
  };
}

export async function siteNightDetail(siteId, night, startLat = null, startLon = null, maxDriveMinutes = null) {
  const s = SITES_BY_ID[siteId];
  const site = { ...s };
  if (startLat != null && startLon != null) {
    site.drive_minutes_est = estimateDriveMinutes(startLat, startLon, s);
    if (maxDriveMinutes) site.near_limit = nearLimit(site.drive_minutes_est, maxDriveMinutes);
  }
  const { series, weatherAvailable } = await seriesFor([s]);
  return { ...evaluate(site, night, series[0], true, weatherAvailable), note: s.note, weather_available: weatherAvailable };
}
