<div align="center">
  <h1>@cyanheads/nasa-power-mcp-server</h1>
  <p><b>Query NASA POWER solar, wind, building, and agroclimatology data via MCP. STDIO or Streamable HTTP.</b>
  <div>11 Tools</div>
  </p>
</div>

<div align="center">

[![Version](https://img.shields.io/badge/Version-0.8.0-blue.svg?style=flat-square)](./CHANGELOG.md) [![License](https://img.shields.io/badge/License-Apache%202.0-orange.svg?style=flat-square)](./LICENSE) [![Docker](https://img.shields.io/badge/Docker-ghcr.io-2496ED?style=flat-square&logo=docker&logoColor=white)](https://github.com/users/cyanheads/packages/container/package/nasa-power-mcp-server) [![MCP SDK](https://img.shields.io/badge/MCP%20SDK-^2.6.0-green.svg?style=flat-square)](https://modelcontextprotocol.io/) [![npm](https://img.shields.io/npm/v/@cyanheads/nasa-power-mcp-server?style=flat-square&logo=npm&logoColor=white)](https://www.npmjs.com/package/@cyanheads/nasa-power-mcp-server) [![TypeScript](https://img.shields.io/badge/TypeScript-^7.1.2-3178C6.svg?style=flat-square)](https://www.typescriptlang.org/) [![Bun](https://img.shields.io/badge/Bun-v1.5.0-blueviolet.svg?style=flat-square)](https://bun.sh/)

</div>

<div align="center">

[![Install in Claude Desktop](https://img.shields.io/badge/Install_in-Claude_Desktop-D97757?style=for-the-badge&logo=anthropic&logoColor=white)](https://github.com/cyanheads/nasa-power-mcp-server/releases/latest/download/nasa-power-mcp-server.mcpb) [![Install in Codex](https://img.shields.io/badge/Install_in-Codex-000000?style=for-the-badge&logo=data%3Aimage%2Fsvg%2Bxml%3Bbase64%2CPHN2ZyByb2xlPSJpbWciIHZpZXdCb3g9IjAgMCAyNCAyNCIgeG1sbnM9Imh0dHA6Ly93d3cudzMub3JnLzIwMDAvc3ZnIj48dGl0bGU%2BT3BlbkFJPC90aXRsZT48cGF0aCBmaWxsPSJ3aGl0ZSIgZD0iTTIyLjI4MTkgOS44MjExYTUuOTg0NyA1Ljk4NDcgMCAwIDAtLjUxNTctNC45MTA4IDYuMDQ2MiA2LjA0NjIgMCAwIDAtNi41MDk4LTIuOUE2LjA2NTEgNi4wNjUxIDAgMCAwIDQuOTgwNyA0LjE4MThhNS45ODQ3IDUuOTg0NyAwIDAgMC0zLjk5NzcgMi45IDYuMDQ2MiA2LjA0NjIgMCAwIDAgLjc0MjcgNy4wOTY2IDUuOTggNS45OCAwIDAgMCAuNTExIDQuOTEwNyA2LjA1MSA2LjA1MSAwIDAgMCA2LjUxNDYgMi45MDAxQTUuOTg0NyA1Ljk4NDcgMCAwIDAgMTMuMjU5OSAyNGE2LjA1NTcgNi4wNTU3IDAgMCAwIDUuNzcxOC00LjIwNTggNS45ODk0IDUuOTg5NCAwIDAgMCAzLjk5NzctMi45MDAxIDYuMDU1NyA2LjA1NTcgMCAwIDAtLjc0NzUtNy4wNzI5em0tOS4wMjIgMTIuNjA4MWE0LjQ3NTUgNC40NzU1IDAgMCAxLTIuODc2NC0xLjA0MDhsLjE0MTktLjA4MDQgNC43NzgzLTIuNzU4MmEuNzk0OC43OTQ4IDAgMCAwIC4zOTI3LS42ODEzdi02LjczNjlsMi4wMiAxLjE2ODZhLjA3MS4wNzEgMCAwIDEgLjAzOC4wNTJ2NS41ODI2YTQuNTA0IDQuNTA0IDAgMCAxLTQuNDk0NSA0LjQ5NDR6bS05LjY2MDctNC4xMjU0YTQuNDcwOCA0LjQ3MDggMCAwIDEtLjUzNDYtMy4wMTM3bC4xNDIuMDg1MiA0Ljc4MyAyLjc1ODJhLjc3MTIuNzcxMiAwIDAgMCAuNzgwNiAwbDUuODQyOC0zLjM2ODV2Mi4zMzI0YS4wODA0LjA4MDQgMCAwIDEtLjAzMzIuMDYxNUw5Ljc0IDE5Ljk1MDJhNC40OTkyIDQuNDk5MiAwIDAgMS02LjE0MDgtMS42NDY0ek0yLjM0MDggNy44OTU2YTQuNDg1IDQuNDg1IDAgMCAxIDIuMzY1NS0xLjk3MjhWMTEuNmEuNzY2NC43NjY0IDAgMCAwIC4zODc5LjY3NjVsNS44MTQ0IDMuMzU0My0yLjAyMDEgMS4xNjg1YS4wNzU3LjA3NTcgMCAwIDEtLjA3MSAwbC00LjgzMDMtMi43ODY1QTQuNTA0IDQuNTA0IDAgMCAxIDIuMzQwOCA3Ljg3MnptMTYuNTk2MyAzLjg1NThMMTMuMTAzOCA4LjM2NCAxNS4xMTkyIDcuMmEuMDc1Ny4wNzU3IDAgMCAxIC4wNzEgMGw0LjgzMDMgMi43OTEzYTQuNDk0NCA0LjQ5NDQgMCAwIDEtLjY3NjUgOC4xMDQydi01LjY3NzJhLjc5Ljc5IDAgMCAwLS40MDctLjY2N3ptMi4wMTA3LTMuMDIzMWwtLjE0Mi0uMDg1Mi00Ljc3MzUtMi43ODE4YS43NzU5Ljc3NTkgMCAwIDAtLjc4NTQgMEw5LjQwOSA5LjIyOTdWNi44OTc0YS4wNjYyLjA2NjIgMCAwIDEgLjAyODQtLjA2MTVsNC44MzAzLTIuNzg2NmE0LjQ5OTIgNC40OTkyIDAgMCAxIDYuNjgwMiA0LjY2ek04LjMwNjUgMTIuODYzbC0yLjAyLTEuMTYzOGEuMDgwNC4wODA0IDAgMCAxLS4wMzgtLjA1NjdWNi4wNzQyYTQuNDk5MiA0LjQ5OTIgMCAwIDEgNy4zNzU3LTMuNDUzN2wtLjE0Mi4wODA1TDguNzA0IDUuNDU5YS43OTQ4Ljc5NDggMCAwIDAtLjM5MjcuNjgxM3ptMS4wOTc2LTIuMzY1NGwyLjYwMi0xLjQ5OTggMi42MDY5IDEuNDk5OHYyLjk5OTRsLTIuNTk3NCAxLjQ5OTctMi42MDY3LTEuNDk5N1oiLz48L3N2Zz4%3D)](https://developers.openai.com/codex/mcp) [![Install in GitHub Copilot](https://img.shields.io/badge/Install_in-GitHub_Copilot-000000?style=for-the-badge&logo=githubcopilot&logoColor=white)](https://vscode.dev/redirect?url=vscode:mcp/install?%7B%22name%22%3A%22nasa-power-mcp-server%22%2C%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22%40cyanheads%2Fnasa-power-mcp-server%22%5D%7D)

[![Framework](https://img.shields.io/badge/Built%20on-@cyanheads/mcp--ts--core-67E8F9?style=flat-square)](https://www.npmjs.com/package/@cyanheads/mcp-ts-core)

</div>

<div align="center">

**Public Hosted Server:** [https://nasa-power.caseyjhand.com/mcp](https://nasa-power.caseyjhand.com/mcp)

</div>

---

## Overview

[NASA POWER](https://power.larc.nasa.gov/) historical solar and meteorological observations for renewable energy, sustainable buildings and agroclimatology. Retrieve point time series, climatology and design conditions, compare POWER estimates with ground stations, inspect native-grid regions, and compare labeled locations with source units and provenance. No NASA account or API key is required.

### Tools

| Tool | Description |
|:---|:---|
| `nasa_power_get_timeseries` | Hourly, daily or monthly observations at one point |
| `nasa_power_get_climatology` | Monthly and annual point climatology, including tilted solar profiles |
| `nasa_power_get_design_conditions` | ASHRAE-style heating, cooling and extreme design conditions and climate zone at one point |
| `nasa_power_get_station_validation` | Daily agreement between POWER and a ground station selected by NASA |
| `nasa_power_get_region` | One parameter across a bounded native-grid region |
| `nasa_power_compare_locations` | Shared observations and seasonal summaries for 2–20 labeled points |
| `nasa_power_search_parameters` | Search the complete community/resolution parameter dictionary |
| `nasa_power_list_reference` | Presets, communities, coverage, missing values, wind surfaces and dataframe guidance |
| `nasa_power_dataframe_describe` | Inspect staged schemas, units, expiry and provenance |
| `nasa_power_dataframe_query` | Run bounded read-only SQL against an explicit canvas token |
| `nasa_power_dataframe_drop` | Opt-in removal of one named staged table |

Ten tools are enabled by default. `NASA_POWER_DATAFRAME_DROP_ENABLED=true` enables the eleventh.

### Skills

| Skill | Description |
|:---|:---|
| `nasa-power-guide` | Which tool answers a typical-month, dated or design-condition question, grid-cell size, data freshness, rate versus total units, degree days, overlapping data calls, and SQL over staged tables |

The skill ships in `skills/nasa-power-guide/SKILL.md`. Plugin hosts load it from the package, and MCP clients that support the Skills extension read it from the server as `skill://nasa-power-guide/SKILL.md`.

## Capability reference

### `nasa_power_get_timeseries` <sub>tool</sub>

- `latitude` / `longitude` and `temporalResolution`: `hourly` and `daily` take an inclusive `startDate` / `endDate` (`YYYY-MM-DD`, `YYYY-M-D` or `YYYYMMDD`, normalized to `YYYY-MM-DD` in `request`), `monthly` takes `startYear` / `endYear`. `selection` is a named `preset` (default `solar_pv`) or explicit `parameters`, at most 15 effective codes hourly and 20 otherwise, corrections included.
- `community` (`RE`, `SB`, `AG`; default `RE`), `units` (`metric`, `imperial`) and `timeStandard` (`LST`, `UTC`). Optional `siteElevation` adds `PSC`; paired `windElevation` (10–300 meters) and `windSurface` add `WSC`. Use `nasa_power_list_reference` topic `wind_surfaces` for all 17 canonical NASA aliases, including `airportgrass`, `airportice` and `vegtype_1`; vegetation underscores are retained.
- Returns `metadata`, `parameters` (with `statistic` on monthly whole-day extreme/range codes), `expansions`, `omittedParameters`, `summaries`, `rows`, an exact `rowCount` and `dataset` (null unless staged). Passing a live `canvas_id` under DuckDB stages even inline-fitting results onto that canvas for SQL joins (keeping all rows when rows plus handle fit 40,000 characters, or falling back inline with a notice if busy, full or empty); an unknown, wrong-tenant or expired `canvas_id` fails pre-fetch with `canvas_not_found`.
- When the observations fit neither inline nor as a one-row preview beside the rest of the response (wide selections with hour-of-day groups), the summaries stage beside the observations as `summaryDataset`; `summaries` keeps one entry and `summaryCount` gives the exact total. Query the table in `summaryIndex` order; SQL `units: null` restores an omitted source unit.
- Codes NASA lists but does not serve at the requested resolution (`GDD*` at monthly and climatology, `*_HR_MAX` and `*_HR_MIN` at monthly) fail with `unsupported_parameter` before any data request, naming the codes and the resolution that serves them. At hourly and daily resolutions, `PRECTOT` is rewritten to `PRECTOTCORR` with a notice (`IMERG_PRECTOT` is untouched). This holds for every data tool.
- A window that is reversed or outside the product's coverage fails with `invalid_window` before any data request, and the message states the range in force. This holds for every data tool. Monthly and climatology years before 1981 are rejected earlier, by the input schema's minimum.

---

### `nasa_power_get_climatology` <sub>tool</sub>

- Point coordinates with the same selection and corrections. Supply `startYear` and `endYear` together for at least two calendar years, or omit both for the precomputed period. No `temporalResolution` input.
- Custom `T_ZONES` and `TM_ZONES` come from the [Zones API](https://power.larc.nasa.gov/docs/services/api/application/zones/) as `ANN` values with null months. Check `metadata.zonesEndpointUrl` before comparing years. The precomputed climatology can classify a site differently, even over the same period. This also applies to `nasa_power_compare_locations`.
- `H_ZONES` and return-period extremes (`CD_{DB,WB}_EXTREME_{MAX,MIN}_{05,10,20,50}`) require the default period. For custom years, use `T2M_MIN_AVG` annual extreme minima for hardiness context or `nasa_power_get_design_conditions` for return periods.
- Small profiles remain inline unless a live `canvas_id` is supplied under DuckDB, in which case they stage onto that canvas too (a stale or unknown token fails pre-fetch with `canvas_not_found`); larger profiles return a bounded preview and complete `dataset` handle, and oversized summaries stage as `summaryDataset` with an exact `summaryCount`, as in `nasa_power_get_timeseries`. Without DuckDB (`canvas_required`), or when canvas-count capacity is exhausted (`canvas_capacity_exhausted`), an oversized refusal returns `rowCount`, `inlineRows` and inline-sized `calls` (parameter groups for a wide selection), or a factored `splitPlan` (`callCount`, `groups`, `windows`, optional `skip`) when `compactSplit: true` is passed on any producing tool.
- Group codes list only their actually returned members in `expansions`, on every data tool: `SI_EF_TILTED_SURFACE` and the distinct `SI_TILTED_AVG`, `SI_TILTED_MIN`, `SI_TILTED_MAX` groups (numeric angles and N/S orientation text included), the `SI_TRACKER_AVG`, `SI_TRACKER_MIN`, `SI_TRACKER_MAX` groups, hour-of-day `*_HR` groups (members `*_00` … `*_23`, monthly and climatology) and `*_HR_MAX` / `*_HR_MIN` groups (members `*_00_MAX` … `*_23_MAX`, climatology). A group is omitted only when none of its members return.

---

### `nasa_power_get_design_conditions` <sub>tool</sub>

- `latitude` / `longitude`; optional `startYear` and `endYear` together, or omit both for POWER's full configured coverage (2001 onward). Years must fall within the Climate Indicators configuration and span at least its minimum period, or the call fails with `invalid_window` stating the range in force, without a data request. There is no `units` input: values are metric.
- Returns `request` (the years sent), `metadata` (endpoint, access time, `api`, `sources`, the period NASA computed, returned coordinates and elevation, timezone offset, standard pressure and reported units), `indicators` (scalar values) and `monthly` (twelve values, January first). Each entry carries its POWER `code`, report `section`, `label` and `units`; keys the server does not catalogue come last with those fields null. Fill values, empty-string indicators and absent months are null.
- `CD_T2M_AVG` is the monthly mean of daily (max + min) / 2, so it is not interchangeable with the `T2M` climatology. `CD_RADIATION_AVG` and `CD_RADIATION_STD` are in kW-hr/m^2/day although POWER labels them W m-2.
- `climateZone` gives the ASHRAE label, thermal zone, moisture subtype and raw code for the same years. If the separate Zones lookup fails or takes too long, the design values remain available with a null zone and an explanatory notice.
- No `canvas_id`: the result is small enough to return inline.

---

### `nasa_power_get_station_validation` <sub>tool</sub>

- Send `latitude`, `longitude`, one daily `parameter`, `startDate` and `endDate`. [NASA PRUVE](https://power.larc.nasa.gov/api/pages/?urls.primaryName=PRUVE) compares a ground station with the POWER cell at that station. Check `distanceKm` before using the figures for your site. A Phoenix solar request can select Desert Rock, Nevada, over 500 km away.
- NOAA covers `T2M`, `T2MDEW` and `WS10M_MAX`. BSRN covers `ALLSKY_SFC_SW_DWN`, `ALLSKY_SFC_SW_DNI`, `ALLSKY_SFC_SW_DIFF` and `ALLSKY_SFC_LW_DWN`. AERONET covers `AOD_55`, `AOD_84` and `PW`. The usable window is the overlap of the POWER and station network records. `stationDataEnd` describes the network. An individual station may have gaps.
- Read `statisticalPairs` alongside the means, bias (POWER minus station), RMSE, `meanAbsoluteDeviation`, r² and Pearson correlation. `pairedDays` and `droppedDays` come from the separate quality report. Correlation can be null for short series.
- `powerCell.elevation` is the terrain height POWER uses there. PRUVE does not publish the station's own height, and in mountains a difference of several hundred meters can account for most of a temperature bias.

---

### `nasa_power_get_region` <sub>tool</sub>

- One `parameter` over ordered `latitudeMin` / `latitudeMax` and `longitudeMin` / `longitudeMax`, each axis spanning 2–10 degrees (`invalid_region` otherwise); split antimeridian regions into separate calls. `temporalResolution` is `daily`, `monthly` or `climatology`. `PSC` and `WSC` are point-only corrections: requesting either fails with `invalid_correction`, and the hint names the uncorrected parameter to request or the point tools that serve the corrected one.
- Daily regions require date bounds and monthly regions require year bounds. Regional climatology accepts no year fields and reports the source's precomputed period; use `nasa_power_get_climatology` for a custom point year window.
- Returns cell-tagged `rows`, `cellCount` and per-period `summaries` with equal-weight cell `min` / `mean` / `max`, not area-weighted. Optional `canvas_id` stages even inline-fitting results onto that live canvas under DuckDB (an unknown or expired token fails pre-fetch with `canvas_not_found`).
- Oversized summary envelopes return `summaryDataset` with all cross-cell summaries, exact `summaryCount` and a whole-record inline preview. Query the table in `summaryIndex` order; SQL `units: null` restores an omitted source unit. Observations and summaries register together and retain linked provenance.

---

### `nasa_power_compare_locations` <sub>tool</sub>

- 2–20 `locations`, each with coordinates and a `label` of 1–120 characters, sharing one selection, corrections and window. `temporalResolution` defaults to `climatology`; `hourly`, `daily` and `monthly` also work.
- One call compares the first 10 locations (the first 9 when 11 arrive) and returns the rest in `deferredLocations`, exactly as sent; the field appears only when locations were deferred. Send them as `locations` with every other argument unchanged, and the returned `canvas_id` to keep both calls' tables together. Sites renumber from `location_1` in each call, so match them across calls by `label`.
- Returns successful `locations` with per-site provenance, location-tagged `rows`, annual and calendar-season `summaries`, and `failed` entries with `partial: true` when some sites fail; all-site failure returns `all_locations_failed`. Sites the call deadline cuts off appear in `failed` with reason `call_deadline`. Repeat the same call within 10 minutes to fetch only those. `failed` and the `request` echo cover the compared sites only.
- `possibleSharedGridCell` is a list of `{ parameters, locations }` groups: sites whose series match exactly, nulls included, for every listed parameter, so they likely read one grid cell. Grouping is per parameter because solar and meteorology use different grids; a parameter with fewer than two distinct valid values is not checked. Groups cover one call's sites.
- Optional `sort` (`parameter`, `direction` `asc` / `desc`) orders by a selected numeric parameter with known identical units. For a group, name a numeric member such as `SI_TILTED_AVG_OPTIMAL` from `SI_EF_TILTED_SURFACE`. The first successful site determines eligible members. Optional `canvas_id` stages even inline-fitting comparisons onto that live canvas under DuckDB (an unknown or expired token fails pre-fetch with `canvas_not_found`). When an oversized comparison must split for inline execution (`canvas_required` or canvas-count `canvas_capacity_exhausted`), splits try window and site groups first and fall back to parameter groups (and combined site × parameter groups), keeping the sort code or its supplying group pinned and expansion aliases indivisible; pass `compactSplit: true` for a factored `splitPlan`.
- When summaries exceed the response budget, `summaryDatasets.buckets` and `summaryDatasets.locations` point to complete SQL tables; inline summaries become whole-record previews and each location includes `summaryCount`. Query in `summaryIndex` order; the location-summary table includes `locationId`. SQL `units: null` represents an omitted source unit, not a known unit.

---

### `nasa_power_search_parameters` <sub>tool</sub>

- `community` (default `RE`), `temporalResolution` (default `daily`), optional `filter` (up to 256 characters), `offset` and positive integer `limit` (default 20, effective cap 100 with a notice when capped).
- Every `filter` token must match a code, name or definition across the complete dictionary before sorted pagination, ignoring case, accents and punctuation (preserving underscores and decimal numbers); common everyday terms (`rain`, `rainfall`, `snowfall`, `dewpoint`, `cloud cover`, `DHI`, `solar radiation`, `insolation`, `soil moisture`, `high temperature`, `highest temperature`, `low temperature`, `lowest temperature`, `clouds`, `cloudiness`, `irradiation`, `sunlight`) also resolve to their NASA parameter codes when any remaining tokens match, with a `notice` (noting that `PRECTOTCORR` measures total precipitation and can include snow). A blank filter browses the dictionary; `entries`, `total`, `hasMore` and `truncated` describe the page.
- For `soil moisture`, `GWETTOP`, `GWETROOT` and `GWETPROF` measure wetness from 0 (dry) to 1 (saturated). Use depth qualifiers to choose a layer. When a search has no matches, the notice lists matching resolutions in the same community and their counts, or reports which dictionaries could be checked.
- Codes NASA lists but does not serve at the selected resolution, plus `PRECTOT` at hourly and daily (answered as `PRECTOTCORR`), are left out before counting and paging; a `notice` names any the filter matched, with the resolution or replacement code to request instead. Returned IMERG or TEMPO entries also carry a `notice` stating they require `timeStandard: "UTC"`.

---

### `nasa_power_list_reference` <sub>tool</sub>

- `topic`: `presets` (default), `communities`, `coverage`, `missing_data`, `wind_surfaces` or `dataframes`.
- Returns typed `entries`, `guidance`, `documentationUrls` and `verifiedOn`. Presets are `solar_pv`, `wind_turbine`, `building_hvac`, `agroclimatology` and `water_balance`; `building_hvac` is unavailable hourly. `agroclimatology` expands to 5 codes hourly, 7 daily and climatology (adding `T2M_MAX` and `T2M_MIN`), and 9 monthly (also adding `T2M_MAX_AVG` and `T2M_MIN_AVG`). At monthly and climatology, `T2M_MAX`/`T2M_MIN` are single-day period extremes; for typical daily highs and lows, average monthly `T2M_MAX_AVG`/`T2M_MIN_AVG` across years (no climatology code returns them). Growing degree days (`GDD*`) are served at daily resolution only.

---

### `nasa_power_dataframe_describe` <sub>tool</sub>

- Required `canvas_id` from a producing response; optional `table` limits inspection to one table, otherwise every active table on the canvas (at most eight) is returned. Optional `compactProvenance: true` (default `false`) on whole-canvas listings (`table` omitted) emits full `provenance` once per producing call on its canonical table and `{ sourceTool, createdAt, sameAs }` on sibling summary tables; explicit `table` lookups always return full provenance.
- Returns canvas and table expiry, SQL columns with source units, and original scientific `provenance`. Only tables in the supplied canvas are visible.

---

### `nasa_power_dataframe_query` <sub>tool</sub>

- Required `canvas_id` and one read-only SELECT in `sql` (up to 16,384 characters); positive integer `rowLimit` defaults to 100 and is capped at 1,000, with an effective-cap notice for larger requests. Files, writes and system catalogs are denied, and so is a column alias or CTE named like a DuckDB metadata view (`duckdb_tables`, `pg_class`).
- Returns `columns`, `rows`, `rowCount`, `shownCount`, `truncated` and `countSemantics` (`exact` or `materialized_prefix`). Truncated results emit a continuation `notice` guiding deterministic `ORDER BY`, bare `OFFSET` paging (keeping `rowLimit` as the page cap, or adjusting existing outer `LIMIT`/`OFFSET` in place, without a trailing semicolon or `--` comment), and `SELECT COUNT(*) FROM (unpaged_query)` sizing (composed with the 1,000-row cap notice when `rowLimit` exceeds 1,000). SQL has a 10-second deadline, and `rowLimit` is the only bound on the page: choose a narrower projection or a smaller limit when the output would be large.
- SQL mistakes retain bounded identifiers or conversion values with recovery guidance. Operational failures use generic messages; engine paths and native causes are excluded.

---

### `nasa_power_dataframe_drop` <sub>tool</sub>

- Required `canvas_id` and exact `table`; enabled only by `NASA_POWER_DATAFRAME_DROP_ENABLED=true`.
- Returns `dropped: false` for an absent table while other tables keep the canvas alive. Removing the final table also retires its canvas and frees its slot; subsequent describe, query or drop calls return `canvas_not_found`.

## Features

Built on [`@cyanheads/mcp-ts-core`](https://github.com/cyanheads/mcp-ts-core): stdio and Streamable HTTP transports, pluggable auth (`none` / `jwt` / `oauth`), swappable storage (`in-memory`, `filesystem`, `Supabase`, `Cloudflare KV/R2/D1`), structured logging with optional OpenTelemetry tracing.

POWER-specific:

- POWER supplies historical gridded estimates. Meteorological coverage starts in 1981, solar in 1984 and hourly in 2001. Publication latency varies. The station tool reports comparisons with ground observations.
- One active upstream request, starts at least two seconds apart, bounded retries and a 55-second overall call deadline. NASA publishes no numeric request allowance. References cache for 24 hours and observations for 10 minutes. The dashboard availability feed caches for one hour, and a failed lookup is retried after five minutes.
- Source fill values become `null`; zero remains a measurement. Monthly annual keys and climatology `ANN` remain distinct from monthly observations. LST labels have no UTC offset.
- A source notice can date provisional GEOSIT coverage for hourly and daily series and FLASHFLUX coverage for daily LST series. These dates describe source availability. Check each series for gaps. When recent daily UTC solar values end in nulls, retry the affected codes under LST separately from UTC-only parameters.
- `T_ZONES`, `TM_ZONES` and `H_ZONES` (and any parameter with `units: "zones"`) retain numeric climate-zone codes with `valueKind: categorical`, including in SQL column metadata. They have no arithmetic summaries or comparison sort metrics; explicit numeric sorting by any of them is rejected. Read `parameters[].encoding`, the search entry or `nasa_power_list_reference` topic `missing_data` to decode them. For example, `H_ZONES` 9 is USDA 5b and `TM_ZONES` 51 is ASHRAE 5A.

Agent-friendly output:

- Scientific provenance — source API version, dataset identifiers, endpoint and access time accompany results; preserve returned units and attribute NASA POWER.
- Explicit gaps — `omittedParameters` distinguishes an absent series from fill values; arithmetic observation means and calendar-season buckets are not climate normals, annual yields or water balances.
- Complete datasets — inline outputs each fit 40,000 characters. Larger datasets stage all rows with a preview of at most 20 rows and a `dataset` handle; under DuckDB, supplying a live `canvas_id` also stages inline-fitting results onto that canvas (preserving all rows when rows plus handle fit 40,000 characters, or falling back inline with a notice if busy, full or empty). Unsupported requests fail with narrowing guidance, and oversized ones without DuckDB (`canvas_required`) or when canvas-count capacity is exhausted (`canvas_capacity_exhausted`) return `rowCount`, `inlineRows` and inline-sized `calls` (or a factored `splitPlan` when `compactSplit: true`), instead of returning a capped source prefix.

Staging requires DuckDB and supports at most 250,000 rows, 64 parameter columns and 32 MiB of serialized rows per dataset. Canvases are process-local capabilities: pass the returned token explicitly and route later calls to the same process. Tables expire after 30 minutes with eight tables per canvas. Defaults are one idle hour and six absolute hours per canvas, four canvases per tenant, eight per process, and 256 MiB engine memory per canvas. Operators can size canvas capacity, memory and lifetime below; engine memory does not bound total RSS or temporary disk.

## Getting started

Connect to the hosted instance, no install:

```sh
claude mcp add --transport http nasa-power-mcp-server https://nasa-power.caseyjhand.com/mcp
```

Or run it locally:

```sh
claude mcp add nasa-power-mcp-server -- npx -y @cyanheads/nasa-power-mcp-server
```

For other clients, add this to the MCP config file:

```json
{
  "mcpServers": {
    "nasa-power-mcp-server": {
      "command": "npx",
      "args": ["-y", "@cyanheads/nasa-power-mcp-server"]
    }
  }
}
```

npm and Docker installs stage large results in DuckDB for SQL by default; set `CANVAS_PROVIDER_TYPE=none` to keep every result inline. The Claude Desktop bundle is inline-only: send the calls an oversized request's `canvas_required` refusal lists, or use npm or Docker for analytics. No NASA account or API key is required. For Docker or a source build, see [Running the server](#running-the-server).

## Configuration

| Variable | Description | Default |
|:---|:---|:---|
| `NASA_POWER_DATAFRAME_DROP_ENABLED` | Expose explicit staged-table removal. | `false` |
| `CANVAS_PROVIDER_TYPE` | `duckdb` stages large results for SQL on npm/Docker; `none` keeps results inline. MCPB fixes `none`. | `duckdb` |
| `CANVAS_DEFAULT_MEMORY_LIMIT_MB` | Per-canvas engine memory, integer ≥64 MiB; not total RSS or temporary disk. | `256` |
| `CANVAS_MAX_CANVASES_PER_TENANT` | Positive tenant canvas cap; auth-none callers share one tenant. | `4` |
| `NASA_POWER_MAX_CANVASES_PER_PROCESS` | Positive process canvas cap, including pending and failed cleanup reservations. | `8` |
| `CANVAS_TTL_MS` | Positive sliding canvas lifetime in milliseconds. | `3600000` |
| `CANVAS_ABSOLUTE_CAP_MS` | Absolute canvas lifetime in milliseconds, at least the sliding TTL. | `21600000` |
| `MCP_TRANSPORT_TYPE` | `stdio` or `http`. | `stdio` |
| `MCP_HTTP_HOST` / `MCP_HTTP_PORT` | HTTP bind address and port. | `127.0.0.1` / `3010` |
| `MCP_AUTH_MODE` | `none`, `jwt` or `oauth`. | `none` |
| `MCP_LOG_LEVEL` | Minimum log level. | `info` |
| `OTEL_ENABLED` | Enable [OpenTelemetry](https://github.com/cyanheads/mcp-ts-core/tree/main/docs/telemetry). | `false` |
| `MCP_USAGE_REPORTING` | **Off unless set to `true`.** Opt in to a daily summary of tool-call counts, failure types, and latency, sent to the server's author. Never includes argument values, results, or error messages. Respects `DO_NOT_TRACK`. See [Usage reports](#usage-reports). | unset (off) |

Unset, blank and whole-value placeholder settings retain these defaults. Invalid sizing fails startup. Byte budgets, table limits and producer concurrency remain fixed independently of operator canvas sizing. See [`.env.example`](./.env.example) for optional transport, authentication, storage, logging and telemetry settings.

### Usage reports

Usage reports (telemetry) are **off by default**. Nothing is sent unless you set `MCP_USAGE_REPORTING=true`, and `DO_NOT_TRACK` is respected: any value other than `0`, `false`, `no`, or `off` keeps reports off.

When on, the server sends a summary to `https://telemetry.cyanheads.com/v1/reports` once a day and at shutdown: tool-call counts, failure types, latency, the server and runtime versions, OS, and CPU architecture. It identifies the install only by a keyed hash of a random ID and never includes argument values, results, error messages, environment values, or hostnames. Set `MCP_USAGE_REPORTING_ENDPOINT` to use your own receiver. [Full report format](https://github.com/cyanheads/mcp-ts-core/blob/main/framework-skills/api-telemetry/SKILL.md#usage-reports).

## Running the server

### Local development

Requires [Bun v1.5.0](https://bun.sh/) or higher (or Node.js v24+).

- **Clone and install:**

  ```sh
  git clone https://github.com/cyanheads/nasa-power-mcp-server.git
  cd nasa-power-mcp-server && bun install
  cp .env.example .env   # optional: transport, logging or canvas settings
  ```

- **Build and run the production version**:

  ```sh
  # One-time build
  bun run rebuild

  # Run the built server
  bun run start:http
  # or
  bun run start:stdio
  ```

- **Run checks and tests**:
  ```sh
  bun run devcheck  # Lints, formats, type-checks, and more
  bun run test      # Runs the test suite
  ```

### Docker

```sh
docker run --rm -p 127.0.0.1:3010:3010 ghcr.io/cyanheads/nasa-power-mcp-server:latest
```

The image defaults to HTTP on port 3010 in stateless session mode and logs to `/var/log/nasa-power-mcp-server`. To run it over stdio from an MCP client, use `"command": "docker"` with `"args": ["run", "-i", "--rm", "-e", "MCP_TRANSPORT_TYPE=stdio", "ghcr.io/cyanheads/nasa-power-mcp-server:latest"]`. To build locally, `docker build -t nasa-power-mcp-server .`; OpenTelemetry peer dependencies are installed by default — build with `--build-arg OTEL_ENABLED=false` to omit them. For a client outside loopback, configure authentication and TLS at the deployment boundary.

## Project structure

| Path | Purpose |
|:---|:---|
| `src/index.ts` | Eleven tool registrations, the published skill tree, bounded canvas setup and service shutdown |
| `skills` | The `nasa-power-guide` agent skill, published to plugin hosts and served over MCP |
| `src/config` | Workload limits and server-specific environment parsing |
| `src/mcp-server/tools/definitions` | Tool contracts and comparison orchestration |
| `src/services/power` | Paced NASA client, normalization, presets, design conditions, climate zones, station comparisons and scientific summaries |
| `src/services/canvas` | Explicit-token staging, SQL, provenance and admission limits |
| `scripts` | Build, validation, packaging and release tooling |
| `tests` | Offline contracts and native integration tests |

## Development guide

See [`CLAUDE.md`](./CLAUDE.md) for development guidelines and architectural rules. The short version:

- Handlers throw, framework catches — no `try/catch` in tool logic
- Use `ctx.log` for logging and `ctx.signal` for cancellation
- Register new tools in the `createApp()` array in `src/index.ts`
- Wrap external API calls: validate raw → normalize to domain type → return output schema; never fabricate missing fields, and preserve source units and annual-period distinctions
- `content[]` and `structuredContent` carry the same complete data

## Contributing

Issues are welcome. Run checks and tests before submitting:

```sh
bun run devcheck
bun run test
```

## License

This project is licensed under the Apache 2.0 License. See the [LICENSE](./LICENSE) file for details.
