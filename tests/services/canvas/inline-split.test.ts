/** @fileoverview Inline-sized request splits planned under a supplied fit rule. @module tests/services/canvas/inline-split */
import { describe, expect, it } from 'vitest';
import {
  type ComparisonShape,
  comparisonSplit,
  pointSplit,
  prefixSplit,
  type RegionShape,
  regionSplit,
  type SplitPlan,
  splitCapacityRecovery,
  splitRecovery,
} from '@/services/canvas/inline-split.js';
import type { ObservationRow, PowerDataset } from '@/services/power/types.js';

/** Reconstructs full calls strictly from the documented splitPlan rules. */
function expandSplitPlan(plan: SplitPlan): Record<string, unknown>[] {
  const skipped = new Set((plan.skip ?? []).map(([g, w]) => `${g}:${w}`));
  const calls: Record<string, unknown>[] = [];
  for (let gi = 0; gi < plan.groups.length; gi++) {
    for (let wi = 0; wi < plan.windows.length; wi++) {
      if (skipped.has(`${gi}:${wi}`)) continue;
      calls.push({ ...plan.groups[gi], ...plan.windows[wi] });
    }
  }
  expect(calls).toHaveLength(plan.callCount);
  return calls;
}

const DAY_MS = 86_400_000;
type Output = { rows: Record<string, unknown>[] };
/** Fit rule by row count alone, so expected splits are exact. */
const rowsAtMost = (cap: number) => (output: object) => (output as Output).rows.length <= cap;
const days = (start: string, count: number) =>
  Array.from({ length: count }, (_, i) =>
    new Date(Date.parse(start) + i * DAY_MS).toISOString().slice(0, 10).replaceAll('-', ''),
  );
function point(request: Record<string, unknown>, keys: string[], codes = ['T2M']) {
  const rows = keys.map((periodKey) => ({
    periodKey,
    year: Number(periodKey.slice(0, 4)),
    ...Object.fromEntries(codes.map((code) => [code, 1])),
  }));
  return {
    request: { selection: { mode: 'parameters', parameters: codes }, ...request },
    rows,
    parameters: codes.map((code) => ({ code })),
    summaries: codes.map((parameter) => ({ parameter })),
    expansions: {},
    omittedParameters: [],
  } as unknown as PowerDataset;
}

describe('pointSplit', () => {
  it('splits a daily window into contiguous, balanced date windows', async () => {
    const dataset = point(
      { temporalResolution: 'daily', startDate: '2024-01-01', endDate: '2024-01-10' },
      days('2024-01-01', 10),
    );
    expect(await pointSplit(dataset)(rowsAtMost(4))).toMatchObject({
      inlineRows: 4,
      calls: [
        { startDate: '2024-01-01', endDate: '2024-01-03' },
        { startDate: '2024-01-04', endDate: '2024-01-06' },
        { startDate: '2024-01-07', endDate: '2024-01-10' },
      ],
    });
  });

  it('splits an hourly window by whole days', async () => {
    const keys = days('2024-02-28', 3).flatMap((day) =>
      Array.from({ length: 24 }, (_, hour) => `${day}${String(hour).padStart(2, '0')}`),
    );
    const dataset = point(
      { temporalResolution: 'hourly', startDate: '2024-02-28', endDate: '2024-03-01' },
      keys,
    );
    expect(await pointSplit(dataset)(rowsAtMost(30))).toMatchObject({
      inlineRows: 24,
      calls: [
        { startDate: '2024-02-28', endDate: '2024-02-28' },
        { startDate: '2024-02-29', endDate: '2024-02-29' },
        { startDate: '2024-03-01', endDate: '2024-03-01' },
      ],
    });
  });

  it('splits a monthly window by whole years, annual records included', async () => {
    const keys = [2019, 2020, 2021].flatMap((year) =>
      Array.from({ length: 13 }, (_, month) => `${year}${String(month + 1).padStart(2, '0')}`),
    );
    const dataset = point({ temporalResolution: 'monthly', startYear: 2019, endYear: 2021 }, keys);
    expect(await pointSplit(dataset)(rowsAtMost(20))).toMatchObject({
      inlineRows: 13,
      calls: [
        { startYear: 2019, endYear: 2019 },
        { startYear: 2020, endYear: 2020 },
        { startYear: 2021, endYear: 2021 },
      ],
    });
  });

  it('splits a climatology too wide for one call into parameter groups, keeping corrections in each', async () => {
    const codes = ['A', 'B', 'C', 'D'];
    const dataset = point(
      { temporalResolution: 'climatology', siteElevation: 10 },
      [
        ...['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'],
        'ANN',
      ],
      [...codes, 'PSC'],
    );
    dataset.request = { ...dataset.request, selection: { mode: 'parameters', parameters: codes } };
    const seen: Output[] = [];
    /** At most three value columns per row: two selected codes plus the PSC correction. */
    const fits = (output: object) => {
      seen.push(output as Output);
      return (output as Output).rows.every(
        (row) => Object.keys(row).filter((key) => key === 'PSC' || codes.includes(key)).length <= 3,
      );
    };
    expect(await pointSplit(dataset)(fits)).toMatchObject({
      inlineRows: 13,
      calls: [
        { selection: { mode: 'parameters', parameters: ['A', 'B'] } },
        { selection: { mode: 'parameters', parameters: ['C', 'D'] } },
      ],
    });
    const verified = seen.filter((output) => output.rows.length && 'PSC' in (output.rows[0] ?? {}));
    expect(verified.length).toBeGreaterThan(0);
  });

  it('retains omitted PSC and WSC corrections when projecting point parameter groups', async () => {
    const codes = ['A', 'B', 'C', 'D'];
    const dataset = point(
      {
        temporalResolution: 'climatology',
        siteElevation: 10,
        windElevation: 20,
        windSurface: 'airportice',
      },
      [
        ...['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'],
        'ANN',
      ],
      codes,
    );
    dataset.request = { ...dataset.request, selection: { mode: 'parameters', parameters: codes } };
    dataset.omittedParameters = [
      { code: 'PSC', messages: ['omitted'] },
      { code: 'WSC', messages: ['omitted'] },
      { code: 'B', messages: ['omitted'] },
    ];
    const seen: {
      request: { selection: { parameters?: string[] } };
      omittedParameters: { code: string }[];
      rows: Record<string, unknown>[];
    }[] = [];
    const fits = (output: object) => {
      const candidate = output as (typeof seen)[number];
      seen.push(candidate);
      return candidate.rows.every(
        (row) => Object.keys(row).filter((key) => codes.includes(key)).length <= 2,
      );
    };
    const split = await pointSplit(dataset)(fits);
    expect(split.calls).toEqual([
      { selection: { mode: 'parameters', parameters: ['A', 'B'] } },
      { selection: { mode: 'parameters', parameters: ['C', 'D'] } },
    ]);
    const ab = seen.findLast(
      (candidate) => candidate.request.selection.parameters?.join(',') === 'A,B',
    );
    const cd = seen.findLast(
      (candidate) => candidate.request.selection.parameters?.join(',') === 'C,D',
    );
    expect(ab?.omittedParameters.map((item) => item.code)).toEqual(['PSC', 'WSC', 'B']);
    expect(cd?.omittedParameters.map((item) => item.code)).toEqual(['PSC', 'WSC']);
  });

  it('returns no calls and the whole row count when the result already fits', async () => {
    const dataset = point(
      { temporalResolution: 'daily', startDate: '2024-01-01', endDate: '2024-01-10' },
      days('2024-01-01', 10),
    );
    expect(await pointSplit(dataset)(() => true)).toEqual({ inlineRows: 10, calls: [] });
  });

  it('returns no calls and zero capacity when not even one row fits', async () => {
    const dataset = point(
      { temporalResolution: 'daily', startDate: '2024-01-01', endDate: '2024-01-10' },
      days('2024-01-01', 10),
    );
    expect(await pointSplit(dataset)(() => false)).toEqual({ inlineRows: 0, calls: [] });
  });
});

describe('prefixSplit', () => {
  it('reports the largest inline row prefix and no calls', async () => {
    const dataset = point({ temporalResolution: 'daily' }, days('2024-01-01', 10));
    expect(await prefixSplit(dataset)(rowsAtMost(7))).toEqual({ inlineRows: 7, calls: [] });
  });
});

/** Grid points of a native grid inside an inclusive range. */
const grid = (min: number, max: number, step: number, origin: number) => {
  const points: number[] = [];
  for (let i = Math.ceil((min - origin) / step - 1e-9); origin + i * step <= max + 1e-9; i++)
    points.push(Number((origin + i * step).toFixed(4)));
  return points;
};
/** POWER's native grids as [step, origin] per axis: meteorology 0.5° × 0.625°, solar 1° centered at x.5. */
const grids = {
  meteorology: { latitude: [0.5, -90], longitude: [0.625, -180] },
  solar: { latitude: [1, -89.5], longitude: [1, -179.5] },
} as const;
type Bounds = Record<'latitudeMin' | 'latitudeMax' | 'longitudeMin' | 'longitudeMax', number>;
function region(bounds: Bounds, native: keyof typeof grids = 'meteorology') {
  const periods = [
    ...['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'],
    'ANN',
  ];
  const { latitude: lat, longitude: lon } = grids[native];
  const cells = grid(bounds.latitudeMin, bounds.latitudeMax, lat[0], lat[1]).flatMap((latitude) =>
    grid(bounds.longitudeMin, bounds.longitudeMax, lon[0], lon[1]).map((longitude) => ({
      latitude,
      longitude,
    })),
  );
  const rows = cells.flatMap((cell, index) =>
    periods.map((periodKey) => ({ ...cell, cellId: `cell_${index + 1}`, periodKey, T2M: 1 })),
  ) as unknown as ObservationRow[];
  return {
    request: { temporalResolution: 'climatology', ...bounds },
    summaries: periods.map((periodKey) => ({ periodKey })),
    rows,
    cells,
  } satisfies RegionShape & { cells: unknown[] };
}
/** Tiles holding each cell under inclusive bounds, as POWER selects cells by center. */
const holders = (
  cells: { latitude: number; longitude: number }[],
  calls: Record<string, unknown>[],
) =>
  cells.map(
    (cell) =>
      calls.filter((call) => {
        const tile = call as Bounds;
        return (
          cell.latitude >= tile.latitudeMin &&
          cell.latitude <= tile.latitudeMax &&
          cell.longitude >= tile.longitudeMin &&
          cell.longitude <= tile.longitudeMax
        );
      }).length,
  );

describe('regionSplit', () => {
  const box = { latitudeMin: 40, latitudeMax: 46, longitudeMin: -124, longitudeMax: -118 };

  it('tiles a region into the smallest grid of sub-boxes at least 2° per axis that fits', async () => {
    const dataset = region(box);
    /**
     * 13 latitudes (40 to 46) × 10 longitudes (−123.75 to −118.125) × 13 periods. The 1×2 and 2×1
     * tilings leave a tile over 600 rows; 1×3 and 3×1 would cut a part narrower than 2°.
     */
    expect(dataset.rows).toHaveLength(1690);
    const split = await regionSplit(dataset)(rowsAtMost(600));
    /**
     * Adjacent tiles share an interior bound at the midpoint between their neighboring cells
     * (42.5 | 43 latitude, −121.25 | −120.625 longitude); the outer tiles keep the box edges.
     */
    expect(split).toMatchObject({
      inlineRows: 455,
      calls: [
        { latitudeMin: 40, latitudeMax: 42.75, longitudeMin: -124, longitudeMax: -120.9375 },
        { latitudeMin: 40, latitudeMax: 42.75, longitudeMin: -120.9375, longitudeMax: -118 },
        { latitudeMin: 42.75, latitudeMax: 46, longitudeMin: -124, longitudeMax: -120.9375 },
        { latitudeMin: 42.75, latitudeMax: 46, longitudeMin: -120.9375, longitudeMax: -118 },
      ],
    });
    /** Under inclusive bounds, as POWER applies them, every cell falls in exactly one tile. */
    expect(holders(dataset.cells, split.calls)).toEqual(dataset.cells.map(() => 1));
  });

  it('cuts an off-grid box between its cells, keeping each tile at least 2°', async () => {
    /** 10 latitudes (40.5 to 45) × 4 longitudes (−121.875 to −120); longitude spans only 2°. */
    const dataset = region({
      latitudeMin: 40.2,
      latitudeMax: 45.2,
      longitudeMin: -122,
      longitudeMax: -120,
    });
    expect(dataset.rows).toHaveLength(520);
    const split = await regionSplit(dataset)(rowsAtMost(300));
    expect(split).toMatchObject({
      inlineRows: 260,
      calls: [
        { latitudeMin: 40.2, latitudeMax: 42.75, longitudeMin: -122, longitudeMax: -120 },
        { latitudeMin: 42.75, latitudeMax: 45.2, longitudeMin: -122, longitudeMax: -120 },
      ],
    });
    expect(holders(dataset.cells, split.calls)).toEqual(dataset.cells.map(() => 1));
  });

  it('cuts at the midpoint between cells where cutting on a cell would leave a side under 2°', async () => {
    /** 9 latitudes (40.5 to 44.5): the cut between 42 and 42.5 gives 40.2–42.25 and 42.25–44.7. */
    const dataset = region({
      latitudeMin: 40.2,
      latitudeMax: 44.7,
      longitudeMin: -122,
      longitudeMax: -120,
    });
    expect(dataset.rows).toHaveLength(468);
    const split = await regionSplit(dataset)(rowsAtMost(300));
    expect(split).toMatchObject({
      inlineRows: 260,
      calls: [
        { latitudeMin: 40.2, latitudeMax: 42.25, longitudeMin: -122, longitudeMax: -120 },
        { latitudeMin: 42.25, latitudeMax: 44.7, longitudeMin: -122, longitudeMax: -120 },
      ],
    });
    expect(holders(dataset.cells, split.calls)).toEqual(dataset.cells.map(() => 1));
  });

  it('splits a box on the 1° solar grid at the midpoint between cell centers', async () => {
    /** 5 latitudes (40.5 to 44.5) × 4 longitudes (−121.5 to −118.5) × 13 periods. */
    const dataset = region(
      { latitudeMin: 40, latitudeMax: 44.9, longitudeMin: -122, longitudeMax: -118 },
      'solar',
    );
    expect(dataset.rows).toHaveLength(260);
    const split = await regionSplit(dataset)(rowsAtMost(181));
    expect(split).toMatchObject({
      inlineRows: 130,
      calls: [
        { latitudeMin: 40, latitudeMax: 44.9, longitudeMin: -122, longitudeMax: -120 },
        { latitudeMin: 40, latitudeMax: 44.9, longitudeMin: -120, longitudeMax: -118 },
      ],
    });
    expect(holders(dataset.cells, split.calls)).toEqual(dataset.cells.map(() => 1));
  });

  it('does not cut an axis whose midpoint parts would drop below 2°, even when the span is at least 4°', async () => {
    /** 4 latitudes (40.5 to 43.5) on the 1° grid: the only cut, at 42, leaves 40.2–42 (1.8°). */
    const dataset = region(
      { latitudeMin: 40.2, latitudeMax: 44.2, longitudeMin: -122, longitudeMax: -120 },
      'solar',
    );
    expect(dataset.rows).toHaveLength(104);
    expect(await regionSplit(dataset)(rowsAtMost(60))).toEqual({ inlineRows: 60, calls: [] });
  });

  it('does not cut an axis with fewer returned coordinates than parts', async () => {
    /** A 4° latitude span whose rows hold one latitude (42) × 4 longitudes: no latitude cut exists. */
    const dataset = region({
      latitudeMin: 40,
      latitudeMax: 44,
      longitudeMin: -122,
      longitudeMax: -120,
    });
    dataset.rows = dataset.rows.filter((row) => row.latitude === 42);
    expect(dataset.rows).toHaveLength(52);
    expect(await regionSplit(dataset)(rowsAtMost(30))).toEqual({ inlineRows: 30, calls: [] });
  });

  it('never offers a tile narrower than 2°, so a minimal box that does not fit has no split', async () => {
    const dataset = region({
      latitudeMin: 40,
      latitudeMax: 42,
      longitudeMin: -122,
      longitudeMax: -120,
    });
    expect(dataset.rows).toHaveLength(260);
    expect(await regionSplit(dataset)(rowsAtMost(200))).toEqual({ inlineRows: 200, calls: [] });
  });
});

function comparison(sites: number) {
  const periods = [
    ...['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'],
    'ANN',
  ];
  const locations = Array.from({ length: sites }, (_, i) => ({
    latitude: i,
    longitude: i,
    label: `site ${i}`,
  }));
  const ids = locations.map((_, i) => `location_${i + 1}`);
  return {
    request: { temporalResolution: 'climatology', locations },
    metadata: { endpointUrls: ids.map((id) => `https://example.com/${id}`) },
    parameters: [{ code: 'T2M' }],
    locations: ids.map((locationId) => ({
      locationId,
      metadata: { endpointUrl: `https://example.com/${locationId}` },
    })),
    failed: [],
    summaries: ids.map((locationId) => ({ locationId, year: null })),
    possibleSharedGridCell: [],
    rows: ids.flatMap((locationId) =>
      periods.map((periodKey) => ({ locationId, periodKey, latitude: 0, longitude: 0, T2M: 1 })),
    ) as unknown as ObservationRow[],
  } satisfies ComparisonShape;
}

describe('comparisonSplit', () => {
  it('splits sites into contiguous groups of at least two in input order', async () => {
    const dataset = comparison(5);
    expect(await comparisonSplit(dataset)(rowsAtMost(40))).toMatchObject({
      inlineRows: 39,
      calls: [
        { locations: dataset.request.locations.slice(0, 2) },
        { locations: dataset.request.locations.slice(2) },
      ],
    });
  });

  it('never offers a single-site group, so five sites whose pairs do not fit have no split', async () => {
    expect(await comparisonSplit(comparison(5))(rowsAtMost(30))).toEqual({
      inlineRows: 30,
      calls: [],
    });
  });

  it('sizes each re-sent part of a deferred comparison without deferredLocations, as that call returns', async () => {
    const dataset = {
      ...comparison(5),
      deferredLocations: [{ latitude: 9, longitude: 9, label: 'site 9' }],
    };
    const seen: object[] = [];
    const fits = (output: object) => {
      seen.push(output);
      return rowsAtMost(40)(output);
    };
    expect((await comparisonSplit(dataset)(fits)).calls).toHaveLength(2);
    expect(seen.length).toBeGreaterThan(0);
    for (const output of seen) expect(output).not.toHaveProperty('deferredLocations');
  });

  it("keeps one shared-grid-cell entry per location set, limited to each part's own sites", async () => {
    const dataset = {
      ...comparison(5),
      parameters: [{ code: 'RH2M' }, { code: 'T2M' }, { code: 'PS' }],
      possibleSharedGridCell: [
        { parameters: ['RH2M'], locations: ['location_1', 'location_2'] },
        { parameters: ['T2M'], locations: ['location_1', 'location_2', 'location_3'] },
        { parameters: ['PS'], locations: ['location_4', 'location_5'] },
      ],
    };
    const seen: { rows: ObservationRow[]; possibleSharedGridCell: unknown }[] = [];
    const fits = (output: object) => {
      seen.push(output as (typeof seen)[number]);
      return rowsAtMost(40)(output);
    };
    expect((await comparisonSplit(dataset)(fits)).calls).toEqual([
      { locations: dataset.request.locations.slice(0, 2) },
      { locations: dataset.request.locations.slice(2) },
    ]);
    const part = (first: string) =>
      seen.findLast((output) => output.rows.length && output.rows[0]?.locationId === first);
    /** Within sites 1–2, RH2M and T2M select the same set, so they merge in response order. */
    expect(part('location_1')?.possibleSharedGridCell).toEqual([
      { parameters: ['RH2M', 'T2M'], locations: ['location_1', 'location_2'] },
    ]);
    /** Site 3 alone no longer shares T2M with anyone in its part. */
    expect(part('location_3')?.possibleSharedGridCell).toEqual([
      { parameters: ['PS'], locations: ['location_4', 'location_5'] },
    ]);
  });

  /** Builds a full-envelope comparison fixture with per-site metadata, expansions, and summaries. */
  function richComparison(
    sites: number,
    codes: string[],
    options: {
      sort?: { parameter: string; direction: 'asc' | 'desc' };
      siteElevation?: number;
      windElevation?: number;
      expansions?: Record<string, string[]>;
      omitted?: string[];
      failedIndices?: number[];
      unitsBySite?: Record<number, Record<string, string | undefined>>;
      sharedGrid?: { parameters: string[]; locations: string[] }[];
    } = {},
  ) {
    const periods = [
      ...['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'],
      'ANN',
    ];
    const locations = Array.from({ length: sites }, (_, i) => ({
      latitude: 30 + i,
      longitude: -100 - i,
      label: `site ${i + 1}`,
    }));
    const failedSet = new Set(options.failedIndices ?? []);
    const allCodes = [
      ...new Set([
        ...codes,
        ...(options.siteElevation !== undefined ? ['PSC'] : []),
        ...(options.windElevation !== undefined ? ['WSC'] : []),
      ]),
    ];
    const returnedCodes = allCodes.flatMap((code) => options.expansions?.[code] ?? [code]);
    const activeCodes = returnedCodes.filter((code) => !(options.omitted ?? []).includes(code));
    const paramMeta = (siteIdx: number, code: string) => {
      const override = options.unitsBySite?.[siteIdx];
      const units = override && Object.hasOwn(override, code) ? override[code] : 'C';
      return {
        code,
        valueKind: 'number' as const,
        ...(units !== undefined ? { units } : {}),
        extra: {},
      };
    };
    const okLocations = locations
      .map((loc, idx) => ({ loc, idx, locationId: `location_${idx + 1}` }))
      .filter(({ idx }) => !failedSet.has(idx));
    const topParams = activeCodes.map((code) => {
      const firstUnits = paramMeta(okLocations[0]?.idx ?? 0, code).units;
      const shared =
        firstUnits !== undefined &&
        okLocations.every(({ idx }) => paramMeta(idx, code).units === firstUnits);
      return {
        code,
        valueKind: 'number' as const,
        ...(shared ? { units: firstUnits } : {}),
        extra: {},
      };
    });
    const failed = locations
      .map((loc, idx) => ({ loc, idx, locationId: `location_${idx + 1}` }))
      .filter(({ idx }) => failedSet.has(idx))
      .map(({ loc, locationId }) => ({
        locationId,
        ...loc,
        code: -32000,
        reason: 'upstream_failure',
        message: 'failed',
        recovery: 'retry',
      }));
    const request = {
      temporalResolution: 'climatology' as const,
      community: 'RE' as const,
      units: 'metric' as const,
      timeStandard: 'LST' as const,
      locations,
      selection: { mode: 'parameters' as const, parameters: codes },
      ...(options.siteElevation !== undefined ? { siteElevation: options.siteElevation } : {}),
      ...(options.windElevation !== undefined
        ? { windElevation: options.windElevation, windSurface: 'airportice' as const }
        : {}),
      ...(options.sort ? { sort: options.sort } : {}),
    };
    return {
      request,
      metadata: {
        fetchedAt: '2026-10-19T00:00:00Z',
        endpointUrls: okLocations.map(({ locationId }) => `https://example.com/${locationId}`),
      },
      parameters: topParams,
      locations: okLocations.map(({ loc, idx, locationId }) => ({
        locationId,
        ...loc,
        request: {
          temporalResolution: 'climatology',
          latitude: loc.latitude,
          longitude: loc.longitude,
          selection: { mode: 'parameters', parameters: codes },
        },
        metadata: { endpointUrl: `https://example.com/${locationId}` },
        parameters: activeCodes.map((code) => paramMeta(idx, code)),
        summaries: activeCodes.map((parameter) => ({ parameter, validCount: 13 })),
        expansions: options.expansions ?? {},
        omittedParameters: (options.omitted ?? []).map((code) => ({
          code,
          messages: ['omitted'],
        })),
        sortMetric: options.sort ? idx + 1 : null,
      })),
      failed,
      partial: failed.length > 0,
      summaries: okLocations.flatMap(({ locationId }) =>
        activeCodes.map((parameter) => ({ locationId, parameter, year: null })),
      ),
      comparable: topParams.every((p) => p.units !== undefined),
      possibleSharedGridCell: options.sharedGrid ?? [],
      rows: okLocations.flatMap(({ locationId }) =>
        periods.map((periodKey) => ({
          locationId,
          periodKey,
          latitude: 30,
          longitude: -100,
          ...Object.fromEntries(activeCodes.map((code) => [code, 1])),
        })),
      ) as unknown as ObservationRow[],
    };
  }

  it('splits 3-site comparison into parameter groups and projects all envelope fields accurately (#65)', async () => {
    const dataset = richComparison(3, ['A', 'B', 'C', 'D'], {
      siteElevation: 50,
      omitted: ['PSC', 'B'],
      unitsBySite: { 2: { A: 'F' } },
      sharedGrid: [
        { parameters: ['A', 'C'], locations: ['location_1', 'location_2'] },
        { parameters: ['D'], locations: ['location_2', 'location_3'] },
      ],
    });
    const seen: Record<string, unknown>[] = [];
    /** Fit at most 2 active parameters across 3 sites. */
    const fits = (output: object) => {
      const candidate = output as {
        parameters: { code: string }[];
        locations: unknown[];
        rows: Record<string, unknown>[];
      };
      seen.push(candidate as unknown as Record<string, unknown>);
      return candidate.locations.length * candidate.parameters.length <= 6;
    };
    const split = await comparisonSplit(dataset)(fits);
    expect(split.calls).toEqual([
      { selection: { mode: 'parameters', parameters: ['A', 'B', 'C'] } },
      { selection: { mode: 'parameters', parameters: ['D'] } },
    ]);
    const first = seen.findLast(
      (candidate) =>
        (
          (candidate.request as { selection?: { parameters?: string[] } })?.selection?.parameters ??
          []
        ).join(',') === 'A,B,C',
    ) as {
      parameters: { code: string; units?: string }[];
      comparable: boolean;
      locations: {
        request: { selection: { parameters: string[] } };
        parameters: { code: string }[];
        summaries: { parameter: string }[];
        omittedParameters: { code: string }[];
      }[];
      summaries: { parameter: string }[];
      possibleSharedGridCell: { parameters: string[]; locations: string[] }[];
    };
    expect(first.parameters.map((p) => p.code)).toEqual(['A', 'C']);
    expect(first.parameters.find((p) => p.code === 'A')?.units).toBeUndefined();
    expect(first.parameters.find((p) => p.code === 'C')?.units).toBe('C');
    expect(first.comparable).toBe(false);
    expect(first.locations[0]?.request.selection.parameters).toEqual(['A', 'B', 'C']);
    expect(first.locations[0]?.omittedParameters.map((item) => item.code)).toEqual(['PSC', 'B']);
    expect(first.summaries.every((s) => s.parameter === 'A' || s.parameter === 'C')).toBe(true);
    expect(first.possibleSharedGridCell).toEqual([
      { parameters: ['A', 'C'], locations: ['location_1', 'location_2'] },
    ]);

    const second = seen.findLast(
      (candidate) =>
        (
          (candidate.request as { selection?: { parameters?: string[] } })?.selection?.parameters ??
          []
        ).join(',') === 'D',
    ) as typeof first;
    expect(second.parameters.map((p) => p.code)).toEqual(['D']);
    expect(second.comparable).toBe(true);
    expect(second.locations[0]?.omittedParameters.map((item) => item.code)).toEqual(['PSC']);
    expect(second.possibleSharedGridCell).toEqual([
      { parameters: ['D'], locations: ['location_2', 'location_3'] },
    ]);
  });

  it('falls back to combined site × parameter groups for 5-site sorted and 7/9-site comparisons, picking fewest calls (#65)', async () => {
    /** 5-site sorted: 2 params on 5 sites exceeds cap (cap = 9 site-param units), so siteGroups=1 fails; siteGroups=2 ([2,3]) × 2 param groups = 4 calls! */
    const sorted5 = richComparison(5, ['A', 'B', 'C', 'D', 'T2M'], {
      sort: { parameter: 'T2M', direction: 'desc' },
    });
    const cap9 = (output: object) => {
      const c = output as { parameters: unknown[]; locations: unknown[] };
      return c.locations.length * c.parameters.length <= 9;
    };
    const split5 = await comparisonSplit(sorted5)(cap9);
    expect(split5.calls).toEqual([
      {
        locations: sorted5.request.locations.slice(0, 2),
        selection: { mode: 'parameters', parameters: ['A', 'B', 'T2M'] },
      },
      {
        locations: sorted5.request.locations.slice(0, 2),
        selection: { mode: 'parameters', parameters: ['C', 'D', 'T2M'] },
      },
      {
        locations: sorted5.request.locations.slice(2),
        selection: { mode: 'parameters', parameters: ['A', 'B', 'T2M'] },
      },
      {
        locations: sorted5.request.locations.slice(2),
        selection: { mode: 'parameters', parameters: ['C', 'D', 'T2M'] },
      },
    ]);

    /** 9-site comparison where 1 param exceeds cap at 9 sites (cap = 6 site-param units) with 4 params: siteGroups=2 ([4,5] -> 1p = 8 calls), siteGroups=3 ([3,3,3] -> 2p = 6 calls), siteGroups=4 ([2,2,2,3] -> 2p = 8 calls). Fewest calls = 6! */
    const cap6 = (output: object) => {
      const c = output as { parameters: unknown[]; locations: unknown[] };
      return c.locations.length * c.parameters.length <= 6;
    };
    const sites9 = richComparison(9, ['P1', 'P2', 'P3', 'P4']);
    const split9 = await comparisonSplit(sites9)(cap6);
    expect(split9.calls).toHaveLength(6);
    const uniqueSiteGroups = new Set(
      split9.calls.map((c) => JSON.stringify((c as { locations: unknown[] }).locations)),
    );
    expect(uniqueSiteGroups.size).toBe(3);

    /** 7-site comparison under cap 6 with 5 params: siteGroups=1 fails (7>6), siteGroups=2 ([3,4] -> 1p = 10 calls), siteGroups=3 ([2,2,3] -> 2p -> 3 param groups × 3 site groups = 9 calls). Fewest calls = 9! */
    const sites7 = richComparison(7, ['P1', 'P2', 'P3', 'P4', 'P5']);
    const split7 = await comparisonSplit(sites7)(cap6);
    expect(split7.calls).toHaveLength(9);

    /** Sort by implied correction PSC does not duplicate PSC into selection.parameters. */
    const pscSorted = richComparison(3, ['A', 'B', 'C'], {
      siteElevation: 100,
      sort: { parameter: 'PSC', direction: 'asc' },
    });
    const splitPsc = await comparisonSplit(pscSorted)((output) => {
      const c = output as { parameters: unknown[]; locations: unknown[] };
      return c.locations.length * c.parameters.length <= 9; // max 3 params (2 selected + PSC)
    });
    expect(splitPsc.calls).toEqual([
      { selection: { mode: 'parameters', parameters: ['A', 'B'] } },
      { selection: { mode: 'parameters', parameters: ['C'] } },
    ]);
  });

  it('pins the group supplying the sort member in every replay (#71)', async () => {
    const group = 'SI_TRACKER_AVG';
    const member = 'SI_TRACKER_AVG_DUAL';
    const data = richComparison(3, ['A', group, 'B'], {
      expansions: { [group]: [member, 'SI_TRACKER_AVG_VSAT'] },
      sort: { parameter: member, direction: 'asc' },
    });
    const split = await comparisonSplit(data)((output) => {
      const c = output as { parameters: unknown[] };
      return c.parameters.length <= 3;
    });
    expect(split.calls).toEqual([
      { selection: { mode: 'parameters', parameters: ['A', group] } },
      { selection: { mode: 'parameters', parameters: [group, 'B'] } },
    ]);
    expect(expandSplitPlan(split.splitPlan!)).toEqual(split.calls);
  });

  it('keeps expanded aliases indivisible, preserves failed/partial sites, and returns calls: [] when an indivisible group cannot fit (#65)', async () => {
    const tilted = richComparison(3, ['SI_EF_TILTED_SURFACE', 'T2M'], {
      expansions: {
        SI_EF_TILTED_SURFACE: ['SI_TILTED_AVG_1', 'SI_TILTED_AVG_2', 'SI_TILTED_AVG_3'],
      },
      failedIndices: [1],
    });
    /** 2 successful sites × 3 columns = 6 fits the alias alone, 2 × 4 = 8 overflows. */
    const splitTilted = await comparisonSplit(tilted)((output) => {
      const c = output as { parameters: unknown[]; locations: unknown[]; partial: boolean };
      expect(c.partial).toBe(true);
      return c.locations.length * c.parameters.length <= 6;
    });
    expect(splitTilted.calls).toEqual([
      { selection: { mode: 'parameters', parameters: ['SI_EF_TILTED_SURFACE'] } },
      { selection: { mode: 'parameters', parameters: ['T2M'] } },
    ]);

    /** When even the single alias alone exceeds the cap on a 2-site group, returns calls: []. */
    const unsplit = await comparisonSplit(tilted)((output) => {
      const c = output as { parameters: unknown[]; locations: unknown[] };
      return c.locations.length * c.parameters.length <= 4;
    });
    expect(unsplit.calls).toEqual([]);
  });
});

describe('splitPlan factoring (#58)', () => {
  it('factors groups and windows cleanly and expands back to exact calls across all shapes and sparse empty parts', async () => {
    /** 1. Daily point with uneven windows (no skip). */
    const dailyPt = point(
      { temporalResolution: 'daily', startDate: '2024-01-01', endDate: '2024-01-10' },
      days('2024-01-01', 10),
    );
    const ptSplit = await pointSplit(dailyPt)(rowsAtMost(4));
    expect(ptSplit.splitPlan).toBeDefined();
    expect(ptSplit.splitPlan!.skip).toBeUndefined();
    expect(expandSplitPlan(ptSplit.splitPlan!)).toEqual(ptSplit.calls);

    /** 2. Tiled multi-day region with sparse empty cell (tile 1 has no rows on day 1). */
    const base = region({
      latitudeMin: 40,
      latitudeMax: 45,
      longitudeMin: -122,
      longitudeMax: -120,
    });
    const dayKeys = days('2024-01-01', 3);
    const cells = base.cells as { latitude: number; longitude: number }[];
    const sparseRows = cells.flatMap((cell, idx) =>
      dayKeys
        .filter((day) => !(cell.latitude >= 42.25 && day === '20240101'))
        .map((periodKey) => ({ ...cell, cellId: `cell_${idx + 1}`, periodKey, T2M: 1 })),
    ) as unknown as ObservationRow[];
    const sparseRegion: RegionShape = {
      request: {
        temporalResolution: 'daily',
        startDate: '2024-01-01',
        endDate: '2024-01-03',
        latitudeMin: 40,
        latitudeMax: 45,
        longitudeMin: -122,
        longitudeMax: -120,
      },
      summaries: dayKeys.map((periodKey) => ({ periodKey })),
      rows: sparseRows,
    };
    const regSplit = await regionSplit(sparseRegion)(rowsAtMost(30));
    expect(regSplit.splitPlan).toBeDefined();
    expect(regSplit.splitPlan!.groups).toHaveLength(2);
    expect(regSplit.splitPlan!.windows).toHaveLength(3);
    expect(regSplit.splitPlan!.skip).toEqual([[1, 0]]);
    expect(regSplit.splitPlan!.callCount).toBe(5);
    expect(expandSplitPlan(regSplit.splitPlan!)).toEqual(regSplit.calls);

    /** 3. No viable split omits splitPlan. */
    const none = await pointSplit(dailyPt)(() => false);
    expect(none.splitPlan).toBeUndefined();
  });
});

describe('async cancellation and cooperative yielding', () => {
  it('aborts immediately when given an already-aborted AbortSignal', async () => {
    const dataset = point(
      { temporalResolution: 'daily', startDate: '2024-01-01', endDate: '2024-01-10' },
      days('2024-01-01', 10),
    );
    const controller = new AbortController();
    controller.abort();
    let calls = 0;
    await expect(
      pointSplit(dataset)(() => {
        calls++;
        return false;
      }, controller.signal),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(calls).toBe(0);
  });

  it('stops split planning promptly when aborted mid-search and yields to scheduled timers', async () => {
    const dataset = point(
      { temporalResolution: 'daily', startDate: '2024-01-01', endDate: '2024-03-31' },
      days('2024-01-01', 91),
    );
    const controller = new AbortController();
    let checks = 0;
    await expect(
      pointSplit(dataset)((output) => {
        checks++;
        if (checks === 5) controller.abort();
        return rowsAtMost(1)(output);
      }, controller.signal),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(checks).toBeLessThan(20);

    let immediateRan = false;
    let ranDuringPlanning = false;
    setImmediate(() => {
      immediateRan = true;
    });
    const res = await pointSplit(dataset)((output) => {
      if (immediateRan) ranDuringPlanning = true;
      return rowsAtMost(1)(output);
    });
    expect(res.calls).toHaveLength(91);
    expect(ranDuringPlanning).toBe(true);
  });
});

describe('splitRecovery', () => {
  it('names the size, the capacity, the call count, compactSplit option and every changed field', () => {
    expect(
      splitRecovery(366, {
        inlineRows: 140,
        calls: [
          { startDate: '2024-01-01', endDate: '2024-05-01' },
          { startDate: '2024-05-02', endDate: '2024-12-31', selection: {} },
        ],
      }),
    ).toBe(
      'The complete result has 366 rows and at most 140 fit inline in one call. Re-send it as the 2 calls listed in calls, each changing only startDate, endDate and selection and each fitting inline (pass compactSplit: true for a compact factored splitPlan), or use the npm or Docker distribution with CANVAS_PROVIDER_TYPE=duckdb to stage it whole.',
    );
  });

  it('describes splitPlan reconstruction rules (with and without skip) when compact is true', () => {
    const compactNoSkip = splitRecovery(
      366,
      {
        inlineRows: 140,
        calls: [
          { startDate: '2024-01-01', endDate: '2024-05-01' },
          { startDate: '2024-05-02', endDate: '2024-12-31' },
        ],
        splitPlan: {
          callCount: 2,
          groups: [{}],
          windows: [
            { startDate: '2024-01-01', endDate: '2024-05-01' },
            { startDate: '2024-05-02', endDate: '2024-12-31' },
          ],
        },
      },
      true,
    );
    expect(compactNoSkip).toContain('splitPlan.groups');
    expect(compactNoSkip).toContain('splitPlan.windows');
    expect(compactNoSkip).toContain('replacing arrays whole');
    expect(compactNoSkip).not.toContain('splitPlan.skip');

    const compactWithSkip = splitRecovery(
      366,
      {
        inlineRows: 140,
        calls: [{ latitudeMin: 40, startDate: '2024-01-01' }],
        splitPlan: {
          callCount: 1,
          groups: [{ latitudeMin: 40 }],
          windows: [{ startDate: '2024-01-01' }],
          skip: [[0, 1]],
        },
      },
      true,
    );
    expect(compactWithSkip).toContain('splitPlan.skip');
  });

  it('says not even one row fits, and names the levers, when the inline capacity is zero', () => {
    expect(splitRecovery(130, { inlineRows: 0, calls: [] })).toBe(
      'The complete result has 130 rows, and not even one row of this request fits inline with its metadata. Request fewer parameters per call, or fewer sites per call for a comparison, or use the npm or Docker distribution with CANVAS_PROVIDER_TYPE=duckdb to stage it whole.',
    );
  });

  it('says no split fits when there are no calls', () => {
    expect(splitRecovery(260, { inlineRows: 200, calls: [] })).toBe(
      'The complete result has 260 rows and at most 200 fit inline in one call. No split of this request fits inline; request fewer parameters or a smaller window, region or site list, or use the npm or Docker distribution with CANVAS_PROVIDER_TYPE=duckdb to stage it whole.',
    );
  });
});

describe('splitCapacityRecovery', () => {
  it.each([
    [
      false,
      'The complete result has 546 rows and at most 221 fit inline in one call. Re-send it as the 2 calls listed in calls, each changing only startYear and endYear and each fitting inline (pass compactSplit: true for a compact factored splitPlan), or reuse an explicit live canvas_id, or wait for canvas expiry.',
    ],
    [
      true,
      'The complete result has 546 rows and at most 221 fit inline in one call. Re-send it as the 2 calls listed in calls, each changing only startYear and endYear and each fitting inline (pass compactSplit: true for a compact factored splitPlan), or reuse an explicit live canvas_id, drop all tables from a canvas, or wait for canvas expiry.',
    ],
  ])(
    'leads with split calls and gates drop fallback when dropEnabled=%s',
    (dropEnabled, expected) => {
      const recovery = splitCapacityRecovery(
        546,
        {
          inlineRows: 221,
          calls: [
            { startYear: 1984, endYear: 2004 },
            { startYear: 2005, endYear: 2025 },
          ],
        },
        dropEnabled,
      );
      expect(recovery).toBe(expected);
      expect(recovery).not.toContain('CANVAS_PROVIDER_TYPE=duckdb');
    },
  );

  it('describes splitPlan reconstruction rules without duckdb when compact is true', () => {
    const recovery = splitCapacityRecovery(
      546,
      {
        inlineRows: 221,
        calls: [
          { startYear: 1984, endYear: 2004 },
          { startYear: 2005, endYear: 2025 },
        ],
        splitPlan: {
          callCount: 2,
          groups: [{}],
          windows: [
            { startYear: 1984, endYear: 2004 },
            { startYear: 2005, endYear: 2025 },
          ],
        },
      },
      true,
      true,
    );
    expect(recovery).toContain('splitPlan.groups');
    expect(recovery).toContain('splitPlan.windows');
    expect(recovery).toContain('replacing arrays whole');
    expect(recovery).toContain('drop all tables from a canvas');
    expect(recovery).not.toContain('CANVAS_PROVIDER_TYPE=duckdb');
  });

  it.each([
    [false, 'Reuse an explicit live canvas_id, or wait for canvas expiry.'],
    [
      true,
      'Reuse an explicit live canvas_id, drop all tables from a canvas, or wait for canvas expiry.',
    ],
  ])(
    'preserves today recovery string on empty calls when dropEnabled=%s',
    (dropEnabled, expected) => {
      expect(splitCapacityRecovery(400, { inlineRows: 100, calls: [] }, dropEnabled)).toBe(
        expected,
      );
    },
  );
});
