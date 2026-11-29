// Backtest: would StarCrew's picks have been good nights, using only the forecasts that
// existed when the decision was made?
//
// Setup (see eval/README.md for details)
// - Decision: each morning of the year, plan a trip for tonight, tomorrow or the night after,
//   from Cambridge, MA, to any of the sites within 120 min.
// - Information available at decision time: for the night k days ahead (k = 0, 1, 2), the
//   forecast issued about k+1 days before each hour of that night (Open-Meteo Previous Runs,
//   cloud_cover_previous_day{k+1}). Every value used was issued no later than the decision
//   morning. Astronomy (darkness, Moon) is exact and known in advance.
// - Outcome: cloud cover that actually occurred (ERA5) during each night's usable dark hours.
//
// Usage: node eval/backtest.js   (reads eval/data/, writes eval/results.json, RESULTS.md, results.svg)

import { readFileSync, writeFileSync } from "node:fs";

import { nightReport } from "../js/astronomy.js";
import { score, verdict } from "../js/planner.js";
import { DEFAULT_START, SITES_BY_ID, estimateDriveMinutes } from "../js/sites.js";
import { addDays } from "../js/time.js";
import { confidence, MODELS } from "../js/weather.js";

const DIR = new URL("./", import.meta.url).pathname;
const meta = JSON.parse(readFileSync(`${DIR}data/meta.json`, "utf8"));
export const CLEAR = 30; // a night counts as clear when observed cloud is at most this (%)

// ---------- load and index the data ----------

function load(kind, id) {
  const d = JSON.parse(readFileSync(`${DIR}data/${kind}-${id}.json`, "utf8"));
  return { start: d.start * 1000, series: d.series };
}

const mean = (xs) => (xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : null);

/** Mean of a packed hourly series over the hours inside the windows (epoch ms). */
function meanOver(pack, key, windows) {
  const vals = [];
  for (const [a, b] of windows) {
    for (let t = Math.ceil(a / 3600e3) * 3600e3; t < b; t += 3600e3) {
      const v = pack.series[key][(t - pack.start) / 3600e3];
      if (v != null) vals.push(v);
    }
  }
  return mean(vals);
}

const sites = meta.sites.map((id) => ({
  ...SITES_BY_ID[id],
  drive: estimateDriveMinutes(DEFAULT_START.lat, DEFAULT_START.lon, SITES_BY_ID[id]),
  forecasts: load("forecasts", id),
  observed: load("observed", id),
}));

// Every (site, night): astronomy, observed cloud, and the forecast at each lead time.
const nights = [];
for (let n = meta.start; n < meta.end; n = addDays(n, 1)) nights.push(n);
const cell = {}; // `${site}|${night}` -> { usable_hours, observed, forecast: {lead: {model: cloud}} }
for (const s of sites) {
  for (const n of nights) {
    const r = nightReport(s.lat, s.lon, n);
    const w = r._usableWindows;
    const forecast = {};
    for (const lead of meta.leads_days) {
      forecast[lead] = {};
      for (const m of MODELS) {
        const v = meanOver(s.forecasts, `cloud_cover_previous_day${lead}_${m}`, w);
        if (v != null) forecast[lead][m] = v;
      }
    }
    cell[`${s.id}|${n}`] = { usable_hours: r.usable_hours, observed: meanOver(s.observed, "cloud_cover", w), forecast };
  }
}

/** What the planner would have seen for (site, night) with the given lead (days). */
function forecastRow(s, night, lead, models = MODELS) {
  const c = cell[`${s.id}|${night}`];
  const vals = models.map((m) => c.forecast[lead][m]).filter((v) => v != null);
  const cloud = mean(vals);
  const spread = vals.length ? Math.max(...vals) - Math.min(...vals) : null;
  const conf = vals.length ? confidence(vals.length, spread) : "none";
  return {
    site: s, night, lead,
    usable_hours: c.usable_hours,
    forecast: cloud,
    confidence: conf,
    verdict: verdict(cloud == null ? null : Math.round(cloud), conf, c.usable_hours),
    score: score(c.usable_hours, cloud, s.bortle),
    observed: c.observed,
  };
}

/** Outcome of going to (site, night): observed clear dark hours (Bortle-weighted), and clear or not. */
function outcome(row) {
  const quality = row.observed == null ? 0 : score(row.usable_hours, row.observed, row.site.bortle);
  const clear = row.observed != null && row.observed <= CLEAR && row.usable_hours >= 1;
  return { quality, clear, observed: row.observed };
}

// ---------- strategies ----------

const byScoreThenDrive = (a, b) => b.score - a.score || a.site.drive - b.site.drive;
const closestDark = [...sites].filter((s) => s.bortle <= 4).sort((a, b) => a.drive - b.drive)[0];

const STRATEGIES = {
  starcrew: { label: "StarCrew (3 models)", pick: (cands) => [...cands].sort(byScoreThenDrive)[0] },
  gfs_only: {
    label: "Single model (GFS only)",
    pick: (cands, day) => cands.map((c) => forecastRow(c.site, c.night, c.lead, ["gfs_seamless"])).sort(byScoreThenDrive)[0],
  },
  astronomy_only: {
    label: "Darkness and Moon only (no weather)",
    pick: (cands) => [...cands].sort((a, b) => score(b.usable_hours, 0, b.site.bortle) - score(a.usable_hours, 0, a.site.bortle) || a.site.drive - b.site.drive)[0],
  },
  tonight_nearest: {
    label: `Tonight, nearest dark site (${closestDark.name})`,
    pick: (cands) => cands.find((c) => c.lead === 1 && c.site.id === closestDark.id),
  },
};

// ---------- run ----------

const days = nights.slice(0, nights.length - 2);
const perDay = [];
const allRows = [];
for (const day of days) {
  const cands = [];
  for (let k = 0; k < 3; k++) for (const s of sites) cands.push(forecastRow(s, addDays(day, k), k + 1));
  allRows.push(...cands);
  const outcomes = cands.map(outcome);
  const entry = {
    day,
    random: { quality: mean(outcomes.map((o) => o.quality)), clear: mean(outcomes.map((o) => (o.clear ? 1 : 0))) },
    oracle: outcomes.reduce((best, o) => (o.quality > best.quality ? o : best), { quality: -1 }),
    any_clear: outcomes.some((o) => o.clear),
    starcrew_says_go: cands.some((c) => c.verdict === "go"),
    starcrew_good_options: cands.filter((c) => c.verdict === "go" || c.verdict === "maybe").length,
  };
  for (const [key, s] of Object.entries(STRATEGIES)) {
    const pick = s.pick(cands, day);
    entry[key] = { ...outcome(pick), site: pick.site.id, night: pick.night, verdict: pick.verdict, confidence: pick.confidence };
  }
  perDay.push(entry);
}

// ---------- metrics ----------

const avg = (key, field) => mean(perDay.map((d) => (typeof d[key][field] === "boolean" ? (d[key][field] ? 1 : 0) : d[key][field])));
const rows = [
  ...Object.entries(STRATEGIES).map(([k, s]) => ({ key: k, label: s.label })),
  { key: "random", label: "Random night and site (average)" },
  { key: "oracle", label: "Perfect hindsight (upper bound)" },
].map((r) => ({ ...r, quality: avg(r.key, "quality"), clear_rate: avg(r.key, "clear") }));

// Seeded bootstrap over decision days for StarCrew minus each baseline.
function rng(seed) { return () => ((seed = (seed * 16807) % 2147483647) / 2147483647); }
function bootstrapDiff(a, b, n = 2000) {
  const r = rng(12345);
  const diffs = perDay.map((d) => d[a].quality - d[b].quality);
  const stats = [];
  for (let i = 0; i < n; i++) {
    let s = 0;
    for (let j = 0; j < diffs.length; j++) s += diffs[Math.floor(r() * diffs.length)];
    stats.push(s / diffs.length);
  }
  stats.sort((x, y) => x - y);
  return { mean: mean(diffs), lo: stats[Math.floor(0.025 * n)], hi: stats[Math.floor(0.975 * n)] };
}
const comparisons = ["gfs_only", "astronomy_only", "tonight_nearest", "random"].map((b) => ({ baseline: b, ...bootstrapDiff("starcrew", b) }));

// Go / stay-home decisions: does "go" mean clear, and does "no good night" mean cloudy?
const goDays = perDay.filter((d) => d.starcrew_says_go && d.starcrew.verdict === "go");
const noGoodDays = perDay.filter((d) => d.starcrew_good_options === 0);
const decisions = {
  days: perDay.length,
  go_days: goDays.length,
  go_precision: mean(goDays.map((d) => (d.starcrew.clear ? 1 : 0))),
  no_good_days: noGoodDays.length,
  no_good_correct: mean(noGoodDays.map((d) => (d.any_clear ? 0 : 1))),
  days_with_any_clear_option: perDay.filter((d) => d.any_clear).length,
};

// Calibration: for every option with at least 1 usable dark hour, by confidence label and lead.
const usable = allRows.filter((r) => r.usable_hours >= 1 && r.forecast != null && r.observed != null);
function calib(group) {
  const fcClear = group.filter((r) => r.forecast <= CLEAR);
  return {
    n: group.length,
    mae: mean(group.map((r) => Math.abs(r.forecast - r.observed))),
    forecast_clear_n: fcClear.length,
    p_clear_given_forecast_clear: mean(fcClear.map((r) => (r.observed <= CLEAR ? 1 : 0))),
  };
}
const calibration = {
  by_confidence: Object.fromEntries(["high", "medium", "low"].map((c) => [c, calib(usable.filter((r) => r.confidence === c))])),
  by_lead: Object.fromEntries(meta.leads_days.map((l) => [l, calib(usable.filter((r) => r.lead === l))])),
};

const results = {
  generated: new Date().toISOString().slice(0, 10),
  period: { from: meta.start, to: meta.end, decision_days: perDay.length },
  setup: { origin: meta.origin.label, max_drive_minutes: meta.max_drive_minutes, sites: meta.sites, leads_days: meta.leads_days, clear_threshold_pct: CLEAR },
  strategies: rows, comparisons, decisions, calibration,
};
writeFileSync(`${DIR}results.json`, JSON.stringify(results, null, 2));

// ---------- report ----------

const f1 = (x) => (x == null ? "n/a" : x.toFixed(2));
const pct = (x) => (x == null ? "n/a" : `${Math.round(x * 100)}%`);
const oracleQ = rows.find((r) => r.key === "oracle").quality;
const md = [
  "# Backtest results",
  "",
  `Generated by \`node eval/backtest.js\` on ${results.generated}. Method: [eval/README.md](README.md).`,
  "",
  `${perDay.length} decision days (${meta.start} to ${meta.end}). Each morning, choose one of ${sites.length} sites × 3 nights (tonight, tomorrow, the night after) from ${meta.origin.label}, using only forecasts issued by that morning. Outcomes use observed (ERA5) cloud cover.`,
  "",
  "## Which night would you have gotten?",
  "",
  "*Clear dark hours* = usable dark hours (Sun below −18°, Moon down or faint) × observed clear fraction × site darkness factor; the same formula the planner ranks by, but with what actually happened. *Clear night* = observed cloud ≤ 30% with at least 1 usable dark hour.",
  "",
  "| Strategy | Clear dark hours per trip | Share of perfect hindsight | Clear-night rate |",
  "|---|---|---|---|",
  ...rows.map((r) => `| ${r.label} | ${f1(r.quality)} | ${pct(r.quality / oracleQ)} | ${pct(r.clear_rate)} |`),
  "",
  "StarCrew minus each baseline, clear dark hours per trip (mean and 95% bootstrap interval over days):",
  "",
  "| Baseline | Difference | 95% interval |",
  "|---|---|---|",
  ...comparisons.map((c) => `| ${STRATEGIES[c.baseline]?.label || "Random night and site (average)"} | ${c.mean >= 0 ? "+" : ""}${f1(c.mean)} | ${f1(c.lo)} to ${f1(c.hi)} |`),
  "",
  "## Does \"go\" mean go, and does \"no good night\" mean stay home?",
  "",
  `- Days where StarCrew's top pick was a "go": **${decisions.go_days}** of ${decisions.days}. That pick was actually clear on **${pct(decisions.go_precision)}** of them.`,
  `- Days where StarCrew found no good option (it would say "no good night"): **${decisions.no_good_days}**. On **${pct(decisions.no_good_correct)}** of them, none of the ${sites.length * 3} options was actually clear, so staying home was right.`,
  `- For reference, ${decisions.days_with_any_clear_option} of ${decisions.days} days had at least one actually clear option.`,
  "",
  "## Do the confidence labels mean anything?",
  "",
  "All options with at least 1 usable dark hour. *Forecast clear* = forecast cloud ≤ 30%.",
  "",
  "| Confidence | Options | Mean absolute error (cloud %) | Forecast clear | Actually clear when forecast clear |",
  "|---|---|---|---|---|",
  ...Object.entries(calibration.by_confidence).map(([k, c]) => `| ${k} | ${c.n} | ${f1(c.mae)} | ${c.forecast_clear_n} | ${pct(c.p_clear_given_forecast_clear)} |`),
  "",
  "| Forecast lead | Options | Mean absolute error (cloud %) | Actually clear when forecast clear |",
  "|---|---|---|---|",
  ...Object.entries(calibration.by_lead).map(([k, c]) => `| ${k} day${k === "1" ? "" : "s"} | ${c.n} | ${f1(c.mae)} | ${pct(c.p_clear_given_forecast_clear)} |`),
  "",
].join("\n");
writeFileSync(`${DIR}RESULTS.md`, md);

// Simple bar chart for the README and the presentation.
const bars = rows.map((r) => ({ label: r.label.replace(/ \(.*\)$/, ""), v: r.quality, key: r.key }));
const max = Math.max(...bars.map((b) => b.v));
const W = 760, rowH = 46, left = 300, H = bars.length * rowH + 60;
const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" font-family="Helvetica, Arial, sans-serif">
  <rect width="${W}" height="${H}" fill="#0F1733"/>
  <text x="20" y="32" fill="#F3EFE4" font-size="18" font-weight="bold">Clear dark hours per trip (${perDay.length} decision days)</text>
  ${bars.map((b, i) => {
    const y = 56 + i * rowH, w = Math.max(2, (b.v / max) * (W - left - 80));
    const color = b.key === "starcrew" ? "#F2C14E" : b.key === "oracle" ? "#6FCF97" : "#7FA6F0";
    return `<text x="${left - 12}" y="${y + 21}" fill="#C9D1E6" font-size="14" text-anchor="end">${b.label}</text>
  <rect x="${left}" y="${y + 4}" width="${w.toFixed(1)}" height="26" rx="4" fill="${color}"/>
  <text x="${left + w + 8}" y="${y + 22}" fill="#F3EFE4" font-size="14">${b.v.toFixed(2)}</text>`;
  }).join("\n  ")}
</svg>
`;
writeFileSync(`${DIR}results.svg`, svg);
console.log(md);
