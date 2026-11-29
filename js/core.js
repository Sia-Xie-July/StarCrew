// Provider-independent agent pieces: the system prompt, the tools, the call recorder and
// the step that turns the model's decision into verified pick cards. Used by the Claude
// client in the browser (agent.js) and the Gemini server (server/gemini.js).

import { carpoolLines, rankForGroup } from "./group.js";
import * as planner from "./planner.js";
import { snapshot } from "./recheck.js";
import { SITES_BY_ID, sitesWithin } from "./sites.js";
import { addDays, prettyDate, tonight, weekday } from "./time.js";
import * as weather from "./weather.js";

export const MAX_ITERATIONS = 12;
export const DEFAULT_MAX_DRIVE = 120;

/**
 * Planning context shared by the tools and the plan builder:
 * { start, maxDrive, exclude: [site ids], crew: [members] | null }.
 */
export function planContext({ start, maxDrive, exclude, crew } = {}) {
  const valid = new Set(Object.keys(SITES_BY_ID));
  return {
    start,
    maxDrive: Math.max(15, Math.min(300, Math.trunc(Number(maxDrive) || DEFAULT_MAX_DRIVE))),
    exclude: [...new Set((exclude || []).filter((id) => valid.has(id)))],
    crew: Array.isArray(crew) && crew.length ? crew : null,
  };
}

/** First lines of the user turn: today's date, start point, limits and the crew, if any. */
export function contextLine(ctx) {
  const today = tonight();
  const lines = [
    `Tonight is ${weekday(today)} ${today} (the 7-night horizon ends ${addDays(today, 6)}).`,
    `Default start point: ${ctx.start.label} (${ctx.start.lat}, ${ctx.start.lon}). Maximum one-way drive set in the app: ${ctx.maxDrive} min.`,
  ];
  if (ctx.exclude.length) lines.push(`Sites the user ruled out: ${ctx.exclude.join(", ")}.`);
  if (ctx.crew) {
    lines.push(`Crew (${ctx.crew.length} people), use plan_for_group:`);
    for (const m of ctx.crew) {
      lines.push(`- ${m.name}: from ${m.start?.label}; ${m.car_seats > 0 ? `has a car with ${m.car_seats} seats` : "no car"}; free on ${(m.free_nights || []).join(", ") || "no nights"}.`);
    }
  }
  return lines.join("\n");
}

export const SYSTEM_PROMPT = `You are StarCrew, a stargazing trip planner for people in the Boston area.

How you work:
- Every fact you state (cloud cover, Moon, darkness times, drive times, site names, who can come) must come from a tool result in this conversation. Never estimate or recall these numbers yourself.
- Planning for one person: start with forecast_nights. Planning for a crew (listed in the user turn): start with plan_for_group instead; it already applies everyone's free nights, car seats and drive limits. Only pick nights and sites it returns.
- Use site_night_detail to double-check your top pick. Use geocode only if the user names a start point other than the default.
- Prefer nights with more usable dark hours, low cloud cover and high model agreement. If the models disagree (low confidence), say so plainly.
- Drive times are straight-line estimates; say "about". If an option is marked near_limit, say it is close to the drive limit. Remind people to check park hours.
- If the user rules out a site, pass it in exclude_site_ids.

When the honest answer is "don't go":
- If good_options is 0, there is no good night: say so, give the reason (clouds, Moon or twilight), and submit_plan with an empty picks list.
- If weather_available is false, the cloud forecast could not be loaded: say so and do not guess the weather. Submit an empty picks list.
- If plan_for_group returns feasible: false, explain its problems in plain words (for example, not enough seats or no common free night), suggest the smallest change that would fix it, and submit an empty picks list.

When you have decided, call submit_plan exactly once with:
- summary: one sentence with the recommendation, or with why there is none.
- picks: the top pick first, then up to two backups (ideally a different night and a different site). For each pick give 2-3 short "why" reasons that cite tool numbers. May be empty.
- group_message: a ready-to-paste group-chat message starting with "📣" (night, site, meet time, who drives, what to bring), or an empty string when there are no picks.
After submit_plan, reply with at most two sentences. The app shows the picks, so do not repeat them.`;

const COMPACT_KEYS = ["date", "weekday", "site_id", "site_name", "town", "bortle", "drive_minutes_est", "near_limit",
  "dark_start", "dark_end", "usable_hours", "usable_windows", "moon_illumination_pct",
  "moon_phase", "cloud_pct", "per_model", "confidence", "score", "verdict", "drives"];
export const compact = (row) => Object.fromEntries(COMPACT_KEYS.filter((k) => k in row).map((k) => [k, row[k] ?? null]));
const json = (obj) => JSON.stringify(obj);

/** Keeps every tool call of one request so each pick can cite its sources. */
export class Recorder {
  constructor() {
    this.calls = [];
    this.pending = [];   // events not yet sent to the UI
    this.ranking = [];   // full ranking from the latest forecast_nights / plan_for_group
    this.weatherAvailable = true;
    this.group = null;   // latest plan_for_group result
    this.submitted = {};
  }

  record(name, input, output, summary, by = "agent") {
    const call = { seq: this.calls.length + 1, name, input, output, summary, by };
    this.calls.push(call);
    this.pending.push({ type: "tool_result", ...call });
    return call.seq;
  }

  drain() {
    const out = this.pending;
    this.pending = [];
    return out;
  }
}

const excludeSchema = {
  type: "array",
  items: { type: "string" },
  description: "Site ids to leave out, e.g. a site the user says is closed or that they dislike.",
};

function rankingSummary(result, nights) {
  if (!result.options.length) return "no sites in range";
  const top = result.options[0];
  const weatherNote = result.weather_available ? "" : " (cloud forecast unavailable)";
  return `${result.sites_considered ?? "?"} sites × ${nights} nights ranked, ${result.good_options} good; best: ${top.weekday} ${top.date} at ${top.site_name}${weatherNote}`;
}

/** Tool definitions (name, description, JSON schema, run) shared by every model provider. */
export function toolSpecs(rec, ctx) {
  const { start } = ctx;
  const merged = (ids) => [...new Set([...ctx.exclude, ...((ids || []).filter((id) => SITES_BY_ID[id]))])];

  const geocode = {
    name: "geocode",
    description: "Look up the latitude and longitude of a place name.",
    input_schema: {
      type: "object",
      properties: { place: { type: "string", description: 'A town, neighborhood or landmark, e.g. "Somerville, MA".' } },
      required: ["place"],
      additionalProperties: false,
    },
    run: async ({ place }) => {
      try {
        const results = await weather.geocode(place);
        const us = (results.filter((r) => r.country === "United States").length
          ? results.filter((r) => r.country === "United States") : results).slice(0, 3);
        rec.record("geocode", { place }, us, `${us.length} match(es) for "${place}"`);
        return json(us);
      } catch (err) {
        rec.record("geocode", { place }, { error: err.message }, "geocoding unavailable");
        return json({ error: "Geocoding is unavailable right now; use the default start point." });
      }
    },
  };

  const listDarkSites = {
    name: "list_dark_sites",
    description: "List curated dark-sky sites within an estimated drive time of the start point.",
    input_schema: {
      type: "object",
      properties: {
        start_lat: { type: "number", description: "Latitude of the starting point." },
        start_lon: { type: "number", description: "Longitude of the starting point." },
        max_drive_minutes: { type: "integer", description: "Maximum one-way drive in minutes." },
        exclude_site_ids: excludeSchema,
      },
      required: ["start_lat", "start_lon", "max_drive_minutes"],
      additionalProperties: false,
    },
    run: async (input) => {
      const found = sitesWithin(input.start_lat, input.start_lon, input.max_drive_minutes, merged(input.exclude_site_ids));
      rec.record("list_dark_sites", input, found, `${found.length} sites within ~${input.max_drive_minutes} min`);
      return json(found);
    },
  };

  const forecastNights = {
    name: "forecast_nights",
    description: "Rank every (night, site) pair for the coming nights by usable dark hours, cloud cover and site darkness. " +
      "Combines astronomy (darkness, Moon) with cloud forecasts from three weather models (GFS, ECMWF, ICON). " +
      "Returns the best site per night, the top 8 options, how many options are good, and whether the cloud forecast loaded.",
    input_schema: {
      type: "object",
      properties: {
        max_drive_minutes: { type: "integer", description: "Maximum one-way drive in minutes (defaults to the app setting)." },
        nights: { type: "integer", description: "How many nights ahead to consider, 1 to 7 (default 7)." },
        start_lat: { type: "number", description: "Start latitude; defaults to the user's start point." },
        start_lon: { type: "number", description: "Start longitude; defaults to the user's start point." },
        exclude_site_ids: excludeSchema,
      },
      additionalProperties: false,
    },
    run: async (input) => {
      const maxDrive = input.max_drive_minutes ?? ctx.maxDrive;
      const nights = Math.max(1, Math.min(Math.trunc(input.nights ?? 7), 7));
      const lat = input.start_lat ?? start.lat;
      const lon = input.start_lon ?? start.lon;
      const exclude = merged(input.exclude_site_ids);
      const result = await planner.rankNights(lat, lon, maxDrive, nights, tonight(), { exclude });
      rec.ranking = result.options;
      rec.weatherAvailable = result.weather_available;
      const out = {
        weather_available: result.weather_available,
        good_options: result.good_options,
        best_per_night: result.nights,
        top_options: result.options.slice(0, 8).map(compact),
        excluded: exclude,
      };
      rec.record("forecast_nights", { max_drive_minutes: maxDrive, nights, start_lat: lat, start_lon: lon, exclude_site_ids: exclude },
        out, rankingSummary(result, nights));
      return json(out);
    },
  };

  const planForGroup = {
    name: "plan_for_group",
    description: "Plan for the crew listed in the user turn. Applies everyone's free nights, the car seats and the drive " +
      "limit for every driver, then ranks the remaining (night, site) options like forecast_nights. Returns feasible: false " +
      "with problems when the crew's constraints cannot be met.",
    input_schema: {
      type: "object",
      properties: {
        max_drive_minutes: { type: "integer", description: "Maximum one-way drive for any driver (defaults to the app setting)." },
        exclude_site_ids: excludeSchema,
      },
      additionalProperties: false,
    },
    run: async (input) => {
      const maxDrive = input.max_drive_minutes ?? ctx.maxDrive;
      const exclude = merged(input.exclude_site_ids);
      const result = await rankForGroup(ctx.crew, { maxDriveMinutes: maxDrive, nights: 7, exclude });
      rec.group = { ...result, maxDrive, exclude };
      rec.ranking = result.options;
      rec.weatherAvailable = result.weather_available;
      const out = {
        feasible: result.feasible,
        problems: result.problems.map((p) => p.message),
        cars: carpoolLines(result.cars),
        per_night: result.per_night,
        weather_available: result.weather_available,
        good_options: result.good_options,
        best_per_night: result.nights,
        top_options: result.options.slice(0, 8).map(compact),
      };
      rec.record("plan_for_group", { max_drive_minutes: maxDrive, exclude_site_ids: exclude }, out,
        result.feasible ? `${result.crew.length} people, ${result.cars.length} car(s); ${rankingSummary(result, 7)}`
          : `not feasible: ${result.problems.map((p) => p.code).join(", ")}`);
      return json(out);
    },
  };

  const siteNightDetail = {
    name: "site_night_detail",
    description: "Full detail for one site on one night: darkness windows, Moon, per-model cloud cover.",
    input_schema: {
      type: "object",
      properties: {
        site_id: { type: "string", description: 'Site id from forecast_nights or list_dark_sites, e.g. "douglas".' },
        night_date: { type: "string", description: "The evening's date as YYYY-MM-DD." },
      },
      required: ["site_id", "night_date"],
      additionalProperties: false,
    },
    run: async ({ site_id, night_date }) => {
      if (!SITES_BY_ID[site_id]) return json({ error: `unknown site_id "${site_id}"`, valid: Object.keys(SITES_BY_ID) });
      if (!/^\d{4}-\d{2}-\d{2}$/.test(night_date || "")) return json({ error: "night_date must be YYYY-MM-DD" });
      const row = await planner.siteNightDetail(site_id, night_date, start.lat, start.lon, ctx.maxDrive);
      const out = { ...compact(row), note: row.note, weather_available: row.weather_available };
      rec.record("site_night_detail", { site_id, night_date }, out,
        `${row.site_name} ${night_date}: ${row.cloud_pct ?? "?"}% cloud, ${row.usable_hours} h usable, ${row.verdict}`);
      return json(out);
    },
  };

  const submitPlan = {
    name: "submit_plan",
    description: "Record the final plan so the app can show it as cards. Call exactly once. picks may be empty when there is no good option.",
    input_schema: {
      type: "object",
      properties: {
        summary: { type: "string", description: "One sentence with the recommendation, or why there is none." },
        picks: {
          type: "array",
          description: "Top pick first, then up to two backups. Empty when nothing is worth recommending.",
          items: {
            type: "object",
            properties: {
              night_date: { type: "string", description: "Evening date, YYYY-MM-DD." },
              site_id: { type: "string" },
              window_start: { type: "string", description: "HH:MM local time." },
              window_end: { type: "string", description: "HH:MM local time." },
              why: { type: "array", items: { type: "string" }, description: "2-3 short reasons citing tool numbers." },
            },
            required: ["night_date", "site_id", "window_start", "window_end", "why"],
            additionalProperties: false,
          },
        },
        group_message: { type: "string", description: 'Ready-to-paste group-chat message starting with "📣", or "" when there are no picks.' },
      },
      required: ["summary", "picks", "group_message"],
      additionalProperties: false,
    },
    run: async (input) => {
      rec.submitted = { ...input, called: true };
      rec.record("submit_plan", { picks: input.picks.length }, input, `${input.picks.length} pick(s) submitted`);
      return "Plan recorded. Reply with at most two sentences.";
    },
  };

  const tools = [geocode, listDarkSites, forecastNights];
  if (ctx.crew) tools.push(planForGroup);
  tools.push(siteNightDetail, submitPlan);
  return tools;
}

// ---------- turning the agent's decision into cards ----------

function longest(windows) {
  if (!windows?.length) return ["?", "?"];
  const minutes = ([a, b]) => {
    const m = (s) => Number(s.slice(0, 2)) * 60 + Number(s.slice(3));
    return (m(b) - m(a) + 1440) % 1440;
  };
  return windows.reduce((best, w) => (minutes(w) > minutes(best) ? w : best));
}

export function factBullets(d, maxDrive) {
  const windows = (d.usable_windows || []).map(([a, b]) => `${a}–${b}`).join(", ") || "none";
  const models = Object.entries(d.per_model || {}).map(([k, v]) => `${k.split(" ")[0]} ${v}%`).join(", ");
  const facts = [`${d.usable_hours} h of usable darkness (${windows}); full darkness ${d.dark_start}–${d.dark_end}`];
  if (d.verdict === planner.NO_WEATHER) facts.push("Cloud forecast unavailable: weather not checked");
  else if (d.cloud_pct != null) facts.push(`${d.cloud_pct}% cloud cover over those hours (${models}) → ${d.confidence} confidence`);
  else facts.push("Beyond the cloud forecast range");
  facts.push(`Moon ${d.moon_illumination_pct}% lit (${d.moon_phase})`);
  facts.push(`Bortle ${d.bortle} sky, about ${d.drive_minutes_est ?? "?"} min drive` +
    (d.near_limit && maxDrive ? ` (close to the ${maxDrive}-min limit; the estimate is rough)` : ""));
  return facts;
}

/** Top option, then the best on a different night, then the best at a different site. */
export function fallbackPicks(ranking) {
  if (!ranking.length) return [];
  const first = ranking[0];
  const picks = [first];
  const otherNight = ranking.find((r) => r.date !== first.date);
  if (otherNight) picks.push(otherNight);
  const otherSite = ranking.find((r) => r.date === first.date && !picks.some((p) => p.site_id === r.site_id));
  if (otherSite) picks.push(otherSite);
  return picks.map((r) => {
    const [a, b] = longest(r.usable_windows);
    return { night_date: r.date, site_id: r.site_id, window_start: a, window_end: b, why: [] };
  });
}

function relevant(call, siteId, night) {
  if (["forecast_nights", "plan_for_group", "list_dark_sites", "geocode", "submit_plan"].includes(call.name)) return true;
  return call.name === "site_night_detail" && call.input.site_id === siteId && call.input.night_date === night;
}

/**
 * Turn the model's decision into verified cards. Status:
 *   ok             picks to show
 *   no_good_night  nothing in range is clear and dark enough (picks, if any, are labeled as such)
 *   no_weather     the cloud forecast could not be loaded
 *   group_infeasible  the crew's constraints cannot be met (see problems)
 */
export async function buildPlan(rec, ctx) {
  const { start } = ctx;
  const savedContext = { start, max_drive_minutes: ctx.maxDrive, exclude: ctx.exclude, crew: ctx.crew };

  // A crew plan must satisfy the crew, whatever the model did.
  let group = rec.group;
  if (ctx.crew && !group) {
    const result = await rankForGroup(ctx.crew, { maxDriveMinutes: ctx.maxDrive, nights: 7, exclude: ctx.exclude });
    group = { ...result, maxDrive: ctx.maxDrive, exclude: ctx.exclude };
    rec.group = group;
    rec.ranking = result.options;
    rec.weatherAvailable = result.weather_available;
    rec.record("plan_for_group", { max_drive_minutes: ctx.maxDrive }, {
      feasible: result.feasible, problems: result.problems.map((p) => p.message), top_options: result.options.slice(0, 8).map(compact),
    }, "checked by StarCrew (the model skipped this step)", "app");
  }
  if (group && !group.feasible) {
    return {
      status: "group_infeasible", source: "app", problems: group.problems.map((p) => p.message),
      summary: rec.submitted.summary || `This crew can't go in the next 7 nights: ${group.problems.map((p) => p.message).join(" ")}`,
      group_message: "", picks: [], context: savedContext,
    };
  }

  const fromModel = rec.submitted.picks?.length ? rec.submitted.picks : null;
  let raw = fromModel || [];
  let source = fromModel ? "agent" : "ranking";
  if (!raw.length) {
    if (!rec.ranking.length && !ctx.crew) { // the model called no forecast at all: rank ourselves
      const result = await planner.rankNights(start.lat, start.lon, ctx.maxDrive, 7, tonight(), { exclude: ctx.exclude });
      rec.ranking = result.options;
      rec.weatherAvailable = result.weather_available;
      rec.record("forecast_nights", { max_drive_minutes: ctx.maxDrive, nights: 7, exclude_site_ids: ctx.exclude },
        { weather_available: result.weather_available, good_options: result.good_options, top_options: result.options.slice(0, 8).map(compact) },
        "ranked by StarCrew (the model skipped this step)", "app");
    }
    const good = rec.ranking.filter(planner.isGood);
    raw = fallbackPicks(good.length ? good : rec.ranking);
    if (rec.submitted.called && !good.length) source = "agent";
  }

  // Keep only picks the constraints allow: known sites, valid dates, not excluded, and for a crew,
  // a night everyone is free and a site every driver can reach.
  const allowed = group ? new Set(group.options.map((r) => `${r.date}|${r.site_id}`)) : null;
  const rowFor = (site, night) => (group ? group.options.find((r) => r.site_id === site && r.date === night) : null);
  const dropped = [];
  const labels = ["Top pick", "Backup", "Backup"];
  const picks = [];
  for (const p of raw) {
    if (picks.length === 3) break;
    const siteId = p.site_id, night = p.night_date;
    if (!SITES_BY_ID[siteId] || !/^\d{4}-\d{2}-\d{2}$/.test(night || "")) { dropped.push(`${siteId} on ${night}: unknown site or date`); continue; }
    if (ctx.exclude.includes(siteId)) { dropped.push(`${SITES_BY_ID[siteId].name}: ruled out by the user`); continue; }
    if (allowed && !allowed.has(`${night}|${siteId}`)) { dropped.push(`${SITES_BY_ID[siteId].name} on ${night}: breaks the crew's constraints`); continue; }
    const d = await planner.siteNightDetail(siteId, night, start.lat, start.lon, ctx.maxDrive);
    const groupRow = rowFor(siteId, night);
    if (groupRow) Object.assign(d, { drive_minutes_est: groupRow.drive_minutes_est, near_limit: groupRow.near_limit, drives: groupRow.drives });
    const seq = rec.record("site_night_detail", { site_id: siteId, night_date: night },
      { ...compact(d), note: d.note }, `verified ${d.site_name} on ${night}`, "app");
    const w = p.window_start && p.window_end ? [p.window_start, p.window_end] : longest(d.usable_windows);
    picks.push({
      rank: picks.length + 1, label: labels[picks.length],
      night_date: night, weekday: d.weekday, site_id: siteId, site_name: d.site_name, town: d.town,
      window: `${w[0]}–${w[1]}`,
      why: (p.why || []).filter((s) => typeof s === "string").slice(0, 4),
      facts: factBullets(d, ctx.maxDrive), note: d.note, detail: d,
      carpools: group ? carpoolLines(group.cars, groupRow?.drives) : [],
      snapshot: snapshot(d),
      sources: [...rec.calls.filter((c) => c.seq !== seq && relevant(c, siteId, night)).map((c) => c.seq), seq],
    });
  }

  const weatherDown = rec.weatherAvailable === false || picks.some((p) => p.detail.verdict === planner.NO_WEATHER);
  const anyGood = picks.some((p) => planner.isGood(p.detail));
  const status = weatherDown ? "no_weather" : (!anyGood ? "no_good_night" : "ok");
  // The tools have the last word on quality: good picks first, poor ones labeled as such.
  picks.sort((a, b) => planner.isGood(b.detail) - planner.isGood(a.detail) || a.rank - b.rank);
  picks.forEach((p, i) => {
    p.rank = i + 1;
    if (status !== "ok") p.label = i === 0 ? "Least bad option" : "Also poor";
    else if (!planner.isGood(p.detail)) p.label = "Backup (not recommended)";
    else p.label = labels[i];
  });

  const top = picks[0];
  const when = top ? prettyDate(top.night_date).replace(",", "") : "";
  const defaultSummary = {
    ok: top && `Best bet: ${when} at ${top.site_name} (${top.window}), ${top.detail.cloud_pct}% cloud, ${top.detail.confidence} confidence.`,
    no_good_night: `No good night in the next 7 days${top ? `: even the best option (${when} at ${top.site_name}) is "${top.detail.verdict}"` : ""}. Consider waiting for a clearer, darker week.`,
    no_weather: "The cloud forecast could not be loaded, so StarCrew can't recommend a night right now. Darkness and Moon times are still shown. Try again later.",
  }[status];
  const summary = (fromModel || rec.submitted.called) && rec.submitted.summary ? rec.submitted.summary : defaultSummary || "No usable night found.";
  const carLine = top?.carpools?.length ? ` ${top.carpools.join("; ")}.` : "";
  const groupMessage = status !== "ok" ? "" : (rec.submitted.group_message || (top
    ? `📣 Stargazing ${when} at ${top.site_name} (${top.town})! Best sky ${top.window}.${carLine} ` +
      `Bring warm layers, a red flashlight and snacks. Longest drive is about ${top.detail.drive_minutes_est} min; check park hours.`
    : ""));
  return { status, source, summary, group_message: groupMessage, picks, dropped, context: savedContext };
}
