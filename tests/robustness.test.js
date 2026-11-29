// The less favorable cases: no good night, weather outage, models disagreeing, ruled-out sites,
// and drive times near the user's limit. Uses a fake forecast service, so no network is needed.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import { Recorder, buildPlan, planContext, toolSpecs } from "../js/core.js";
import { isGood, rankNights } from "../js/planner.js";
import { DEFAULT_START, SITES_BY_ID, estimateDriveMinutes, nearLimit, sitesWithin } from "../js/sites.js";
import { DARK_WEEK, fakeForecast, realWeather, weatherOutage } from "./helpers.js";

const { lat, lon } = DEFAULT_START;
afterEach(realWeather);

test("all clear: options are good and ranked by darkness and drive", async () => {
  fakeForecast(() => 0);
  const r = await rankNights(lat, lon, 120, 7, DARK_WEEK);
  assert.equal(r.weather_available, true);
  assert.ok(r.good_options > 0);
  assert.equal(r.options[0].verdict, "go");
  assert.ok(r.options[0].bortle <= 4, "a dark site should win when the sky is clear everywhere");
});

test("no good night: every option is cloudy, and the plan says so instead of recommending one", async () => {
  fakeForecast(() => 95);
  const r = await rankNights(lat, lon, 120, 7, DARK_WEEK);
  assert.equal(r.good_options, 0);
  assert.ok(r.options.every((o) => o.verdict === "no-go (clouds)"));

  const rec = new Recorder();
  rec.ranking = r.options;
  const plan = await buildPlan(rec, planContext({ start: DEFAULT_START }));
  assert.equal(plan.status, "no_good_night");
  assert.match(plan.summary, /No good night/);
  assert.equal(plan.group_message, "");
  assert.ok(plan.picks.every((p) => p.label !== "Top pick"), "poor options must not be labeled as a top pick");
});

test("weather outage: astronomy still works and nothing pretends to know the clouds", async () => {
  weatherOutage();
  const r = await rankNights(lat, lon, 120, 7, DARK_WEEK);
  assert.equal(r.weather_available, false);
  assert.match(r.weather_error, /unavailable/);
  assert.ok(r.options.length > 0);
  assert.ok(r.options.every((o) => o.cloud_pct === null && !isGood(o)));
  assert.ok(r.options.some((o) => o.usable_hours > 5), "darkness is still computed");

  const rec = new Recorder();
  rec.ranking = r.options;
  rec.weatherAvailable = false;
  const plan = await buildPlan(rec, planContext({ start: DEFAULT_START }));
  assert.equal(plan.status, "no_weather");
  assert.equal(plan.group_message, "");
});

test("models disagree: low confidence downgrades a clear forecast from go to maybe", async () => {
  fakeForecast((model) => (model === "gfs_seamless" ? 0 : model === "ecmwf_ifs025" ? 50 : 10));
  const r = await rankNights(lat, lon, 120, 7, DARK_WEEK);
  assert.ok(r.options.every((o) => o.confidence === "low"));
  assert.ok(r.options.every((o) => o.verdict !== "go"));
  assert.ok(r.good_options > 0, "a 20% mean with low confidence is still worth a maybe");
});

test("ruled-out sites are never ranked or picked", async () => {
  fakeForecast(() => 0);
  const all = await rankNights(lat, lon, 120, 7, DARK_WEEK);
  const best = all.options[0].site_id;
  const r = await rankNights(lat, lon, 120, 7, DARK_WEEK, { exclude: [best] });
  assert.ok(r.options.every((o) => o.site_id !== best));

  // Even if a model names an excluded site, the plan drops it.
  const rec = new Recorder();
  rec.submitted = { called: true, summary: "x", group_message: "", picks: [{ night_date: DARK_WEEK, site_id: best, window_start: "19:00", window_end: "05:00", why: [] }] };
  const plan = await buildPlan(rec, planContext({ start: DEFAULT_START, exclude: [best] }));
  assert.ok(plan.picks.every((p) => p.site_id !== best));
  assert.match(plan.dropped.join(" "), /ruled out/);
});

test("ruling out every site in range gives an empty, explained result", async () => {
  fakeForecast(() => 0);
  const ids = sitesWithin(lat, lon, 120).map((s) => s.id);
  const r = await rankNights(lat, lon, 120, 7, DARK_WEEK, { exclude: ids });
  assert.equal(r.options.length, 0);
  assert.equal(r.sites_considered, 0);
});

test("drive limit: a site exactly at the limit is included, one minute less excludes it, and it is flagged", () => {
  const s = SITES_BY_ID.wachusett;
  const minutes = estimateDriveMinutes(lat, lon, s);
  assert.ok(sitesWithin(lat, lon, minutes).some((x) => x.id === s.id));
  assert.ok(!sitesWithin(lat, lon, minutes - 1).some((x) => x.id === s.id));
  const atLimit = sitesWithin(lat, lon, minutes).find((x) => x.id === s.id);
  assert.equal(atLimit.near_limit, true);
  assert.equal(sitesWithin(lat, lon, minutes * 2).find((x) => x.id === s.id).near_limit, false);
  assert.equal(nearLimit(108, 120), true);
  assert.equal(nearLimit(107, 120), false);
});

test("forecast tool reports the outage and good_options to the model", async () => {
  weatherOutage();
  const rec = new Recorder();
  const tools = Object.fromEntries(toolSpecs(rec, planContext({ start: DEFAULT_START })).map((t) => [t.name, t]));
  const out = JSON.parse(await tools.forecast_nights.run({ nights: 3 }));
  assert.equal(out.weather_available, false);
  assert.equal(out.good_options, 0);
  assert.equal(rec.weatherAvailable, false);
});

test("geocoding outage: the tool returns an error message instead of crashing the agent", async () => {
  weatherOutage();
  const rec = new Recorder();
  const tools = Object.fromEntries(toolSpecs(rec, planContext({ start: DEFAULT_START })).map((t) => [t.name, t]));
  const out = JSON.parse(await tools.geocode.run({ place: "Worcester, MA" }));
  assert.match(out.error, /unavailable/);
});

test("a poor pick from the model is labeled as such and listed after the good ones", async () => {
  // Douglas is cloudy; every other site is clear.
  fakeForecast((m, lat) => (lat < 42.1 ? 90 : 0));
  const rec = new Recorder();
  rec.submitted = {
    called: true, summary: "x", group_message: "📣",
    picks: [
      { night_date: DARK_WEEK, site_id: "douglas", window_start: "19:00", window_end: "05:00", why: [] },
      { night_date: DARK_WEEK, site_id: "wachusett", window_start: "19:00", window_end: "05:00", why: [] },
    ],
  };
  const plan = await buildPlan(rec, planContext({ start: DEFAULT_START }));
  assert.equal(plan.status, "ok");
  assert.deepEqual(plan.picks.map((p) => [p.site_id, p.label]), [["wachusett", "Top pick"], ["douglas", "Backup (not recommended)"]]);
});
