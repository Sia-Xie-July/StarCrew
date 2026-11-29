// Group coordination: free nights, car seats and drive limits. The two-person cases are the ones
// the midpoint feedback asked for: one the crew can satisfy and a nearly identical one it can't.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import { Recorder, buildPlan, planContext } from "../js/core.js";
import { assignCars, crewFeasibility, rankForGroup } from "../js/group.js";
import { addDays } from "../js/time.js";
import { DARK_WEEK, fakeForecast, realWeather } from "./helpers.js";

afterEach(realWeather);
const night = (i) => addDays(DARK_WEEK, i);
const horizon = Array.from({ length: 7 }, (_, i) => night(i));
const opts = { maxDriveMinutes: 120, nights: 7, firstNight: DARK_WEEK };

// Ana has the only car (2 seats) and is free on nights 2-4; Ben has no car and is free on nights 3-5.
const ana = { name: "Ana", start: { label: "Cambridge, MA", lat: 42.3601, lon: -71.0942 }, free_nights: [night(2), night(3), night(4)], car_seats: 2 };
const ben = { name: "Ben", start: { label: "Somerville, MA", lat: 42.3876, lon: -71.0995 }, free_nights: [night(3), night(4), night(5)], car_seats: 0 };

test("two friends, one car: feasible, only on shared nights, Ana drives Ben", async () => {
  fakeForecast(() => 0);
  const r = await rankForGroup([ana, ben], opts);
  assert.equal(r.feasible, true);
  assert.deepEqual(r.cars.map((c) => [c.driver, c.passengers]), [["Ana", ["Ben"]]]);
  assert.ok(r.options.length > 0);
  assert.ok(r.options.every((o) => [night(3), night(4)].includes(o.date)), "only nights both are free");
  assert.ok(r.options.every((o) => o.drives[0].driver === "Ana" && o.drives[0].minutes <= 120));
  assert.ok(r.good_options > 0);
});

test("nearly identical but impossible: Ana's car seats only her", async () => {
  fakeForecast(() => 0);
  const r = await rankForGroup([{ ...ana, car_seats: 1 }, ben], opts);
  assert.equal(r.feasible, false);
  assert.deepEqual(r.problems.map((p) => p.code), ["not_enough_seats"]);
  assert.match(r.problems[0].message, /1 seat for 2 people/);
  assert.equal(r.options.length, 0);
});

test("nearly identical but impossible: no night when both are free, with the closest night named", async () => {
  fakeForecast(() => 0);
  const r = await rankForGroup([ana, { ...ben, free_nights: [night(5), night(6)] }], opts);
  assert.equal(r.feasible, false);
  assert.deepEqual(r.problems.map((p) => p.code), ["no_common_night"]);
  assert.match(r.problems[0].message, /not free/);
});

test("great astronomy does not override the crew: the best clear night is skipped if someone is busy", async () => {
  // Only night 0 is clear; nobody in the crew is free that night.
  fakeForecast((m, lat, lon, t) => (t < new Date(`${night(1)}T12:00:00Z`).getTime() ? 0 : 90));
  const r = await rankForGroup([ana, ben], opts);
  assert.equal(r.feasible, true);
  assert.equal(r.good_options, 0, "the shared nights are all cloudy");
  assert.ok(r.options.every((o) => o.date !== night(0)));
});

test("no site within reach of the driver", () => {
  const f = crewFeasibility([ana, ben], { maxDriveMinutes: 20, horizon });
  assert.deepEqual(f.problems.map((p) => p.code), ["no_reachable_site"]);
});

test("cars: fewest cars that seat everyone, passengers go with the nearest driver", () => {
  const far = { name: "Cy", start: { label: "Worcester, MA", lat: 42.2626, lon: -71.8023 }, free_nights: [], car_seats: 4 };
  const near = { name: "Dee", start: { label: "Cambridge, MA", lat: 42.37, lon: -71.1 }, free_nights: [], car_seats: 2 };
  const rider = { name: "Eve", start: { label: "Worcester, MA", lat: 42.27, lon: -71.8 }, free_nights: [], car_seats: 0 };
  const plan = assignCars([far, near, rider]);
  assert.equal(plan.ok, true);
  assert.deepEqual(plan.cars.map((c) => c.driver), ["Cy"], "one 4-seat car is enough for 3 people");
  assert.deepEqual(plan.cars[0].passengers.sort(), ["Dee", "Eve"]);
});

test("a model pick that breaks the crew's constraints is dropped from the plan", async () => {
  fakeForecast(() => 0);
  const ctx = planContext({ start: ana.start, crew: [ana, ben] });
  const rec = new Recorder();
  rec.group = { ...(await rankForGroup([ana, ben], opts)), maxDrive: 120, exclude: [] };
  rec.ranking = rec.group.options;
  const ok = rec.group.options[0];
  rec.submitted = {
    called: true, summary: "Go!", group_message: "📣",
    picks: [
      { night_date: night(0), site_id: ok.site_id, window_start: "19:00", window_end: "05:00", why: ["clear"] }, // Ben busy
      { night_date: ok.date, site_id: ok.site_id, window_start: "19:00", window_end: "05:00", why: ["clear"] },
    ],
  };
  const plan = await buildPlan(rec, ctx);
  assert.equal(plan.picks.length, 1);
  assert.equal(plan.picks[0].night_date, ok.date);
  assert.match(plan.dropped[0], /crew's constraints/);
  assert.match(plan.picks[0].carpools[0], /Ana drives .* with Ben/);
});

test("an infeasible crew produces an explained plan with no picks", async () => {
  fakeForecast(() => 0);
  const rec = new Recorder();
  const plan = await buildPlan(rec, planContext({ start: ana.start, crew: [{ ...ana, car_seats: 1 }, ben] }));
  assert.equal(plan.status, "group_infeasible");
  assert.equal(plan.picks.length, 0);
  // Planned from today, so the December 2025 free nights also fall outside the horizon: both problems are reported.
  assert.ok(plan.problems.some((m) => /1 seat for 2 people/.test(m)), plan.problems.join(" | "));
  assert.ok(plan.problems.some((m) => /no night/.test(m)));
});
