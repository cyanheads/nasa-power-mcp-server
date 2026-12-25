/** @fileoverview Inline-sized request splits planned under a supplied fit rule. @module tests/services/canvas/inline-split */
import { describe, expect, it } from 'vitest';
import {
  type ComparisonShape,
  comparisonSplit,
  pointSplit,
  prefixSplit,
  type RegionShape,
  regionSplit,
  splitCapacityRecovery,
  splitRecovery,
} from '@/services/canvas/inline-split.js';
import type { ObservationRow, PowerDataset } from '@/services/power/types.js';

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
  it('splits a daily window into contiguous, balanced date windows', () => {
    const dataset = point(
      { temporalResolution: 'daily', startDate: '2024-01-01', endDate: '2024-01-10' },
      days('2024-01-01', 10),
    );
    expect(pointSplit(dataset)(rowsAtMost(4))).toEqual({
      inlineRows: 4,
      calls: [
        { startDate: '2024-01-01', endDate: '2024-01-03' },
        { startDate: '2024-01-04', endDate: '2024-01-06' },
        { startDate: '2024-01-07', endDate: '2024-01-10' },
      ],
    });
  });

  it('splits an hourly window by whole days', () => {
    const keys = days('2024-02-28', 3).flatMap((day) =>
      Array.from({ length: 24 }, (_, hour) => `${day}${String(hour).padStart(2, '0')}`),
    );
    const dataset = point(
      { temporalResolution: 'hourly', startDate: '2024-02-28', endDate: '2024-03-01' },
      keys,
    );
    expect(pointSplit(dataset)(rowsAtMost(30))).toEqual({
      inlineRows: 24,
      calls: [
        { startDate: '2024-02-28', endDate: '2024-02-28' },
        { startDate: '2024-02-29', endDate: '2024-02-29' },
        { startDate: '2024-03-01', endDate: '2024-03-01' },
      ],
    });
  });

  it('splits a monthly window by whole years, annual records included', () => {
    const keys = [2019, 2020, 2021].flatMap((year) =>
      Array.from({ length: 13 }, (_, month) => `${year}${String(month + 1).padStart(2, '0')}`),
    );
    const dataset = point({ temporalResolution: 'monthly', startYear: 2019, endYear: 2021 }, keys);
    expect(pointSplit(dataset)(rowsAtMost(20))).toEqual({
      inlineRows: 13,
      calls: [
        { startYear: 2019, endYear: 2019 },
        { startYear: 2020, endYear: 2020 },
        { startYear: 2021, endYear: 2021 },
      ],
    });
  });

  it('splits a climatology too wide for one call into parameter groups, keeping corrections in each', () => {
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
    expect(pointSplit(dataset)(fits)).toEqual({
      inlineRows: 13,
      calls: [
        { selection: { mode: 'parameters', parameters: ['A', 'B'] } },
        { selection: { mode: 'parameters', parameters: ['C', 'D'] } },
      ],
    });
    const verified = seen.filter((output) => output.rows.length && 'PSC' in (output.rows[0] ?? {}));
    expect(verified.length).toBeGreaterThan(0);
  });

  it('returns no calls and the whole row count when the result already fits', () => {
    const dataset = point(
      { temporalResolution: 'daily', startDate: '2024-01-01', endDate: '2024-01-10' },
      days('2024-01-01', 10),
    );
    expect(pointSplit(dataset)(() => true)).toEqual({ inlineRows: 10, calls: [] });
  });

  it('returns no calls and zero capacity when not even one row fits', () => {
    const dataset = point(
      { temporalResolution: 'daily', startDate: '2024-01-01', endDate: '2024-01-10' },
      days('2024-01-01', 10),
    );
    expect(pointSplit(dataset)(() => false)).toEqual({ inlineRows: 0, calls: [] });
  });
});

describe('prefixSplit', () => {
  it('reports the largest inline row prefix and no calls', () => {
    const dataset = point({ temporalResolution: 'daily' }, days('2024-01-01', 10));
    expect(prefixSplit(dataset)(rowsAtMost(7))).toEqual({ inlineRows: 7, calls: [] });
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

  it('tiles a region into the smallest grid of sub-boxes at least 2° per axis that fits', () => {
    const dataset = region(box);
    /**
     * 13 latitudes (40 to 46) × 10 longitudes (−123.75 to −118.125) × 13 periods. The 1×2 and 2×1
     * tilings leave a tile over 600 rows; 1×3 and 3×1 would cut a part narrower than 2°.
     */
    expect(dataset.rows).toHaveLength(1690);
    const split = regionSplit(dataset)(rowsAtMost(600));
    /**
     * Adjacent tiles share an interior bound at the midpoint between their neighboring cells
     * (42.5 | 43 latitude, −121.25 | −120.625 longitude); the outer tiles keep the box edges.
     */
    expect(split).toEqual({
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

  it('cuts an off-grid box between its cells, keeping each tile at least 2°', () => {
    /** 10 latitudes (40.5 to 45) × 4 longitudes (−121.875 to −120); longitude spans only 2°. */
    const dataset = region({
      latitudeMin: 40.2,
      latitudeMax: 45.2,
      longitudeMin: -122,
      longitudeMax: -120,
    });
    expect(dataset.rows).toHaveLength(520);
    const split = regionSplit(dataset)(rowsAtMost(300));
    expect(split).toEqual({
      inlineRows: 260,
      calls: [
        { latitudeMin: 40.2, latitudeMax: 42.75, longitudeMin: -122, longitudeMax: -120 },
        { latitudeMin: 42.75, latitudeMax: 45.2, longitudeMin: -122, longitudeMax: -120 },
      ],
    });
    expect(holders(dataset.cells, split.calls)).toEqual(dataset.cells.map(() => 1));
  });

  it('cuts at the midpoint between cells where cutting on a cell would leave a side under 2°', () => {
    /** 9 latitudes (40.5 to 44.5): the cut between 42 and 42.5 gives 40.2–42.25 and 42.25–44.7. */
    const dataset = region({
      latitudeMin: 40.2,
      latitudeMax: 44.7,
      longitudeMin: -122,
      longitudeMax: -120,
    });
    expect(dataset.rows).toHaveLength(468);
    const split = regionSplit(dataset)(rowsAtMost(300));
    expect(split).toEqual({
      inlineRows: 260,
      calls: [
        { latitudeMin: 40.2, latitudeMax: 42.25, longitudeMin: -122, longitudeMax: -120 },
        { latitudeMin: 42.25, latitudeMax: 44.7, longitudeMin: -122, longitudeMax: -120 },
      ],
    });
    expect(holders(dataset.cells, split.calls)).toEqual(dataset.cells.map(() => 1));
  });

  it('splits a box on the 1° solar grid at the midpoint between cell centers', () => {
    /** 5 latitudes (40.5 to 44.5) × 4 longitudes (−121.5 to −118.5) × 13 periods. */
    const dataset = region(
      { latitudeMin: 40, latitudeMax: 44.9, longitudeMin: -122, longitudeMax: -118 },
      'solar',
    );
    expect(dataset.rows).toHaveLength(260);
    const split = regionSplit(dataset)(rowsAtMost(181));
    expect(split).toEqual({
      inlineRows: 130,
      calls: [
        { latitudeMin: 40, latitudeMax: 44.9, longitudeMin: -122, longitudeMax: -120 },
        { latitudeMin: 40, latitudeMax: 44.9, longitudeMin: -120, longitudeMax: -118 },
      ],
    });
    expect(holders(dataset.cells, split.calls)).toEqual(dataset.cells.map(() => 1));
  });

  it('does not cut an axis whose midpoint parts would drop below 2°, even when the span is at least 4°', () => {
    /** 4 latitudes (40.5 to 43.5) on the 1° grid: the only cut, at 42, leaves 40.2–42 (1.8°). */
    const dataset = region(
      { latitudeMin: 40.2, latitudeMax: 44.2, longitudeMin: -122, longitudeMax: -120 },
      'solar',
    );
    expect(dataset.rows).toHaveLength(104);
    expect(regionSplit(dataset)(rowsAtMost(60))).toEqual({ inlineRows: 60, calls: [] });
  });

  it('does not cut an axis with fewer returned coordinates than parts', () => {
    /** A 4° latitude span whose rows hold one latitude (42) × 4 longitudes: no latitude cut exists. */
    const dataset = region({
      latitudeMin: 40,
      latitudeMax: 44,
      longitudeMin: -122,
      longitudeMax: -120,
    });
    dataset.rows = dataset.rows.filter((row) => row.latitude === 42);
    expect(dataset.rows).toHaveLength(52);
    expect(regionSplit(dataset)(rowsAtMost(30))).toEqual({ inlineRows: 30, calls: [] });
  });

  it('never offers a tile narrower than 2°, so a minimal box that does not fit has no split', () => {
    const dataset = region({
      latitudeMin: 40,
      latitudeMax: 42,
      longitudeMin: -122,
      longitudeMax: -120,
    });
    expect(dataset.rows).toHaveLength(260);
    expect(regionSplit(dataset)(rowsAtMost(200))).toEqual({ inlineRows: 200, calls: [] });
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
  it('splits sites into contiguous groups of at least two in input order', () => {
    const dataset = comparison(5);
    expect(comparisonSplit(dataset)(rowsAtMost(40))).toEqual({
      inlineRows: 39,
      calls: [
        { locations: dataset.request.locations.slice(0, 2) },
        { locations: dataset.request.locations.slice(2) },
      ],
    });
  });

  it('never offers a single-site group, so five sites whose pairs do not fit have no split', () => {
    expect(comparisonSplit(comparison(5))(rowsAtMost(30))).toEqual({ inlineRows: 30, calls: [] });
  });

  it('sizes each re-sent part of a deferred comparison without deferredLocations, as that call returns', () => {
    const dataset = {
      ...comparison(5),
      deferredLocations: [{ latitude: 9, longitude: 9, label: 'site 9' }],
    };
    const seen: object[] = [];
    const fits = (output: object) => {
      seen.push(output);
      return rowsAtMost(40)(output);
    };
    expect(comparisonSplit(dataset)(fits).calls).toHaveLength(2);
    expect(seen.length).toBeGreaterThan(0);
    for (const output of seen) expect(output).not.toHaveProperty('deferredLocations');
  });

  it("keeps one shared-grid-cell entry per location set, limited to each part's own sites", () => {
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
    expect(comparisonSplit(dataset)(fits).calls).toEqual([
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
});

describe('splitRecovery', () => {
  it('names the size, the capacity, the call count and every changed field', () => {
    expect(
      splitRecovery(366, {
        inlineRows: 140,
        calls: [
          { startDate: '2024-01-01', endDate: '2024-05-01' },
          { startDate: '2024-05-02', endDate: '2024-12-31', selection: {} },
        ],
      }),
    ).toBe(
      'The complete result has 366 rows and at most 140 fit inline in one call. Re-send it as the 2 calls listed in calls, each changing only startDate, endDate and selection and each fitting inline, or use the npm or Docker distribution with CANVAS_PROVIDER_TYPE=duckdb to stage it whole.',
    );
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
      'The complete result has 546 rows and at most 221 fit inline in one call. Re-send it as the 2 calls listed in calls, each changing only startYear and endYear and each fitting inline, or reuse an explicit live canvas_id, or wait for canvas expiry.',
    ],
    [
      true,
      'The complete result has 546 rows and at most 221 fit inline in one call. Re-send it as the 2 calls listed in calls, each changing only startYear and endYear and each fitting inline, or reuse an explicit live canvas_id, drop all tables from a canvas, or wait for canvas expiry.',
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
