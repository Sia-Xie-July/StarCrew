// Test helpers: a fake Open-Meteo forecast service and fixed dates with a dark sky.
import { setFetch } from "../js/weather.js";
import { zoned } from "../js/time.js";

// The week of the new Moon on 2025-12-20: every night has long, moonless darkness.
export const DARK_WEEK = "2025-12-17";

/**
 * Serve fake hourly cloud cover for every requested point. `cloud(model, lat, lon, epochMs)` returns
 * a percentage. Covers DARK_WEEK - 1 day to + 9 days. `calls` counts requests.
 */
export function fakeForecast(cloud, { from = DARK_WEEK } = {}) {
  const calls = { n: 0 };
  const start = zoned(from, 0) - 24 * 3600e3;
  const times = Array.from({ length: 24 * 10 }, (_, i) => (start + i * 3600e3) / 1000);
  setFetch(async (url) => {
    calls.n++;
    const q = new URL(url).searchParams;
    const lats = q.get("latitude").split(",").map(Number);
    const lons = q.get("longitude").split(",").map(Number);
    const models = q.get("models").split(",");
    const body = lats.map((lat, i) => ({
      hourly: {
        time: times,
        ...Object.fromEntries(models.map((m) => [`cloud_cover_${m}`, times.map((t) => cloud(m, lat, lons[i], t * 1000))])),
      },
    }));
    return new Response(JSON.stringify(body.length === 1 ? body[0] : body), { status: 200, headers: { "content-type": "application/json" } });
  });
  return calls;
}

/** Make every forecast request fail, as during an outage. */
export function weatherOutage() {
  setFetch(async () => { throw new TypeError("fetch failed"); });
}

/** Restore the real network. */
export const realWeather = () => setFetch(null);
