---
name: nasa-power-guide
description: Plan nasa_power_* calls for NASA POWER solar, wind, temperature, precipitation, and degree-day history. Covers which tool answers a typical-month, dated or HVAC design-condition question, overlapping data calls, grid-cell size, data freshness, rate versus total units, degree days, and SQL over staged tables. Use before solar sizing, wind screening, HVAC design conditions, site comparison, regional, or agroclimate work with these tools.
license: Apache-2.0
metadata:
  author: cyanheads
  version: "1.3.0"
---

## Scope

NASA POWER serves historical gridded estimates (reanalysis and satellite products), keyless. It does not serve forecasts or station measurements, and its newest days are not available yet (see the freshness gate below). The data tools take latitude and longitude only, so geocode a place name before calling.

Values describe grid cells, not the exact point:

| Family | Cell size |
|:--|:--|
| Meteorology (temperature, humidity, wind, precipitation, degree days) | 0.5° latitude × 0.625° longitude |
| Solar irradiance | 1° × 1° |

Sites that fall in the same cell return identical values. The `returnedCoordinates` in metadata echo the request; they are not the cell center.

## Identifiers

- **Parameter codes** come from `nasa_power_search_parameters` for one community and temporalResolution pair. A code valid at daily can be missing at hourly: degree days, `T2M_MAX` and `T2M_MIN` have no hourly form. Filter with plain words, for example `degree days` or `wind 50`; common everyday terms (`rain`, `rainfall`, `snowfall`, `dewpoint`, `cloud cover`, `DHI`, `solar radiation`, `insolation`) also resolve to their NASA codes with a notice (`PRECTOTCORR` measures total precipitation and can include snow when searching `rain`/`rainfall`).
- **Preset names and the `SI_EF_TILTED_SURFACE` alias** (climatology only) come from `nasa_power_list_reference` topic `presets`.
- **`canvas_id` and table names** come from the handles on a producing response: `dataset` for observations, `summaryDataset` for point and regional summaries, `summaryDatasets.buckets` and `summaryDatasets.locations` for comparison summaries. A summary handle appears only when the response is too large to carry even a one-row preview of its rows; `summaries` then holds one entry, `summaryCount` gives the total, and the table restores the array in `summaryIndex` order.
- **`locationId`, `label` and `cellId`** are row columns. `locationId` follows input position (`location_1` …), and `cellId` numbers the cells in a regional result.

## Gates

1. **Overlapping data calls are admitted or wait briefly.** `nasa_power_get_timeseries`, `nasa_power_get_climatology`, `nasa_power_get_region` and `nasa_power_compare_locations` share a limited budget, and a small call runs alongside others. A call that doesn't fit waits for a running one to finish, within its own deadline. If it is still refused with `producer_capacity_exhausted`, other data calls are holding the capacity: retry after one returns. A `canvas_busy` refusal means a query or operation on that canvas is still running, or the server's query pool is full: retry when it returns. Neither refusal is about canvases to reuse. For several sites, one `nasa_power_compare_locations` call beats parallel point calls: it compares up to 10 sites, and with 11 to 20 it compares the first 10 (9 when 11 arrive) and returns the rest in `deferredLocations`. Send those as `locations` in the next call with every other argument unchanged and the returned `canvas_id`, after the first call returns. That call numbers its sites from `location_1`, so match sites across calls by `label`.
2. **Check freshness and source start years before you conclude.** The latest days of a window come back as nulls until NASA releases them, and solar can lag meteorology. Read `summaries[].lastValidDate` for each parameter, from the `summaryDataset` table (`summaryDatasets.locations` for a comparison) when the response staged its summaries. Never report trailing nulls as zero, as calm, or as "no sun". Recent months can also come from interim sources in `metadata.sources`: `GEOSIT` (near-real-time meteorology, overwritten when MERRA-2 arrives) and `FLASHFLUX` (interim solar, not climate quality, replaced when CERES SYN1deg arrives). The response adds a notice when either appears; treat those values as provisional rather than finalized climate records. On custom climatology windows starting before 1984 (core SRB solar), 1998 (IMERG), or 2001 (CERES SYN1deg-only solar, tilted/tracker groups, solar hour-of-day codes), returned values reflect shorter effective coverage than `metadata.range` and emit a partial-coverage `notice`.
3. **Same cell, not a tie.** `possibleSharedGridCell` groups sites whose returned series are identical for the listed `parameters`, nulls included, so they likely read one grid cell for those parameters. Solar and meteorology use different grids, and two sites can share one but not the other. Report them as indistinguishable on those parameters, not as equal results. Groups cover only the sites in one response, and a parameter with fewer than two distinct valid values in the window is not checked.
4. **Rate, total or extreme.** Check what a value measures before summing or comparing:
   - `PRECTOTCORR` is mm/day at every resolution. Monthly values, `YYYY13` and climatology months and `ANN` are mean daily rates, so multiply by the number of days for a total.
   - Solar units follow the community: `RE` returns kW-hr/m^2/day and `AG` returns MJ/m^2/day for the same code.
   - Degree-day codes (`GDD*`, `HDD*`, `CDD*`) are totals for their period: per day, and for `HDD*` and `CDD*` also per month and per year for `ANN` and `YYYY13`.
   - Plain temperature, humidity and wind codes (such as `T2M`, `RH2M`, `WS10M`) are means in monthly, `YYYY13` and climatology rows.
   - Monthly and climatology whole-day extreme and range codes carry `parameters[].statistic`: `*_MAX` / `*_MIN` are single-day period extremes (highest or lowest daily value in that month, `YYYY13` year, or entire climatology period); `*_MAX_AVG` / `*_MIN_AVG` are the mean of daily extremes in monthly rows, the day-weighted mean of that year's monthly extremes in `YYYY13`, and the mean across years of that month's or year's extreme in climatology; `*_RANGE` is the mean daily range. For a typical daily high or low, average monthly `T2M_MAX_AVG` / `T2M_MIN_AVG` across years (no climatology code returns it).
5. **Degree days come from NASA.** Growing degree days are source codes `GDD4_4`, `GDD7_2`, `GDD10`, `GDD13_3` and `GDD15_6` (base °C), alongside `HDD*` and `CDD*`. Request them; don't rebuild them from `T2M`. `GDD*` is served only at daily: NASA's dictionary lists it at monthly and climatology, but it has no data there, so those calls fail with `unsupported_parameter` before any data request and `nasa_power_search_parameters` doesn't offer it there. Request `GDD*` at daily over the dates you need and sum the days. For a climatological value, request daily across the climatology's start and end years, sum each year's days for the month, season or year, and average those sums across years.
6. **Design conditions come from NASA too.** For heating and cooling design values (99.6% and 99% heating dry-bulb, 0.4%, 1% and 2% cooling dry-bulb with coincident wet-bulb, dehumidification dew point, enthalpy, n-year extremes), call `nasa_power_get_design_conditions`; don't rebuild design percentiles from hourly `T2M` in SQL. Its monthly `CD_T2M_AVG` is the mean of daily (max+min)/2, so it is not the `T2M` climatology. Its values are metric only.
7. **Annual rows sit inside monthly data.** Monthly results add one annual record per year (`periodKind` `annual`, `month` null, key `YYYY13`), and climatology adds `ANN`. Exclude these rows before averaging or ranking months.
8. **Regional boxes and upstream request-size limits.** A regional box spans 2° to 10° on each axis and returns one parameter per call; use a point call for a smaller area, and make one call per parameter when you need several. NASA POWER also caps single upstream calls (`nasa_power_list_reference` topic `coverage` covers `imerg`, `tempo`, `grid_cells`, and `request_size`): daily regional calls cover at most 366 days per call, and hourly point JSON calls cover roughly 300,000 values (`parameters × hours`, approximate and not guaranteed to fit).
9. **Summaries are coarse.** `summaries` aggregate each period kind over the whole window. Comparison buckets are calendar-season means (DJF, MAM, JJA, SON, annual): they don't accumulate and don't follow a growing season. For any other grouping or any sum, compute it from the inline rows or with SQL.
10. **UTC-only codes and coverage floors.** IMERG (`1998-01-01` onward, daily/monthly/climatology) and TEMPO (`2023-08-02` onward, hourly, North America during daylight hours) parameters are served only in UTC. Under the default `LST` time standard they return all nulls with a notice; retry with `timeStandard: "UTC"`. When an IMERG or TEMPO code is still all-null under `UTC`, the response `notice` states that coverage floor.
11. **Precomputed-only climatology codes and `PRECTOT`.** Climate-zone codes (`T_ZONES`, `TM_ZONES`, `H_ZONES`) and return-period extremes (`CD_*_EXTREME_*`) require the default climatology period — omit `startYear` and `endYear`, or call `nasa_power_get_design_conditions` for custom-year return periods. At hourly and daily resolutions, `PRECTOT` is rewritten to `PRECTOTCORR` with a notice (`IMERG_PRECTOT` is distinct).

## Workflows

### Picking the call

| Question | Call |
|:--|:--|
| Typical month or year: PV sizing, the calmest month, annual heating load | `nasa_power_get_climatology`. The default period is stated in `metadata.range`. Pass `startYear` with `endYear` for a custom multi-year window spanning at least two calendar years, which returns `JAN`…`DEC` plus `ANN` in one small response (windows starting before 1984/1998/2001 carry a partial-coverage `notice` for affected codes). |
| Heating, cooling and extreme design conditions for HVAC sizing | `nasa_power_get_design_conditions`. Omit the years for the full configured coverage, or pass both. |
| Specific dates, day-level distributions, seasonal accumulations | `nasa_power_get_timeseries` at daily (or hourly from 2001) |
| The same question at 2–20 sites | `nasa_power_compare_locations` |
| A spatial pattern | `nasa_power_get_region` |

**PV sizing:** call climatology with community `RE` and `SI_EF_TILTED_SURFACE` (add `ALLSKY_SFC_SW_DWN` for the horizontal baseline). Irradiance arrives in kW-hr/m^2/day, which equals peak sun hours, for horizontal, latitude, latitude ±15°, vertical and optimal tilts. `SI_TILTED_AVG_OPTIMAL_ANG` is the optimal tilt in degrees, and `SI_TILTED_AVG_OPTIMAL_ANG_ORT` is facing text such as `S`.

**Season totals at several farms** (growing degree days, rainfall): run `nasa_power_compare_locations` at daily for the season's dates, then `SUM` per `label` in SQL. Bucket means don't give totals. A daily `PRECTOTCORR` value is that day's total in mm, so the daily values add up directly.

### Staged tables and SQL

Omitting `canvas_id` stages automatically only when the complete response would not fit inline; smaller results return inline with `dataset: null` and you compute from those rows directly. Passing a live `canvas_id` under `duckdb` stages even inline-fitting results onto that canvas so you can join them in SQL, keeping all rows in the response when rows plus handle fit 40,000 characters (otherwise a 1–20 row preview). An unknown, wrong-tenant or expired `canvas_id` fails pre-fetch with `canvas_not_found`. If the canvas is busy, at table or memory capacity, the result has 0 rows, or 1 row plus handle exceeds 40,000 characters, an inline-fitting result returns complete inline with `dataset: null` and a notice.

Where staging isn't available (`canvas_required`), or when the process or tenant canvas-count limit is exhausted (`canvas_capacity_exhausted`), an oversized refusal returns `rowCount`, `inlineRows`, and inline-sized `calls` (date or year windows, parameter groups, smaller regions, site groups, or comparison parameter/site×parameter groups keeping `sort.parameter` pinned and expansion aliases indivisible) when the request can be split. Pass `compactSplit: true` on any producing tool to receive a factored `splitPlan` (`callCount`, `groups`, `windows`, optional `skip`) instead of full `calls`; reconstruct each call by applying `groups[g]` over the original input, then `windows[w]`, replacing arrays whole and skipping any `[g, w]` in `skip` (retains `calls: []` when no split fits). `canvas_capacity_exhausted` has three causes: canvas-count exhaustion (send the listed split, reuse a live `canvas_id`, or wait for expiry), per-canvas table cap (omit `canvas_id`, use another live `canvas_id`, drop unneeded tables when enabled, or wait), and retained-byte exhaustion (narrow the request, drop unneeded tables when enabled, or wait — expiry may not free enough space).

Results too large to return inline are staged as a DataCanvas table, and the response carries a `canvas_id`. Call `nasa_power_dataframe_describe` with it and the handle's `table` for column names and provenance before writing SQL (a whole-canvas describe without `table` returns up to eight tables, and passing `compactProvenance: true` emits full `provenance` once per producing call on its canonical table and `{ sourceTool, createdAt, sameAs }` on sibling summary tables), then `nasa_power_dataframe_query` with a read-only query. Pass the same `canvas_id` back to stage further results beside the first; each table expires at the `expiresAt` on its handle.

- **Dialect.** DuckDB. Reference tables by the exact `power_…` name from the handle.
- **Observation columns.** `periodKey`, `periodKind`, `date`, `year`, `month`, `hour`, `latitude`, `longitude`, `elevation`, then one column per returned parameter code. Comparison tables add `locationId` and `label`; regional tables add `cellId`.
- **Dates.** `date` is VARCHAR (`YYYY-MM-DD` on daily and monthly rows, null on annual and climatology rows), so use `CAST(date AS DATE)` before date functions.
- **Nulls.** Missing values are NULL, and `AVG` and `SUM` skip them. Compare `count(column)` with the number of days you expected before trusting a total.
- **Integer results.** Integer-typed results such as `COUNT` come back as strings. Wrap them in `CAST(… AS INTEGER)` when you need a number; aggregates over measured parameters are numeric.
- **Shared canvas.** Reuse one `canvas_id` across the data calls in a task. The tables then share a canvas and can be joined in one SELECT, and you don't spend the limited canvas capacity on a fresh canvas per call.
- **Expiry.** Tables expire. After `canvas_not_found` or `missing_table`, rerun the producing call without the old `canvas_id` (a stale token fails again) to stage the data in a fresh canvas.
- **Row limit and continuation.** `rowLimit` defaults to 100 rows (at most 1,000, with a cap notice if exceeded) and is the only bound on a page, so a `SELECT *` over many columns returns every column of every row. Aggregate in SQL or project the columns you need rather than paging raw rows. When a query is truncated, the response `notice` gives continuation guidance: add a deterministic `ORDER BY`, omit any trailing semicolon or `--` comment, append bare `OFFSET` (keeping `rowLimit` as the page cap so `truncated` stays accurate, or adjust existing outer `LIMIT`/`OFFSET` in place), and run `SELECT COUNT(*) FROM (unpaged_query)` to size the full result.
