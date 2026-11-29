// Day-of re-check: reload the forecast for a saved plan, say what changed, and propose a backup
// that still fits the same constraints when the night got worse. No LLM involved.

import { rankForGroup } from "./group.js";
import { isGood, rankNights, siteNightDetail } from "./planner.js";
import { prettyDate, tonight } from "./time.js";

// A cloud increase this large (percentage points) counts as "worse" even if the verdict holds.
export const CLOUD_WORSE_POINTS = 20;
// A backup must beat the planned night by at least this many clear dark hours (score units),
// so small differences such as slightly longer nights don't trigger a switch.
export const BACKUP_MIN_GAIN = 0.5;
const CONF_RANK = { high: 3, medium: 2, low: 1, none: 0 };

/** Fields of a planned night that a re-check compares. */
export const snapshot = (row) => ({
  cloud_pct: row.cloud_pct ?? null,
  confidence: row.confidence ?? "none",
  verdict: row.verdict,
  per_model: row.per_model || {},
  usable_hours: row.usable_hours,
});

/**
 * Compare the forecast saved with a plan to a fresh one.
 * status: "still_good" | "better" | "worse" | "no_weather"
 */
export function compareForecasts(before, after) {
  if (after.verdict === "no weather data") {
    return { status: "no_weather", changes: ["The cloud forecast could not be loaded, so the plan was not re-checked. Try again later."] };
  }
  const changes = [];
  const wasGood = before.verdict === "go" || before.verdict === "maybe";
  const nowGood = after.verdict === "go" || after.verdict === "maybe";
  const dCloud = before.cloud_pct != null && after.cloud_pct != null ? after.cloud_pct - before.cloud_pct : null;

  if (dCloud != null && dCloud !== 0) changes.push(`Cloud cover ${dCloud > 0 ? "rose" : "fell"} from ${before.cloud_pct}% to ${after.cloud_pct}%.`);
  if (after.confidence !== before.confidence) changes.push(`Forecast confidence changed from ${before.confidence} to ${after.confidence}.`);
  if (after.verdict !== before.verdict) changes.push(`Verdict changed from "${before.verdict}" to "${after.verdict}".`);

  const worse = (wasGood && !nowGood) ||
    (dCloud != null && dCloud >= CLOUD_WORSE_POINTS) ||
    (before.verdict === "go" && after.verdict !== "go") ||
    (CONF_RANK[after.confidence] < CONF_RANK[before.confidence] && after.confidence === "low");
  const better = !worse && ((!wasGood && nowGood) || (dCloud != null && dCloud <= -CLOUD_WORSE_POINTS));
  if (!changes.length) changes.push("No meaningful change since the plan was made.");
  return { status: worse ? "worse" : better ? "better" : "still_good", changes };
}

/**
 * Re-check a saved plan. `saved` = { night_date, site_id, snapshot, start, max_drive_minutes,
 * exclude, crew }. Returns the fresh night, what changed and, if it got worse, a backup.
 */
export async function recheckPlan(saved, { today = tonight() } = {}) {
  if (saved.night_date < today) {
    return { status: "past", changes: [`This plan was for ${prettyDate(saved.night_date)}, which has passed.`] };
  }
  const start = saved.start || {};
  const maxDrive = saved.max_drive_minutes || 120;
  const after = await siteNightDetail(saved.site_id, saved.night_date, start.lat ?? null, start.lon ?? null, maxDrive);
  const cmp = compareForecasts(saved.snapshot, snapshot(after));
  const result = { ...cmp, night_date: saved.night_date, site_id: saved.site_id, before: saved.snapshot, after: snapshot(after), detail: after };
  if (cmp.status !== "worse") return result;

  // Find a backup under the same constraints: another site that night first, then any other night.
  const opts = { maxDriveMinutes: maxDrive, nights: 7, firstNight: today, exclude: saved.exclude || [] };
  const ranking = saved.crew?.length
    ? await rankForGroup(saved.crew, opts)
    : await rankNights(start.lat, start.lon, maxDrive, 7, today, { exclude: saved.exclude || [] });
  // A backup must be good and clearly better than the planned night as it now looks.
  const current = after.score ?? 0;
  const better = (ranking.options || []).filter((r) => isGood(r) && r.score >= current + BACKUP_MIN_GAIN &&
    !(r.site_id === saved.site_id && r.date === saved.night_date));
  const backup = better.find((r) => r.date === saved.night_date) || better[0] || null;
  let reason;
  if (!backup) {
    reason = isGood(after)
      ? "Nothing else in the next 7 nights looks better, so keep the plan but expect some clouds."
      : "No other night or site in the next 7 nights looks good either. Consider postponing.";
  } else {
    reason = backup.date === saved.night_date
      ? "Same night, a site with a better forecast."
      : `A different night (${prettyDate(backup.date)}) with a better forecast.`;
  }
  return { ...result, backup, backup_reason: reason };
}
