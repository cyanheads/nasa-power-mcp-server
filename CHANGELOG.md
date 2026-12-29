# Changelog

All notable changes to this project. Each entry links to its full per-version file in [changelog/](changelog/).

## [0.8.0](changelog/0.8.x/0.8.0.md) — 2026-12-29

Station comparisons against ground observations, climate zones, custom-year thermal zones, more parameter search help, and fixes to comparison sorting, deadlines and data notices.

## [0.7.0](changelog/0.7.x/0.7.0.md) — 2026-12-27 · ⚠️ Breaking

Opt-in compact split plans and provenance, everyday search aliases, coverage and SQL paging notices, and stricter SQL checks.

## [0.6.0](changelog/0.6.x/0.6.0.md) — 2026-12-25 · ⚠️ Breaking

Stage inline-fitting results on a live canvas_id (breaking for invalid tokens under DuckDB), list split calls on canvas-count refusals, add data-driven notices and period statistics, and fix regional orientation, PRECTOT/custom-year guards, search normalization, and blank inputs.

## [0.5.1](changelog/0.5.x/0.5.1.md) — 2026-12-23

Fix empty-string design-condition indicators, accept YYYY-M-D and YYYYMMDD dates, document HY community omission, and adopt mcp-ts-core 0.13.27 with opt-in usage reports.

## [0.5.0](changelog/0.5.x/0.5.0.md) — 2026-11-23 · ⚠️ Breaking

Adds nasa_power_get_design_conditions, and nasa_power_compare_locations accepts 20 locations, comparing 10 per call and returning the rest as deferredLocations. Breaking: possibleSharedGridCell is now grouped per parameter, and aliases or CTEs named like DuckDB metadata views are refused.

## [0.4.2](changelog/0.4.x/0.4.2.md) — 2026-10-29

Wide point selections that overflow the response budget even without their observations are now served under DuckDB, or refused with canvas_required and re-sendable parameter-group calls without it, and region splits now work on coarse-grid parameters.

## [0.4.1](changelog/0.4.x/0.4.1.md) — 2026-10-28

Overlapping data calls are admitted or wait briefly instead of failing at once, canvas_required refusals size their re-sendable split, and GDD* and monthly hour-extreme codes POWER cannot serve are rejected before any request.

## [0.4.0](changelog/0.4.x/0.4.0.md) — 2026-10-28

Publishes the nasa-power-guide agent skill, served over MCP as skill://nasa-power-guide/SKILL.md, and moves to mcp-ts-core 0.13.18, which stops HTTP memory growth under Bun and keeps the framework build-only files out of the .mcpb bundle.

## [0.3.0](changelog/0.3.x/0.3.0.md) — 2026-10-24 · ⚠️ Breaking

Complete regional analysis and configurable canvases

## [0.2.0](changelog/0.2.x/0.2.0.md) — 2026-10-20 · ⚠️ Breaking

Complete NASA POWER comparisons with bounded analytical outputs.

## [0.1.1](changelog/0.1.x/0.1.1.md) — 2026-10-19

NASA POWER observations and analytical datasets.
