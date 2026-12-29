/** @fileoverview Geographic contracts through the real HTTP and presentation seams. @module tests/mcp-server/tools/nasa-power-geographic */

import { readFile } from 'node:fs/promises';
import {
  createInMemoryStorage,
  createMockContext,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { POWER_LIMITS } from '@/config/server-config.js';
import { ComparisonOutputSchema } from '@/mcp-server/tools/definitions/comparison-contracts.js';
import { compareLocationsTool } from '@/mcp-server/tools/definitions/nasa-power-compare-locations.tool.js';
import { getRegionTool } from '@/mcp-server/tools/definitions/nasa-power-get-region.tool.js';
import { formatFaithfully } from '@/services/canvas/format.js';
import { initCanvasService } from '@/services/canvas/index.js';
import type { SplitPlan } from '@/services/canvas/inline-split.js';
import {
  assertDatasetBounds,
  initPowerService,
  normalizePoint,
  normalizeRegion,
  type ObservationRow,
  PointPayloadSchema,
  PowerDatasetSchema,
  PowerRequestSchema,
  RegionPayloadSchema,
  RegionRequestSchema,
} from '@/services/power/index.js';
import { fakePower } from '../../fake-power.js';
import { markdownText } from '../../markdown-text.js';
import { nativeFixture } from '../../services/canvas/fixture.js';
import { sizedRefusal } from '../../sized-refusal.js';

const selection = { mode: 'parameters' as const, parameters: ['T2M'] };
const label = 'site\n**literal** | ``` https://example.com/site';
const locations = Array.from({ length: 3 }, (_, i) => ({
  latitude: 40 + i,
  longitude: -120,
  label,
}));
const region = {
  latitudeMin: 40,
  latitudeMax: 42,
  longitudeMin: -122,
  longitudeMax: -120,
  parameter: 'T2M',
  startDate: '2024-01-01',
  endDate: '2024-01-02',
};
function feature(series: Record<string, Record<string, number | string>>, latitude = 40) {
  return {
    type: 'Feature',
    geometry: { type: 'Point', coordinates: [-120, latitude, 10] },
    properties: { parameter: series },
  };
}
function point(
  series: Record<string, number> = { JAN: 1, FEB: 3, DEC: 5, ANN: 20 },
  units: string | undefined = 'C',
) {
  return {
    ...feature({ T2M: series }),
    header: { fill_value: -999, sources: ['https://example.com/source'] },
    parameters: { T2M: units === undefined ? {} : { units } },
  };
}
type WireResult = Awaited<ReturnType<typeof runToolContract>>;
const text = (result: WireResult) =>
  result.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('\n');
const runRaw = <T extends Parameters<typeof runToolContract>[0]>(tool: T, args: unknown) =>
  runToolContract(tool, args as Parameters<typeof runToolContract<T>>[1]);
async function settle<T>(promise: Promise<T>): Promise<T> {
  await vi.advanceTimersByTimeAsync(30_000);
  return promise;
}
function failure(result: WireResult, reason: string) {
  expect(result.isError).toBe(true);
  expect(result.structuredContent).toMatchObject({
    error: { data: { reason, recovery: { hint: expect.any(String) } } },
  });
  const error = result.structuredContent as { error: { data: { recovery: { hint: string } } } };
  expect(text(result)).toContain(reason);
  expect(text(result)).toContain(error.error.data.recovery.hint);
}

describe('geographic HTTP contracts', () => {
  let source: ReturnType<typeof initPowerService>;
  let canvas: ReturnType<typeof initCanvasService>;
  let reply: (url: URL) => Response;
  const fetcher = vi.fn<typeof fetch>(async (url) => {
    const parsed = new URL(String(url));
    /** POWER lists GDD10 and the hour-extreme group at every non-hourly resolution. */
    if (parsed.pathname.endsWith('/parameters'))
      return Response.json(
        Object.fromEntries(
          [
            'T2M',
            'T2M_MAX',
            'T2M_MAX_AVG',
            'RH2M',
            'T_ZONES',
            'TM_ZONES',
            'H_ZONES',
            'CD_DB_EXTREME_MAX_05',
            'PRECTOT',
            'PRECTOTCORR',
            'GDD10',
            'ALLSKY_SFC_SW_DWN_HR_MAX',
            'ALLSKY_SFC_SW_DWN_HR',
            'ALLSKY_SFC_SW_DWN_HR_MIN',
            'SI_TRACKER_AVG',
            'SI_TILTED_AVG',
            'SI_TILTED_MIN',
            'SI_TILTED_MAX',
            'IMERG_PRECTOT',
            'SFMC',
            'ALLSKY_SFC_SW_DNI',
            'NO2_TROP_VCD',
          ].map((code) => [code, {}]),
        ),
      );
    if (parsed.pathname.endsWith('/configuration'))
      return Response.json({ settings: { start: '1981-01-01', end: '2025-12-31' } });
    return reply(parsed);
  });
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-19T00:00:00Z'));
    reply = () => Response.json(point());
    fetcher.mockClear();
    source = initPowerService({
      fetch: fetcher,
      config: { maxCanvasesPerProcess: 8, dataframeDropEnabled: false },
    });
    canvas = initCanvasService({
      storage: createInMemoryStorage(),
      config: { maxCanvasesPerProcess: 8, dataframeDropEnabled: false },
    });
  });
  afterEach(async () => {
    source.dispose();
    await canvas.shutdown();
    vi.useRealTimers();
  });
  const observations = () =>
    fetcher.mock.calls.filter(([url]) => /\/(point|regional)\?/.test(String(url)));

  it.each(['T_ZONES', 'TM_ZONES', 'H_ZONES'])(
    'excludes %s from comparison arithmetic and rejects explicit numeric sorting',
    async (code) => {
      reply = () =>
        Response.json({
          ...feature({ [code]: { JAN: 22, FEB: 61, ANN: 34 } }),
          parameters: { [code]: { units: 'zones' } },
        });
      const args = {
        locations,
        selection: { mode: 'parameters', parameters: [code] },
        community: 'SB',
      };
      const result = await settle(runRaw(compareLocationsTool, args));
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({
        parameters: [{ code, units: 'zones', valueKind: 'categorical' }],
        summaries: [],
        locations: [
          { summaries: [], sortMetric: null },
          { summaries: [], sortMetric: null },
          { summaries: [], sortMetric: null },
        ],
      });
      expect(text(result)).toContain('categorical');
      expect(markdownText(text(result)).match(/\bzones\b/g)).toHaveLength(4);
      failure(
        await settle(
          runRaw(compareLocationsTool, { ...args, sort: { parameter: code, direction: 'asc' } }),
        ),
        'unsupported_parameter',
      );
    },
  );

  it.each(['mismatch', 'missing'])(
    'keeps categorical units per location when shared units are %s',
    async (mode) => {
      reply = (url) =>
        Response.json({
          ...feature({ TM_ZONES: { ANN: 34 } }),
          parameters: {
            TM_ZONES:
              url.searchParams.get('latitude') === '40'
                ? { units: 'zones' }
                : mode === 'mismatch'
                  ? { units: 'classes' }
                  : {},
          },
        });
      const result = await settle(
        runRaw(compareLocationsTool, {
          locations,
          selection: { mode: 'parameters', parameters: ['TM_ZONES'] },
          community: 'SB',
        }),
      );
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).not.toHaveProperty('parameters.0.units');
      expect(result.structuredContent).toHaveProperty('locations.0.parameters.0.units', 'zones');
      expect(markdownText(text(result)).match(/\bzones\b/g)).toHaveLength(1);
      if (mode === 'mismatch') {
        expect(result.structuredContent).toHaveProperty(
          'locations.1.parameters.0.units',
          'classes',
        );
        expect(markdownText(text(result)).match(/\bclasses\b/g)).toHaveLength(2);
      } else {
        expect(result.structuredContent).not.toHaveProperty('locations.1.parameters.0.units');
      }
    },
  );

  it('preserves shared orientation units independently of numeric comparability', async () => {
    reply = () =>
      Response.json({
        ...feature({
          SI_TILTED_AVG_OPTIMAL_ANG: { ANN: 20 },
          SI_TILTED_AVG_OPTIMAL_ANG_ORT: { ANN: 'S' },
        }),
        parameters: {
          SI_TILTED_AVG_OPTIMAL_ANG: { units: 'degrees' },
          SI_TILTED_AVG_OPTIMAL_ANG_ORT: { units: 'N/S Orientation' },
        },
      });
    const result = await settle(
      runRaw(compareLocationsTool, {
        locations,
        selection: { mode: 'parameters', parameters: ['SI_EF_TILTED_SURFACE'] },
      }),
    );
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      comparable: true,
      parameters: [
        { code: 'SI_TILTED_AVG_OPTIMAL_ANG', units: 'degrees', valueKind: 'number' },
        {
          code: 'SI_TILTED_AVG_OPTIMAL_ANG_ORT',
          units: 'N/S Orientation',
          valueKind: 'orientation',
        },
      ],
    });
    expect(markdownText(text(result)).match(/N\/S Orientation/g)).toHaveLength(4);
  });

  it.each([
    ['monthly', { startYear: 2023, endYear: 2023 }],
    ['climatology', {}],
  ] as const)(
    'rejects a %s GDD10 region on both surfaces before any request',
    async (temporalResolution, window) => {
      const { startDate: _start, endDate: _end, parameter: _parameter, ...bounds } = region;
      const result = await settle(
        runRaw(getRegionTool, { ...bounds, temporalResolution, ...window, parameter: 'GDD10' }),
      );
      failure(result, 'unsupported_parameter');
      expect(result.structuredContent).toMatchObject({
        error: {
          data: { parameters: ['GDD10'], recovery: { hint: expect.stringContaining('daily') } },
        },
      });
      expect(fetcher).not.toHaveBeenCalled();
    },
  );
  it('rejects a GDD10 climatology comparison on both surfaces before any request', async () => {
    const result = await settle(
      runRaw(compareLocationsTool, {
        locations,
        selection: { mode: 'parameters', parameters: ['T2M', 'GDD10'] },
      }),
    );
    failure(result, 'unsupported_parameter');
    expect(result.structuredContent).toMatchObject({ error: { data: { parameters: ['GDD10'] } } });
    expect(fetcher).not.toHaveBeenCalled();
  });
  it('reports a returned regional hour-extreme group under expansions on both surfaces', async () => {
    const members = ['ALLSKY_SFC_SW_DWN_00_MAX', 'ALLSKY_SFC_SW_DWN_12_MAX'];
    reply = () =>
      Response.json({
        type: 'FeatureCollection',
        features: [40, 41].map((latitude) =>
          feature(
            Object.fromEntries(members.map((code) => [code, { JAN: latitude, ANN: 2 }])),
            latitude,
          ),
        ),
        parameters: Object.fromEntries(members.map((code) => [code, { units: 'MJ/m^2/day' }])),
      });
    const { startDate: _start, endDate: _end, parameter: _parameter, ...bounds } = region;
    const result = await settle(
      runRaw(getRegionTool, {
        ...bounds,
        temporalResolution: 'climatology',
        parameter: 'ALLSKY_SFC_SW_DWN_HR_MAX',
      }),
    );
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      expansions: { ALLSKY_SFC_SW_DWN_HR_MAX: members },
      omittedParameters: [],
    });
    expect(text(result)).not.toContain('[` code `, ` messages `]');
    for (const code of members) expect(text(result)).toContain(code);
  });
  it('reports each location tracker group under expansions on both surfaces', async () => {
    const members = ['SI_TRACKER_AVG_DUAL', 'SI_TRACKER_AVG_VSAT'];
    reply = () =>
      Response.json({
        ...feature(Object.fromEntries(members.map((code) => [code, { JAN: 1, ANN: 2 }]))),
        parameters: Object.fromEntries(members.map((code) => [code, { units: 'kW-hr/m^2/day' }])),
      });
    const result = await settle(
      runRaw(compareLocationsTool, {
        locations,
        selection: { mode: 'parameters', parameters: ['SI_TRACKER_AVG'] },
      }),
    );
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      locations: locations.map(() => ({
        expansions: { SI_TRACKER_AVG: members },
        omittedParameters: [],
      })),
    });
    /** The omission record header renders only when a location reports an omitted code. */
    expect(text(result)).not.toContain('[` code `, ` messages `]');
    for (const code of members) expect(text(result)).toContain(code);
  });
  it('preserves the precomputed regional climatology period without a requested year window', async () => {
    reply = () =>
      Response.json({
        type: 'FeatureCollection',
        features: [feature({ T2M: { JAN: 2, ANN: 3 } })],
        header: { start: '20010101', end: '20251231' },
        messages: ['Precomputed climatology'],
      });
    const { startDate: _start, endDate: _end, ...bounds } = region;
    const result = await settle(
      runRaw(getRegionTool, { ...bounds, temporalResolution: 'climatology' }),
    );
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      metadata: {
        reportedStart: '20010101',
        reportedEnd: '20251231',
        messages: ['Precomputed climatology'],
      },
    });
    expect(text(result)).toContain('20010101');
    expect(text(result)).toContain('20251231');
  });

  it.each([{ startYear: 1991 }, { endYear: 2020 }, { startYear: 1991, endYear: 2020 }])(
    'rejects unsupported regional climatology years before any upstream request: %j',
    async (years) => {
      reply = () => Response.json({ type: 'FeatureCollection', features: [] });
      const { startDate: _start, endDate: _end, ...bounds } = region;
      const result = await settle(
        runRaw(getRegionTool, { ...bounds, temporalResolution: 'climatology', ...years }),
      );
      expect(result.isError).toBe(true);
      expect(text(result)).toContain('nasa_power_get_climatology');
      expect(fetcher).not.toHaveBeenCalled();
    },
  );

  it('preserves normalized comparison and per-location request echoes after duplicate selection repair', async () => {
    const result = await settle(
      runRaw(compareLocationsTool, {
        locations,
        selection: { mode: 'parameters', parameters: ['t2m', 'T2M'] },
        community: 'AG',
        units: 'imperial',
        timeStandard: 'UTC',
        startYear: 2001,
        endYear: 2020,
        sort: { parameter: 'T2M', direction: 'desc' },
      }),
    );
    expect(result.isError).not.toBe(true);
    const request = {
      temporalResolution: 'climatology',
      selection,
      community: 'AG',
      units: 'imperial',
      timeStandard: 'UTC',
      startYear: 2001,
      endYear: 2020,
    };
    expect(result.structuredContent).toMatchObject({
      request: { ...request, locations, sort: { parameter: 'T2M', direction: 'desc' } },
      locations: locations.map(({ latitude, longitude }) => ({
        request: { ...request, latitude, longitude },
      })),
    });
    for (const value of [
      'startYear',
      '2001',
      'endYear',
      '2020',
      'imperial',
      'UTC',
      'request',
      'selection',
    ])
      expect(text(result)).toContain(value);
    for (const [url] of observations())
      expect(new URL(String(url)).searchParams.get('parameters')).toBe('T2M');
  });

  it('retains all native cells and per-period sparse statistics, including empty cells', async () => {
    reply = () =>
      Response.json({
        type: 'FeatureCollection',
        features: [
          feature({ T2M: { '20240101': 0, '20240102': 8 } }),
          feature({ T2M: { '20240101': 4, '20240102': -999 } }, 41),
          feature({}, 42),
        ],
        header: { fill_value: -999 },
        parameters: { T2M: { units: 'C' } },
      });
    const result = await settle(runRaw(getRegionTool, region));
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      cellCount: 3,
      rowCount: 4,
      dataset: null,
      rows: [
        { cellId: 'cell_1', T2M: 0 },
        { cellId: 'cell_1', T2M: 8 },
        { cellId: 'cell_2', T2M: 4 },
        { cellId: 'cell_2', T2M: null },
      ],
      summaries: [
        { periodKey: '20240101', validCellCount: 2, missingCellCount: 1, min: 0, mean: 2, max: 4 },
        { periodKey: '20240102', validCellCount: 1, missingCellCount: 2, mean: 8 },
      ],
    });
    for (const value of ['cell_1', 'cell_2', 'missingCellCount', '20240102'])
      expect(text(result)).toContain(value);
  });
  it('returns an empty native grid without manufacturing observations', async () => {
    reply = () => Response.json({ type: 'FeatureCollection', features: [] });
    const result = await settle(runRaw(getRegionTool, region));
    expect(result.structuredContent).toMatchObject({
      cellCount: 0,
      rowCount: 0,
      rows: [],
      summaries: [],
      dataset: null,
    });
    expect(text(result)).toContain('cellCount');
  });
  it.each([1.99, 10.01, -2])(
    'rejects invalid regional span %s before any network request',
    async (span) => {
      failure(
        await settle(runRaw(getRegionTool, { ...region, latitudeMax: 40 + span })),
        'invalid_region',
      );
      expect(fetcher).not.toHaveBeenCalled();
    },
  );
  it('rejects antimeridian wrapping and multiple parameter input', async () => {
    failure(
      await settle(runRaw(getRegionTool, { ...region, longitudeMin: 179, longitudeMax: -179 })),
      'invalid_region',
    );
    expect((await runRaw(getRegionTool, { ...region, parameter: ['T2M', 'RH2M'] })).isError).toBe(
      true,
    );
    expect(fetcher).not.toHaveBeenCalled();
  });
  it.each([
    [
      'WSC',
      'Request WS10M or WS50M for the region, or use nasa_power_get_timeseries or nasa_power_get_climatology with windElevation and windSurface at a point.',
    ],
    [
      'PSC',
      'Request PS for the region, or use nasa_power_get_timeseries or nasa_power_get_climatology with siteElevation at a point.',
    ],
  ])(
    'refuses regional %s with a regional recovery on both surfaces before any request',
    async (parameter, hint) => {
      const result = await settle(runRaw(getRegionTool, { ...region, parameter }));
      failure(result, 'invalid_correction');
      const message = `Regional requests do not support ${parameter}, a point-only correction.`;
      expect(result.structuredContent).toMatchObject({
        error: { message, data: { recovery: { hint } } },
      });
      expect(markdownText(text(result))).toContain(`Error: ${message}`);
      expect(markdownText(text(result))).toContain(`Recovery: ${hint}`);
      expect(fetcher).not.toHaveBeenCalled();
    },
  );
  it('declares the regional recoveries in the region contract', () => {
    const recovery = (reason: string) =>
      getRegionTool.errors?.find((entry) => entry.reason === reason)?.recovery;
    expect(recovery('invalid_window')).toBe(
      'Resend the request with dates or years inside the range this error states.',
    );
    expect(recovery('invalid_correction')).toBe(
      'Request WS10M or WS50M instead of WSC, or PS instead of PSC, for the region; corrected values need nasa_power_get_timeseries or nasa_power_get_climatology at a point.',
    );
  });
  it.each([2, 10])('accepts inclusive regional span %s', async (span) => {
    reply = () => Response.json({ type: 'FeatureCollection', features: [] });
    expect(
      (
        await settle(
          runRaw(getRegionTool, { ...region, latitudeMax: 40 + span, longitudeMax: -122 + span }),
        )
      ).isError,
    ).not.toBe(true);
  });
  it('defaults to climatology and preserves duplicate multiline labels and input identities on both paths', async () => {
    const result = await settle(runRaw(compareLocationsTool, { locations, selection }));
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      request: { temporalResolution: 'climatology' },
      locations: locations.map((item, i) => ({ ...item, locationId: `location_${i + 1}` })),
      partial: false,
      comparable: true,
      possibleSharedGridCell: [
        { parameters: ['T2M'], locations: ['location_1', 'location_2', 'location_3'] },
      ],
      summaries: expect.arrayContaining([
        expect.objectContaining({
          bucket: 'annual',
          method: 'source_annual',
          expectedPeriods: 1,
          complete: true,
          mean: 20,
        }),
        expect.objectContaining({ bucket: 'DJF', mean: 3, expectedPeriods: 3, complete: true }),
      ]),
    });
    expect(text(result)).toContain(label);
    expect(text(result)).toContain('[https://example.com/source](<https://example.com/source>)');
    expect(text(result)).toContain('location_3');
  });

  describe('possibleSharedGridCell', () => {
    type Series = Record<string, Record<string, number | string>>;
    /** One point response: `series` per code, `units` per code, the meteorology cell's elevation. */
    const site = (series: Series, units: Record<string, string>, elevation = 10) => ({
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [-120, 40, elevation] },
      properties: { parameter: series },
      header: { fill_value: -999 },
      parameters: Object.fromEntries(
        Object.entries(units).map(([code, unit]) => [code, { units: unit }]),
      ),
    });
    const climatology = (jan: number, feb: number, ann: number) => ({
      JAN: jan,
      FEB: feb,
      ANN: ann,
    });
    const sites = (count: number) =>
      Array.from({ length: count }, (_, i) => ({
        latitude: 40 + i,
        longitude: -120,
        label: `s${i}`,
      }));
    const at = (url: URL) => Number(url.searchParams.get('latitude')) - 40;
    const both = { mode: 'parameters', parameters: ['T2M', 'RH2M'] };
    const groups = (result: WireResult) =>
      (result.structuredContent as { possibleSharedGridCell: unknown }).possibleSharedGridCell;

    it('groups per parameter when sites share one grid but not the other, ignoring elevation', async () => {
      /** Sites 1 and 3 share a T2M cell at different elevations; sites 2 and 4 share an RH2M cell. */
      reply = (url) => {
        const i = at(url);
        return Response.json(
          site(
            {
              T2M: i % 2 === 0 ? climatology(1, 2, 3) : climatology(4 + i, 5, 6),
              RH2M: i % 2 === 1 ? climatology(10, 20, 30) : climatology(11 + i, 21, 31),
            },
            { T2M: 'C', RH2M: '%' },
            i === 2 ? 2413 : 1801,
          ),
        );
      };
      const result = await settle(
        runRaw(compareLocationsTool, { locations: sites(4), selection: both }),
      );
      expect(result.isError).not.toBe(true);
      /** Ordered by first location before parameter order, which puts RH2M first. */
      expect(groups(result)).toEqual([
        { parameters: ['T2M'], locations: ['location_1', 'location_3'] },
        { parameters: ['RH2M'], locations: ['location_2', 'location_4'] },
      ]);
      expect(markdownText(text(result))).toContain(
        'possibleSharedGridCell: Records with ordered columns [parameters, locations]\n[\n[[T2M], [location_1, location_3]],\n[[RH2M], [location_2, location_4]]\n]',
      );
    });

    it('keeps trailing fill in place and lists parameters with one location set in response order', async () => {
      /** A window reaching POWER's release latency: the last two days are fill at every site. */
      const daily = (offset: number) =>
        Object.fromEntries(
          ['20240101', '20240102', '20240103', '20240104', '20240105'].map((key, day) => [
            key,
            day > 2 ? -999 : offset + day,
          ]),
        );
      reply = (url) =>
        Response.json(
          site({ T2M: daily(1), RH2M: daily(50) }, { T2M: at(url) === 2 ? 'F' : 'C', RH2M: '%' }),
        );
      const result = await settle(
        runRaw(compareLocationsTool, {
          temporalResolution: 'daily',
          startDate: '2024-01-01',
          endDate: '2024-01-05',
          locations: sites(3),
          selection: both,
        }),
      );
      expect(result.isError).not.toBe(true);
      /** Site 3 reports T2M in other units, so it shares only RH2M. */
      expect(groups(result)).toEqual([
        { parameters: ['RH2M'], locations: ['location_1', 'location_2', 'location_3'] },
        { parameters: ['T2M'], locations: ['location_1', 'location_2'] },
      ]);
    });

    it('sits a site out of a parameter it did not return and orders ties by parameter', async () => {
      reply = (url) =>
        Response.json(
          at(url) === 1
            ? site({ T2M: climatology(1, 2, 3) }, { T2M: 'C' })
            : site(
                { T2M: climatology(1, 2, 3), RH2M: climatology(10, 20, 30) },
                { T2M: 'C', RH2M: '%' },
              ),
        );
      const result = await settle(
        runRaw(compareLocationsTool, { locations: sites(3), selection: both }),
      );
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({
        locations: [{}, { omittedParameters: [{ code: 'RH2M' }] }, {}],
      });
      expect(groups(result)).toEqual([
        { parameters: ['RH2M'], locations: ['location_1', 'location_3'] },
        { parameters: ['T2M'], locations: ['location_1', 'location_2', 'location_3'] },
      ]);
    });

    it.each([
      ['constant (a dry spell of zeros)', climatology(0, 0, 0)],
      ['all fill', climatology(-999, -999, -999)],
      ['one valid value', climatology(-999, 7, -999)],
    ])('does not group two different cells whose series is %s', async (_shape, shared) => {
      reply = (url) =>
        Response.json(
          site({ T2M: shared, RH2M: climatology(at(url), 20, 30) }, { T2M: 'C', RH2M: '%' }),
        );
      const result = await settle(
        runRaw(compareLocationsTool, { locations: sites(2), selection: both }),
      );
      expect(result.isError).not.toBe(true);
      expect(groups(result)).toEqual([]);
    });

    it.each([
      [
        'valid values match but whose fill falls in different months',
        { JAN: 1, FEB: 2, MAR: -999, ANN: 3 },
        { JAN: 1, FEB: -999, MAR: 2, ANN: 3 },
      ],
      [
        'values match under different period keys',
        { JAN: 1, FEB: 2, ANN: 3 },
        { JAN: 1, MAR: 2, ANN: 3 },
      ],
    ])('does not group two sites whose %s', async (_shape, first, second) => {
      reply = (url) => Response.json(site({ T2M: at(url) === 0 ? first : second }, { T2M: 'C' }));
      const result = await settle(runRaw(compareLocationsTool, { locations: sites(2), selection }));
      expect(result.isError).not.toBe(true);
      expect(groups(result)).toEqual([]);
    });

    it('leaves categorical and orientation columns out of the groups', async () => {
      /** Identical zone codes and orientations at every site; the numeric angle differs by site. */
      reply = (url) =>
        Response.json(
          site(
            {
              T_ZONES: climatology(22, 61, 34),
              SI_TILTED_AVG_OPTIMAL_ANG: climatology(at(url), 30, 40),
              SI_TILTED_AVG_OPTIMAL_ANG_ORT: { JAN: 'S', FEB: 'N', ANN: 'S' },
            },
            {
              T_ZONES: 'zones',
              SI_TILTED_AVG_OPTIMAL_ANG: 'degrees',
              SI_TILTED_AVG_OPTIMAL_ANG_ORT: 'N/S Orientation',
            },
          ),
        );
      const result = await settle(
        runRaw(compareLocationsTool, {
          locations: sites(2),
          selection: { mode: 'parameters', parameters: ['T_ZONES', 'SI_EF_TILTED_SURFACE'] },
          community: 'SB',
        }),
      );
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({
        parameters: [
          { code: 'SI_TILTED_AVG_OPTIMAL_ANG', valueKind: 'number' },
          { code: 'SI_TILTED_AVG_OPTIMAL_ANG_ORT', valueKind: 'orientation' },
          { code: 'T_ZONES', valueKind: 'categorical' },
        ],
      });
      expect(groups(result)).toEqual([]);
    });
  });
  it.each([
    [
      'daily',
      { startDate: '2024-02-28', endDate: '2024-03-01' },
      { '20240228': 2, '20240229': 4, '20240301': 6 },
      366,
      3,
      'observation_mean',
    ],
    [
      'hourly',
      { startDate: '2024-02-29', endDate: '2024-02-29' },
      { '2024022900': 2, '2024022901': 4 },
      8784,
      2,
      'observation_mean',
    ],
    [
      'monthly',
      { startYear: 2024, endYear: 2024 },
      { '202401': 2, '202402': 4, '202413': 90 },
      1,
      1,
      'source_annual',
    ],
  ] as const)(
    'calculates %s annual and seasonal completeness without imputation',
    async (temporalResolution, window, series, expectedPeriods, includedPeriods, method) => {
      reply = () => Response.json(point(series));
      const result = await settle(
        runRaw(compareLocationsTool, {
          locations: locations.slice(0, 2),
          selection,
          temporalResolution,
          ...window,
        }),
      );
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({
        summaries: expect.arrayContaining([
          expect.objectContaining({
            locationId: 'location_1',
            bucket: 'annual',
            year: 2024,
            expectedPeriods,
            includedPeriods,
            method,
            complete: temporalResolution === 'monthly',
            windowClipped: temporalResolution !== 'monthly',
          }),
          expect.objectContaining({
            locationId: 'location_1',
            bucket: 'DJF',
            expectedPeriods:
              temporalResolution === 'monthly' ? 3 : temporalResolution === 'hourly' ? 2184 : 91,
            windowClipped: true,
            complete: false,
          }),
        ]),
      });
      for (const key of ['expectedPeriods', 'includedPeriods', method, 'windowClipped'])
        expect(text(result)).toContain(key);
    },
  );
  describe('expanded sort members (#71)', () => {
    const group = 'SI_EF_TILTED_SURFACE';
    const optimal = 'SI_TILTED_AVG_OPTIMAL';
    const orientation = 'SI_TILTED_AVG_OPTIMAL_ANG_ORT';
    function compare(code: string, parameter?: string) {
      return settle(
        runRaw(compareLocationsTool, {
          locations,
          selection: { mode: 'parameters', parameters: [code] },
          ...(parameter && { sort: { parameter, direction: 'desc' } }),
        }),
      );
    }
    function expanded(member: string, annual: number, units = 'kW-hr/m^2/day') {
      return Response.json({
        ...point(),
        ...feature({ [member]: { JAN: 9, ANN: annual }, [orientation]: { ANN: 'S' } }),
        parameters: { [member]: { units }, [orientation]: { units: 'N/S Orientation' } },
      });
    }
    it('reports actual expanded columns without a sort', async () => {
      reply = () => expanded(optimal, 6);
      const result = await compare(group);
      expect(result.structuredContent).toMatchObject({
        locations: locations.map(() => ({ expansions: { [group]: [optimal, orientation] } })),
        sort: null,
      });
      expect(text(result)).toContain(orientation);
    });
    it.each([
      [group, optimal],
      ['SI_TILTED_MAX', 'SI_TILTED_MAX_OPTIMAL_ANG'],
      ['SI_TRACKER_AVG', 'SI_TRACKER_AVG_DUAL'],
      ['ALLSKY_SFC_SW_DWN_HR', 'ALLSKY_SFC_SW_DWN_12'],
      ['ALLSKY_SFC_SW_DWN_HR_MAX', 'ALLSKY_SFC_SW_DWN_12_MAX'],
      ['ALLSKY_SFC_SW_DWN_HR_MIN', 'ALLSKY_SFC_SW_DWN_12_MIN'],
    ])('sorts %s by returned %s after a failed site', async (code, member) => {
      reply = (url) => {
        const latitude = Number(url.searchParams.get('latitude'));
        return latitude === 40
          ? Response.json({ messages: ['bad site'] }, { status: 422 })
          : expanded(member, latitude);
      };
      const result = await compare(code, member);
      expect(result.structuredContent).toMatchObject({
        partial: true,
        locations: [
          { locationId: 'location_3', sortMetric: 42 },
          { locationId: 'location_2', sortMetric: 41 },
        ],
        sort: { parameter: member, criterion: 'source_ANN' },
      });
      expect(text(result)).toContain(member);
      expect(text(result)).toContain('source_ANN');
    });
    it.each([group, orientation, 'SI_TILTED_AVG_MISSING', 'T2M'])(
      'stops after the first success and names numeric alternatives for %s',
      async (parameter) => {
        reply = () => expanded(optimal, 6);
        const result = await compare(group, parameter);
        failure(result, 'unsupported_parameter');
        expect(observations()).toHaveLength(1);
        expect(result.structuredContent).toMatchObject({
          error: { data: { recovery: { hint: expect.stringContaining(optimal) } } },
        });
        expect(text(result)).not.toContain(orientation);
      },
    );
    it('checks units after the first successful expansion', async () => {
      reply = (url) => expanded(optimal, 6, url.searchParams.get('latitude') === '41' ? 'W' : 'kW');
      failure(await compare(group, optimal), 'unsupported_parameter');
      expect(observations()).toHaveLength(3);
    });
  });
  it('sorts source annual metrics with stable ties and nulls last', async () => {
    const sites = [...locations, { latitude: 43, longitude: -120, label: 'four' }];
    reply = (url) =>
      Response.json(
        point({
          ANN:
            url.searchParams.get('latitude') === '40'
              ? -999
              : url.searchParams.get('latitude') === '43'
                ? 1
                : 2,
          JAN: 999,
        }),
      );
    const result = await settle(
      runRaw(compareLocationsTool, {
        locations: sites,
        selection,
        sort: { parameter: 'T2M', direction: 'asc' },
      }),
    );
    expect(result.structuredContent).toMatchObject({
      locations: [
        { locationId: 'location_4', sortMetric: 1 },
        { locationId: 'location_2', sortMetric: 2 },
        { locationId: 'location_3', sortMetric: 2 },
        { locationId: 'location_1', sortMetric: null },
      ],
      sort: { criterion: 'source_ANN', ties: 'input_order', nulls: 'last' },
    });
    expect(text(result)).toContain('source_ANN');
  });
  it('rejects unit-mismatched sorting while disclosing the unsorted metric mismatch', async () => {
    reply = (url) =>
      Response.json(point({ ANN: 1 }, url.searchParams.get('latitude') === '40' ? 'C' : 'F'));
    const result = await settle(runRaw(compareLocationsTool, { locations, selection }));
    expect(result.structuredContent).toMatchObject({
      comparable: false,
      parameters: [{ code: 'T2M' }],
      locations: locations.map(() => ({ sortMetric: null })),
    });
    failure(
      await settle(
        runRaw(compareLocationsTool, {
          locations,
          selection,
          sort: { parameter: 'T2M', direction: 'asc' },
        }),
      ),
      'unsupported_parameter',
    );
  });
  it.each([
    { selection: { mode: 'parameters', parameters: ['UNKNOWN'] } },
    { temporalResolution: 'daily', startDate: '2024-02-02', endDate: '2024-01-01' },
    { sort: { parameter: 'RH2M', direction: 'asc' } },
  ])('preflights shared bad input before observations: %j', async (extra) => {
    expect(
      (await settle(runRaw(compareLocationsTool, { locations, selection, ...extra }))).isError,
    ).toBe(true);
    expect(observations()).toHaveLength(0);
  });
  it('preserves successful sites and actionable rejected-site diagnostics on both paths', async () => {
    reply = (url) =>
      url.searchParams.get('latitude') === '41'
        ? Response.json({ messages: ['bad\nsource 422'] }, { status: 422 })
        : Response.json(point());
    const result = await settle(runRaw(compareLocationsTool, { locations, selection }));
    expect(result.structuredContent).toMatchObject({
      partial: true,
      locations: [{ locationId: 'location_1' }, { locationId: 'location_3' }],
      failed: [
        {
          locationId: 'location_2',
          reason: 'upstream_rejected',
          message: expect.stringContaining('bad\nsource 422'),
          recovery: expect.any(String),
        },
      ],
    });
    expect(text(result)).toContain('bad\nsource 422');
    expect(text(result)).toContain('upstream_rejected');
  });
  it('reports all failures and nested diagnostics on both surfaces', async () => {
    reply = () => Response.json({ messages: ['bad\nsource 422'] }, { status: 422 });
    const result = await settle(runRaw(compareLocationsTool, { locations, selection }));
    failure(result, 'all_locations_failed');
    expect(result.structuredContent).toMatchObject({
      error: {
        data: {
          failed: locations.map((_, i) => ({
            locationId: `location_${i + 1}`,
            reason: 'upstream_rejected',
          })),
        },
      },
    });
    expect(markdownText(text(result))).toContain('bad\nsource 422');
    expect(text(result)).toContain('location_3');
  });
  it('stops unsent sites after a 429 while preserving earlier successes', async () => {
    reply = (url) =>
      url.searchParams.get('latitude') === '40'
        ? Response.json(point())
        : Response.json(
            { messages: ['slow down'] },
            { status: 429, headers: { 'retry-after': '60' } },
          );
    const result = await settle(runRaw(compareLocationsTool, { locations, selection }));
    expect(observations()).toHaveLength(2);
    expect(result.structuredContent).toMatchObject({
      partial: true,
      failed: [
        { locationId: 'location_2', reason: 'upstream_rate_limited' },
        { locationId: 'location_3', reason: 'upstream_rate_limited' },
      ],
    });
    expect(text(result)).toContain('slow down');
    expect(text(result)).toContain('location_3');
  });
  it('uses exactly two shared references and ten point attempts for a cold maximum comparison', async () => {
    const sites = Array.from({ length: 10 }, (_, i) => ({
      latitude: i,
      longitude: 0,
      label: `site ${i}`,
    }));
    const started = Date.now();
    const result = await settle(runRaw(compareLocationsTool, { locations: sites, selection }));
    expect(result.isError).not.toBe(true);
    expect(fetcher).toHaveBeenCalledTimes(12);
    expect(observations()).toHaveLength(10);
    expect(Date.now() - started).toBeLessThan(55_000);
  });
  it('keeps one shared deadline even when later locations still have individual attempt time', async () => {
    let elapsed = 0;
    source.dispose();
    source = initPowerService({
      fetch: fetcher,
      now: () => Date.now() + elapsed,
      config: { maxCanvasesPerProcess: 8, dataframeDropEnabled: false },
    });
    reply = () => {
      elapsed += 30_000;
      return Response.json(point());
    };
    const result = await settle(runRaw(compareLocationsTool, { locations, selection }));
    expect(observations()).toHaveLength(2);
    expect(result.structuredContent).toMatchObject({
      partial: true,
      locations: [{ locationId: 'location_1' }],
      failed: [{ locationId: 'location_2' }, { locationId: 'location_3' }],
    });
    expect(text(result)).toContain('deadline');
  });
  it('counts retries against the shared twelve-attempt ceiling', async () => {
    let index = 0;
    reply = () => {
      index++;
      return index === 1
        ? Response.json({ messages: ['retry'] }, { status: 500 })
        : Response.json(point());
    };
    const sites = Array.from({ length: 10 }, (_, i) => ({
      latitude: i,
      longitude: 0,
      label: `site ${i}`,
    }));
    const result = await settle(runRaw(compareLocationsTool, { locations: sites, selection }));
    expect(fetcher).toHaveBeenCalledTimes(12);
    expect(result.structuredContent).toMatchObject({
      partial: true,
      locations: expect.any(Array),
      failed: [{ locationId: 'location_10', message: expect.stringContaining('attempt budget') }],
    });
    expect(text(result)).toContain('location_10');
  });
  it('enforces the cumulative decoded-body ceiling across independently valid site responses', async () => {
    const padding = 'x'.repeat(12 * 1024 * 1024);
    reply = () => Response.json({ ...point(), padding });
    const result = await settle(runRaw(compareLocationsTool, { locations, selection }));
    failure(result, 'dataset_limit');
    expect(result.structuredContent).toMatchObject({
      error: {
        data: {
          limit: 'comparisonBodyBytes',
          unit: 'bytes',
          threshold: POWER_LIMITS.comparisonBodyBytes,
          measured: expect.any(Number),
          lowerBound: true,
        },
      },
    });
    expect(text(result)).toContain('limit: comparisonBodyBytes');
    expect(text(result)).toContain('lowerBound: true');
    expect(observations()).toHaveLength(3);
  });
  it('propagates cancellation rather than turning it into a failed site', async () => {
    const controller = new AbortController();
    reply = () => {
      controller.abort();
      return Response.json(point());
    };
    const ctx = createMockContext({
      signal: controller.signal,
      errors: compareLocationsTool.errors,
    });
    const pending = Promise.resolve(
      compareLocationsTool.handler(
        compareLocationsTool.input.parse({
          temporalResolution: 'climatology',
          locations,
          selection,
        }),
        ctx,
      ),
    );
    const caught = pending.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(6000);
    expect(await caught).toBeInstanceOf(Error);
    expect(observations()).toHaveLength(1);
  });
  it('assigns December to the following leap-year DJF bucket', async () => {
    reply = () => Response.json(point({ '20231231': 2, '20240101': 4, '20240229': 6 }));
    const result = await settle(
      runRaw(compareLocationsTool, {
        temporalResolution: 'daily',
        startDate: '2023-12-01',
        endDate: '2024-02-29',
        locations,
        selection,
      }),
    );
    expect(result.structuredContent).toMatchObject({
      summaries: expect.arrayContaining([
        expect.objectContaining({
          locationId: 'location_1',
          bucket: 'DJF',
          year: 2024,
          mean: 4,
          expectedPeriods: 91,
          includedPeriods: 3,
          returnedPeriods: 3,
          windowClipped: false,
          complete: false,
        }),
      ]),
    });
    expect(text(result)).toContain('DJF');
  });
  it('evaluates comparability independently per metric when sorting', async () => {
    reply = (url) =>
      Response.json({
        ...point({ ANN: 5 }),
        properties: { parameter: { T2M: { ANN: 5 }, RH2M: { ANN: 2 } } },
        parameters: {
          T2M: { units: 'C' },
          RH2M: { units: url.searchParams.get('latitude') === '40' ? '%' : 'ratio' },
        },
      });
    const result = await settle(
      runRaw(compareLocationsTool, {
        locations,
        selection: { mode: 'parameters', parameters: ['T2M', 'RH2M'] },
        sort: { parameter: 'T2M', direction: 'desc' },
      }),
    );
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      comparable: false,
      sort: { parameter: 'T2M' },
      locations: locations.map(() => ({ sortMetric: 5 })),
    });
    expect(text(result)).toContain('ratio');
  });
  it('refuses merged normalized rows that exceed the combined byte budget', async () => {
    // Two individually small profiles cross 32 MiB only after tagging each row with its site.
    const sites = locations.slice(0, 2).map((site, i) => ({
      ...site,
      label: (i === 0 ? '測定所甲' : '測定所乙').repeat(30),
    }));
    const series: Record<string, number> = {};
    const start = Date.UTC(2001, 0, 1);
    for (let day = 0; day < 1_500; day++) {
      const date = new Date(start + day * 86_400_000)
        .toISOString()
        .slice(0, 10)
        .replaceAll('-', '');
      for (let hour = 0; hour < 24; hour++)
        series[`${date}${String(hour).padStart(2, '0')}`] = day * 24 + hour + 0.125;
    }
    const body = JSON.stringify(point(series));
    reply = () => new Response(body, { headers: { 'content-type': 'application/json' } });
    const result = await settle(
      runRaw(compareLocationsTool, {
        temporalResolution: 'hourly',
        startDate: '2001-01-01',
        endDate: '2005-02-08',
        locations: sites,
        selection,
      }),
    );
    failure(result, 'dataset_limit');
    expect(result.structuredContent).toMatchObject({
      error: {
        data: {
          limit: 'rowBytes',
          unit: 'bytes',
          threshold: POWER_LIMITS.rowBytes,
          measured: expect.any(Number),
          lowerBound: true,
        },
      },
    });
    expect(text(result)).toContain('limit: rowBytes');
    expect(text(result)).toContain('lowerBound: true');
    expect(observations()).toHaveLength(2);
  }, 15_000);

  describe('size-limit refusals and tailored recoveries (#62)', () => {
    it('surfaces tailored 366-day recovery and verbatim NASA message on daily regional 422', async () => {
      const raw = await readFile(
        new URL('../../fixtures/upstream-422-region-366days.json', import.meta.url),
        'utf8',
      );
      reply = () =>
        new Response(raw, { status: 422, headers: { 'content-type': 'application/json' } });
      const result = await settle(
        runRaw(getRegionTool, {
          ...region,
          temporalResolution: 'daily',
          startDate: '2020-01-01',
          endDate: '2021-01-01',
        }),
      );
      failure(result, 'upstream_rejected');
      const verbatim = 'Please do not request a time period greater than 366 days.';
      expect(result.structuredContent).toMatchObject({
        error: {
          data: {
            status: 422,
            messages: [verbatim],
            recovery: { hint: expect.stringContaining('366 days') },
          },
        },
      });
      expect(text(result)).toContain(verbatim);
      expect(text(result)).toContain('366 days');
      expect(text(result)).toContain('nasa_power_list_reference topic coverage');
    });

    it('propagates tailored hourly 422 recovery into compare_locations failed[] while preserving successes', async () => {
      const raw = await readFile(
        new URL('../../fixtures/upstream-422-hourly-extent.json', import.meta.url),
        'utf8',
      );
      const verbatim =
        'The please shorten your requested time extent for a JSON formatted data request.';
      reply = (url) =>
        url.searchParams.get('latitude') === '41'
          ? new Response(raw, { status: 422, headers: { 'content-type': 'application/json' } })
          : Response.json(point({ '2020010100': 1 }));
      const result = await settle(
        runRaw(compareLocationsTool, {
          temporalResolution: 'hourly',
          startDate: '2020-01-01',
          endDate: '2020-01-02',
          locations,
          selection: { mode: 'parameters', parameters: ['T2M', 'RH2M'] },
        }),
      );
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({
        partial: true,
        locations: [{ locationId: 'location_1' }, { locationId: 'location_3' }],
        failed: [
          {
            locationId: 'location_2',
            reason: 'upstream_rejected',
            message: expect.stringContaining(verbatim),
            recovery: expect.stringContaining('6,250'),
          },
        ],
      });
      expect(text(result)).toContain(verbatim);
      expect(text(result)).toContain('300,000');
      expect(text(result)).toContain('6,250');
    });

    it('fires all_locations_failed carrying tailored hourly 422 recovery when every site fails', async () => {
      const raw = await readFile(
        new URL('../../fixtures/upstream-422-hourly-extent.json', import.meta.url),
        'utf8',
      );
      const verbatim =
        'The please shorten your requested time extent for a JSON formatted data request.';
      reply = () =>
        new Response(raw, { status: 422, headers: { 'content-type': 'application/json' } });
      const result = await settle(
        runRaw(compareLocationsTool, {
          temporalResolution: 'hourly',
          startDate: '2020-01-01',
          endDate: '2020-01-02',
          locations: locations.slice(0, 2),
          selection: { mode: 'parameters', parameters: ['T2M', 'RH2M'] },
        }),
      );
      failure(result, 'all_locations_failed');
      expect(result.structuredContent).toMatchObject({
        error: {
          data: {
            failed: [
              {
                locationId: 'location_1',
                reason: 'upstream_rejected',
                recovery: expect.stringContaining('6,250'),
              },
              {
                locationId: 'location_2',
                reason: 'upstream_rejected',
                recovery: expect.stringContaining('6,250'),
              },
            ],
          },
        },
      });
      expect(text(result)).toContain(verbatim);
      expect(text(result)).toContain('6,250');
    });

    it('reports comparison merged columns limit with lowerBound only when later sites remain', async () => {
      const siteCols = (offset: number, count: number) =>
        Object.fromEntries(
          Array.from({ length: count }, (_, i) => [`P_${offset + i}`, { JAN: 1 }]),
        );
      reply = (url) => {
        const lat = Number(url.searchParams.get('latitude'));
        if (lat === 40) return Response.json(feature(siteCols(0, 40), 40));
        if (lat === 41) return Response.json(feature(siteCols(40, 25), 41));
        return Response.json(feature(siteCols(65, 5), 42));
      };
      const partialRes = await settle(runRaw(compareLocationsTool, { locations, selection }));
      failure(partialRes, 'dataset_limit');
      expect(partialRes.structuredContent).toMatchObject({
        error: {
          data: {
            limit: 'columns',
            unit: 'columns',
            threshold: POWER_LIMITS.columns,
            measured: 65,
            lowerBound: true,
          },
        },
      });
      expect(text(partialRes)).toContain('limit: columns');
      expect(text(partialRes)).toContain('lowerBound: true');

      const exactRes = await settle(
        runRaw(compareLocationsTool, { locations: locations.slice(0, 2), selection }),
      );
      failure(exactRes, 'dataset_limit');
      const exactData = (exactRes.structuredContent as { error: { data: Record<string, unknown> } })
        .error.data;
      expect(exactData).toMatchObject({
        limit: 'columns',
        unit: 'columns',
        threshold: POWER_LIMITS.columns,
        measured: 65,
      });
      expect(exactData.lowerBound).toBeUndefined();
      expect(text(exactRes)).not.toContain('lowerBound');
    });

    it('splits comparison merged rows limit from rowBytes with exact vs lowerBound flags', async () => {
      /** Minimal stub row stays far under 32 MiB at 250k rows so the rows branch fires before rowBytes. */
      const stubRow = { k: 1 } as unknown as ObservationRow;
      vi.spyOn(source, 'validateRequest').mockResolvedValue();
      vi.spyOn(source, 'point').mockImplementation(async (req) => ({
        request: req,
        metadata: {
          endpointUrl: 'https://power.larc.nasa.gov/',
          fetchedAt: '2026-10-19T00:00:00Z',
          cacheHit: false,
          unitsMode: 'metric',
          messages: [],
          extra: {},
        },
        parameters: [{ code: 'T2M', valueKind: 'number', extra: {} }],
        expansions: {},
        omittedParameters: [],
        summaries: [],
        rows: Array.from({ length: 130_000 }, () => stubRow),
      }));
      try {
        const partialRes = await settle(runRaw(compareLocationsTool, { locations, selection }));
        failure(partialRes, 'dataset_limit');
        expect(partialRes.structuredContent).toMatchObject({
          error: {
            data: {
              limit: 'rows',
              unit: 'rows',
              threshold: POWER_LIMITS.rows,
              measured: 260_000,
              lowerBound: true,
            },
          },
        });
        expect(text(partialRes)).toContain('limit: rows');
        expect(text(partialRes)).toContain('measured: 260000');
        expect(text(partialRes)).toContain('lowerBound: true');

        const exactRes = await settle(
          runRaw(compareLocationsTool, { locations: locations.slice(0, 2), selection }),
        );
        failure(exactRes, 'dataset_limit');
        const exactData = (
          exactRes.structuredContent as { error: { data: Record<string, unknown> } }
        ).error.data;
        expect(exactData).toMatchObject({
          limit: 'rows',
          unit: 'rows',
          threshold: POWER_LIMITS.rows,
          measured: 260_000,
        });
        expect(exactData.lowerBound).toBeUndefined();
      } finally {
        vi.restoreAllMocks();
      }
    });

    it('reports exact comparison rowBytes when the final row of the final site crosses the limit', async () => {
      const bigVal = 'x'.repeat(17 * 1024 * 1024);
      const heavyRow = {
        periodKey: 'JAN',
        periodKind: 'climatology_month',
        date: null,
        year: null,
        month: 1,
        hour: null,
        latitude: 40,
        longitude: -120,
        elevation: null,
        T2M: bigVal,
      } as unknown as ObservationRow;
      vi.spyOn(source, 'validateRequest').mockResolvedValue();
      vi.spyOn(source, 'point').mockImplementation(async (req) => ({
        request: req,
        metadata: {
          endpointUrl: 'https://power.larc.nasa.gov/',
          fetchedAt: '2026-10-19T00:00:00Z',
          cacheHit: false,
          unitsMode: 'metric',
          messages: [],
          extra: {},
        },
        parameters: [{ code: 'T2M', valueKind: 'number', extra: {} }],
        expansions: {},
        omittedParameters: [],
        summaries: [],
        rows: [heavyRow],
      }));
      try {
        const res = await settle(
          runRaw(compareLocationsTool, { locations: locations.slice(0, 2), selection }),
        );
        failure(res, 'dataset_limit');
        const data = (res.structuredContent as { error: { data: Record<string, unknown> } }).error
          .data;
        expect(data).toMatchObject({
          limit: 'rowBytes',
          unit: 'bytes',
          threshold: POWER_LIMITS.rowBytes,
          measured: expect.any(Number),
        });
        expect(Number(data.measured)).toBeGreaterThan(POWER_LIMITS.rowBytes);
        expect(data.lowerBound).toBeUndefined();
      } finally {
        vi.restoreAllMocks();
      }
    });
  });

  describe('locations past one call', () => {
    const sites = (count: number) =>
      Array.from({ length: count }, (_, i) => ({
        latitude: 30 + i,
        longitude: -100,
        label: `plot ${i + 1}`,
      }));
    const notice = (first: number, last: number) =>
      `Input locations ${first}–${last} were not compared: one call compares at most 10 and leaves at least two for the next. Send deferredLocations as locations in a second call with every other argument unchanged, and pass the canvas_id this response returned, if any, to keep both calls' tables on one canvas. That call numbers its sites from location_1, so match sites across calls by label; sort order and possibleSharedGridCell cover only one call's sites.`;

    it.each([
      [11, 9],
      [12, 10],
      [20, 10],
    ])(
      'compares %i locations as the first %i and defers the rest exactly as sent, on both surfaces',
      async (total, compared) => {
        const input = sites(total);
        const result = await settle(runRaw(compareLocationsTool, { locations: input, selection }));
        expect(result.isError).not.toBe(true);
        expect(fetcher).toHaveBeenCalledTimes(compared + 2);
        const deferred = input.slice(compared);
        expect(result.structuredContent).toMatchObject({
          request: { locations: input.slice(0, compared) },
          locations: input
            .slice(0, compared)
            .map((site, i) => ({ ...site, locationId: `location_${i + 1}` })),
          failed: [],
          partial: false,
          notice: notice(compared + 1, total),
        });
        const output = result.structuredContent as { deferredLocations: object[] };
        /** Exactly the input entries, no `position` or other key, so they resend as `locations`. */
        expect(output.deferredLocations).toStrictEqual(deferred);
        const rendered = markdownText(text(result));
        expect(rendered).toContain(notice(compared + 1, total));
        expect(rendered).toContain(
          `deferredLocations: Records with ordered columns [latitude, longitude, label]\n[\n${deferred.map((site) => `[${site.latitude}, ${site.longitude}, ${site.label}]`).join(',\n')}\n]`,
        );

        const next = await settle(
          runRaw(compareLocationsTool, { locations: output.deferredLocations, selection }),
        );
        expect(next.isError).not.toBe(true);
        expect(next.structuredContent).toMatchObject({
          request: { locations: deferred },
          locations: deferred.map((site, i) => ({ ...site, locationId: `location_${i + 1}` })),
        });
        expect(next.structuredContent).not.toHaveProperty('deferredLocations');
        expect(next.structuredContent).not.toHaveProperty('notice');
      },
    );

    it('leaves a call of ten or fewer locations without deferral or notice', async () => {
      const result = await settle(
        runRaw(compareLocationsTool, { locations: sites(10), selection }),
      );
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({ request: { locations: sites(10) } });
      expect(result.structuredContent).not.toHaveProperty('deferredLocations');
      expect(result.structuredContent).not.toHaveProperty('notice');
      expect(text(result)).not.toContain('deferredLocations');
      expect(text(result)).not.toContain('were not compared');
    });

    it('rejects 21 locations and a deferred entry carrying an extra key at the schema', async () => {
      for (const args of [
        { locations: sites(21), selection },
        { locations: sites(2).map((site, i) => ({ ...site, position: 11 + i })), selection },
      ]) {
        expect(compareLocationsTool.input.safeParse(args).success).toBe(false);
        expect((await settle(runRaw(compareLocationsTool, args))).isError).toBe(true);
      }
      expect(fetcher).not.toHaveBeenCalled();
    });

    it('stops unsent compared sites after a 429 without touching the deferred ones', async () => {
      reply = (url) =>
        url.searchParams.get('latitude') === '30'
          ? Response.json(point())
          : Response.json(
              { messages: ['slow down'] },
              { status: 429, headers: { 'retry-after': '60' } },
            );
      const input = sites(12);
      const result = await settle(runRaw(compareLocationsTool, { locations: input, selection }));
      expect(observations()).toHaveLength(2);
      expect(result.structuredContent).toMatchObject({
        partial: true,
        locations: [{ locationId: 'location_1' }],
        failed: Array.from({ length: 9 }, (_, i) => ({
          locationId: `location_${i + 2}`,
          reason: 'upstream_rate_limited',
        })),
        notice: notice(11, 12),
      });
      expect(
        (result.structuredContent as { deferredLocations: object[] }).deferredLocations,
      ).toStrictEqual(input.slice(10));
    });

    it('counts the notice in the inline budget check', async () => {
      const row = (index: number): ObservationRow => ({
        periodKey: String(index),
        periodKind: 'climatology_month',
        date: null,
        year: null,
        month: 1,
        hour: null,
        latitude: 30,
        longitude: -100,
        elevation: null,
        T2M: index,
        locationId: 'location_1',
      });
      const base = {
        request: { temporalResolution: 'climatology', locations: sites(2) },
        metadata: { fetchedAt: '', endpointUrls: [] },
        parameters: [],
        locations: [],
        failed: [],
        partial: false,
        deferredLocations: sites(12).slice(10),
        summaries: [],
        possibleSharedGridCell: [],
        rows: Array.from({ length: 40 }, (_, i) => row(i)),
      };
      const measure = (value: object) =>
        Math.max(
          JSON.stringify(value).length,
          formatFaithfully(value).reduce((sum, block) => sum + block.text.length, 0),
        );
      /** Plain padding grows both measures one for one; leave 5 characters of headroom. */
      const padding = 40_000 - 5 - measure({ ...base, rowCount: 40, dataset: null });
      const dataset = { ...base, metadata: { ...base.metadata, fetchedAt: 'x'.repeat(padding) } };
      const ctx = createMockContext();
      const present = (deferral?: string) =>
        canvas.presentComparison(dataset, undefined, ctx, 'test', undefined, deferral);
      expect(await present()).toMatchObject({ rowCount: 40, dataset: null });
      /** A refusal replaces the success that would carry the notice, so its recovery carries it. */
      await expect(present(notice(11, 12))).rejects.toMatchObject({
        data: {
          reason: 'canvas_required',
          deferredLocations: base.deferredLocations,
          recovery: { hint: expect.stringContaining(`stage it whole. ${notice(11, 12)}`) },
        },
      });
    });
  });

  describe('sized canvas_required splits re-sent through the tool', () => {
    /** Answers any window, box and code list, like POWER; inline-only canvas from the outer setup. */
    const offline = (codes: string[]) => {
      const fake = fakePower(codes);
      source.dispose();
      source = initPowerService({
        fetch: fake.fetch,
        config: { maxCanvasesPerProcess: 8, dataframeDropEnabled: false },
      });
    };
    type Row = { periodKey: string; latitude: number; longitude: number; label?: string };
    /** Cell and location ids are positional within one call, so identity is coordinates and label. */
    const identity = (row: Row) =>
      `${row.label ?? ''}|${row.latitude}|${row.longitude}|${row.periodKey}`;
    const resend = async (
      tool: typeof getRegionTool | typeof compareLocationsTool,
      args: Record<string, unknown>,
      calls: Record<string, unknown>[],
    ) => {
      const rows: Row[] = [];
      for (const call of calls) {
        const result = await settle(runRaw(tool, { ...args, ...call }));
        expect(result.isError).not.toBe(true);
        const output = result.structuredContent as { rowCount: number; dataset: null; rows: Row[] };
        expect(output).toMatchObject({ dataset: null, rowCount: output.rows.length });
        rows.push(...output.rows);
      }
      return rows;
    };

    it('splits a daily region by contiguous date windows that sum to the row count', async () => {
      offline(['T2M']);
      const args = { ...region, startDate: '2024-01-01', endDate: '2024-01-31' };
      /** 5 latitudes × 4 longitudes on the 0.5° × 0.625° grid, 31 days. */
      const split = sizedRefusal(await settle(runRaw(getRegionTool, args)), 620);
      for (const call of split.calls)
        expect(Object.keys(call).sort()).toEqual(['endDate', 'startDate']);
      expect(split.calls[0]).toMatchObject({ startDate: '2024-01-01' });
      expect(split.calls.at(-1)).toMatchObject({ endDate: '2024-01-31' });
      const rows = await resend(getRegionTool, args, split.calls);
      expect(rows).toHaveLength(620);
      expect(new Set(rows.map(identity)).size).toBe(620);
    });

    it('splits a region whose single day exceeds one call into day windows over tiles of at least 2° per axis', async () => {
      offline(['T2M']);
      const args = {
        latitudeMin: 40,
        latitudeMax: 50,
        longitudeMin: -125,
        longitudeMax: -115,
        parameter: 'T2M',
        startDate: '2024-01-01',
        endDate: '2024-01-03',
      };
      /** 21 latitudes × 17 longitudes, 3 days. */
      const split = sizedRefusal(await settle(runRaw(getRegionTool, args)), 1071);
      for (const call of split.calls) {
        const tile = call as Record<
          'latitudeMin' | 'latitudeMax' | 'longitudeMin' | 'longitudeMax',
          number
        >;
        expect(Object.keys(tile).sort()).toEqual([
          'endDate',
          'latitudeMax',
          'latitudeMin',
          'longitudeMax',
          'longitudeMin',
          'startDate',
        ]);
        expect(tile.latitudeMax - tile.latitudeMin).toBeGreaterThanOrEqual(2);
        expect(tile.longitudeMax - tile.longitudeMin).toBeGreaterThanOrEqual(2);
      }
      const tiles = new Set(split.calls.map((call) => `${call.latitudeMin}|${call.longitudeMin}`));
      expect(tiles.size).toBeGreaterThan(1);
      const rows = await resend(getRegionTool, args, split.calls);
      /** POWER's bounds are inclusive, so tiles must partition the grid: each cell-day exactly once. */
      expect(rows).toHaveLength(1071);
      expect(new Set(rows.map(identity)).size).toBe(1071);
    });

    it('partitions an off-grid region into tiles that return each cell-day exactly once', async () => {
      offline(['T2M']);
      const args = {
        latitudeMin: 40.2,
        latitudeMax: 50.2,
        longitudeMin: -124.9,
        longitudeMax: -114.9,
        parameter: 'T2M',
        startDate: '2024-01-01',
        endDate: '2024-01-03',
      };
      /** 20 latitudes (40.5 to 50) × 16 longitudes (−124.375 to −115), 3 days. */
      const split = sizedRefusal(await settle(runRaw(getRegionTool, args)), 960);
      const tiles = new Set(split.calls.map((call) => `${call.latitudeMin}|${call.longitudeMin}`));
      expect(tiles.size).toBeGreaterThan(1);
      for (const call of split.calls) {
        const tile = call as Record<
          'latitudeMin' | 'latitudeMax' | 'longitudeMin' | 'longitudeMax',
          number
        >;
        expect(tile.latitudeMax - tile.latitudeMin).toBeGreaterThanOrEqual(2);
        expect(tile.longitudeMax - tile.longitudeMin).toBeGreaterThanOrEqual(2);
      }
      const rows = await resend(getRegionTool, args, split.calls);
      expect(rows).toHaveLength(960);
      expect(new Set(rows.map(identity)).size).toBe(960);
    });

    it('splits a 1° solar-grid climatology region at the midpoint between cell centers', async () => {
      offline(['ALLSKY_SFC_SW_DWN']);
      const args = {
        latitudeMin: 40,
        latitudeMax: 44.9,
        longitudeMin: -122,
        longitudeMax: -118,
        parameter: 'ALLSKY_SFC_SW_DWN',
        temporalResolution: 'climatology',
      };
      /** 5 latitudes (40.5 to 44.5) × 4 longitudes (−121.5 to −118.5) × 13 periods. */
      const split = sizedRefusal(await settle(runRaw(getRegionTool, args)), 260);
      expect(split.calls).toEqual([
        { latitudeMin: 40, latitudeMax: 44.9, longitudeMin: -122, longitudeMax: -120 },
        { latitudeMin: 40, latitudeMax: 44.9, longitudeMin: -120, longitudeMax: -118 },
      ]);
      const rows = await resend(getRegionTool, args, split.calls);
      const periods = [
        ...['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'],
        'ANN',
      ];
      const expected = [40.5, 41.5, 42.5, 43.5, 44.5].flatMap((latitude) =>
        [-121.5, -120.5, -119.5, -118.5].flatMap((longitude) =>
          periods.map((periodKey) => identity({ latitude, longitude, periodKey })),
        ),
      );
      expect(rows.map(identity).sort()).toEqual(expected.sort());
    });

    it('splits a daily-year comparison by contiguous date windows that sum to the row count', async () => {
      offline(['T2M']);
      const args = {
        temporalResolution: 'daily',
        startDate: '2024-01-01',
        endDate: '2024-12-31',
        locations,
        selection,
      };
      const split = sizedRefusal(await settle(runRaw(compareLocationsTool, args)), 3 * 366);
      for (const call of split.calls)
        expect(Object.keys(call).sort()).toEqual(['endDate', 'startDate']);
      expect(split.calls[0]).toMatchObject({ startDate: '2024-01-01' });
      expect(split.calls.at(-1)).toMatchObject({ endDate: '2024-12-31' });
      const rows = await resend(compareLocationsTool, args, split.calls);
      expect(rows).toHaveLength(3 * 366);
      expect(new Set(rows.map(identity)).size).toBe(3 * 366);
    });

    it('normalizes YYYY-M-D and YYYYMMDD dates on nasa_power_get_region and nasa_power_compare_locations', async () => {
      offline(['T2M']);
      const regionResult = await settle(
        runRaw(getRegionTool, {
          ...region,
          startDate: '2024-1-1',
          endDate: '20240102',
        }),
      );
      expect(regionResult.isError).not.toBe(true);
      expect(regionResult.structuredContent).toMatchObject({
        request: { startDate: '2024-01-01', endDate: '2024-01-02' },
      });
      expect(text(regionResult)).toContain('2024-01-01');
      expect(text(regionResult)).toContain('2024-01-02');

      const compareResult = await settle(
        runRaw(compareLocationsTool, {
          temporalResolution: 'daily',
          startDate: '20240101',
          endDate: '2024-1-2',
          locations: locations.slice(0, 2),
          selection,
        }),
      );
      expect(compareResult.isError).not.toBe(true);
      expect(compareResult.structuredContent).toMatchObject({
        request: { startDate: '2024-01-01', endDate: '2024-01-02' },
      });
      expect(text(compareResult)).toContain('2024-01-01');
      expect(text(compareResult)).toContain('2024-01-02');

      const reversedCompare = await settle(
        runRaw(compareLocationsTool, {
          temporalResolution: 'hourly',
          startDate: '2024-10-1',
          endDate: '2024-2-9',
          locations: locations.slice(0, 2),
          selection,
        }),
      );
      failure(reversedCompare, 'invalid_window');
    });

    it('splits a wide ten-site climatology comparison into site groups of at least two', async () => {
      const codes = Array.from({ length: 6 }, (_, i) => `P${i}`);
      offline(codes);
      /** One label carries Markdown and JSON syntax and a line break, so each call line must round-trip it. */
      const sites = Array.from({ length: 10 }, (_, i) => ({
        latitude: 30 + i,
        longitude: -100 - i,
        label: i === 0 ? 'site `0` | *a* [b] "c" \\ {d}\ne' : `site ${i}`,
      }));
      const args = { locations: sites, selection: { mode: 'parameters', parameters: codes } };
      const split = sizedRefusal(await settle(runRaw(compareLocationsTool, args)), 130);
      const groups = split.calls.map((call) => (call as { locations: typeof sites }).locations);
      for (const [index, group] of groups.entries()) {
        expect(Object.keys(split.calls[index] ?? {})).toEqual(['locations']);
        expect(group.length).toBeGreaterThanOrEqual(2);
      }
      expect(groups.flat()).toEqual(sites);
      const rows = await resend(compareLocationsTool, args, split.calls);
      expect(rows).toHaveLength(130);
      expect(new Set(rows.map(identity)).size).toBe(130);
    });

    it('splits only the compared sites and carries the deferred ones beside the calls', async () => {
      const codes = Array.from({ length: 6 }, (_, i) => `P${i}`);
      offline(codes);
      const sites = Array.from({ length: 12 }, (_, i) => ({
        latitude: 30 + i,
        longitude: -100 - i,
        label: `site ${i}`,
      }));
      const args = { locations: sites, selection: { mode: 'parameters', parameters: codes } };
      const result = await settle(runRaw(compareLocationsTool, args));
      const split = sizedRefusal(result, 130);
      expect(split.calls.flatMap((call) => (call as { locations: object[] }).locations)).toEqual(
        sites.slice(0, 10),
      );
      const { error } = result.structuredContent as {
        error: { data: { deferredLocations: object[] } };
      };
      expect(error.data.deferredLocations).toStrictEqual(sites.slice(10));
      for (const site of sites.slice(10)) expect(markdownText(text(result))).toContain(site.label);
      const rows = await resend(compareLocationsTool, args, split.calls);
      expect(rows).toHaveLength(130);
    });

    const expandSplitPlan = (plan: SplitPlan): Record<string, unknown>[] => {
      const skipped = new Set((plan.skip ?? []).map(([g, w]) => `${g}:${w}`));
      const out: Record<string, unknown>[] = [];
      for (let gi = 0; gi < plan.groups.length; gi++) {
        for (let wi = 0; wi < plan.windows.length; wi++) {
          if (skipped.has(`${gi}:${wi}`)) continue;
          out.push({ ...plan.groups[gi], ...plan.windows[wi] });
        }
      }
      expect(out).toHaveLength(plan.callCount);
      return out;
    };

    const assertCompactRefusal = (
      result: Awaited<ReturnType<typeof runRaw>>,
      expectedCalls: Record<string, unknown>[],
      expectedRowCount: number,
    ) => {
      expect(result.isError).toBe(true);
      const { error } = result.structuredContent as {
        error: {
          data: {
            reason: string;
            rowCount: number;
            inlineRows: number;
            calls?: unknown;
            splitPlan: SplitPlan;
            deferredLocations?: unknown[];
            recovery: { hint: string };
          };
        };
      };
      expect(error.data.reason).toBe('canvas_required');
      expect(error.data.rowCount).toBe(expectedRowCount);
      expect(error.data.calls).toBeUndefined();
      expect(error.data.splitPlan).toBeDefined();
      expect(expandSplitPlan(error.data.splitPlan)).toEqual(expectedCalls);
      expect(error.data.recovery.hint).toContain('splitPlan.groups');
      expect(error.data.recovery.hint).toContain('splitPlan.windows');
      expect(error.data.recovery.hint).toContain('replacing arrays whole');
      const rawText = text(result);
      const rendered = markdownText(rawText);
      expect(rendered).toContain(`splitPlan.callCount: ${expectedCalls.length}`);
      for (const [i, g] of error.data.splitPlan.groups.entries()) {
        const json = JSON.stringify(g);
        expect(rendered).toContain(`splitPlan.groups[${i}]: ${json}`);
        expect(rawText).toContain(`\`${json}\``);
      }
      for (const [i, w] of error.data.splitPlan.windows.entries()) {
        const json = JSON.stringify(w);
        expect(rendered).toContain(`splitPlan.windows[${i}]: ${json}`);
        expect(rawText).toContain(`\`${json}\``);
      }
      return error.data;
    };

    it('splits the 3-city default solar_pv climatology example by parameter group and matches compactSplit (#58, #65)', async () => {
      const solarPv = [
        'ALLSKY_SFC_SW_DWN',
        'ALLSKY_SFC_SW_DNI',
        'ALLSKY_SFC_SW_DIFF',
        'ALLSKY_KT',
        'T2M',
      ];
      offline(solarPv);
      const args = {
        locations: [
          { label: 'Ames', latitude: 42.02, longitude: -93.62 },
          { label: 'Phoenix', latitude: 33.45, longitude: -112.07 },
          { label: 'Seattle', latitude: 47.61, longitude: -122.33 },
        ],
      };
      const fullRes = await settle(runRaw(compareLocationsTool, args));
      const split = sizedRefusal(fullRes, 39);
      expect(split.calls.length).toBeGreaterThan(1);
      for (const call of split.calls) expect(Object.keys(call)).toEqual(['selection']);

      const compactRes = await settle(
        runRaw(compareLocationsTool, { ...args, compactSplit: true }),
      );
      assertCompactRefusal(compactRes, split.calls, 39);

      const recoveredParams = new Set<string>();
      for (const call of split.calls) {
        const res = await settle(runRaw(compareLocationsTool, { ...args, ...call }));
        expect(res.isError).not.toBe(true);
        const out = res.structuredContent as {
          dataset: null;
          rowCount: number;
          locations: { label: string }[];
          parameters: { code: string }[];
        };
        expect(out.dataset).toBeNull();
        expect(out.rowCount).toBe(39);
        expect(out.locations.map((l) => l.label)).toEqual(['Ames', 'Phoenix', 'Seattle']);
        for (const p of out.parameters) recoveredParams.add(p.code);
      }
      expect([...recoveredParams].sort()).toEqual([...solarPv].sort());
    });

    it('splits odd site counts (5 sorted, 7, 9, and 11 deferred) on default climatology and recovers every site and parameter (#65)', async () => {
      const solarPv = [
        'ALLSKY_SFC_SW_DWN',
        'ALLSKY_SFC_SW_DNI',
        'ALLSKY_SFC_SW_DIFF',
        'ALLSKY_KT',
        'T2M',
      ];
      offline(solarPv);
      const mkSites = (n: number) =>
        Array.from({ length: n }, (_, i) => ({
          label: `city_${i + 1}`,
          latitude: 30 + i,
          longitude: -100 - i,
        }));

      // 5-site sorted by T2M
      const args5 = {
        locations: mkSites(5),
        sort: { parameter: 'T2M', direction: 'desc' as const },
      };
      const split5 = sizedRefusal(await settle(runRaw(compareLocationsTool, args5)), 65);
      const compact5 = await settle(runRaw(compareLocationsTool, { ...args5, compactSplit: true }));
      assertCompactRefusal(compact5, split5.calls, 65);
      const seen5 = new Set<string>();
      for (const call of split5.calls) {
        const res = await settle(runRaw(compareLocationsTool, { ...args5, ...call }));
        expect(res.isError).not.toBe(true);
        const out = res.structuredContent as {
          dataset: null;
          locations: { label: string }[];
          parameters: { code: string }[];
          sort: { parameter: string } | null;
        };
        expect(out.dataset).toBeNull();
        expect(out.sort?.parameter).toBe('T2M');
        for (const l of out.locations)
          for (const p of out.parameters) seen5.add(`${l.label}|${p.code}`);
      }
      expect(seen5.size).toBe(5 * solarPv.length);

      // 7-site, 9-site, and 11-site deferred (compares 9, defers 2)
      for (const [total, compared] of [
        [7, 7],
        [9, 9],
        [11, 9],
      ] as const) {
        const siteList = mkSites(total);
        const args = { locations: siteList };
        const full = await settle(runRaw(compareLocationsTool, args));
        const split = sizedRefusal(full, compared * 13);
        const compact = await settle(runRaw(compareLocationsTool, { ...args, compactSplit: true }));
        const compactData = assertCompactRefusal(compact, split.calls, compared * 13);
        if (total === 11) {
          expect(compactData.deferredLocations).toStrictEqual(siteList.slice(9));
          expect(compactData.recovery.hint).toContain('Input locations 10–11 were not compared');
        }
        const seen = new Set<string>();
        for (const call of split.calls) {
          const res = await settle(runRaw(compareLocationsTool, { ...args, ...call }));
          expect(res.isError).not.toBe(true);
          const out = res.structuredContent as {
            dataset: null;
            locations: { label: string }[];
            parameters: { code: string }[];
          };
          expect(out.dataset).toBeNull();
          for (const l of out.locations)
            for (const p of out.parameters) seen.add(`${l.label}|${p.code}`);
        }
        expect(seen.size).toBe(compared * solarPv.length);
      }
    }, 30_000);

    it('handles PSC/WSC corrections (served and omitted), expanded aliases, and partial site failures in comparison parameter splits (#65)', async () => {
      const codes = ['T2M', 'RH2M', 'WS10M', 'PS', 'ALLSKY_SFC_SW_DWN', 'PSC', 'WSC'];
      const baseFake = fakePower(codes);
      source.dispose();
      source = initPowerService({
        fetch: async (input) => {
          const url = new URL(input instanceof Request ? input.url : String(input));
          // Fail site 3 operationally, omit WSC on site 1 & 2, keep PSC served
          if (url.pathname.endsWith('/point') && url.searchParams.get('latitude') === '42')
            return new Response('unavailable', { status: 503 });
          const res = await baseFake.fetch(input);
          if (url.pathname.endsWith('/point')) {
            const json = (await res.json()) as {
              properties: { parameter: Record<string, unknown> };
              parameters: Record<string, unknown>;
            };
            delete json.properties.parameter.WSC;
            delete json.parameters.WSC;
            return Response.json(json);
          }
          return res;
        },
        config: { maxCanvasesPerProcess: 8, dataframeDropEnabled: false },
      });
      const args = {
        locations: [
          { label: 's1', latitude: 40, longitude: -100 },
          { label: 's2', latitude: 41, longitude: -100 },
          { label: 's3', latitude: 42, longitude: -100 },
          { label: 's4', latitude: 43, longitude: -100 },
        ],
        selection: {
          mode: 'parameters' as const,
          parameters: ['T2M', 'RH2M', 'WS10M', 'PS', 'ALLSKY_SFC_SW_DWN'],
        },
        siteElevation: 120,
        windElevation: 20,
        windSurface: 'airportice' as const,
      };
      const split = sizedRefusal(await settle(runRaw(compareLocationsTool, args)), 39);
      for (const call of split.calls) {
        const res = await settle(runRaw(compareLocationsTool, { ...args, ...call }));
        expect(res.isError).not.toBe(true);
        const out = res.structuredContent as {
          dataset: null;
          partial: boolean;
          parameters: { code: string }[];
          locations: { omittedParameters: { code: string }[] }[];
        };
        expect(out.dataset).toBeNull();
        expect(out.parameters.some((p) => p.code === 'PSC')).toBe(true);
        expect(out.locations[0]?.omittedParameters.some((o) => o.code === 'WSC')).toBe(true);
      }

      // Expanded alias SI_EF_TILTED_SURFACE (real captured 8-member expansion) cannot fit even 2 sites -> calls: []
      const tiltedCaptured = JSON.parse(
        await readFile(
          new URL('../../fixtures/climatology-tilted-1991-2020.json', import.meta.url),
          'utf8',
        ),
      ) as {
        properties: { parameter: Record<string, Record<string, number | string>> };
        parameters: Record<string, unknown>;
        header: Record<string, unknown>;
      };
      let tiltedMembers = Object.keys(tiltedCaptured.properties.parameter);
      const scalarFake = fakePower([
        'SI_EF_TILTED_SURFACE',
        'T2M',
        'RH2M',
        'WS10M',
        'PS',
        'ALLSKY_SFC_SW_DWN',
      ]);
      source.dispose();
      source = initPowerService({
        fetch: async (input) => {
          const url = new URL(input instanceof Request ? input.url : String(input));
          if (!url.pathname.endsWith('/point')) return scalarFake.fetch(input);
          const requested = (url.searchParams.get('parameters') ?? '').split(',');
          const res = await scalarFake.fetch(input);
          const json = (await res.json()) as {
            properties: { parameter: Record<string, Record<string, number | string>> };
            parameters: Record<string, unknown>;
          };
          if (requested.includes('SI_EF_TILTED_SURFACE')) {
            delete json.properties.parameter.SI_EF_TILTED_SURFACE;
            delete json.parameters.SI_EF_TILTED_SURFACE;
            for (const member of tiltedMembers) {
              json.properties.parameter[member] = tiltedCaptured.properties.parameter[member]!;
              if (tiltedCaptured.parameters[member])
                json.parameters[member] = tiltedCaptured.parameters[member];
            }
          }
          return Response.json(json);
        },
        config: { maxCanvasesPerProcess: 8, dataframeDropEnabled: false },
      });
      const tiltedSelection = {
        mode: 'parameters' as const,
        parameters: ['SI_EF_TILTED_SURFACE', 'T2M', 'RH2M', 'WS10M', 'PS', 'ALLSKY_SFC_SW_DWN'],
      };
      // Full 8-member captured expansion: indivisible alias exceeds 40k even on 2 sites -> calls: [] (no splitPlan)
      const indivisibleRes = await settle(
        runRaw(compareLocationsTool, {
          locations: [
            { label: 't1', latitude: 35, longitude: -105 },
            { label: 't2', latitude: 36, longitude: -105 },
          ],
          selection: tiltedSelection,
          compactSplit: true,
        }),
      );
      expect(indivisibleRes.isError).toBe(true);
      const indivisibleData = (
        indivisibleRes.structuredContent as { error: { data: Record<string, unknown> } }
      ).error.data;
      expect(indivisibleData).toMatchObject({ reason: 'canvas_required', rowCount: 26, calls: [] });
      expect(indivisibleData.splitPlan).toBeUndefined();

      // 3-member expansion (fits inline alone on 2/3 sites, overflows with 5 scalars) keeps alias indivisible and replays inline
      tiltedMembers = tiltedMembers.slice(0, 3);
      const tilted3Args = {
        locations: [
          { label: 't1', latitude: 35, longitude: -106 },
          { label: 't2', latitude: 36, longitude: -106 },
          { label: 't3', latitude: 37, longitude: -106 },
        ],
        selection: tiltedSelection,
      };
      const tilted3Split = sizedRefusal(
        await settle(runRaw(compareLocationsTool, tilted3Args)),
        39,
      );
      const tilted3Requested = tilted3Split.calls.flatMap(
        (c) => (c as { selection: { parameters: string[] } }).selection.parameters,
      );
      expect(tilted3Requested).toContain('SI_EF_TILTED_SURFACE');
      for (const call of tilted3Split.calls) {
        const res = await settle(runRaw(compareLocationsTool, { ...tilted3Args, ...call }));
        expect(res.isError).not.toBe(true);
        expect(res.structuredContent).toMatchObject({ dataset: null });
      }
    });

    it('emits factored splitPlan on tiled daily region and strips compactSplit across string/blank/null inputs (#58)', async () => {
      offline(['T2M']);
      const args = {
        latitudeMin: 40,
        latitudeMax: 50,
        longitudeMin: -125,
        longitudeMax: -115,
        parameter: 'T2M',
        startDate: '2024-01-01',
        endDate: '2024-01-03',
      };
      const fullSplit = sizedRefusal(await settle(runRaw(getRegionTool, args)), 1071);
      const compactRes = await settle(runRaw(getRegionTool, { ...args, compactSplit: 'true' }));
      const compactData = assertCompactRefusal(compactRes, fullSplit.calls, 1071);
      expect(compactData.splitPlan.groups.length).toBeGreaterThan(1);
      expect(compactData.splitPlan.windows).toHaveLength(3);
      for (const g of compactData.splitPlan.groups) expect(g).not.toHaveProperty('compactSplit');

      // false / "false" / "" / null keep default full calls
      for (const val of [false, 'false', '', null]) {
        const res = await settle(runRaw(getRegionTool, { ...args, compactSplit: val }));
        sizedRefusal(res, 1071);
      }

      // whitespace-only string rejected with invalid_arguments
      const bad = await runRaw(getRegionTool, { ...args, compactSplit: ' ' });
      expect(bad.isError).toBe(true);
      expect(bad.structuredContent).toMatchObject({
        error: { data: { reason: 'invalid_arguments' } },
      });

      // Re-sending expanded splitPlan recovers every cell-day inline and echoes no compactSplit
      const rows = await resend(getRegionTool, args, expandSplitPlan(compactData.splitPlan));
      expect(rows).toHaveLength(1071);
      expect(new Set(rows.map(identity)).size).toBe(1071);
    });
  });

  it.each(['SI_EF_TILTED_SURFACE', 'SI_TILTED_AVG', 'SI_TILTED_MIN', 'SI_TILTED_MAX'] as const)(
    'normalizes regional %s numeric 1/0 orientation values to S/N on both surfaces',
    async (parameter) => {
      const prefix = parameter === 'SI_EF_TILTED_SURFACE' ? 'SI_TILTED_AVG' : parameter;
      reply = () =>
        Response.json({
          type: 'FeatureCollection',
          features: [
            feature(
              {
                [`${prefix}_OPTIMAL`]: { JAN: 3.5, APR: 5.2, ANN: 4.6 },
                [`${prefix}_OPTIMAL_ANG`]: { JAN: 64.0, APR: 23.5, ANN: 33.0 },
                [`${prefix}_OPTIMAL_ANG_ORT`]: { JAN: 1.0, APR: 0.0, ANN: -999 },
              },
              41.5,
            ),
          ],
          header: { fill_value: -999 },
          parameters: {
            [`${prefix}_OPTIMAL`]: { units: 'kW-hr/m^2/day' },
            [`${prefix}_OPTIMAL_ANG`]: { units: 'Degrees' },
            [`${prefix}_OPTIMAL_ANG_ORT`]: { units: 'N/S Orientation' },
          },
        });
      const { startDate: _s, endDate: _e, parameter: _p, ...bounds } = region;
      const result = await settle(
        runRaw(getRegionTool, { ...bounds, temporalResolution: 'climatology', parameter }),
      );
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({
        omittedParameters: [],
        rows: [
          { [`${prefix}_OPTIMAL_ANG`]: 64, [`${prefix}_OPTIMAL_ANG_ORT`]: 'S' },
          { [`${prefix}_OPTIMAL_ANG`]: 23.5, [`${prefix}_OPTIMAL_ANG_ORT`]: 'N' },
          { [`${prefix}_OPTIMAL_ANG`]: 33, [`${prefix}_OPTIMAL_ANG_ORT`]: null },
        ],
      });
      const summaries = (result.structuredContent as { summaries: { parameter: string }[] })
        .summaries;
      expect(summaries.every((s) => !s.parameter.endsWith('_ORT'))).toBe(true);
      expect(text(result)).toContain(`${prefix}_OPTIMAL_ANG_ORT`);
    },
  );

  it('propagates statistic metadata through get_region and compare_locations on both surfaces', async () => {
    reply = (url) => {
      if (url.pathname.endsWith('/regional'))
        return Response.json({
          type: 'FeatureCollection',
          features: [feature({ T2M_MAX: { JAN: 12, ANN: 42 } }, 41.5)],
          header: { fill_value: -999 },
          parameters: { T2M_MAX: { units: 'C' } },
        });
      return Response.json({
        ...feature({ T2M_MAX: { JAN: 12, ANN: 42 }, T2M_MAX_AVG: { JAN: 7, ANN: 35 } }),
        header: { fill_value: -999 },
        parameters: { T2M_MAX: { units: 'C' }, T2M_MAX_AVG: { units: 'C' } },
      });
    };
    const { startDate: _s, endDate: _e, parameter: _p, ...bounds } = region;
    const reg = await settle(
      runRaw(getRegionTool, { ...bounds, temporalResolution: 'climatology', parameter: 'T2M_MAX' }),
    );
    expect(reg.isError).not.toBe(true);
    expect(reg.structuredContent).toMatchObject({
      parameters: [
        { code: 'T2M_MAX', statistic: expect.stringContaining('every year of the period') },
      ],
    });
    expect(text(reg)).toContain('every year of the period');

    const cmp = await settle(
      runRaw(compareLocationsTool, {
        locations: locations.slice(0, 2),
        selection: { mode: 'parameters', parameters: ['T2M_MAX', 'T2M_MAX_AVG'] },
      }),
    );
    expect(cmp.isError).not.toBe(true);
    expect(cmp.structuredContent).toMatchObject({
      parameters: [
        { code: 'T2M_MAX', statistic: expect.stringContaining('every year of the period') },
        { code: 'T2M_MAX_AVG', statistic: expect.stringContaining('average monthly T2M_MAX_AVG') },
      ],
      locations: [
        {
          parameters: [
            { code: 'T2M_MAX', statistic: expect.stringContaining('every year of the period') },
            {
              code: 'T2M_MAX_AVG',
              statistic: expect.stringContaining('average monthly T2M_MAX_AVG'),
            },
          ],
        },
        {
          parameters: [
            { code: 'T2M_MAX', statistic: expect.stringContaining('every year of the period') },
            {
              code: 'T2M_MAX_AVG',
              statistic: expect.stringContaining('average monthly T2M_MAX_AVG'),
            },
          ],
        },
      ],
    });
    expect(text(cmp)).toContain('average monthly T2M_MAX_AVG');
  });

  it('refuses custom-year comparison for hardiness before any site fetch', async () => {
    const result = await settle(
      runRaw(compareLocationsTool, {
        locations: locations.slice(0, 2),
        startYear: 1991,
        endYear: 2020,
        selection: { mode: 'parameters', parameters: ['T2M', 'T_ZONES', 'H_ZONES'] },
      }),
    );
    failure(result, 'unsupported_parameter');
    expect(result.structuredContent).toMatchObject({
      error: { data: { parameters: ['H_ZONES'] } },
    });
    expect(observations()).toHaveLength(0);
  });

  it('rewrites PRECTOT on get_region and compare_locations (including sort.parameter) and composes with deferral notice', async () => {
    reply = (url) => {
      if (url.pathname.endsWith('/regional'))
        return Response.json({
          type: 'FeatureCollection',
          features: [feature({ PRECTOTCORR: { '20240101': 2, '20240102': 4 } }, 41.5)],
          header: { fill_value: -999 },
          parameters: { PRECTOTCORR: { units: 'mm/day' } },
        });
      const lat = Number(url.searchParams.get('latitude'));
      return Response.json({
        ...feature({ PRECTOTCORR: { '20240101': lat, '20240102': lat + 2 } }, lat),
        header: { fill_value: -999 },
        parameters: { PRECTOTCORR: { units: 'mm/day' } },
      });
    };
    const reg = await settle(runRaw(getRegionTool, { ...region, parameter: 'PRECTOT' }));
    expect(reg.isError).not.toBe(true);
    expect(reg.structuredContent).toMatchObject({
      omittedParameters: [],
      notice: expect.stringContaining('PRECTOTCORR'),
    });
    expect(text(reg)).toContain('PRECTOTCORR');

    const twelve = Array.from({ length: 12 }, (_, i) => ({
      latitude: 30 + i,
      longitude: -100,
      label: `site ${i + 1}`,
    }));
    const cmp = await settle(
      runRaw(compareLocationsTool, {
        temporalResolution: 'daily',
        startDate: '2024-01-01',
        endDate: '2024-01-02',
        locations: twelve,
        selection: { mode: 'parameters', parameters: ['PRECTOT', 'PRECTOTCORR'] },
        sort: { parameter: 'PRECTOT', direction: 'desc' },
      }),
    );
    expect(cmp.isError).not.toBe(true);
    expect(cmp.structuredContent).toMatchObject({
      sort: { parameter: 'PRECTOTCORR', direction: 'desc' },
      locations: [{ locationId: 'location_10' }, ...Array.from({ length: 9 }, () => ({}))],
      notice: expect.stringMatching(/Input locations 11–12.*PRECTOTCORR/s),
    });
    expect(text(cmp)).toContain('PRECTOTCORR');
  });

  describe('geographic power notices (#49, #52, #53)', () => {
    it('emits UTC-only, all-null soil-wetness, and interim notices on get_region and omits when any cell is valid', async () => {
      /** 1. Regional IMERG_PRECTOT monthly all-null under LST -> UTC-only notice. */
      reply = () =>
        Response.json({
          type: 'FeatureCollection',
          features: [
            feature({ IMERG_PRECTOT: { '201501': -999, '201513': -999 } }, 40),
            feature({ IMERG_PRECTOT: { '201501': -999, '201513': -999 } }, 41),
          ],
          header: { fill_value: -999, time_standard: 'LST', sources: [] },
          parameters: { IMERG_PRECTOT: { units: 'mm/day' } },
        });
      const { startDate: _s, endDate: _e, parameter: _p, ...bounds } = region;
      const imergReg = await settle(
        runRaw(getRegionTool, {
          ...bounds,
          temporalResolution: 'monthly',
          startYear: 2015,
          endYear: 2015,
          parameter: 'IMERG_PRECTOT',
        }),
      );
      expect(imergReg.isError).not.toBe(true);
      expect(imergReg.structuredContent).toMatchObject({
        notice: expect.stringMatching(/IMERG_PRECTOT.*UTC/s),
      });
      expect(text(imergReg)).toContain((imergReg.structuredContent as { notice: string }).notice);

      /** 2. Regional SFMC all-null with GEOSIT -> both all-null soil-wetness + GEOSIT notices composed. */
      reply = () =>
        Response.json({
          type: 'FeatureCollection',
          features: [
            feature({ SFMC: { '20240101': -999, '20240102': -999 } }, 40),
            feature({ SFMC: { '20240101': -999, '20240102': -999 } }, 41),
          ],
          header: { fill_value: -999, time_standard: 'LST', sources: ['GEOSIT'] },
          parameters: { SFMC: { units: 'm3 m-3' } },
        });
      const sfmcReg = await settle(runRaw(getRegionTool, { ...region, parameter: 'SFMC' }));
      expect(sfmcReg.isError).not.toBe(true);
      const sfmcNotice = (sfmcReg.structuredContent as { notice: string }).notice;
      expect(sfmcNotice).toContain('No valid values for SFMC in this window');
      expect(sfmcNotice).toContain('GWETTOP, GWETROOT and GWETPROF');
      expect(sfmcNotice).toContain('GEOSIT');
      expect(text(sfmcReg)).toContain(sfmcNotice);

      /** 3. Regional SFMC with one valid cell stays quiet on all-null notice. */
      reply = () =>
        Response.json({
          type: 'FeatureCollection',
          features: [
            feature({ SFMC: { '20240103': -999, '20240104': -999 } }, 40),
            feature({ SFMC: { '20240103': 0.25, '20240104': -999 } }, 41),
          ],
          header: { fill_value: -999, time_standard: 'LST', sources: ['MERRA2'] },
          parameters: { SFMC: { units: 'm3 m-3' } },
        });
      const partialReg = await settle(
        runRaw(getRegionTool, {
          ...region,
          startDate: '2024-01-03',
          endDate: '2024-01-04',
          parameter: 'SFMC',
        }),
      );
      expect(partialReg.isError).not.toBe(true);
      expect(partialReg.structuredContent).not.toHaveProperty('notice');
    });

    it('emits comparison notices once across sites, stays quiet when one site has valid values, and composes with deferral', async () => {
      /** 1. Site 1 has GEOSIT, site 2 has FLASHFLUX; SFMC is all-null at both -> one combined notice. */
      reply = (url) => {
        const lat = Number(url.searchParams.get('latitude'));
        return Response.json({
          ...feature({ SFMC: { '20240101': -999, '20240102': -999 } }, lat),
          header: {
            fill_value: -999,
            time_standard: 'LST',
            sources: [lat === 40 ? 'GEOSIT' : 'FLASHFLUX'],
          },
          parameters: { SFMC: { units: 'm3 m-3' } },
        });
      };
      const allNullCmp = await settle(
        runRaw(compareLocationsTool, {
          temporalResolution: 'daily',
          startDate: '2024-01-01',
          endDate: '2024-01-02',
          locations: locations.slice(0, 2),
          selection: { mode: 'parameters', parameters: ['SFMC'] },
        }),
      );
      expect(allNullCmp.isError).not.toBe(true);
      const cmpNotice = (allNullCmp.structuredContent as { notice: string }).notice;
      expect(cmpNotice).toContain('No valid values for SFMC in this window');
      expect(cmpNotice).toContain('GWETTOP, GWETROOT and GWETPROF');
      expect(cmpNotice).toContain('GEOSIT');
      expect(cmpNotice).toContain('FLASHFLUX');
      expect(cmpNotice.match(/Part of this window/g)).toHaveLength(1);
      expect(text(allNullCmp)).toContain(cmpNotice);

      /** 2. Site 1 all-null, site 2 valid -> no all-null notice. */
      reply = (url) => {
        const lat = Number(url.searchParams.get('latitude'));
        return Response.json({
          ...feature({ SFMC: { '20240103': lat === 40 ? -999 : 0.31, '20240104': -999 } }, lat),
          header: { fill_value: -999, time_standard: 'LST', sources: ['MERRA2'] },
          parameters: { SFMC: { units: 'm3 m-3' } },
        });
      };
      const oneValidCmp = await settle(
        runRaw(compareLocationsTool, {
          temporalResolution: 'daily',
          startDate: '2024-01-03',
          endDate: '2024-01-04',
          locations: locations.slice(0, 2),
          selection: { mode: 'parameters', parameters: ['SFMC'] },
        }),
      );
      expect(oneValidCmp.isError).not.toBe(true);
      expect(oneValidCmp.structuredContent).not.toHaveProperty('notice');

      /** 3. Deferred comparison (12 sites) with IMERG_PRECTOT under LST + GEOSIT composes deferral + UTC-only + GEOSIT once. */
      const twelve = Array.from({ length: 12 }, (_, i) => ({
        latitude: 30 + i,
        longitude: -100,
        label: `site ${i + 1}`,
      }));
      reply = (url) =>
        Response.json({
          ...feature(
            { IMERG_PRECTOT: { '20240101': -999, '20240102': -999 } },
            Number(url.searchParams.get('latitude')),
          ),
          header: { fill_value: -999, time_standard: 'LST', sources: ['geosit'] },
          parameters: { IMERG_PRECTOT: { units: 'mm/day' } },
        });
      const deferredCmp = await settle(
        runRaw(compareLocationsTool, {
          temporalResolution: 'daily',
          startDate: '2024-01-01',
          endDate: '2024-01-02',
          locations: twelve,
          selection: { mode: 'parameters', parameters: ['IMERG_PRECTOT'] },
        }),
      );
      expect(deferredCmp.isError).not.toBe(true);
      const defNotice = (deferredCmp.structuredContent as { notice: string }).notice;
      expect(defNotice).toContain('Input locations 11–12 were not compared');
      expect(defNotice).toContain('IMERG_PRECTOT');
      expect(defNotice).toContain('UTC');
      expect(defNotice).toContain('GEOSIT');
      expect(defNotice.match(/GEOSIT/g)).toHaveLength(1);
      expect(text(deferredCmp)).toContain(defNotice);
    });

    it('wires #59 climatology partial-coverage locationIds on compare_locations and #63 UTC IMERG/TEMPO floors on region and comparison', async () => {
      /** 1. Regional daily UTC all-null IMERG_PRECTOT emits 1998-01-01 coverage floor on both surfaces. */
      reply = () =>
        Response.json({
          type: 'FeatureCollection',
          features: [
            feature({ IMERG_PRECTOT: { '19971230': -999, '19971231': -999 } }, 40),
            feature({ IMERG_PRECTOT: { '19971230': -999, '19971231': -999 } }, 41),
          ],
          header: { fill_value: -999, time_standard: 'UTC', sources: [] },
          parameters: { IMERG_PRECTOT: { units: 'mm/day' } },
        });
      const imergRegUtc = await settle(
        runRaw(getRegionTool, {
          ...region,
          timeStandard: 'UTC',
          startDate: '1997-12-30',
          endDate: '1997-12-31',
          parameter: 'IMERG_PRECTOT',
        }),
      );
      expect(imergRegUtc.isError).not.toBe(true);
      const imergRegNotice = (imergRegUtc.structuredContent as { notice: string }).notice;
      expect(imergRegNotice).toContain('IMERG_PRECTOT');
      expect(imergRegNotice).toContain('1998-01-01');
      expect(text(imergRegUtc)).toContain(imergRegNotice);

      /** 2. Comparison explicit climatology 1991-2020 flags affected locationIds only and preserves metadata.range. */
      const climRange =
        '30-year Meteorological and Solar Monthly & Annual Climatologies (January 1991 - December 2020)';
      reply = (url) => {
        const lat = Number(url.searchParams.get('latitude'));
        return Response.json({
          ...feature(
            {
              ALLSKY_SFC_SW_DNI: { JAN: lat === 40 ? 3.9 : -999, ANN: lat === 40 ? 5.26 : -999 },
              T2M: { JAN: -1.7, ANN: 12.0 },
            },
            lat,
          ),
          header: {
            fill_value: -999,
            time_standard: 'UTC',
            sources: ['MERRA2', 'SYN1DEG', 'POWER'],
            range: climRange,
          },
          parameters: {
            ALLSKY_SFC_SW_DNI: { units: 'kW-hr/m^2/day' },
            T2M: { units: 'C' },
          },
        });
      };
      const climCmp = await settle(
        runRaw(compareLocationsTool, {
          temporalResolution: 'climatology',
          timeStandard: 'UTC',
          startYear: 1991,
          endYear: 2020,
          locations: locations.slice(0, 2),
          selection: { mode: 'parameters', parameters: ['ALLSKY_SFC_SW_DNI', 'T2M'] },
        }),
      );
      expect(climCmp.isError).not.toBe(true);
      const climCmpSc = climCmp.structuredContent as {
        locations: Array<{ metadata: { range?: string } }>;
        notice?: string;
      };
      expect(climCmpSc.locations[0]?.metadata.range).toBe(climRange);
      expect(climCmpSc.notice).toContain('ALLSKY_SFC_SW_DNI');
      expect(climCmpSc.notice).toContain('2001');
      expect(climCmpSc.notice).toContain('location_1');
      expect(climCmpSc.notice).not.toContain('location_2');
      expect(climCmpSc.notice).not.toContain('T2M');
      expect(text(climCmp)).toContain(climCmpSc.notice!);

      /** Default climatology comparison (no years) and regional climatology emit no partial-coverage notice. */
      const defaultClimCmp = await settle(
        runRaw(compareLocationsTool, {
          temporalResolution: 'climatology',
          timeStandard: 'UTC',
          locations: locations.slice(0, 2),
          selection: { mode: 'parameters', parameters: ['ALLSKY_SFC_SW_DNI', 'T2M'] },
        }),
      );
      expect(defaultClimCmp.isError).not.toBe(true);
      expect(defaultClimCmp.structuredContent).not.toHaveProperty('notice');

      reply = () =>
        Response.json({
          type: 'FeatureCollection',
          features: [
            feature({ ALLSKY_SFC_SW_DNI: { JAN: 3.9, ANN: 5.26 } }, 40),
            feature({ ALLSKY_SFC_SW_DNI: { JAN: 3.7, ANN: 5.01 } }, 41),
          ],
          header: { fill_value: -999, time_standard: 'UTC', sources: ['SYN1DEG', 'POWER'] },
          parameters: { ALLSKY_SFC_SW_DNI: { units: 'kW-hr/m^2/day' } },
        });
      const { startDate: _rs, endDate: _re, parameter: _rp, ...regBounds } = region;
      const climReg = await settle(
        runRaw(getRegionTool, {
          ...regBounds,
          temporalResolution: 'climatology',
          timeStandard: 'UTC',
          parameter: 'ALLSKY_SFC_SW_DNI',
        }),
      );
      expect(climReg.isError).not.toBe(true);
      expect(climReg.structuredContent).not.toHaveProperty('notice');

      /** 3. Comparison hourly UTC all-null TEMPO emits 2023-08-02 / North America / daylight floor on both surfaces. */
      reply = (url) =>
        Response.json({
          ...feature(
            { NO2_TROP_VCD: { '2024060100': -999, '2024060101': -999 } },
            Number(url.searchParams.get('latitude')),
          ),
          header: { fill_value: -999, time_standard: 'UTC', sources: [] },
          parameters: { NO2_TROP_VCD: { units: 'molecules/cm^2' } },
        });
      const tempoCmp = await settle(
        runRaw(compareLocationsTool, {
          temporalResolution: 'hourly',
          timeStandard: 'UTC',
          startDate: '2024-06-01',
          endDate: '2024-06-01',
          locations: locations.slice(0, 2),
          selection: { mode: 'parameters', parameters: ['NO2_TROP_VCD'] },
        }),
      );
      expect(tempoCmp.isError).not.toBe(true);
      const tempoCmpNotice = (tempoCmp.structuredContent as { notice: string }).notice;
      expect(tempoCmpNotice).toContain('NO2_TROP_VCD');
      expect(tempoCmpNotice).toContain('2023-08-02');
      expect(tempoCmpNotice).toContain('North America');
      expect(tempoCmpNotice).toContain('daylight');
      expect(text(tempoCmp)).toContain(tempoCmpNotice);
    });
  });

  describe('input handling characterization (#56)', () => {
    it('characterizes stringified sort, null sort, and PRECTOT sort alias rewrite', async () => {
      reply = (url) => {
        const lat = Number(url.searchParams.get('latitude'));
        return Response.json({
          ...feature({ PRECTOTCORR: { '20240101': lat, '20240102': lat } }, lat),
          header: { fill_value: -999, sources: ['MERRA2'] },
          parameters: { PRECTOTCORR: { units: 'mm/day' } },
        });
      };
      const sorted = await settle(
        runRaw(compareLocationsTool, {
          temporalResolution: 'daily',
          startDate: '2024-1-1',
          endDate: '20240102',
          locations,
          selection: { mode: 'parameters', parameters: ['prectot'] },
          sort: '{"parameter":" prectot ","direction":"desc"}',
          community: null,
          units: null,
          timeStandard: null,
          canvas_id: null,
        }),
      );
      expect(sorted.isError).not.toBe(true);
      expect(sorted.structuredContent).toMatchObject({
        sort: { parameter: 'PRECTOTCORR', direction: 'desc' },
        locations: [{ latitude: 42 }, { latitude: 41 }, { latitude: 40 }],
      });

      reply = () => Response.json(point());
      const nullSort = await settle(
        runRaw(compareLocationsTool, {
          locations,
          selection,
          sort: null,
          startYear: null,
          endYear: null,
        }),
      );
      expect(nullSort.isError).not.toBe(true);
      expect(nullSort.structuredContent).toMatchObject({ sort: null });
    });

    it('accepts blank optional fields on region and compare including blank sort while rejecting malformed sort, whitespace, and blank required fields (#56)', async () => {
      reply = () =>
        Response.json({
          type: 'FeatureCollection',
          features: [feature({ T2M: { '20240101': 10, '20240102': 12 } })],
          header: { fill_value: -999, sources: ['MERRA2'] },
          parameters: { T2M: { units: 'C' } },
        });
      const regionBlank = await settle(
        runRaw(getRegionTool, {
          ...region,
          temporalResolution: '',
          community: '',
          units: '',
          timeStandard: '',
          canvas_id: '',
          startDate: '2024-1-1',
          endDate: '20240102',
        }),
      );
      expect(regionBlank.isError).not.toBe(true);
      expect(regionBlank.structuredContent).toMatchObject({
        dataset: null,
        request: {
          temporalResolution: 'daily',
          community: 'RE',
          units: 'metric',
          timeStandard: 'LST',
          startDate: '2024-01-01',
          endDate: '2024-01-02',
        },
      });
      expect(text(regionBlank)).toContain('daily');

      reply = () => Response.json(point());
      const compareBlank = await settle(
        runRaw(compareLocationsTool, {
          locations,
          temporalResolution: '',
          community: '',
          units: '',
          timeStandard: '',
          canvas_id: '',
          windSurface: '',
          windElevation: '',
          siteElevation: '',
          startYear: '',
          endYear: '',
          sort: { parameter: '', direction: '' },
          selection,
        }),
      );
      expect(compareBlank.isError).not.toBe(true);
      expect(compareBlank.structuredContent).toMatchObject({
        dataset: null,
        sort: null,
        request: {
          temporalResolution: 'climatology',
          community: 'RE',
          units: 'metric',
          timeStandard: 'LST',
        },
      });
      expect(text(compareBlank)).toContain('climatology');

      /** Stringified blank sort and top-level blank sort also normalize to undefined (#56, framework 0.13.29 blank_as_absent). */
      const stringifiedBlankSort = await settle(
        runRaw(compareLocationsTool, {
          locations,
          selection,
          sort: '{"parameter":"","direction":""}',
        }),
      );
      expect(stringifiedBlankSort.isError).not.toBe(true);
      expect(stringifiedBlankSort.structuredContent).toMatchObject({ sort: null });

      const blankStringSort = await settle(
        runRaw(compareLocationsTool, {
          locations,
          selection,
          sort: '',
        }),
      );
      expect(blankStringSort.isError).not.toBe(true);
      expect(blankStringSort.structuredContent).toMatchObject({ sort: null });

      /** Reject malformed sort variants, whitespace-only optional fields, mismatched windows, and blank required fields. */
      const invalidCalls: Array<[Parameters<typeof runRaw>[0], unknown]> = [
        [compareLocationsTool, { locations, selection, sort: { parameter: 'T2M', direction: '' } }],
        [
          compareLocationsTool,
          { locations, selection, sort: { parameter: '', direction: 'desc' } },
        ],
        [
          compareLocationsTool,
          { locations, selection, sort: { parameter: '', direction: '', extra: 1 } },
        ],
        [compareLocationsTool, { locations, selection, sort: { parameter: ' ', direction: ' ' } }],
        [compareLocationsTool, { locations, selection, sort: {} }],
        [compareLocationsTool, { locations, selection, temporalResolution: ' ' }],
        [
          compareLocationsTool,
          {
            locations,
            selection,
            temporalResolution: '',
            startDate: '2024-01-01',
            endDate: '2024-01-02',
          },
        ],
        [
          compareLocationsTool,
          {
            locations: [
              { latitude: 40, longitude: -120, label: '' },
              { latitude: 41, longitude: -120, label: 'b' },
            ],
            selection,
          },
        ],
        [getRegionTool, { ...region, temporalResolution: ' ' }],
        [
          getRegionTool,
          {
            latitudeMin: 40,
            latitudeMax: 42,
            longitudeMin: -122,
            longitudeMax: -120,
            parameter: 'T2M',
            temporalResolution: '',
            startYear: 2024,
            endYear: 2024,
          },
        ],
        [getRegionTool, { ...region, parameter: '' }],
        [getRegionTool, { ...region, canvas_id: '   ' }],
        [getRegionTool, { ...region, community: '   ' }],
      ];

      const beforeFetches = fetcher.mock.calls.length;
      for (const [toolDef, args] of invalidCalls) {
        const res = await runRaw(toolDef, args);
        expect(res.isError, `${toolDef.name} ${JSON.stringify(args)}`).toBe(true);
        expect(res.structuredContent, `${toolDef.name} ${JSON.stringify(args)}`).toMatchObject({
          error: { data: { reason: 'invalid_arguments' } },
        });
      }
      expect(fetcher.mock.calls).toHaveLength(beforeFetches);
    });

    it('keeps canvas_id: "" inline under DuckDB without staging or canvas_not_found (#55 + #56)', async () => {
      const native = await nativeFixture();
      try {
        reply = () => Response.json(point());
        const res = await settle(
          runRaw(compareLocationsTool, {
            locations,
            selection,
            canvas_id: '',
          }),
        );
        expect(res.isError).not.toBe(true);
        expect(res.structuredContent).toMatchObject({ dataset: null });
      } finally {
        await native.close();
      }
    });
  });
});

describe('a deferred comparison at the 20-location ceiling', () => {
  /** The captured ten-site default comparison, then ten deferred labels at the 120-character maximum. */
  it('stages the default climatology selection within the response budget, notice included', async () => {
    const fixture = await nativeFixture();
    const captured = ComparisonOutputSchema.omit({ rowCount: true, dataset: true }).parse(
      JSON.parse(
        await readFile(new URL('../../fixtures/comparison-full.json', import.meta.url), 'utf8'),
      ),
    );
    const compared = captured.request.locations;
    const deferred = compared.map((site, i) => ({
      latitude: site.latitude + 0.5,
      longitude: site.longitude,
      label: `deferred ${i + 1}`.padEnd(120, '·'),
    }));
    const source = initPowerService({
      config: { maxCanvasesPerProcess: 8, dataframeDropEnabled: true },
    });
    vi.spyOn(source, 'validateRequest').mockResolvedValue();
    vi.spyOn(source, 'point').mockImplementation(async (request) => {
      const location = captured.locations.find(
        (site) => site.latitude === request.latitude && site.longitude === request.longitude,
      )!;
      return {
        ...PowerDatasetSchema.parse({
          ...location,
          rows: captured.rows.filter((row) => row.locationId === location.locationId),
        }),
        request,
      };
    });
    try {
      const result = await runToolContract(
        compareLocationsTool,
        compareLocationsTool.input.parse({
          ...captured.request,
          locations: [...compared, ...deferred],
        }),
      );
      expect(result.isError).not.toBe(true);
      const output = result.structuredContent as {
        locations: unknown[];
        deferredLocations: unknown[];
        notice: string;
        summaryDatasets?: object;
      };
      expect(output.locations).toHaveLength(10);
      expect(output.deferredLocations).toStrictEqual(deferred);
      expect(output.notice).toContain('Input locations 11–20 were not compared');
      expect(output.summaryDatasets).toBeDefined();
      expect(JSON.stringify(result.structuredContent).length).toBeLessThanOrEqual(40_000);
      expect(text(result).length).toBeLessThanOrEqual(40_000);
    } finally {
      vi.restoreAllMocks();
      source.dispose();
      await fixture.close();
    }
  });
});

describe('normalize dataset_limit structured fields and lowerBound semantics (#62)', () => {
  const access = {
    endpointUrl: 'https://power.larc.nasa.gov/',
    fetchedAt: '2026-10-19T00:00:00Z',
    cacheHit: false,
  };
  const pointReq = PowerRequestSchema.parse({
    temporalResolution: 'daily',
    latitude: 40,
    longitude: -120,
    startDate: '2020-01-01',
    endDate: '2020-01-02',
    selection: { mode: 'parameters', parameters: ['T2M'] },
  });
  const regionReq = RegionRequestSchema.parse({
    temporalResolution: 'daily',
    latitudeMin: 40,
    latitudeMax: 42,
    longitudeMin: -122,
    longitudeMax: -120,
    parameter: 'T2M',
    startDate: '2020-01-01',
    endDate: '2020-01-02',
  });

  /** The bounds read the cap at call time, so a small one exercises the same boundaries. */
  const capRows = (rows: number) =>
    vi.spyOn(POWER_LIMITS as { rows: number }, 'rows', 'get').mockReturnValue(rows);
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('caps a dataset at 250,000 rows', () => {
    expect(POWER_LIMITS.rows).toBe(250_000);
  });

  it('reports exact columns, featureRows, and assertDatasetBounds rows limits', () => {
    capRows(1_000);
    const excessCols = Object.fromEntries(
      Array.from({ length: POWER_LIMITS.columns + 1 }, (_, i) => [`P${i}`, { '20200101': 1 }]),
    );
    let caught: unknown;
    try {
      normalizePoint(PointPayloadSchema.parse(feature(excessCols)), pointReq, access);
    } catch (error) {
      caught = error;
    }
    expect(caught).toMatchObject({
      data: {
        reason: 'dataset_limit',
        limit: 'columns',
        unit: 'columns',
        threshold: POWER_LIMITS.columns,
        measured: POWER_LIMITS.columns + 1,
      },
    });
    expect((caught as { data: Record<string, unknown> }).data.lowerBound).toBeUndefined();
    expect((caught as { data: { recovery: { hint: string } } }).data.recovery.hint).toMatch(
      /fewer parameters/i,
    );

    const excessSeries: Record<string, number> = {};
    for (let i = 0; i <= POWER_LIMITS.rows; i++) excessSeries[`K${i}`] = 1;
    let profileErr: unknown;
    try {
      normalizePoint(PointPayloadSchema.parse(feature({ T2M: excessSeries })), pointReq, access);
    } catch (error) {
      profileErr = error;
    }
    expect(profileErr).toMatchObject({
      data: {
        reason: 'dataset_limit',
        limit: 'rows',
        unit: 'rows',
        threshold: POWER_LIMITS.rows,
        measured: POWER_LIMITS.rows + 1,
      },
    });
    expect((profileErr as { data: Record<string, unknown> }).data.lowerBound).toBeUndefined();

    const oneRow = normalizePoint(
      PointPayloadSchema.parse(feature({ T2M: { '20200101': 1 } })),
      pointReq,
      access,
    ).rows[0]!;
    let boundsRowsErr: unknown;
    try {
      assertDatasetBounds(Array(POWER_LIMITS.rows + 1).fill(oneRow));
    } catch (error) {
      boundsRowsErr = error;
    }
    expect(boundsRowsErr).toMatchObject({
      data: {
        reason: 'dataset_limit',
        limit: 'rows',
        unit: 'rows',
        threshold: POWER_LIMITS.rows,
        measured: POWER_LIMITS.rows + 1,
      },
    });
    expect((boundsRowsErr as { data: Record<string, unknown> }).data.lowerBound).toBeUndefined();
  });

  it('marks assertDatasetBounds rowBytes lowerBound mid-loop and exact on the final row', () => {
    const bigRow = (chars: number) =>
      ({
        periodKey: '20200101',
        periodKind: 'day',
        date: '2020-01-01',
        year: 2020,
        month: 1,
        hour: null,
        latitude: 40,
        longitude: -120,
        elevation: null,
        T2M: 'x'.repeat(chars),
      }) as unknown as ObservationRow;

    let midErr: unknown;
    try {
      const r = bigRow(12 * 1024 * 1024);
      assertDatasetBounds([r, r, r, r]);
    } catch (error) {
      midErr = error;
    }
    expect(midErr).toMatchObject({
      data: {
        reason: 'dataset_limit',
        limit: 'rowBytes',
        unit: 'bytes',
        threshold: POWER_LIMITS.rowBytes,
        lowerBound: true,
      },
    });
    expect(Number((midErr as { data: { measured: number } }).data.measured)).toBeGreaterThan(
      POWER_LIMITS.rowBytes,
    );

    let lastErr: unknown;
    try {
      const r = bigRow(17 * 1024 * 1024);
      assertDatasetBounds([r, r]);
    } catch (error) {
      lastErr = error;
    }
    expect(lastErr).toMatchObject({
      data: {
        reason: 'dataset_limit',
        limit: 'rowBytes',
        unit: 'bytes',
        threshold: POWER_LIMITS.rowBytes,
      },
    });
    expect((lastErr as { data: Record<string, unknown> }).data.lowerBound).toBeUndefined();
  });

  it('marks normalizeRegion rows lowerBound when cells remain and exact on the last cell', () => {
    const start = Date.UTC(2000, 0, 1);
    const makeSeries = (count: number) => {
      const entries: Record<string, number> = {};
      for (let i = 0; i < count; i++) {
        const d = new Date(start + i * 86_400_000);
        const key = `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}${String(d.getUTCDate()).padStart(2, '0')}`;
        entries[key] = 1;
      }
      return entries;
    };
    capRows(1_000);
    const cell = feature({ T2M: makeSeries(600) });
    const collection = RegionPayloadSchema.parse({
      type: 'FeatureCollection',
      features: [cell, cell, cell],
    });
    let partialErr: unknown;
    try {
      normalizeRegion(collection, regionReq, access);
    } catch (error) {
      partialErr = error;
    }
    expect(partialErr).toMatchObject({
      data: {
        reason: 'dataset_limit',
        limit: 'rows',
        unit: 'rows',
        threshold: POWER_LIMITS.rows,
        measured: 1_200,
        lowerBound: true,
      },
    });
    expect((partialErr as { data: { recovery: { hint: string } } }).data.recovery.hint).toMatch(
      /bounding box/i,
    );

    collection.features.pop();
    let exactErr: unknown;
    try {
      normalizeRegion(collection, regionReq, access);
    } catch (error) {
      exactErr = error;
    }
    expect(exactErr).toMatchObject({
      data: {
        reason: 'dataset_limit',
        limit: 'rows',
        unit: 'rows',
        threshold: POWER_LIMITS.rows,
        measured: 1_200,
      },
    });
    expect((exactErr as { data: Record<string, unknown> }).data.lowerBound).toBeUndefined();
  });
});
