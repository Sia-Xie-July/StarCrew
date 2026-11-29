// Page pieces for group planning, ruling out sites, and the saved plan with its day-of re-check.
// None of this needs a model: the crew check and the re-check run on the deterministic tools.

import { carpoolLines, rankForGroup } from "./group.js";
import { recheckPlan } from "./recheck.js";
import { DEFAULT_START, SITES } from "./sites.js";
import { addDays, prettyDate, tonight, weekday } from "./time.js";
import { geocode } from "./weather.js";

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const CREW_KEY = "starcrew.crew";
const EXCLUDE_KEY = "starcrew.exclude";
const SAVED_KEY = "starcrew.savedPlan";

const load = (k, fallback) => { try { return JSON.parse(localStorage.getItem(k)) ?? fallback; } catch { return fallback; } };
const save = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} };
const horizon = () => Array.from({ length: 7 }, (_, i) => addDays(tonight(), i));

// ---------- rule out sites ----------

export function excludedSites() {
  return [...document.querySelectorAll("#exclude-list input:checked")].map((i) => i.value);
}

function renderExclude() {
  const chosen = new Set(load(EXCLUDE_KEY, []));
  $("exclude-list").innerHTML = SITES.map((s) =>
    `<label><input type="checkbox" value="${s.id}" ${chosen.has(s.id) ? "checked" : ""}>${esc(s.name)}</label>`).join("");
  const update = () => {
    const ids = excludedSites();
    save(EXCLUDE_KEY, ids);
    $("exclude-count").textContent = ids.length ? `${ids.length} ruled out` : "For example, a park that is gated at night.";
  };
  $("exclude-list").onchange = update;
  update();
}

// ---------- crew ----------

let crew = [];

function memberRow(m, i) {
  const nights = horizon().map((d) => `<label><input type="checkbox" data-night="${d}" ${m.free_nights.includes(d) ? "checked" : ""}>
    ${weekday(d)}<span>${d.slice(8)}</span></label>`).join("");
  const seatOpts = [0, 2, 3, 4, 5, 6, 7].map((n) => `<option value="${n}" ${m.car_seats === n ? "selected" : ""}>${n ? `Car, ${n} seats` : "No car"}</option>`).join("");
  return `<div class="crew-row" data-i="${i}">
    <input data-f="name" value="${esc(m.name)}" placeholder="Name" aria-label="Name">
    <input data-f="label" value="${esc(m.start_label)}" placeholder="Start, e.g. Somerville, MA" aria-label="Start point">
    <select data-f="car_seats" aria-label="Car seats">${seatOpts}</select>
    <div class="nights" aria-label="Free nights">${nights}</div>
    <button class="remove" data-remove="${i}" title="Remove">×</button>
  </div>`;
}

function renderCrew() {
  const valid = new Set(horizon());
  crew.forEach((m) => { m.free_nights = m.free_nights.filter((d) => valid.has(d)); });
  $("crew-rows").innerHTML = crew.map(memberRow).join("") || '<p class="muted small">No crew yet: plans are for one person.</p>';
  $("crew-count").textContent = crew.length ? `${crew.length} ${crew.length === 1 ? "person" : "people"} in the crew` : "Add each person's start point, car seats and free nights.";
  save(CREW_KEY, crew);
}

function readCrewForm() {
  document.querySelectorAll(".crew-row").forEach((row) => {
    const m = crew[+row.dataset.i];
    m.name = row.querySelector('[data-f="name"]').value.trim() || m.name;
    m.start_label = row.querySelector('[data-f="label"]').value.trim();
    m.car_seats = +row.querySelector('[data-f="car_seats"]').value;
    m.free_nights = [...row.querySelectorAll("[data-night]:checked")].map((c) => c.dataset.night);
  });
  save(CREW_KEY, crew);
}

const geoCache = new Map();
async function locate(label) {
  const key = (label || "Cambridge, MA").trim();
  if (/^cambridge/i.test(key)) return { ...DEFAULT_START, label: key };
  if (geoCache.has(key)) return geoCache.get(key);
  const results = await geocode(key.split(",")[0]);
  const hit = results.find((x) => x.country === "United States") || results[0];
  if (!hit) throw new Error(`Couldn't find "${key}" for the crew.`);
  const place = { label: key, lat: hit.lat, lon: hit.lon };
  geoCache.set(key, place);
  return place;
}

/** The crew as the planner expects it, with start points geocoded; null when empty. */
export async function resolvedCrew() {
  readCrewForm();
  if (!crew.length) return null;
  const out = [];
  for (const m of crew) out.push({ name: m.name, start: await locate(m.start_label), free_nights: m.free_nights, car_seats: m.car_seats });
  return out;
}

function loadExample() {
  const h = horizon();
  crew = [
    { name: "Ana", start_label: "Cambridge, MA", car_seats: 2, free_nights: [h[2], h[3], h[4]] },
    { name: "Ben", start_label: "Somerville, MA", car_seats: 0, free_nights: [h[3], h[4], h[5]] },
  ];
  renderCrew();
  $("crew-box").open = true;
}

// ---------- free crew check ----------

function availabilityTable(perNight) {
  return `<table class="crew-table"><tr><th>Night</th><th>Free</th><th>Not free</th></tr>${perNight.map((n) =>
    `<tr><td>${n.weekday} ${n.night.slice(5)}</td><td>${n.free}</td><td>${esc(n.missing.join(", ") || "—")}</td></tr>`).join("")}</table>`;
}

export async function runCrewCheck(maxDrive) {
  const btn = $("crew-check");
  btn.disabled = true; btn.textContent = "Checking…";
  try {
    const members = await resolvedCrew();
    if (!members) throw new Error("Add at least one person to the crew first.");
    const r = await rankForGroup(members, { maxDriveMinutes: maxDrive, exclude: excludedSites() });
    $("crew-panel").hidden = false;
    let html = "";
    if (!r.feasible) {
      html += `<p class="warn-banner"><b>This crew can't go in the next 7 nights.</b></p><ul class="problems">${r.problems.map((p) => `<li>${esc(p.message)}</li>`).join("")}</ul>`;
    } else {
      html += `<p class="carpool">🚗 ${carpoolLines(r.cars).map(esc).join("<br>🚗 ")}</p>`;
      if (!r.weather_available) html += '<p class="warn-banner">The cloud forecast could not be loaded. Darkness and Moon times are still correct; try again later for the weather.</p>';
      else if (!r.good_options) html += '<p class="warn-banner"><b>No good night</b> for this crew in the next 7 nights: every shared night is cloudy, moonlit or too short.</p>';
      html += `<table class="crew-table"><tr><th>Shared night</th><th>Best site</th><th>Longest drive</th><th>Cloud</th><th>Confidence</th><th>Verdict</th></tr>${r.nights.map((n) => {
        const row = r.options.find((o) => o.date === n.date && o.site_name === n.site_name);
        return `<tr><td>${n.weekday} ${n.date.slice(5)}</td><td>${esc(n.site_name)}</td><td>~${row?.drive_minutes_est ?? "?"} min${row?.near_limit ? " (near limit)" : ""}</td>
          <td>${n.cloud_pct ?? "—"}${n.cloud_pct == null ? "" : "%"}</td><td><span class="pill ${n.confidence}">${n.confidence}</span></td><td>${esc(n.verdict)}</td></tr>`;
      }).join("")}</table>`;
    }
    html += `<details><summary class="muted small">Who is free when</summary>${availabilityTable(r.per_night)}</details>`;
    $("crew-result").innerHTML = html;
    $("crew-panel").scrollIntoView({ behavior: "smooth", block: "start" });
  } catch (err) {
    $("crew-panel").hidden = false;
    $("crew-result").innerHTML = `<p class="error">${esc(err.message)}</p>`;
  } finally {
    btn.disabled = false; btn.textContent = "Check crew (free)";
  }
}

// ---------- saved plan and day-of re-check ----------

export function savePlan(plan) {
  const top = plan.picks[0];
  if (!top) return;
  save(SAVED_KEY, {
    night_date: top.night_date, site_id: top.site_id, site_name: top.site_name, window: top.window,
    snapshot: top.snapshot, carpools: top.carpools || [], saved_at: new Date().toISOString(), ...plan.context,
  });
  renderSaved();
  $("saved-panel").scrollIntoView({ behavior: "smooth", block: "start" });
}

function renderSaved() {
  const s = load(SAVED_KEY, null);
  $("saved-panel").hidden = !s;
  if (!s) return;
  const when = new Date(s.saved_at).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  $("saved-summary").innerHTML = `<b>${esc(prettyDate(s.night_date))}</b> at <b>${esc(s.site_name)}</b>, ${esc(s.window)}.
    Saved ${esc(when)} with ${s.snapshot.cloud_pct ?? "?"}% cloud, ${esc(s.snapshot.confidence)} confidence${s.crew ? `, for ${s.crew.length} people` : ""}.`;
}

const STATUS_TEXT = {
  still_good: "✓ Still good. Go as planned.",
  better: "✓ It got better.",
  worse: "⚠ It got worse.",
  no_weather: "Couldn't load the forecast right now.",
  past: "This night has passed.",
};

async function runRecheck() {
  const s = load(SAVED_KEY, null);
  if (!s) return;
  const btn = $("recheck-btn");
  btn.disabled = true; btn.textContent = "Checking…";
  try {
    const r = await recheckPlan(s);
    let html = `<div class="recheck"><p class="status ${r.status}">${STATUS_TEXT[r.status]}</p><ul>${r.changes.map((c) => `<li>${esc(c)}</li>`).join("")}</ul>`;
    if (r.status === "worse") {
      html += `<p>${esc(r.backup_reason)}</p>`;
      if (r.backup) {
        const b = r.backup;
        html += `<p class="carpool"><b>Backup:</b> ${esc(prettyDate(b.date))} at ${esc(b.site_name)}, ${b.cloud_pct ?? "?"}% cloud, ${esc(b.confidence)} confidence, ${b.usable_hours} h usable, about ${b.drive_minutes_est} min drive.</p>
          <button class="secondary small-btn" id="use-backup">Switch the saved plan to this backup</button>`;
      }
    }
    $("recheck-result").innerHTML = html + "</div>";
    $("use-backup")?.addEventListener("click", () => {
      const b = r.backup;
      const w = b.usable_windows?.[0] || ["?", "?"];
      save(SAVED_KEY, { ...s, night_date: b.date, site_id: b.site_id, site_name: b.site_name, window: `${w[0]}–${w[1]}`,
        snapshot: { cloud_pct: b.cloud_pct, confidence: b.confidence, verdict: b.verdict, per_model: b.per_model, usable_hours: b.usable_hours },
        saved_at: new Date().toISOString() });
      $("recheck-result").innerHTML = "";
      renderSaved();
    });
  } catch (err) {
    $("recheck-result").innerHTML = `<p class="error">Re-check failed: ${esc(err.message)}</p>`;
  } finally {
    btn.disabled = false; btn.textContent = "Re-check now";
  }
}

// ---------- setup ----------

export function initCrewUI({ maxDrive }) {
  crew = load(CREW_KEY, []);
  renderCrew();
  if (crew.length) $("crew-box").open = true;
  renderExclude();
  renderSaved();
  $("crew-add").onclick = () => { readCrewForm(); crew.push({ name: `Friend ${crew.length + 1}`, start_label: "Cambridge, MA", car_seats: 0, free_nights: [] }); renderCrew(); };
  $("crew-example").onclick = loadExample;
  $("crew-clear").onclick = () => { crew = []; renderCrew(); $("crew-panel").hidden = true; };
  $("crew-rows").onclick = (e) => { const i = e.target.dataset.remove; if (i != null) { readCrewForm(); crew.splice(+i, 1); renderCrew(); } };
  $("crew-rows").onchange = readCrewForm;
  $("crew-check").onclick = () => runCrewCheck(maxDrive());
  $("recheck-btn").onclick = runRecheck;
  $("unsave-btn").onclick = () => { try { localStorage.removeItem(SAVED_KEY); } catch {} $("recheck-result").innerHTML = ""; renderSaved(); };
}
