/** @fileoverview Inline-sized request splits for oversized results when no analytical workspace exists. @module services/canvas/inline-split */
import { setImmediate as waitImmediate } from 'node:timers/promises';
import { requestedParameters } from '../power/normalize.js';
import type { Preset } from '../power/presets.js';
import {
  normalizeDate,
  type ObservationRow,
  type PowerDataset,
  type Resolution,
} from '../power/types.js';

/**
 * Factored split plan separating group patches (tiles, site groups, parameter selections) from
 * ordered window patches. Applying each `groups[g]` patch over the original input, then each
 * `windows[w]` patch (replacing arrays whole) and skipping any `[g, w]` pair in `skip`, reproduces
 * the exact `calls` list in group-major order.
 */
export type SplitPlan = {
  callCount: number;
  groups: Record<string, unknown>[];
  windows: Record<string, unknown>[];
  skip?: [number, number][];
};

/**
 * Per-call request changes that each fit inline, the factored `splitPlan` when a split exists,
 * and the most rows one inline call of this shape carries. `calls` is empty when no split fits.
 */
export type InlineSplit = {
  inlineRows: number;
  calls: Record<string, unknown>[];
  splitPlan?: SplitPlan;
};

/** Plans a split under the inline fit rule the success path applies to a complete response. */
export type SplitPlanner = (
  fits: (output: object) => boolean,
  signal?: AbortSignal,
) => Promise<InlineSplit> | InlineSplit;

/** Async split planner produced by the built-in shape planners. */
export type AsyncSplitPlanner = (
  fits: (output: object) => boolean,
  signal?: AbortSignal,
) => Promise<InlineSplit>;

/** One re-sendable call: the request changes, its would-be inline output, and its row count. */
type Part = { patch: Record<string, unknown>; output: object; rows: number };
/**
 * Calls a request can split into: `groups` partitions sites, grid cells or parameters, and each
 * group's window splits into contiguous runs of `units` (days, years; one unit when the window
 * cannot split).
 */
type Layout = {
  groups: number;
  units: number;
  groupPatch(group: number): Record<string, unknown>;
  windowPatch(start: number, count: number, sliced: boolean): Record<string, unknown>;
  part(group: number, start: number, count: number, sliced: boolean): Part;
};

const DAY_MS = 86_400_000;
const YIELD_INTERVAL = 16;
const isCorrection = (code: string) => code === 'PSC' || code === 'WSC';

function isResolution(value: string): value is Resolution {
  return value === 'hourly' || value === 'daily' || value === 'monthly' || value === 'climatology';
}

/** Yields periodically so the event loop stays responsive and honors caller cancellation. */
function createCheckRunner(signal?: AbortSignal) {
  let checks = 0;
  return async (): Promise<void> => {
    signal?.throwIfAborted();
    if (++checks % YIELD_INTERVAL === 0) {
      await waitImmediate(undefined, signal ? { signal } : undefined);
      signal?.throwIfAborted();
    }
  };
}

/** Request window fields the split reads. */
type WindowRequest = {
  temporalResolution: string;
  startDate?: string | undefined;
  endDate?: string | undefined;
  startYear?: number | undefined;
  endYear?: number | undefined;
};
/** Regional fields the split reads; every other envelope field is carried as-is. */
export type RegionShape = {
  request: WindowRequest & {
    latitudeMin: number;
    latitudeMax: number;
    longitudeMin: number;
    longitudeMax: number;
  };
  summaries: { periodKey: string }[];
  rows: ObservationRow[];
};

/** Window units and each row's unit index, derived from the request window and period keys. */
function windowUnits(request: WindowRequest) {
  const resolution = request.temporalResolution;
  if (resolution === 'hourly' || resolution === 'daily') {
    const start = Date.parse(normalizeDate(request.startDate ?? '') ?? request.startDate ?? '');
    const end = Date.parse(normalizeDate(request.endDate ?? '') ?? request.endDate ?? '');
    const days = Array.from({ length: Math.floor((end - start) / DAY_MS) + 1 }, (_, index) =>
      new Date(start + index * DAY_MS).toISOString().slice(0, 10),
    );
    const index = new Map(days.map((day, position) => [day.replaceAll('-', ''), position]));
    const unitOf = (key: string) => {
      const day = key.slice(0, 8);
      return index.get(day) ?? (day < (days[0] ?? '').replaceAll('-', '') ? 0 : days.length - 1);
    };
    return {
      units: days.length,
      rowUnit: (row: ObservationRow) => unitOf(row.periodKey),
      keyUnit: unitOf,
      patch: (start: number, count: number): Record<string, unknown> => ({
        startDate: days[start],
        endDate: days[start + count - 1],
      }),
      years: (start: number, count: number) =>
        new Set(days.slice(start, start + count).map((day) => Number(day.slice(0, 4)))),
    };
  }
  if (resolution === 'monthly') {
    const first = request.startYear ?? 0;
    const units = Math.max(1, (request.endYear ?? first) - first + 1);
    const clamp = (year: number) => Math.min(units - 1, Math.max(0, year - first));
    return {
      units,
      rowUnit: (row: ObservationRow) => clamp(row.year ?? first),
      keyUnit: (key: string) => clamp(Number(key.slice(0, 4))),
      patch: (start: number, count: number): Record<string, unknown> => ({
        startYear: first + start,
        endYear: first + start + count - 1,
      }),
      years: (start: number, count: number) =>
        new Set(Array.from({ length: count }, (_, index) => first + start + index)),
    };
  }
  return {
    units: 1,
    rowUnit: () => 0,
    keyUnit: () => 0,
    patch: (): Record<string, unknown> => ({}),
    years: () => new Set<number>(),
  };
}

/** Rows bucketed by window unit, preserving order within each unit. */
function byUnit(rows: ObservationRow[], units: number, rowUnit: (row: ObservationRow) => number) {
  const buckets: ObservationRow[][] = Array.from({ length: units }, () => []);
  for (const row of rows) buckets[rowUnit(row)]?.push(row);
  return buckets;
}

/** Collect a contiguous slice of pre-bucketed items without copying single-unit slices. */
function sliceBuckets<T>(buckets: T[][], start: number, count: number): T[] {
  if (count === 1) return buckets[start] ?? [];
  const out: T[] = [];
  for (let i = start; i < start + count; i++) {
    const bucket = buckets[i];
    if (bucket) for (const item of bucket) out.push(item);
  }
  return out;
}

/** Contiguous, near-equal partition of `total` items into `parts` runs. */
function balanced(total: number, parts: number): { start: number; count: number }[] {
  return Array.from({ length: parts }, (_, index) => {
    const start = Math.floor((index * total) / parts);
    return { start, count: Math.floor(((index + 1) * total) / parts) - start };
  });
}

/** Largest count in 1..`limit` that fits, by doubling then bisecting; the caller has verified that 1 fits. */
async function largestFit(
  limit: number,
  fitsAt: (count: number) => Promise<boolean>,
): Promise<number> {
  let low = 1;
  let high = 2;
  while (high <= limit && (await fitsAt(high))) {
    low = high;
    high *= 2;
  }
  high = Math.min(high, limit + 1);
  while (high - low > 1) {
    const middle = Math.floor((low + high) / 2);
    if (await fitsAt(middle)) low = middle;
    else high = middle;
  }
  return low;
}

/** Largest row prefix that fits with the complete envelope; reported when no split fits. */
async function prefixRows<T extends { rows: ObservationRow[] }>(
  dataset: T,
  fits: (output: object) => boolean,
  signal?: AbortSignal,
): Promise<number> {
  const tick = createCheckRunner(signal);
  signal?.throwIfAborted();
  const fitsAt = async (count: number) => {
    await tick();
    return fits({ ...dataset, rows: dataset.rows.slice(0, count), rowCount: count, dataset: null });
  };
  if (!dataset.rows.length || !(await fitsAt(1))) return 0;
  return largestFit(dataset.rows.length, fitsAt);
}

/** Factor verified non-empty `(group, window)` cells into compact `groups`, `windows`, and optional `skip`. */
function buildSplitPlan(
  layout: Layout,
  slices: { start: number; count: number }[],
  nonEmpty: boolean[][],
  callCount: number,
): SplitPlan | undefined {
  if (callCount === 0) return undefined;
  const keptGroups: number[] = [];
  for (let group = 0; group < layout.groups; group++) {
    if (nonEmpty[group]?.some(Boolean)) keptGroups.push(group);
  }
  const keptWindows: number[] = [];
  for (let windowIndex = 0; windowIndex < slices.length; windowIndex++) {
    if (keptGroups.some((group) => nonEmpty[group]?.[windowIndex])) keptWindows.push(windowIndex);
  }
  const sliced = slices.length > 1;
  const groups = keptGroups.map((group) => layout.groupPatch(group));
  const windows = keptWindows.map((windowIndex) => {
    const slice = slices[windowIndex];
    return slice ? layout.windowPatch(slice.start, slice.count, sliced) : {};
  });
  const skip: [number, number][] = [];
  for (const [groupPos, group] of keptGroups.entries()) {
    for (const [windowPos, windowIndex] of keptWindows.entries()) {
      if (!nonEmpty[group]?.[windowIndex]) skip.push([groupPos, windowPos]);
    }
  }
  return {
    callCount,
    groups,
    windows,
    ...(skip.length ? { skip } : {}),
  };
}

/**
 * Search each layout for the most window units one call carries, then lazily verify every call of
 * the balanced split under the same fit rule, short-circuiting on the first failure. The first
 * layout whose split verifies wins.
 */
async function plan(
  layouts: Layout[],
  fits: (output: object) => boolean,
  signal?: AbortSignal,
): Promise<InlineSplit | undefined> {
  const tick = createCheckRunner(signal);
  signal?.throwIfAborted();
  for (const layout of layouts) {
    const firstFits = async (count: number) => {
      for (let group = 0; group < layout.groups; group++) {
        await tick();
        if (!fits(layout.part(group, 0, count, count < layout.units).output)) return false;
      }
      return true;
    };
    if (!(await firstFits(1))) continue;
    for (let perCall = await largestFit(layout.units, firstFits); perCall >= 1; ) {
      const slices = balanced(layout.units, Math.ceil(layout.units / perCall));
      if (layout.groups === 1 && slices.length === 1) break;
      const sliced = slices.length > 1;
      const calls: Record<string, unknown>[] = [];
      const nonEmpty: boolean[][] = Array.from({ length: layout.groups }, () =>
        Array.from({ length: slices.length }, () => false),
      );
      let allFit = true;
      outer: for (let group = 0; group < layout.groups; group++) {
        const groupFlags = nonEmpty[group];
        for (const [windowIndex, slice] of slices.entries()) {
          await tick();
          const built = layout.part(group, slice.start, slice.count, sliced);
          if (!fits(built.output)) {
            allFit = false;
            break outer;
          }
          if (built.rows > 0) {
            if (groupFlags) groupFlags[windowIndex] = true;
            calls.push(built.patch);
          }
        }
      }
      if (allFit) {
        let inlineRows = 0;
        for (let group = 0; group < layout.groups; group++) {
          const rows = layout.part(group, 0, perCall, true).rows;
          if (rows > inlineRows) inlineRows = rows;
        }
        const splitPlan = buildSplitPlan(layout, slices, nonEmpty, calls.length);
        return {
          inlineRows,
          calls,
          ...(splitPlan ? { splitPlan } : {}),
        };
      }
      perCall = Math.min(perCall - 1, Math.floor(perCall * 0.9));
    }
  }
  return undefined;
}

/** Without a shape-specific planner, report only the size and the inline prefix capacity. */
export function prefixSplit<T extends { rows: ObservationRow[] }>(dataset: T): AsyncSplitPlanner {
  return async (fits, signal) => ({
    inlineRows: await prefixRows(dataset, fits, signal),
    calls: [],
  });
}

/** Point time series split by date or year window; climatology (and anything a window cannot fit) by parameter groups. */
export function pointSplit(dataset: PowerDataset): AsyncSplitPlanner {
  return async (fits, signal) => {
    signal?.throwIfAborted();
    const { request } = dataset;
    const window = windowUnits(request);
    const buckets = byUnit(dataset.rows, window.units, window.rowUnit);
    const codes = new Set(dataset.parameters.map((parameter) => parameter.code));
    /** Corrections follow siteElevation and wind settings, so every group keeps them. */
    const corrections = requestedParameters(request).filter(isCorrection);
    const selected = requestedParameters(request).filter((code) => !isCorrection(code));
    const columnsOf = (group: string[]) =>
      new Set([...group, ...corrections].flatMap((code) => dataset.expansions[code] ?? [code]));
    const windowPatch = (start: number, count: number, sliced: boolean) =>
      sliced ? window.patch(start, count) : {};
    const part =
      (group: string[] | undefined) => (start: number, count: number, sliced: boolean) => {
        const columns = group ? columnsOf(group) : undefined;
        const retained = group ? new Set([...group, ...corrections]) : undefined;
        const slicedRows = sliceBuckets(buckets, start, count);
        const rows = columns
          ? (slicedRows.map((row) =>
              Object.fromEntries(
                Object.entries(row).filter(([key]) => !codes.has(key) || columns.has(key)),
              ),
            ) as ObservationRow[])
          : slicedRows;
        const patch = {
          ...(group ? { selection: { mode: 'parameters', parameters: group } } : {}),
          ...windowPatch(start, count, sliced),
        };
        return {
          patch,
          rows: rows.length,
          output: {
            ...dataset,
            request: { ...request, ...patch },
            ...(columns
              ? {
                  parameters: dataset.parameters.filter((parameter) => columns.has(parameter.code)),
                  summaries: dataset.summaries.filter((summary) => columns.has(summary.parameter)),
                  expansions: Object.fromEntries(
                    Object.entries(dataset.expansions).filter(([code]) => retained?.has(code)),
                  ),
                  omittedParameters: dataset.omittedParameters.filter((omitted) =>
                    retained?.has(omitted.code),
                  ),
                }
              : {}),
            rows,
            rowCount: rows.length,
            dataset: null,
          },
        };
      };
    const whole = await plan(
      [
        {
          groups: 1,
          units: window.units,
          groupPatch: () => ({}),
          windowPatch,
          part: (_group, start, count, sliced) => part(undefined)(start, count, sliced),
        },
      ],
      fits,
      signal,
    );
    if (whole) return whole;
    /** Pack requested codes greedily into groups whose single window unit fits. */
    const tick = createCheckRunner(signal);
    const groups: string[][] = [];
    for (const code of selected) {
      await tick();
      const current = groups.at(-1);
      if (current && fits(part([...current, code])(0, 1, window.units > 1).output))
        current.push(code);
      else groups.push([code]);
    }
    const grouped =
      groups.length > 1
        ? await plan(
            [
              {
                groups: groups.length,
                units: window.units,
                groupPatch: (group) => ({
                  selection: { mode: 'parameters', parameters: groups[group] ?? [] },
                }),
                windowPatch,
                part: (group, start, count, sliced) =>
                  part(groups[group] ?? [])(start, count, sliced),
              },
            ],
            fits,
            signal,
          )
        : undefined;
    return grouped ?? { inlineRows: await prefixRows(dataset, fits, signal), calls: [] };
  };
}

/**
 * Regional split by date or year window, then by sub-boxes that partition the box's grid cells
 * and keep every axis at least 2° wide.
 */
export function regionSplit<T extends RegionShape>(dataset: T): AsyncSplitPlanner {
  return async (fits, signal) => {
    signal?.throwIfAborted();
    const { request } = dataset;
    const window = windowUnits(request);
    /** Pre-bucket summaries once by window unit for direct range slicing. */
    const summaryBuckets: T['summaries'][number][][] = Array.from(
      { length: window.units },
      () => [],
    );
    for (const summary of dataset.summaries)
      summaryBuckets[window.keyUnit(summary.periodKey)]?.push(summary);
    const cells = new Map<string, { latitude: number; longitude: number }>();
    for (const row of dataset.rows)
      if (typeof row.cellId === 'string' && !cells.has(row.cellId))
        cells.set(row.cellId, { latitude: row.latitude, longitude: row.longitude });
    const latSpan = request.latitudeMax - request.latitudeMin;
    const lonSpan = request.longitudeMax - request.longitudeMin;
    const axis = (key: 'latitude' | 'longitude') =>
      [...new Set([...cells.values()].map((cell) => cell[key]))].sort((x, y) => x - y);
    const coordinates = { latitude: axis('latitude'), longitude: axis('longitude') };
    /**
     * POWER returns a cell when its center lies within the inclusive bounds, so adjacent tiles
     * share an interior bound at the midpoint between their neighboring returned coordinates:
     * no center sits on it, each cell lands in exactly one tile, and no grid step is assumed.
     * The outer tiles keep the box edges. Undefined when a part would span under 2°.
     */
    const cut = (values: number[], min: number, max: number, parts: number) => {
      if (parts === 1) return [[min, max] as const];
      if (values.length < parts) return;
      const bounds = [
        min,
        ...balanced(values.length, parts)
          .slice(1)
          .map(({ start }) => ((values[start - 1] ?? min) + (values[start] ?? max)) / 2),
        max,
      ];
      const ranges = bounds.slice(1).map((high, index) => [bounds[index] ?? min, high] as const);
      return ranges.every(([low, high]) => high - low >= 2) ? ranges : undefined;
    };
    const grids: [number, number][] = [];
    for (let a = 1; latSpan / a >= 2; a++)
      for (let b = 1; lonSpan / b >= 2; b++) grids.push([a, b]);
    grids.sort((x, y) => x[0] * x[1] - y[0] * y[1] || x[0] - y[0]);
    const windowPatch = (start: number, count: number, sliced: boolean) =>
      sliced ? window.patch(start, count) : {};
    const layouts: Layout[] = [];
    for (const [a, b] of grids) {
      const lat = cut(coordinates.latitude, request.latitudeMin, request.latitudeMax, a);
      const lon = cut(coordinates.longitude, request.longitudeMin, request.longitudeMax, b);
      if (!lat || !lon) continue;
      const tiles = Array.from({ length: a * b }, (_, index) => {
        const [latitudeMin, latitudeMax] = lat[Math.floor(index / b)] ?? [0, 0];
        const [longitudeMin, longitudeMax] = lon[index % b] ?? [0, 0];
        const bounds = { latitudeMin, latitudeMax, longitudeMin, longitudeMax };
        const members = new Set(
          [...cells]
            .filter(
              ([, cell]) =>
                cell.latitude >= bounds.latitudeMin - 1e-9 &&
                cell.latitude <= bounds.latitudeMax + 1e-9 &&
                cell.longitude >= bounds.longitudeMin - 1e-9 &&
                cell.longitude <= bounds.longitudeMax + 1e-9,
            )
            .map(([id]) => id),
        );
        return { bounds, members };
      });
      const tiled = a * b > 1;
      /** Pre-bucket rows by `(tile, unit)` lazily once this grid is inspected. */
      let tileBuckets: ObservationRow[][][] | undefined;
      const bucketsFor = (group: number) => {
        if (!tileBuckets) {
          tileBuckets = Array.from({ length: tiles.length }, () =>
            Array.from({ length: window.units }, () => []),
          );
          const cellTiles = new Map<string, number[]>();
          for (const [tileIndex, tile] of tiles.entries()) {
            for (const id of tile.members) {
              const list = cellTiles.get(id);
              if (list) list.push(tileIndex);
              else cellTiles.set(id, [tileIndex]);
            }
          }
          for (const row of dataset.rows) {
            const owners = cellTiles.get(String(row.cellId));
            if (!owners) continue;
            const unit = window.rowUnit(row);
            for (const tileIndex of owners) tileBuckets[tileIndex]?.[unit]?.push(row);
          }
        }
        return tileBuckets[group] ?? [];
      };
      layouts.push({
        groups: tiles.length,
        units: window.units,
        groupPatch: (group) => (tiled ? (tiles[group]?.bounds ?? {}) : {}),
        windowPatch,
        part: (group, start, count, sliced) => {
          const tile = tiles[group] ?? { bounds: {}, members: new Set<string>() };
          const rows = sliceBuckets(bucketsFor(group), start, count);
          const patch = {
            ...(tiled ? tile.bounds : {}),
            ...windowPatch(start, count, sliced),
          };
          return {
            patch,
            rows: rows.length,
            output: {
              ...dataset,
              request: { ...request, ...patch },
              cellCount: tile.members.size,
              summaries: sliceBuckets(summaryBuckets, start, count),
              rows,
              rowCount: rows.length,
              dataset: null,
            },
          };
        },
      });
    }
    return (
      (await plan(layouts, fits, signal)) ?? {
        inlineRows: await prefixRows(dataset, fits, signal),
        calls: [],
      }
    );
  };
}

/** Sites whose returned series match exactly for every listed parameter. */
type SharedGridCell = { parameters: string[]; locations: string[] };

/**
 * One entry per distinct location set of two or more sites, listing every parameter whose matching
 * sites form exactly that set. `classes` holds one set of matching sites per parameter, in `sites`
 * order. Parameters follow `codes`; entries follow their first location in `sites`, then their
 * first parameter in `codes`.
 */
export function sharedGridCells(
  classes: { parameter: string; locations: string[] }[],
  codes: string[],
  sites: string[],
): SharedGridCell[] {
  const entries = new Map<string, SharedGridCell>();
  for (const code of codes)
    for (const { parameter, locations } of classes) {
      if (parameter !== code || locations.length < 2) continue;
      const key = locations.join('\n');
      const entry = entries.get(key) ?? { parameters: [], locations };
      entry.parameters.push(code);
      entries.set(key, entry);
    }
  const position = (order: string[], [first]: string[]) => order.indexOf(first ?? '');
  return [...entries.values()].sort(
    (a, b) =>
      position(sites, a.locations) - position(sites, b.locations) ||
      position(codes, a.parameters) - position(codes, b.parameters),
  );
}

type ComparisonParameterShape = {
  code: string;
  units?: string | undefined;
  valueKind?: string | undefined;
};

type ComparisonLocationShape = {
  locationId: string;
  metadata: { endpointUrl: string };
  request?: Record<string, unknown> | undefined;
  parameters?: ComparisonParameterShape[] | undefined;
  summaries?: { parameter: string }[] | undefined;
  expansions?: Record<string, string[]> | undefined;
  omittedParameters?: { code: string }[] | undefined;
  sortMetric?: number | null | undefined;
};

/** Comparison fields the split reads; every other envelope field is carried as-is. */
export type ComparisonShape = {
  request: WindowRequest & {
    locations: object[];
    selection?:
      | {
          mode: 'preset' | 'parameters';
          preset?: Preset | undefined;
          parameters?: string[] | undefined;
        }
      | undefined;
    siteElevation?: number | undefined;
    windElevation?: number | undefined;
    sort?: { parameter: string; direction: 'asc' | 'desc' } | undefined;
  };
  metadata: { endpointUrls: string[] } & Record<string, unknown>;
  parameters: ComparisonParameterShape[];
  locations: ComparisonLocationShape[];
  failed: { locationId: string }[];
  deferredLocations?: object[] | undefined;
  summaries: { locationId: string; year: number | null; parameter?: string | undefined }[];
  comparable?: boolean | undefined;
  possibleSharedGridCell: SharedGridCell[];
  rows: ObservationRow[];
};

/**
 * Comparison split by date or year window, then by contiguous groups of at least two compared
 * sites, and finally by parameter groups (keeping all sites together first, then combining site
 * groups of ≥2 with parameter groups to minimize total calls). Each call re-sends compared sites
 * only, so it defers nothing and its response carries no `deferredLocations`.
 */
export function comparisonSplit<T extends ComparisonShape>(dataset: T): AsyncSplitPlanner {
  return async (fits, signal) => {
    signal?.throwIfAborted();
    const { deferredLocations: _deferred, ...envelope } = dataset;
    const { request } = dataset;
    const window = windowUnits(request);
    const sites = request.locations.map((location, index) => ({
      location,
      id: `location_${index + 1}`,
    }));
    const order = sites.map((site) => site.id);
    const codes = dataset.parameters.map((parameter) => parameter.code);
    const allCodes = new Set(codes);
    const windowPatch = (start: number, count: number, sliced: boolean) =>
      sliced ? window.patch(start, count) : {};

    const requestSelection = request.selection;
    const allRequested =
      requestSelection !== undefined && isResolution(request.temporalResolution)
        ? requestedParameters({
            temporalResolution: request.temporalResolution,
            selection: requestSelection,
            siteElevation: request.siteElevation,
            windElevation: request.windElevation,
          })
        : [];
    const corrections = allRequested.filter(isCorrection);
    const selected = allRequested.filter((code) => !isCorrection(code));

    /** Union expansion members across all successful sites so aliases remain indivisible. */
    const columnsOf = (group: string[]): Set<string> => {
      const columns = new Set<string>();
      for (const code of [...group, ...corrections]) {
        let expanded = false;
        for (const loc of dataset.locations) {
          const members = loc.expansions?.[code];
          if (members?.length) {
            expanded = true;
            for (const member of members) columns.add(member);
          }
        }
        if (!expanded) columns.add(code);
      }
      return columns;
    };

    const projectSiteLocations = (
      siteLocations: ComparisonLocationShape[],
      paramGroup: string[] | undefined,
      columns: Set<string> | undefined,
      retained: Set<string> | undefined,
      wPatch: Record<string, unknown>,
      sliced: boolean,
    ): ComparisonLocationShape[] => {
      if (!columns && !sliced) return siteLocations;
      return siteLocations.map((loc) => ({
        ...loc,
        ...(loc.request
          ? {
              request: {
                ...loc.request,
                ...(paramGroup
                  ? { selection: { mode: 'parameters', parameters: paramGroup } }
                  : {}),
                ...wPatch,
              },
            }
          : {}),
        ...(columns && loc.parameters
          ? { parameters: loc.parameters.filter((parameter) => columns.has(parameter.code)) }
          : {}),
        ...(columns && loc.summaries
          ? { summaries: loc.summaries.filter((summary) => columns.has(summary.parameter)) }
          : {}),
        ...(columns && loc.expansions
          ? {
              expansions: Object.fromEntries(
                Object.entries(loc.expansions).filter(([code]) => retained?.has(code)),
              ),
            }
          : {}),
        ...(columns && loc.omittedParameters
          ? {
              omittedParameters: loc.omittedParameters.filter((omitted) =>
                retained?.has(omitted.code),
              ),
            }
          : {}),
      }));
    };

    const projectParametersAndComparable = (
      projectedLocations: ComparisonLocationShape[],
      columns: Set<string> | undefined,
      siteSplit: boolean,
    ) => {
      if (!columns && !siteSplit)
        return { parameters: dataset.parameters, comparable: dataset.comparable };
      const locationParams = projectedLocations.map((loc) => loc.parameters);
      const hasLocationParams =
        locationParams.length > 0 &&
        locationParams.every(
          (params): params is ComparisonParameterShape[] => params !== undefined,
        );
      const presentCodes = hasLocationParams
        ? new Set(locationParams.flatMap((params) => params.map((p) => p.code)))
        : undefined;
      const filtered = dataset.parameters.filter(
        (parameter) =>
          (!columns || columns.has(parameter.code)) &&
          (!presentCodes || presentCodes.has(parameter.code)),
      );
      const parameters = hasLocationParams
        ? filtered.map((parameter) => {
            const { units: _units, ...rest } = parameter;
            const firstUnits = locationParams[0]?.find(
              (cand) => cand.code === parameter.code,
            )?.units;
            const sharedUnits =
              firstUnits !== undefined &&
              locationParams.every((params) =>
                params.some((cand) => cand.code === parameter.code && cand.units === firstUnits),
              );
            return sharedUnits ? { ...rest, units: firstUnits } : rest;
          })
        : filtered;
      let comparable = dataset.comparable;
      if (dataset.comparable !== undefined && hasLocationParams) {
        const unitsByCode = new Map<string, Set<string | undefined>>();
        for (const params of locationParams) {
          for (const parameter of params) {
            if (parameter.valueKind === 'number') {
              const seen = unitsByCode.get(parameter.code) ?? new Set<string | undefined>();
              seen.add(parameter.units);
              unitsByCode.set(parameter.code, seen);
            }
          }
        }
        comparable = [...unitsByCode.entries()].every(
          ([code, seen]) =>
            seen.size === 1 &&
            !seen.has(undefined) &&
            locationParams.every((params) =>
              params.some((p) => p.code === code && p.valueKind === 'number'),
            ),
        );
      }
      return { parameters, comparable };
    };

    /** Build pre-bucketed per-site-group data lazily once for a given `siteGroups` partition. */
    const createSiteGroupPartition = (siteGroups: number) => {
      const members = balanced(sites.length, siteGroups).map(({ start, count }) =>
        sites.slice(start, start + count),
      );
      let rowBuckets: ObservationRow[][][] | undefined;
      const precomputed = members.map((chosen) => {
        const ids = new Set(chosen.map((site) => site.id));
        return {
          chosen,
          locations: dataset.locations.filter((location) => ids.has(location.locationId)),
          failed: dataset.failed.filter((failure) => ids.has(failure.locationId)),
          summaries: dataset.summaries.filter((summary) => ids.has(summary.locationId)),
          sharedClasses: dataset.possibleSharedGridCell.flatMap(({ parameters, locations }) =>
            parameters.map((parameter) => ({
              parameter,
              locations: locations.filter((id) => ids.has(id)),
            })),
          ),
        };
      });
      const bucketsFor = (siteGroupIndex: number) => {
        if (!rowBuckets) {
          rowBuckets = Array.from({ length: members.length }, () =>
            Array.from({ length: window.units }, () => []),
          );
          const siteToGroup = new Map<string, number>();
          for (const [g, groupSites] of members.entries())
            for (const site of groupSites) siteToGroup.set(site.id, g);
          for (const row of dataset.rows) {
            const owner = siteToGroup.get(String(row.locationId));
            if (owner !== undefined) rowBuckets[owner]?.[window.rowUnit(row)]?.push(row);
          }
        }
        return rowBuckets[siteGroupIndex] ?? [];
      };
      const groupPatchOf = (
        siteGroupIndex: number,
        paramGroup: string[] | undefined,
      ): Record<string, unknown> => ({
        ...(siteGroups > 1
          ? { locations: (members[siteGroupIndex] ?? []).map((site) => site.location) }
          : {}),
        ...(paramGroup ? { selection: { mode: 'parameters', parameters: paramGroup } } : {}),
      });
      const buildPart = (
        siteGroupIndex: number,
        paramGroup: string[] | undefined,
        start: number,
        count: number,
        sliced: boolean,
      ): Part => {
        const groupInfo = precomputed[siteGroupIndex] ?? {
          chosen: [],
          locations: [],
          failed: [],
          summaries: [],
          sharedClasses: [],
        };
        const wPatch = windowPatch(start, count, sliced);
        const patch = { ...groupPatchOf(siteGroupIndex, paramGroup), ...wPatch };
        const columns = paramGroup ? columnsOf(paramGroup) : undefined;
        const retained = paramGroup ? new Set([...paramGroup, ...corrections]) : undefined;
        const rawRows = sliceBuckets(bucketsFor(siteGroupIndex), start, count);
        const rows = columns
          ? (rawRows.map((row) =>
              Object.fromEntries(
                Object.entries(row).filter(([key]) => !allCodes.has(key) || columns.has(key)),
              ),
            ) as ObservationRow[])
          : rawRows;
        const projectedLocations = projectSiteLocations(
          groupInfo.locations,
          paramGroup,
          columns,
          retained,
          wPatch,
          sliced,
        );
        const { parameters, comparable } = projectParametersAndComparable(
          projectedLocations,
          columns,
          siteGroups > 1,
        );
        const years = sliced ? window.years(start, count) : undefined;
        const summaries = groupInfo.summaries.filter(
          (summary) =>
            (!years || summary.year === null || years.has(summary.year)) &&
            (!columns || summary.parameter === undefined || columns.has(summary.parameter)),
        );
        const filteredCodes = columns ? codes.filter((code) => columns.has(code)) : codes;
        return {
          patch,
          rows: rows.length,
          output: {
            ...envelope,
            request: { ...request, ...patch },
            metadata: {
              ...dataset.metadata,
              endpointUrls: projectedLocations.map((location) => location.metadata.endpointUrl),
            },
            parameters,
            locations: projectedLocations,
            failed: groupInfo.failed,
            partial: groupInfo.failed.length > 0,
            summaries,
            ...(comparable !== undefined ? { comparable } : {}),
            possibleSharedGridCell: sharedGridCells(groupInfo.sharedClasses, filteredCodes, order),
            rows,
            rowCount: rows.length,
            dataset: null,
          },
        };
      };
      return { members, groupPatchOf, buildPart };
    };

    /** Phase 1: keep existing window-only and site-only splits first. */
    const siteOnlyLayouts: Layout[] = [];
    for (let siteGroups = 1; sites.length / siteGroups >= 2; siteGroups++) {
      const partition = createSiteGroupPartition(siteGroups);
      siteOnlyLayouts.push({
        groups: siteGroups,
        units: window.units,
        groupPatch: (group) => partition.groupPatchOf(group, undefined),
        windowPatch,
        part: (group, start, count, sliced) =>
          partition.buildPart(group, undefined, start, count, sliced),
      });
    }
    const siteOnly = await plan(siteOnlyLayouts, fits, signal);
    if (siteOnly) return siteOnly;

    /**
     * Phase 2: split parameters for all sites first, then combine site and parameter groups.
     * A returned member may not itself be requestable. Replay its selected parent group.
     */
    const metric = request.sort?.parameter;
    const pinned =
      metric && !isCorrection(metric)
        ? selected.includes(metric)
          ? metric
          : selected.find((code) =>
              dataset.locations.every((loc) => loc.expansions?.[code]?.includes(metric)),
            )
        : undefined;
    const packable = pinned ? selected.filter((code) => code !== pinned) : selected;
    if (packable.length <= 1)
      return { inlineRows: await prefixRows(dataset, fits, signal), calls: [] };

    const withPinned = (group: string[]): string[] => {
      if (!pinned) return group;
      const keep = new Set([pinned, ...group]);
      return selected.filter((code) => keep.has(code));
    };

    const tick = createCheckRunner(signal);
    const planWithParams = async (siteGroups: number): Promise<InlineSplit | undefined> => {
      const partition = createSiteGroupPartition(siteGroups);
      const fitsOneUnit = async (paramGroup: string[]): Promise<boolean> => {
        for (let siteGroupIndex = 0; siteGroupIndex < partition.members.length; siteGroupIndex++) {
          await tick();
          if (!fits(partition.buildPart(siteGroupIndex, paramGroup, 0, 1, window.units > 1).output))
            return false;
        }
        return true;
      };
      const rawGroups: string[][] = [];
      for (const code of packable) {
        const current = rawGroups.at(-1);
        if (current && (await fitsOneUnit(withPinned([...current, code])))) current.push(code);
        else if (await fitsOneUnit(withPinned([code]))) rawGroups.push([code]);
        else return undefined;
      }
      const paramGroups = rawGroups.map(withPinned);
      if (siteGroups === 1 && paramGroups.length <= 1) return undefined;
      const layout: Layout = {
        groups: partition.members.length * paramGroups.length,
        units: window.units,
        groupPatch: (group) =>
          partition.groupPatchOf(
            Math.floor(group / paramGroups.length),
            paramGroups[group % paramGroups.length],
          ),
        windowPatch,
        part: (group, start, count, sliced) =>
          partition.buildPart(
            Math.floor(group / paramGroups.length),
            paramGroups[group % paramGroups.length],
            start,
            count,
            sliced,
          ),
      };
      return plan([layout], fits, signal);
    };

    const allSitesParam = await planWithParams(1);
    if (allSitesParam) return allSitesParam;

    let best: InlineSplit | undefined;
    for (let siteGroups = 2; sites.length / siteGroups >= 2; siteGroups++) {
      const candidate = await planWithParams(siteGroups);
      if (candidate && (!best || candidate.calls.length < best.calls.length)) best = candidate;
    }
    return best ?? { inlineRows: await prefixRows(dataset, fits, signal), calls: [] };
  };
}

/** Unique changed request keys formatted as an English list (`a, b and c`). */
function changedFields(patches: Record<string, unknown>[]): string {
  const fields = [...new Set(patches.flatMap((patch) => Object.keys(patch)))];
  return fields.length > 1
    ? `${fields.slice(0, -1).join(', ')} and ${fields.at(-1)}`
    : (fields[0] ?? '');
}

/** Compact split reconstruction clause naming groups, windows, array replacement, and optional skip. */
function compactReconstruction(splitPlan: SplitPlan): string {
  const fields = changedFields([...splitPlan.groups, ...splitPlan.windows]);
  const skipClause = splitPlan.skip?.length
    ? ', skipping the [groupIndex, windowIndex] pairs listed in splitPlan.skip'
    : '';
  return `Re-send it as the ${splitPlan.callCount} calls described by splitPlan (changing only ${fields}): for each group patch in splitPlan.groups and then each window patch in splitPlan.windows${skipClause}, apply the group patch over the original input and then the window patch, replacing arrays whole`;
}

/** Caller-facing recovery naming the measured size, the inline capacity and the split. */
export function splitRecovery(rowCount: number, split: InlineSplit, compact = false): string {
  if (split.inlineRows === 0)
    return `The complete result has ${rowCount} rows, and not even one row of this request fits inline with its metadata. Request fewer parameters per call, or fewer sites per call for a comparison, or use the npm or Docker distribution with CANVAS_PROVIDER_TYPE=duckdb to stage it whole.`;
  const size = `The complete result has ${rowCount} rows and at most ${split.inlineRows} fit inline in one call.`;
  if (!split.calls.length)
    return `${size} No split of this request fits inline; request fewer parameters or a smaller window, region or site list, or use the npm or Docker distribution with CANVAS_PROVIDER_TYPE=duckdb to stage it whole.`;
  if (compact && split.splitPlan)
    return `${size} ${compactReconstruction(split.splitPlan)}, or use the npm or Docker distribution with CANVAS_PROVIDER_TYPE=duckdb to stage it whole.`;
  return `${size} Re-send it as the ${split.calls.length} calls listed in calls, each changing only ${changedFields(split.calls)} and each fitting inline (pass compactSplit: true for a compact factored splitPlan), or use the npm or Docker distribution with CANVAS_PROVIDER_TYPE=duckdb to stage it whole.`;
}

/** Caller-facing recovery for a process or tenant canvas-count refusal; never recommends duckdb. */
export function splitCapacityRecovery(
  rowCount: number,
  split: InlineSplit,
  dropEnabled: boolean,
  compact = false,
): string {
  if (!split.calls.length)
    return dropEnabled
      ? 'Reuse an explicit live canvas_id, drop all tables from a canvas, or wait for canvas expiry.'
      : 'Reuse an explicit live canvas_id, or wait for canvas expiry.';
  const fallback = dropEnabled
    ? 'reuse an explicit live canvas_id, drop all tables from a canvas, or wait for canvas expiry'
    : 'reuse an explicit live canvas_id, or wait for canvas expiry';
  const size = `The complete result has ${rowCount} rows and at most ${split.inlineRows} fit inline in one call.`;
  if (compact && split.splitPlan)
    return `${size} ${compactReconstruction(split.splitPlan)}, or ${fallback}.`;
  return `${size} Re-send it as the ${split.calls.length} calls listed in calls, each changing only ${changedFields(split.calls)} and each fitting inline (pass compactSplit: true for a compact factored splitPlan), or ${fallback}.`;
}
