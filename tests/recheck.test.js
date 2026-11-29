// Day-of re-check: compare a saved plan with a fresh forecast and propose a backup when it got worse.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import { compareForecasts, recheckPlan } from "../js/recheck.js";
import { DEFAULT_START } from "../js/sites.js";
import { addDays } from "../js/time.js";
import { DARK_WEEK, fakeForecast, realWeather, weatherOutage } from "./helpers.js";

afterEach(realWeather);
const saved = {
  night_date: DARK_WEEK, site_id: "douglas", start: DEFAULT_START, max_drive_minutes: 120, exclude: [],
  snapshot: { cloud_pct: 5, confidence: "high", verdict: "go", per_model: {}, usable_hours: 9 },
};

test("compare: small changes keep the plan, a cloud jump or lost verdict makes it worse", () => {
  const before = saved.snapshot;
  assert.equal(compareForecasts(before, { ...before, cloud_pct: 12 }).status, "still_good");
  assert.equal(compareForecasts(before, { ...before, cloud_pct: 28, verdict: "go" }).status, "worse", "+23 points");
  assert.equal(compareForecasts(before, { ...before, cloud_pct: 70, verdict: "no-go (clouds)" }).status, "worse");
  assert.equal(compareForecasts(before, { ...before, confidence: "low", verdict: "maybe" }).status, "worse");
  const bad = { ...before, cloud_pct: 80, verdict: "no-go (clouds)" };
  assert.equal(compareForecasts(bad, { ...before, cloud_pct: 10 }).status, "better");
  assert.equal(compareForecasts(before, { ...before, verdict: "no weather data", cloud_pct: null }).status, "no_weather");
});

test("still clear on the day: no backup needed", async () => {
  fakeForecast(() => 5);
  const r = await recheckPlan(saved, { today: DARK_WEEK });
  assert.equal(r.status, "still_good");
  assert.equal(r.backup, undefined);
});

test("clouds roll in over the planned site: backup at another site the same night", async () => {
  // Douglas (42.048 N) turns cloudy; sites further north stay clear.
  fakeForecast((m, lat) => (lat < 42.1 ? 90 : 0));
  const r = await recheckPlan(saved, { today: DARK_WEEK });
  assert.equal(r.status, "worse");
  assert.equal(r.backup.date, DARK_WEEK);
  assert.notEqual(r.backup.site_id, "douglas");
  assert.ok(r.backup.cloud_pct <= 30);
  assert.match(r.backup_reason, /Same night/);
});

test("the whole night clouds over: backup on a different night", async () => {
  const nextDay = new Date(`${addDays(DARK_WEEK, 1)}T15:00:00Z`).getTime();
  fakeForecast((m, lat, lon, t) => (t < nextDay ? 90 : 0));
  const r = await recheckPlan(saved, { today: DARK_WEEK });
  assert.equal(r.status, "worse");
  assert.notEqual(r.backup.date, DARK_WEEK);
});

test("everything clouds over: no backup, advice to postpone", async () => {
  fakeForecast(() => 95);
  const r = await recheckPlan(saved, { today: DARK_WEEK });
  assert.equal(r.status, "worse");
  assert.equal(r.backup, null);
  assert.match(r.backup_reason, /postpon/);
});

test("forecast unavailable on the day: says so instead of guessing", async () => {
  weatherOutage();
  const r = await recheckPlan(saved, { today: DARK_WEEK });
  assert.equal(r.status, "no_weather");
});

test("a plan for a night that has passed", async () => {
  const r = await recheckPlan(saved, { today: addDays(DARK_WEEK, 2) });
  assert.equal(r.status, "past");
});

test("crew plans re-check with the crew's constraints", async () => {
  const ana = { name: "Ana", start: DEFAULT_START, free_nights: [DARK_WEEK, addDays(DARK_WEEK, 2)], car_seats: 2 };
  const ben = { name: "Ben", start: { label: "Somerville, MA", lat: 42.3876, lon: -71.0995 }, free_nights: [DARK_WEEK, addDays(DARK_WEEK, 2)], car_seats: 0 };
  const nextDay = new Date(`${addDays(DARK_WEEK, 1)}T15:00:00Z`).getTime();
  fakeForecast((m, lat, lon, t) => (t < nextDay ? 90 : 0));
  const r = await recheckPlan({ ...saved, crew: [ana, ben] }, { today: DARK_WEEK });
  assert.equal(r.status, "worse");
  assert.equal(r.backup.date, addDays(DARK_WEEK, 2), "the only other night both are free");
});

test("a backup is only offered when it is clearly better than the planned night now", async () => {
  // Every site worsens equally to 40% cloud. The plan was already at the darkest site in range,
  // so nothing else is meaningfully better (other nights are only minutes longer).
  fakeForecast(() => 40);
  const r = await recheckPlan({ ...saved, site_id: "harvard-forest" }, { today: DARK_WEEK });
  assert.equal(r.status, "worse");
  assert.equal(r.backup, null);
  assert.match(r.backup_reason, /keep the plan/);
});
