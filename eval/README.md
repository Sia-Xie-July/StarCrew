# Evaluation: does StarCrew pick better nights?

The question: if you had planned a stargazing trip with StarCrew on a given morning, would you
have ended up under a clearer, darker sky than with a simpler way of choosing? And when StarCrew
says it is confident, is it?

Results: [RESULTS.md](RESULTS.md) · chart: [results.svg](results.svg) · raw numbers: [results.json](results.json)

## Reproduce

```bash
node eval/fetch-data.js      # optional: re-download the data (already in eval/data/)
node eval/backtest.js        # rewrites results.json, RESULTS.md and results.svg (about 3 s)
```

## Method

**Decisions.** Every morning from 2025-11-15 to 2026-11-14 (362 days), choose one trip from
Cambridge, MA: one of the 8 curated sites within an estimated 120-minute drive, on tonight,
tomorrow or the night after (24 options).

**No hindsight in the inputs.** The planner only sees forecasts that existed on the decision
morning. For the night *k* days ahead (*k* = 0, 1, 2) it uses, for each hour of that night, the
value forecast *k* + 1 days earlier (Open-Meteo Previous Runs API, `cloud_cover_previous_day{k+1}`,
for GFS, ECMWF and ICON). A night runs from about 16:00 to 08:00, so the latest forecast used for
any hour was issued no later than the morning of the decision. Astronomy (darkness and Moon) is
computed exactly, since it is known in advance.

**Ranking.** The same functions as the app: mean cloud cover over the usable dark hours across the
models, the confidence level from how far the models disagree, the verdict, and the score
(usable hours × (1 − cloud) × site darkness factor). Ties go to the shorter drive.

**Outcome.** Cloud cover that actually occurred during the same usable dark hours, from the
Open-Meteo Historical Weather API (ERA5 reanalysis). Two measures:

- *Clear dark hours*: the score formula with observed instead of forecast cloud.
- *Clear night*: observed cloud ≤ 30% and at least 1 usable dark hour.

**Baselines.**

| Baseline | What it does |
|---|---|
| Single model (GFS only) | StarCrew's ranking with one weather model instead of three |
| Darkness and Moon only | Best astronomy, ignoring the weather |
| Tonight, nearest dark site | Go tonight to the closest site with Bortle ≤ 4 (Douglas State Forest) |
| Random | Average over all 24 options that day |
| Perfect hindsight | The option that turned out best; an upper bound, not a real strategy |

Differences between StarCrew and each baseline come with a 95% bootstrap interval over decision
days (2,000 resamples, fixed seed).

**Go / stay home.** On days when StarCrew's top pick is a "go", how often was it actually clear?
On days when no option is good (the app would say "no good night"), how often was every option
actually cloudy?

**Calibration.** For every option with at least 1 usable dark hour: mean absolute error of the
forecast cloud cover, and how often "forecast clear" turned out clear, split by confidence label
and by forecast lead time.

## Limitations

- **ERA5 is a reanalysis, not a ground observation.** It blends observations into the ECMWF
  model, so it may slightly favor the ECMWF forecast. Total cloud cover also does not capture
  haze or smoke.
- **One region, one year,** from one start point. Results may differ elsewhere or in other years.
- **Drive times are straight-line estimates** and park access hours are not modeled.
- The previous-runs archive has small gaps (under 1.5% of hours for any series); the planner
  averages whichever models are available, as the app does.
