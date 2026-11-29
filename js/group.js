// Group coordination: who is free when, who drives, and which sites every driver can reach.
// Deliberately small: availability, start point and car seats only. Passengers meet their
// driver at the driver's start point; pickup detours are not modeled.

import { SITES, estimateDriveMinutes, haversineKm, nearLimit } from "./sites.js";
import { addDays, prettyDate, tonight, weekday } from "./time.js";
import { evaluate, isGood, seriesFor, summarize } from "./planner.js";

export const MAX_MEMBERS = 8;

/**
 * Validate and clean a crew. Each member: { name, start: {label, lat, lon}, free_nights: [YYYY-MM-DD],
 * car_seats } where car_seats counts every seat in their car including the driver (0 = no car).
 */
export function normalizeCrew(members) {
  if (!Array.isArray(members)) return [];
  return members.slice(0, MAX_MEMBERS).map((m, i) => ({
    name: String(m?.name || `Member ${i + 1}`).slice(0, 40),
    start: {
      label: String(m?.start?.label || "start").slice(0, 80),
      lat: Number(m?.start?.lat),
      lon: Number(m?.start?.lon),
    },
    free_nights: [...new Set((m?.free_nights || []).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)))].sort(),
    car_seats: Math.max(0, Math.min(9, Math.trunc(Number(m?.car_seats) || 0))),
  })).filter((m) => Number.isFinite(m.start.lat) && Number.isFinite(m.start.lon));
}

/** Choose as few cars as possible that seat everyone, then assign passengers to the nearest driver. */
export function assignCars(crew) {
  const total = crew.length;
  const owners = crew.filter((m) => m.car_seats > 0).sort((a, b) => b.car_seats - a.car_seats);
  const capacity = owners.reduce((s, m) => s + m.car_seats, 0);
  if (capacity < total) return { ok: false, seats: capacity, needed: total, cars: [] };

  const drivers = [];
  let seats = 0;
  for (const m of owners) {
    if (seats >= total) break;
    drivers.push(m);
    seats += m.car_seats;
  }
  const cars = drivers.map((d) => ({ driver: d.name, start: d.start, seats: d.car_seats, passengers: [] }));
  const free = (car) => car.seats - 1 - car.passengers.length;
  const riders = crew.filter((m) => !drivers.includes(m))
    .map((m) => ({ m, dists: cars.map((c) => haversineKm(m.start.lat, m.start.lon, c.start.lat, c.start.lon)) }))
    // seat the people with the fewest nearby options first
    .sort((a, b) => Math.min(...a.dists) - Math.min(...b.dists));
  for (const { m, dists } of riders) {
    const order = cars.map((c, i) => i).sort((i, j) => dists[i] - dists[j]);
    const car = order.map((i) => cars[i]).find((c) => free(c) > 0);
    car.passengers.push(m.name);
  }
  return { ok: true, seats: capacity, needed: total, cars };
}

/** Nights in the horizon when everyone is free, plus how many are free on each night. */
export function commonNights(crew, horizon) {
  const perNight = horizon.map((night) => {
    const missing = crew.filter((m) => !m.free_nights.includes(night)).map((m) => m.name);
    return { night, free: crew.length - missing.length, missing };
  });
  return { common: perNight.filter((n) => n.missing.length === 0).map((n) => n.night), perNight };
}

/**
 * Pure feasibility check (no network): common nights, car assignment, and the sites that every
 * driver can reach within the limit. `problems` explains anything that makes the plan impossible.
 */
export function crewFeasibility(members, { maxDriveMinutes = 120, horizon, exclude = [] }) {
  const crew = normalizeCrew(members);
  const problems = [];
  if (!crew.length) {
    problems.push({ code: "no_members", message: "Add at least one person with a start point." });
    return { crew, problems, commonNights: [], perNight: [], cars: [], reachable: [] };
  }

  const { common, perNight } = commonNights(crew, horizon);
  if (!common.length) {
    const best = [...perNight].sort((a, b) => b.free - a.free)[0];
    problems.push({
      code: "no_common_night",
      message: `There is no night in the next ${horizon.length} when all ${crew.length} people are free.` +
        (best && best.free > 0 ? ` Closest: ${prettyDate(best.night)} (${best.missing.join(", ")} not free).` : ""),
    });
  }

  const carPlan = assignCars(crew);
  if (!carPlan.ok) {
    problems.push({
      code: "not_enough_seats",
      message: `The cars have ${carPlan.seats} seat${carPlan.seats === 1 ? "" : "s"} for ${carPlan.needed} people.`,
    });
  }

  let reachable = [];
  if (carPlan.ok) {
    const skip = new Set(exclude);
    reachable = SITES.filter((s) => !skip.has(s.id)).map((s) => {
      const drives = carPlan.cars.map((c) => ({ driver: c.driver, minutes: estimateDriveMinutes(c.start.lat, c.start.lon, s) }));
      const longest = Math.max(...drives.map((d) => d.minutes));
      return { site: s, drives, longest, near_limit: nearLimit(longest, maxDriveMinutes) };
    }).filter((r) => r.longest <= maxDriveMinutes);
    if (!reachable.length) {
      problems.push({
        code: "no_reachable_site",
        message: `No dark site is within ${maxDriveMinutes} min of every driver (${carPlan.cars.map((c) => c.start.label).join(", ")}).`,
      });
    }
  }
  return { crew, problems, commonNights: common, perNight, cars: carPlan.cars, reachable };
}

/**
 * Rank (night, site) options that satisfy the whole crew. When the crew's constraints cannot be met,
 * returns feasible: false with the reasons and no options.
 */
export async function rankForGroup(members, { maxDriveMinutes = 120, nights = 7, firstNight = tonight(), exclude = [] } = {}) {
  const horizon = Array.from({ length: nights }, (_, i) => addDays(firstNight, i));
  const f = crewFeasibility(members, { maxDriveMinutes, horizon, exclude });
  const base = {
    crew: f.crew.map((m) => ({ name: m.name, start: m.start.label, car_seats: m.car_seats, free_nights: m.free_nights })),
    cars: f.cars,
    per_night: f.perNight.map((n) => ({ night: n.night, weekday: weekday(n.night), free: n.free, missing: n.missing })),
    problems: f.problems,
  };
  if (f.problems.length) return { ...base, feasible: false, options: [], nights: [], good_options: 0, weather_available: true };

  const { series, weatherAvailable, weatherError } = await seriesFor(f.reachable.map((r) => r.site));
  const rows = [];
  f.reachable.forEach((r, j) => {
    const site = { ...r.site, drive_minutes_est: r.longest, near_limit: r.near_limit };
    for (const night of f.commonNights) {
      rows.push({ ...evaluate(site, night, series[j], false, weatherAvailable), drives: r.drives });
    }
  });
  const nightSummary = summarize(rows);
  return {
    ...base,
    feasible: true,
    options: rows,
    nights: nightSummary,
    good_options: rows.filter(isGood).length,
    weather_available: weatherAvailable,
    ...(weatherError ? { weather_error: weatherError } : {}),
  };
}

/** One line per car, e.g. "Ana drives (from Cambridge, MA, ~84 min) with Ben". */
export function carpoolLines(cars, drives = []) {
  return cars.map((c) => {
    const d = drives.find((x) => x.driver === c.driver);
    const who = c.passengers.length ? ` with ${c.passengers.join(", ")}` : "";
    return `${c.driver} drives (from ${c.start.label}${d ? `, about ${d.minutes} min` : ""})${who}`;
  });
}
