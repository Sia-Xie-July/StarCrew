# StarCrew ✦

An AI agent that plans stargazing trips around Boston, for one person or a small crew. You ask
in plain language ("a clear, dark night this week, max 2 hours' drive from Cambridge?"), and
StarCrew picks the night, the dark-sky site and the observing window, says how confident the
forecast is, works out who drives, and writes a message for the group chat. On the day of the
trip it re-checks the forecast and proposes a backup if the sky got worse.

**Live site:** https://sia-xie-july.github.io/StarCrew/

**Design principle: the LLM reasons, deterministic tools supply the facts.** The model decides
which tools to call and how to explain the trade-offs. Every number it states comes from a tool,
every pick it makes is re-checked by the tools before it is shown, and every card links back to
the exact tool calls behind it.

> Term project for MIT 1.125 Agentic Engineering (Fall 2026).

## Does it pick better nights?

Backtested on **362 decision days** (Nov 2025 to Nov 2026). Each morning the planner chose one of
24 options (8 sites × tonight / tomorrow / the night after) **using only the forecasts that
existed that morning**, and was scored on the cloud cover that actually occurred.

![Clear dark hours per trip by strategy](eval/results.svg)

| Strategy | Clear dark hours per trip | Clear-night rate |
|---|---|---|
| **StarCrew (3 weather models)** | **3.20** (86% of perfect hindsight) | **54%** |
| Single model (GFS only) | 3.00 | 49% |
| Darkness and Moon only, no weather | 1.91 | 27% |
| Tonight, nearest dark site | 1.74 | 25% |
| Random night and site | 1.60 | 26% |

- StarCrew beats every baseline; all 95% bootstrap intervals exclude zero (vs. GFS only: +0.20,
  interval 0.09 to 0.32).
- When StarCrew's top pick is a **"go"**, the night was actually clear **89%** of the time.
  When it says **"no good night"**, staying home was right **98%** of the time.
- **Confidence labels are calibrated:** a "clear" forecast came true 91% of the time at high
  confidence, 80% at medium and 74% at low; mean error grows from 7.6 to 24.5 cloud points.

Method, baselines and limitations: [eval/README.md](eval/README.md). Full tables:
[eval/RESULTS.md](eval/RESULTS.md).

## What it does

- **Plan a night.** Ranks every (night, site) pair for the next 7 nights by usable dark hours
  (Sun below −18°, Moon down or faint), cloud cover averaged over three weather models, and site
  darkness. Shows a top pick and two backups with a night timeline, per-model clouds, the
  model's reasoning next to the raw facts, and the tool calls behind each number.
- **Plan for a crew.** Add each person's start point, car seats and free nights. StarCrew only
  considers nights when everyone is free and sites every driver can reach within the drive
  limit, assigns passengers to cars, and explains plainly when the crew can't go (for example,
  "The cars have 1 seat for 2 people") together with the closest alternative.
- **Re-check on the day.** Save a plan, then press *Re-check now*: StarCrew reloads the forecast,
  lists what changed, and if it got worse proposes a clearly better backup under the same
  constraints (another site the same night first, then another night), or says to keep the plan
  or postpone.
- **Say "don't go" when that is the answer.** If every option is cloudy or moonlit, the plan says
  "no good night" instead of dressing up the least bad option. If the weather service is down,
  it says so and still shows darkness and Moon times.
- **Free mode.** The 7-night forecast table and the crew check run without any model.

## Ways to run the planner

| | Access code | Your own Claude key |
|---|---|---|
| Model | Gemini Flash (deployed: Gemini 3.5 Flash via Google AI Studio; set with `GEMINI_MODEL`) | Claude Opus 5.5 (Sonnet 5.5, Haiku 5.5 selectable) |
| Where the agent runs | StarCrew's API on Google Cloud Run (`server/`) | Entirely in your browser |
| Who pays | StarCrew's Google Cloud credit | Your Anthropic account |
| Limits | Access code, 8 plans per hour per visitor, 150 per day | Your own account limits |

Both use the same system prompt, tools, plan verification and UI (`js/core.js`).

- **Access code.** The page sends the request to the Cloud Run API, which runs the agent loop on
  Gemini and streams the same events back. On Cloud Run the API signs in to Vertex AI as its
  service account, so no API key is stored anywhere.
- **Own Claude key.** No StarCrew server is involved. The key is checked on sign-in with a free
  Models API call, stays in the browser (`sessionStorage`, or `localStorage` if "Remember on this
  device" is ticked) and is sent only to `api.anthropic.com`.
- **No key or code?** "Explore the forecast without a key" gives the free forecast and crew check.

## Install and run

Requirements: Node.js 22+ (for the tests, the evaluation and the API server) and any static file
server for the page.

```bash
git clone https://github.com/Sia-Xie-July/StarCrew.git
cd StarCrew
npm install
npm test                      # 45 tests, about 10 s
python3 -m http.server 8000   # then open http://localhost:8000
```

The page loads its libraries from the jsDelivr CDN (pinned versions in the import map in
`index.html`), so there is no build step.

### The access-code API (Gemini), locally

```bash
cp .env.example .env   # fill in a Gemini key and ACCESS_CODE; .env is git-ignored
npm run dev            # API on http://localhost:8080
```

The server can reach Gemini three ways, chosen by which variable is set:

| Variable | Endpoint | Notes |
|---|---|---|
| `GEMINI_AI_STUDIO_KEY` | Gemini Developer API ([Google AI Studio](https://aistudio.google.com/apikey)) | Free tier with rate limits; no billing account needed |
| `GEMINI_API_KEY` | Vertex AI, with a key bound to a service account | Needs a paid Google Cloud billing account |
| neither | Vertex AI as the Cloud Run service account | No key stored; needs a paid billing account |

A page opened from `localhost` talks to this local API (see `js/config.js`).

### Deploy the API to Cloud Run

In a Google Cloud project with the Vertex AI API enabled:

```bash
gcloud run deploy starcrew-api --source . --region us-east1 --allow-unauthenticated \
  --max-instances 1 --set-env-vars ACCESS_CODE=your-code,GOOGLE_CLOUD_PROJECT=your-project-id
```

Give the service's runtime service account the **Vertex AI User** role, put the service URL in
`js/config.js`, and set a budget alert in Billing. `--max-instances 1` keeps the in-memory rate
limits accurate. Vertex AI may refuse Gemini requests from a free-trial billing account
("Access requires an eligible paid billing account"); upgrading the account to paid fixes this
and keeps any remaining trial credit.

### Developer mode: free local testing with Ollama

[Ollama](https://ollama.com/) serves an Anthropic-compatible Messages API, so the same SDK and
agent loop can run against a local model at no cost. When the page is served from `localhost`
and Ollama is running with a tool-capable model (for example `ollama pull qwen3:8b`), the
sign-in screen shows **Use local model**. The client drops the Anthropic-specific headers that
Ollama's CORS rules reject. Small local models are slow and sometimes skip `submit_plan`; the
cards then fall back to the tool ranking, and the page says so.

### Re-run the evaluation

```bash
node eval/backtest.js         # about 3 s, uses the data in eval/data/
node eval/fetch-data.js       # optional: re-download one year of forecasts and observations
```

## How it works

```
Browser (or the Cloud Run API for access-code users)
  └─ agent loop: Claude tool runner, or Gemini function calling
        calls tools ↓
     forecast_nights · plan_for_group · site_night_detail · list_dark_sites · geocode · submit_plan
        │                 │                    │
     Astronomy Engine   crew solver          Open-Meteo: GFS / ECMWF / ICON cloud cover
     (darkness, Moon)   (nights, seats,      curated list of 12 dark sites
                         drive limits)
  └─ buildPlan: re-checks every pick with the tools, drops picks that break the constraints,
     sets the status (ok / no good night / no weather / crew infeasible), attaches sources
  └─ UI: pick cards → detail view, crew check, saved plan → day-of re-check
```

| Piece | File | What it does |
|---|---|---|
| Astronomy | `js/astronomy.js` | Samples each night every 10 min: astronomical darkness, Moon altitude and illumination → usable dark hours and windows |
| Weather | `js/weather.js` | One Open-Meteo request for all sites, hourly cloud cover from three models, with timeout and retry; mean over the usable hours; **confidence** from model agreement (spread ≤15 points high, ≤30 medium, else low) |
| Sites | `js/sites.js` | 12 curated dark sites in MA/NH with approximate Bortle class and notes; straight-line drive estimate; exclusions; "near the limit" flag |
| Planner | `js/planner.js` | Scores every (night, site): usable hours × (1 − cloud) × darkness factor, and a verdict (go / maybe / no-go / no weather data). Keeps working without weather data |
| Crew | `js/group.js` | Validates the crew, finds shared free nights, seats everyone in as few cars as possible, keeps sites every driver can reach, and explains infeasibility |
| Day-of re-check | `js/recheck.js` | Compares a saved plan with a fresh forecast (worse = verdict lost, +20 cloud points, or confidence fell to low) and finds a backup under the same constraints that is better by at least half a clear dark hour |
| Shared agent core | `js/core.js` | System prompt, tool definitions, call recorder, and `buildPlan`, which verifies picks against the tools and the constraints |
| Claude agent | `js/agent.js` | Claude Opus 5.5 with the SDK tool runner, effort `medium`, server-side refusal fallback; runs in the browser |
| Gemini API | `server/index.js`, `server/gemini.js` | Node HTTP server for Cloud Run: access code, CORS, rate limits; Gemini function-calling loop on Vertex AI, with retries for transient refusals (429, 5xx, and the intermittent 403 Vertex AI returns to trial billing accounts) |
| UI | `index.html`, `js/app.js`, `js/ui-crew.js`, `css/style.css` | Sign-in, live progress, pick cards, detail view, crew panel, rule-out sites, saved plan and re-check |
| Evaluation | `eval/` | Data download, backtest, results |

### Design choices

- **Tools own the facts, the model owns the judgment.** Ranking, crew constraints and the
  re-check are deterministic code with tests. The model chooses among options and explains them.
- **Don't trust, verify.** After the model submits picks, `buildPlan` re-runs the detail tool for
  each one, drops unknown sites, ruled-out sites and anything that breaks the crew's constraints,
  and labels picks the tools rate as poor ("Backup (not recommended)") after the good ones. If the model skips the final step, the tool ranking is used and the page says so.
- **One core, several providers.** The same tool definitions feed Claude (browser) and Gemini
  (server), so behavior does not depend on the provider.
- **Honest failure modes.** "No good night", "weather unavailable" and "this crew can't go" are
  first-class results with their own UI, not errors.
- **Confidence from model disagreement**, not a single forecast, because the backtest shows the
  spread between GFS, ECMWF and ICON predicts forecast error.
- **Small group model on purpose:** free nights, start points and seats only; passengers meet the
  driver at the driver's start point.

## Tests

`npm test` runs 45 tests with Node's built-in runner. Weather-dependent tests use a fake forecast
service and a fixed new-Moon week, so they are deterministic and need no key or credit.

| File | Covers |
|---|---|
| `tests/astronomy.test.js` | Moon phases and twilight times against published values |
| `tests/planner.test.js` | Scoring, verdicts, confidence, drive filtering, time zones |
| `tests/robustness.test.js` | No good night, weather outage, models disagreeing, ruled-out sites, drive estimates at the limit, geocoding outage, poor model picks labeled and ranked last |
| `tests/group.test.js` | Two friends with one car: a feasible crew and nearly identical infeasible ones (seats, no shared night), drive reach, car assignment, model picks that break crew constraints |
| `tests/recheck.test.js` | Still good, worse with a same-night backup, worse with a next-night backup, nothing good (postpone), no clearly better option (keep the plan), forecast unavailable, past plans, crew re-check |
| `tests/agent.test.js` | Claude agent loop against a scripted fake API; local (Ollama) headers; fallback picks |
| `tests/server.test.js` | Gemini agent loop against a fake client; access code, CORS, rate limits; retrying transient Vertex AI refusals; visitor-facing error messages |

## Limitations

- Cloud forecasts lose skill beyond 2–3 days; the confidence level is the honest signal.
- Drive times are straight-line estimates, not routing; options close to the limit are flagged.
- Site darkness values are approximate, and park access hours are not modeled: check before
  going, or rule the site out.
- The evaluation uses ERA5 reanalysis as the ground truth, one region and one year; see
  [eval/README.md](eval/README.md).
- Covers the Boston area only.

## Credits

- [Open-Meteo](https://open-meteo.com/) forecast, Previous Runs, Historical Weather and geocoding APIs (CC BY 4.0); ERA5 reanalysis from the Copernicus Climate Change Service
- [Astronomy Engine](https://github.com/cosinekitty/astronomy) by Don Cross (MIT)
- [Anthropic Claude API](https://docs.anthropic.com/) and TypeScript/JavaScript SDK
- [Google Gen AI SDK](https://github.com/googleapis/js-genai) and Gemini on Vertex AI
- Light-pollution estimates from [lightpollutionmap.info](https://www.lightpollutionmap.info/)
- Code written with AI assistance (Claude Code).
