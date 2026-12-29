/** @fileoverview Point and discovery contracts through the real network and presentation seams. @module tests/mcp-server/tools/nasa-power-point-discovery */
import { readFile } from 'node:fs/promises';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import {
  createInMemoryStorage,
  createMockContext,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { POWER_LIMITS } from '@/config/server-config.js';
import { compareLocationsTool } from '@/mcp-server/tools/definitions/nasa-power-compare-locations.tool.js';
import { getClimatologyTool } from '@/mcp-server/tools/definitions/nasa-power-get-climatology.tool.js';
import { getTimeseriesTool } from '@/mcp-server/tools/definitions/nasa-power-get-timeseries.tool.js';
import { listReferenceTool } from '@/mcp-server/tools/definitions/nasa-power-list-reference.tool.js';
import { searchParametersTool } from '@/mcp-server/tools/definitions/nasa-power-search-parameters.tool.js';
import { initCanvasService } from '@/services/canvas/index.js';
import { initPowerService } from '@/services/power/index.js';
import { normalizePoint, PointPayloadSchema } from '@/services/power/normalize.js';
import { aliasMembership, PRESETS } from '@/services/power/presets.js';
import { PowerRequestSchema } from '@/services/power/types.js';
import { fakePower, streamedBody } from '../../fake-power.js';
import { markdownText } from '../../markdown-text.js';
import { sizedRefusal } from '../../sized-refusal.js';

const input = {
  temporalResolution: 'daily' as const,
  latitude: 47,
  longitude: -122,
  startDate: '2024-01-01',
  endDate: '2024-01-02',
  selection: { mode: 'parameters' as const, parameters: ['T2M'] },
};
const message = 'source\n**literal** | ``` \\ value https://example.com/source';
const dictionary = Object.fromEntries(
  [...new Set([...Object.values(PRESETS).flat(), 'PSC', 'WSC', 'RH2M'])].map((code) => [code, {}]),
);
const payload = (series: Record<string, Record<string, number | string>>) => ({
  type: 'Feature',
  geometry: { type: 'Point', coordinates: [-122, 47] },
  properties: { parameter: series },
  header: { fill_value: -999, time_standard: 'LST', sources: ['https://example.com/source'] },
  parameters: { T2M: { units: 'C', longname: message, nested: { retained: [null, 0, message] } } },
  messages: [message],
});
let source: ReturnType<typeof initPowerService>;
let canvas: ReturnType<typeof initCanvasService>;
let body = payload({ T2M: { '20240101': 0, '20240102': -999 } });
let entries: Record<string, object> = dictionary;
let status = 200;
const fetcher = vi.fn<typeof fetch>(async (url) => {
  if (String(url).includes('/parameters?')) return Response.json(entries);
  if (String(url).endsWith('/configuration'))
    return Response.json({ settings: { start: '1981-01-01', end: '2025-12-31' } });
  return Response.json(status === 200 ? body : { messages: [message] }, { status });
});
const text = (result: Awaited<ReturnType<typeof runToolContract>>) =>
  result.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('\n');
/** Deliberately admit malformed wire arguments to exercise the public parser. */
const runRaw = <T extends Parameters<typeof runToolContract>[0]>(definition: T, args: unknown) =>
  runToolContract(definition, args as Parameters<typeof runToolContract<T>>[1]);
async function settle<T>(promise: Promise<T>): Promise<T> {
  await vi.advanceTimersByTimeAsync(6000);
  return promise;
}
function failure(result: Awaited<ReturnType<typeof runToolContract>>, reason: string) {
  expect(result.isError).toBe(true);
  expect(result.structuredContent).toMatchObject({
    error: { data: { reason, recovery: { hint: expect.any(String) } } },
  });
  const { error } = result.structuredContent as { error: { data: { recovery: { hint: string } } } };
  expect(markdownText(text(result))).toContain(error.data.recovery.hint);
  expect(text(result)).toContain(reason);
}

describe('point tool consumption contracts', () => {
  it('explains point-only custom climatology years and categorical exclusions on both surfaces', async () => {
    const coverage = await runToolContract(listReferenceTool, { topic: 'coverage' });
    const coverageData = coverage.structuredContent as {
      entries: Array<{
        code: string;
        earliestDate?: string;
        resolutions?: string[];
        description: string;
      }>;
      guidance: string[];
    };
    const coverageGuidance = coverageData.guidance.join(' ');
    expect(coverageGuidance).toContain('Regional climatology accepts no year fields');
    expect(markdownText(text(coverage))).toContain('Regional climatology accepts no year fields');
    /** Window ends move with the date and the product configuration, so none is written as a year. */
    const ends =
      'Daily and hourly windows end at the current UTC date, monthly windows at the current month, and climatology at the end year its product configuration reports; a refused window states the range in force.';
    expect(coverageGuidance).toContain(ends);
    expect(markdownText(text(coverage))).toContain(ends);
    expect(coverageGuidance).toContain('span at least two calendar years');
    expect(coverageGuidance).not.toMatch(/\b(?:19|20)\d{2}\b/);

    /** Coverage entries document 2001 SYN1deg solar (#59), IMERG/TEMPO starts, grid cells and request sizes (#63). */
    const byCode = new Map(coverageData.entries.map((entry) => [entry.code, entry]));
    expect(byCode.get('solar')).toMatchObject({
      earliestDate: '1984-01-01',
      resolutions: ['hourly', 'daily', 'monthly', 'climatology'],
      description: expect.stringMatching(/2001.*SYN1deg|SYN1deg.*2001/s),
    });
    expect(byCode.get('imerg')).toMatchObject({
      earliestDate: '1998-01-01',
      resolutions: ['daily', 'monthly', 'climatology'],
      description: expect.stringContaining('UTC'),
    });
    expect(byCode.get('tempo')).toMatchObject({
      earliestDate: '2023-08-02',
      resolutions: ['hourly'],
      description: expect.stringMatching(/UTC.*North America.*daylight/s),
    });
    const gridCells = byCode.get('grid_cells');
    expect(gridCells).toBeDefined();
    expect(gridCells).not.toHaveProperty('earliestDate');
    expect(gridCells?.description).toMatch(/0\.5°.*0\.625°.*1° × 1°/s);
    const requestSize = byCode.get('request_size');
    expect(requestSize).toBeDefined();
    expect(requestSize).not.toHaveProperty('earliestDate');
    expect(requestSize?.description).toMatch(/366.*300,000/s);
    const renderedCoverage = markdownText(text(coverage));
    for (const code of ['solar', 'imerg', 'tempo', 'grid_cells', 'request_size']) {
      expect(renderedCoverage).toContain(code);
      expect(renderedCoverage).toContain(byCode.get(code)!.description);
    }
    const missing = await runToolContract(listReferenceTool, { topic: 'missing_data' });
    expect((missing.structuredContent as { guidance: string[] }).guidance.join(' ')).toContain(
      'categorical',
    );
    expect(markdownText(text(missing))).toContain('TM_ZONES');
    expect(markdownText(text(missing))).toContain('H_ZONES');
  });
  it.each(['SI_TILTED_AVG', 'SI_TILTED_MIN', 'SI_TILTED_MAX'])(
    'reports returned %s aliases and source messages on both surfaces',
    async (alias) => {
      entries = { [alias]: {} };
      body = payload({
        [`${alias}_HORIZONTAL`]: { JAN: 0, ANN: 2 },
        [`${alias}_OPTIMAL_ANG_ORT`]: { JAN: 'S', ANN: 'N' },
      });
      const result = await settle(
        runRaw(getClimatologyTool, {
          latitude: 47,
          longitude: -122,
          selection: { mode: 'parameters', parameters: [alias] },
        }),
      );
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({
        expansions: { [alias]: [`${alias}_HORIZONTAL`, `${alias}_OPTIMAL_ANG_ORT`] },
        omittedParameters: [],
        metadata: { messages: [message] },
        rows: [{ [`${alias}_OPTIMAL_ANG_ORT`]: 'S' }, { [`${alias}_OPTIMAL_ANG_ORT`]: 'N' }],
      });
      const rendered = markdownText(text(result));
      expect(rendered).toContain(alias);
      expect(rendered).toContain(`${alias}_OPTIMAL_ANG_ORT`);
      expect(rendered).toContain(message);
    },
  );
  it.each([
    [
      'climatology hour-extreme and tracker groups',
      getClimatologyTool,
      {},
      {
        ALLSKY_SFC_SW_DWN_HR_MAX: ['ALLSKY_SFC_SW_DWN_00_MAX', 'ALLSKY_SFC_SW_DWN_23_MAX'],
        SI_TRACKER_AVG: ['SI_TRACKER_AVG_DUAL', 'SI_TRACKER_AVG_VSAT'],
      },
      { JAN: 1, ANN: 2 },
    ],
    [
      'a monthly hour group',
      getTimeseriesTool,
      { temporalResolution: 'monthly', startYear: 2023, endYear: 2023 },
      { ALLSKY_SFC_SW_DWN_HR: ['ALLSKY_SFC_SW_DWN_00', 'ALLSKY_SFC_SW_DWN_23'] },
      { '202301': 1, '202313': 2 },
    ],
  ] as const)(
    'reports returned %s under expansions on both surfaces',
    async (_shape, definition, window, expansions, values) => {
      const members: readonly string[] = Object.values(expansions).flat();
      entries = Object.fromEntries(Object.keys(expansions).map((alias) => [alias, {}]));
      body = payload(Object.fromEntries(members.map((code) => [code, values])));
      const result = await settle(
        runRaw(definition, {
          latitude: 41.9,
          longitude: -93.6,
          ...window,
          selection: { mode: 'parameters', parameters: Object.keys(expansions) },
        }),
      );
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({ expansions, omittedParameters: [] });
      expect(text(result)).not.toContain('[` code `, ` messages `]');
      for (const code of members) expect(text(result)).toContain(code);
    },
  );
  it.each([
    [
      getClimatologyTool,
      { community: 'AG', selection: { mode: 'parameters', parameters: ['GDD10'] } },
      ['GDD10'],
      'daily',
    ],
    [
      getTimeseriesTool,
      {
        temporalResolution: 'monthly',
        startYear: 2023,
        endYear: 2023,
        selection: { mode: 'parameters', parameters: ['T2M', 'ALLSKY_SFC_SW_DWN_HR_MIN'] },
      },
      ['ALLSKY_SFC_SW_DWN_HR_MIN'],
      'climatology',
    ],
  ] as const)(
    'refuses codes POWER lists but does not serve, on both surfaces, before any request (%#)',
    async (definition, args, parameters, recovery) => {
      entries = Object.fromEntries(['T2M', ...parameters].map((code) => [code, {}]));
      const result = await settle(
        runRaw(definition, { latitude: 41.9, longitude: -93.6, ...args }),
      );
      failure(result, 'unsupported_parameter');
      expect(result.structuredContent).toMatchObject({
        error: { data: { parameters, recovery: { hint: expect.stringContaining(recovery) } } },
      });
      for (const code of parameters) expect(text(result)).toContain(code);
      expect(fetcher).not.toHaveBeenCalled();
    },
  );
  it('publishes canonical wind long names and resolution-specific preset expansions on both paths', async () => {
    const wind = await runToolContract(listReferenceTool, { topic: 'wind_surfaces' });
    expect(wind.structuredContent).toMatchObject({
      entries: expect.arrayContaining([
        expect.objectContaining({ code: 'airportgrass', description: 'Airport: flat rough grass' }),
        expect.objectContaining({
          code: 'vegtype_1',
          description: '35-m broadleaf-evergreen trees (70% coverage)',
        }),
        expect.objectContaining({ code: 'airportice', aliases: ['airport_ice', 'airport ice'] }),
      ]),
    });
    const windEntries = (
      wind.structuredContent as { entries: { code: string; description: string }[] }
    ).entries;
    expect(windEntries.filter((entry) => !['WSC', 'PSC'].includes(entry.code))).toHaveLength(17);
    for (const entry of windEntries) expect(text(wind)).toContain(entry.description);
    const presets = await runToolContract(listReferenceTool, { topic: 'presets' });
    expect(presets.structuredContent).toMatchObject({
      entries: expect.arrayContaining([
        expect.objectContaining({
          code: 'agroclimatology',
          resolutions: ['hourly'],
          parameters: ['T2M', 'PRECTOTCORR', 'GWETROOT', 'GWETPROF', 'ALLSKY_SFC_SW_DWN'],
        }),
        expect.objectContaining({
          code: 'agroclimatology',
          resolutions: ['daily', 'climatology'],
          parameters: [
            'T2M',
            'PRECTOTCORR',
            'GWETROOT',
            'GWETPROF',
            'ALLSKY_SFC_SW_DWN',
            'T2M_MAX',
            'T2M_MIN',
          ],
        }),
        expect.objectContaining({
          code: 'agroclimatology',
          resolutions: ['monthly'],
          parameters: [
            'T2M',
            'PRECTOTCORR',
            'GWETROOT',
            'GWETPROF',
            'ALLSKY_SFC_SW_DWN',
            'T2M_MAX',
            'T2M_MIN',
            'T2M_MAX_AVG',
            'T2M_MIN_AVG',
          ],
        }),
      ]),
    });
    expect(text(presets)).toContain('T2M_MIN');
    expect(text(presets)).toContain('T2M_MAX_AVG');
    expect(text(presets)).toContain('T2M_MIN_AVG');
    const agro = (
      presets.structuredContent as {
        entries: { code: string; resolutions?: string[]; description: string }[];
      }
    ).entries.find(
      (entry) => entry.code === 'agroclimatology' && entry.resolutions?.[0] === 'daily',
    );
    expect(agro?.description).toMatch(/GDD\*.*daily/);
    expect(agro?.description).toContain('T2M_MAX_AVG');
    expect(markdownText(text(presets))).toContain(agro?.description);
  });
  it.each([
    'airportgrass',
    'airportice',
    'seaice',
    'openwater',
    ...Array.from({ length: 12 }, (_, i) => `vegtype_${i + 1}`),
    'vegtype_20',
  ])('sends canonical wind surface %s unchanged on both paths', async (windSurface) => {
    const result = await settle(
      runRaw(getTimeseriesTool, { ...input, windElevation: 100, windSurface }),
    );
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({ request: { windSurface } });
    expect(new URL(String(fetcher.mock.calls.at(-1)?.[0])).searchParams.get('wind-surface')).toBe(
      windSurface,
    );
    expect(text(result)).toContain(windSurface);
  });
  it('deduplicates normalized scientific codes without losing request provenance', async () => {
    const result = await settle(
      runToolContract(getTimeseriesTool, {
        ...input,
        selection: { mode: 'parameters', parameters: ['t2m', ' T2M ', 'rh2m'] },
      }),
    );
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      request: { selection: { parameters: ['T2M', 'RH2M'] } },
    });
    expect(new URL(String(fetcher.mock.calls.at(-1)?.[0])).searchParams.get('parameters')).toBe(
      'T2M,RH2M',
    );
    expect(text(result)).toContain('RH2M');
  });
  it.each([0, 100, 250])(
    'clamps discovery limits and discloses the effective cap at offset %s',
    async (offset) => {
      entries = Object.fromEntries(Array.from({ length: 120 }, (_, i) => [`P${i}`, {}]));
      const result = await runRaw(searchParametersTool, { limit: 101, offset });
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({
        limit: 100,
        total: 120,
        offset,
        entries: expect.any(Array),
        hasMore: offset === 0,
        truncated: offset === 0,
        notice: 'The effective entry limit is 100; larger requested limits are capped.',
      });
      expect((result.structuredContent as { entries: unknown[] }).entries).toHaveLength(
        offset === 0 ? 100 : offset === 100 ? 20 : 0,
      );
      expect(text(result)).toContain(
        'The effective entry limit is 100; larger requested limits are capped.',
      );
    },
  );
  it('marks upstream 429 retryable for the caller while stopping this call', async () => {
    fetcher.mockImplementationOnce(async () =>
      Response.json({ messages: ['slow down'] }, { status: 429, headers: { 'Retry-After': '2' } }),
    );
    const result = await settle(runToolContract(searchParametersTool, {}));
    failure(result, 'upstream_rate_limited');
    expect(result.structuredContent).toMatchObject({
      error: { data: { retryable: true, status: 429, retryAfter: '2', messages: ['slow down'] } },
    });
    expect(text(result)).toContain('slow down');
    expect(text(result)).not.toContain('not retryable');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it.each(
    (['RE', 'SB', 'AG'] as const).flatMap((community) =>
      (['hourly', 'daily', 'monthly', 'climatology'] as const).map((temporalResolution) => ({
        community,
        temporalResolution,
      })),
    ),
  )(
    'uses the exact agroclimatology expansion for $community/$temporalResolution',
    async ({ community, temporalResolution }) => {
      const extremes =
        temporalResolution === 'hourly'
          ? {}
          : temporalResolution === 'monthly'
            ? { T2M_MAX: {}, T2M_MIN: {}, T2M_MAX_AVG: {}, T2M_MIN_AVG: {} }
            : { T2M_MAX: {}, T2M_MIN: {} };
      entries = { ...dictionary, ...extremes };
      body = payload(extremes);
      const window =
        temporalResolution === 'daily' || temporalResolution === 'hourly'
          ? { startDate: '2024-01-01', endDate: '2024-01-02' }
          : /** NASA computes a climatology over at least two calendar years. */
            { startYear: temporalResolution === 'climatology' ? 2023 : 2024, endYear: 2024 };
      const result = await settle(
        runRaw(temporalResolution === 'climatology' ? getClimatologyTool : getTimeseriesTool, {
          latitude: 47,
          longitude: -122,
          community,
          ...(temporalResolution === 'climatology' ? {} : { temporalResolution }),
          ...window,
          selection: { mode: 'preset', preset: 'agroclimatology' },
        }),
      );
      expect(result.isError).not.toBe(true);
      expect(
        new URL(String(fetcher.mock.calls.at(-1)?.[0])).searchParams.get('parameters')?.split(','),
      ).toEqual([
        'T2M',
        'PRECTOTCORR',
        'GWETROOT',
        'GWETPROF',
        'ALLSKY_SFC_SW_DWN',
        ...(temporalResolution === 'hourly' ? [] : ['T2M_MAX', 'T2M_MIN']),
        ...(temporalResolution === 'monthly' ? ['T2M_MAX_AVG', 'T2M_MIN_AVG'] : []),
      ]);
      if (temporalResolution !== 'hourly') {
        expect(text(result)).toContain('T2M_MAX');
        expect(result.structuredContent).toMatchObject({
          parameters: expect.arrayContaining([expect.objectContaining({ code: 'T2M_MAX' })]),
        });
      }
    },
  );
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-19T00:00:00Z'));
    body = payload({ T2M: { '20240101': 0, '20240102': -999 } });
    entries = dictionary;
    status = 200;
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

  it('preserves missing, omitted, nested and literal source values on both paths', async () => {
    const result = await settle(
      runToolContract(getTimeseriesTool, {
        ...input,
        selection: { mode: 'parameters', parameters: [' t2m ', 'RH2M'] },
      }),
    );
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      rowCount: 2,
      dataset: null,
      request: {
        community: 'RE',
        units: 'metric',
        timeStandard: 'LST',
        selection: { parameters: ['T2M', 'RH2M'] },
      },
      rows: [{ T2M: 0, elevation: null }, { T2M: null }],
      omittedParameters: [{ code: 'RH2M', messages: [message] }],
      summaries: [{ validCount: 1, fillCount: 1, absentKeyCount: 0, mean: 0 }],
      parameters: [{ longName: message, extra: { nested: { retained: [null, 0, message] } } }],
    });
    expect(text(result)).toContain(message);
    expect(text(result)).toContain('[https://example.com/source](<https://example.com/source>)');
    for (const field of ['omittedParameters', 'fillCount', 'rowCount', 'endpointUrl'])
      expect(text(result)).toContain(field);
  });

  it('defaults omitted temporal resolution to daily', async () => {
    const { temporalResolution: _resolution, ...daily } = input;
    const result = await settle(runToolContract(getTimeseriesTool, daily));
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({ request: { temporalResolution: 'daily' } });
  });

  it('keeps absent periods distinct from fills in each parameter summary', async () => {
    body = payload({ T2M: { '20240101': 0, '20240102': -999 }, RH2M: { '20240101': 20 } });
    const result = await settle(
      runToolContract(getTimeseriesTool, {
        ...input,
        selection: { mode: 'parameters', parameters: ['T2M', 'RH2M'] },
      }),
    );
    expect(result.structuredContent).toMatchObject({
      rows: [
        { RH2M: 20, T2M: 0 },
        { RH2M: null, T2M: null },
      ],
      summaries: expect.arrayContaining([
        expect.objectContaining({ parameter: 'T2M', fillCount: 1, absentKeyCount: 0 }),
        expect.objectContaining({ parameter: 'RH2M', fillCount: 0, absentKeyCount: 1 }),
      ]),
    });
    expect(text(result)).toContain('absentKeyCount');
  });

  it.each([
    ['hourly', 15],
    ['daily', 20],
  ] as const)(
    'accepts the exact %s parameter cap before correction additions',
    async (temporalResolution, count) => {
      const parameters = Array.from({ length: count }, (_, index) => `P${index}`);
      entries = Object.fromEntries(parameters.map((code) => [code, {}]));
      body = payload({});
      const result = await settle(
        runRaw(getTimeseriesTool, {
          ...input,
          temporalResolution,
          selection: { mode: 'parameters', parameters },
        }),
      );
      expect(result.isError).not.toBe(true);
      const corrected = await settle(
        runRaw(getTimeseriesTool, {
          ...input,
          temporalResolution,
          selection: { mode: 'parameters', parameters },
          siteElevation: 1,
        }),
      );
      failure(corrected, 'unsupported_parameter');
    },
  );

  it('rejects an unpaired climatology year and validates a custom product range', async () => {
    failure(
      await settle(
        runToolContract(getClimatologyTool, { latitude: 47, longitude: -122, startYear: 2020 }),
      ),
      'invalid_window',
    );
    body = payload({ T2M: { JAN: 1, ANN: 2 } });
    const result = await settle(
      runToolContract(getClimatologyTool, {
        latitude: 47,
        longitude: -122,
        startYear: 2020,
        endYear: 2023,
        selection: input.selection,
      }),
    );
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({ request: { startYear: 2020, endYear: 2023 } });
    const url = new URL(String(fetcher.mock.calls.at(-1)?.[0]));
    expect(url.searchParams.get('start')).toBe('2020');
    expect(url.searchParams.get('end')).toBe('2023');
  });

  it.each([
    [
      'hourly',
      { startDate: '2024-01-01', endDate: '2024-01-01' },
      { '2024010100': 2, '2024010101': 4 },
      ['hour', 'hour'],
    ],
    [
      'monthly',
      { startYear: 2024, endYear: 2024 },
      { '202401': 2, '202402': 4, '202413': 90 },
      ['month', 'month', 'annual'],
    ],
  ] as const)(
    'retains %s periods and separates annual statistics',
    async (resolution, window, series, kinds) => {
      body = payload({ T2M: series });
      const result = await settle(
        runRaw(getTimeseriesTool, {
          temporalResolution: resolution,
          latitude: 47,
          longitude: -122,
          selection: input.selection,
          ...window,
        }),
      );
      expect(result.isError).not.toBe(true);
      const data = result.structuredContent as {
        rows: { periodKind: string }[];
        summaries: { mean: number }[];
      };
      expect(data.rows.map((row) => row.periodKind)).toEqual(kinds);
      expect(data.summaries.map((summary) => summary.mean)).toEqual(
        resolution === 'monthly' ? [3, 90] : [3],
      );
      for (const kind of kinds) expect(text(result)).toContain(kind);
    },
  );

  it('retains dynamic tilted orientation and source climatology range inline', async () => {
    body = {
      ...payload({
        SI_TILTED_AVG_OPTIMAL: { JAN: 2, ANN: 8 },
        SI_TILTED_AVG_OPTIMAL_ANG_ORT: { JAN: message, ANN: 'N' },
      }),
      header: { ...body.header, range: 'source product range' },
    } as typeof body;
    const result = await settle(
      runToolContract(getClimatologyTool, {
        latitude: 47,
        longitude: -122,
        selection: { mode: 'parameters', parameters: ['SI_EF_TILTED_SURFACE'] },
      }),
    );
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      dataset: null,
      rowCount: 2,
      metadata: { range: 'source product range' },
      expansions: {
        SI_EF_TILTED_SURFACE: ['SI_TILTED_AVG_OPTIMAL', 'SI_TILTED_AVG_OPTIMAL_ANG_ORT'],
      },
      rows: [{ SI_TILTED_AVG_OPTIMAL_ANG_ORT: message }, { SI_TILTED_AVG_OPTIMAL_ANG_ORT: 'N' }],
    });
    const data = result.structuredContent as { summaries: { parameter: string }[] };
    expect(data.summaries.every((summary) => !summary.parameter.endsWith('_ORT'))).toBe(true);
    expect(text(result)).toContain(message);
    expect(text(result)).toContain('source product range');
    expect(new URL(String(fetcher.mock.calls.at(-1)?.[0])).searchParams.has('start')).toBe(false);
  });

  it.each(['airport_ice', 'airport ice', 'airportice'] as const)(
    'normalizes wind alias %s and adds correction once',
    async (windSurface) => {
      const result = await settle(
        runToolContract(getTimeseriesTool, {
          ...input,
          windElevation: 50,
          windSurface,
          siteElevation: 0,
        }),
      );
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({ request: { windSurface: 'airportice' } });
      const url = new URL(String(fetcher.mock.calls.at(-1)?.[0]));
      expect(url.searchParams.get('parameters')).toBe('T2M,PSC,WSC');
      expect(url.searchParams.get('wind-surface')).toBe('airportice');
    },
  );

  it.each([
    [{ endDate: '2023-12-31' }, 'invalid_window'],
    [{ windElevation: 50 }, 'invalid_correction'],
    [{ windElevation: 100, windSurface: 'grass' }, 'invalid_arguments'],
    [{ selection: { mode: 'parameters', parameters: ['PSC'] } }, 'invalid_correction'],
    [{ selection: { mode: 'parameters', parameters: ['UNKNOWN'] } }, 'unsupported_parameter'],
    [
      { temporalResolution: 'hourly', selection: { mode: 'preset', preset: 'building_hvac' } },
      'unsupported_preset',
    ],
    [
      {
        temporalResolution: 'hourly',
        selection: {
          mode: 'parameters',
          parameters: Array.from({ length: 16 }, (_, i) => `P${i}`),
        },
      },
      'invalid_arguments',
    ],
  ])('returns actionable declared failure for %j', async (extra, reason) => {
    const result = await settle(runRaw(getTimeseriesTool, { ...input, ...extra }));
    failure(result, reason);
  });

  describe('window refusals that state their range', () => {
    const inRange = 'Resend the request with dates or years inside the range this error states.';
    it.each([
      [
        'a timeseries window past today',
        getTimeseriesTool,
        { ...input, endDate: '2026-10-20' },
        'Daily dates must fall within 1981-01-01 to 2026-10-19.',
        inRange,
        [],
      ],
      [
        'a single-year climatology',
        getClimatologyTool,
        { latitude: 47, longitude: -122, startYear: 2020, endYear: 2020 },
        'Climatology years must span at least two calendar years, with startYear before endYear.',
        'Resend with endYear after startYear, or omit both years to use the source product range.',
        [],
      ],
      [
        'a climatology past its configured end',
        getClimatologyTool,
        { latitude: 47, longitude: -122, startYear: 2010, endYear: 2026 },
        'Climatology years must fall within 1981 to 2025.',
        inRange,
        ['/api/temporal/climatology/configuration'],
      ],
    ] as const)(
      'refuses %s on both surfaces',
      async (_label, definition, args, message, hint, requested) => {
        const result = await settle(runRaw(definition, args));
        failure(result, 'invalid_window');
        expect(result.structuredContent).toMatchObject({
          error: { message, data: { recovery: { hint } } },
        });
        expect(markdownText(text(result))).toContain(`Error: ${message}`);
        expect(fetcher.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual(requested);
        expect(
          definition.errors?.find((entry) => entry.reason === 'invalid_window')?.recovery,
        ).toBe(inRange);
      },
    );
  });

  it('renders NASA rejection facts as plain lines that read back exactly', async () => {
    status = 422;
    const result = await settle(runToolContract(getTimeseriesTool, input));
    const { error } = result.structuredContent as { error: { message: string } };
    expect(error.message).toBe(
      `NASA POWER rejected the request.\nstatus: 422\nmessages[0]: ${message}`,
    );
    const [errorBlock] = text(result).split('\n\n');
    expect(markdownText(errorBlock ?? '').replace(/\n$/, '')).toBe(`Error: ${error.message}`);
  });

  it('returns empty observations without inventing rows or statistics', async () => {
    body = payload({});
    const result = await settle(runToolContract(getTimeseriesTool, input));
    expect(result.structuredContent).toMatchObject({
      rows: [],
      summaries: [],
      rowCount: 0,
      omittedParameters: [{ code: 'T2M' }],
    });
    expect(text(result)).toContain('omittedParameters');
  });

  it('returns actionable canvas_required when complete daily data exceeds inline bounds', async () => {
    body = payload({
      T2M: Object.fromEntries(
        Array.from({ length: 366 }, (_, i) => {
          const key = new Date(Date.UTC(2024, 0, i + 1))
            .toISOString()
            .slice(0, 10)
            .replaceAll('-', '');
          return [key, i];
        }),
      ),
    });
    failure(
      await settle(runToolContract(getTimeseriesTool, { ...input, endDate: '2024-12-31' })),
      'canvas_required',
    );
  });

  it.each([400, 422, 429])(
    'retains upstream %s diagnostics in both failure paths',
    async (code) => {
      status = code;
      const result = await settle(runToolContract(getTimeseriesTool, input));
      failure(result, code === 429 ? 'upstream_rate_limited' : 'upstream_rejected');
      expect(result.structuredContent).toMatchObject({ error: { data: { messages: [message] } } });
      expect(markdownText(text(result))).toContain(message);
    },
  );

  it.each([
    { ...input, latitude: 91 },
    { ...input, community: 're' },
    { ...input, timeStandard: 'utc' },
    { ...input, startDate: '2024-02-30' },
  ])('rejects invalid public input %j before fetching', async (args) => {
    const result = await runRaw(getTimeseriesTool, args);
    expect(result.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.InvalidParams },
    });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('filters every token against the complete dictionary before sorted pagination', async () => {
    entries = Object.fromEntries(
      Array.from({ length: 120 }, (_, i) => [
        `P${String(i).padStart(3, '0')}`,
        { name: 'Air Temperature', definition: i % 2 ? `Depth ${message}` : 'Surface' },
      ]),
    );
    const result = await settle(
      runToolContract(searchParametersTool, { filter: 'AIR depth', offset: 2, limit: 2 }),
    );
    expect(result.structuredContent).toMatchObject({
      community: 'RE',
      temporalResolution: 'daily',
      total: 60,
      hasMore: true,
      truncated: true,
      entries: [{ code: 'P005' }, { code: 'P007' }],
    });
    expect(text(result)).toContain(`Depth ${message}`);
    expect(text(result)).toContain('P007');
  });

  /** Exact representative records captured from NASA monthly/climatology RE dictionaries. */
  const nullableDictionary = (resolution: 'monthly' | 'climatology') => ({
    AIRMASS_HR: {
      type: null,
      temporal: resolution.toUpperCase(),
      source: null,
      community: 'RE',
      calculated: false,
      inputs: null,
      units: null,
      name: 'Air Mass (Hour-Based Parameter Set)',
      definition: null,
    },
    ...(resolution === 'climatology'
      ? {
          SI_TILTED_AVG: {
            type: null,
            temporal: 'CLIMATOLOGY',
            source: 'POWER',
            community: 'RE',
            calculated: true,
            inputs:
              "['ALLSKY_SFC_SW_DWN_HR', 'ALLSKY_SFC_SW_DIFF_HR', 'ALLSKY_SFC_SW_DNI_HR', 'ALLSKY_SRF_ALB_HR', 'SG_SZA_HR', 'SG_SAA_HR']",
            units: null,
            name: null,
            definition: null,
          },
        }
      : {}),
    T2M: {
      type: 'METEOROLOGY',
      temporal: resolution.toUpperCase(),
      source: 'SOURCE',
      community: 'RE',
      calculated: false,
      inputs: null,
      units: 'C',
      name: 'Temperature at 2 Meters',
      definition:
        'The average air (dry bulb) temperature at 2 meters above the surface of the earth.',
    },
  });

  it.each(['monthly', 'climatology'] as const)(
    'preserves nullable %s dictionary metadata while filtering and paging',
    async (temporalResolution) => {
      const captured = nullableDictionary(temporalResolution);
      entries = captured;
      const browse = await settle(
        runToolContract(searchParametersTool, { temporalResolution, limit: 1 }),
      );
      expect(browse.isError).not.toBe(true);
      expect(browse.structuredContent).toMatchObject({
        total: Object.keys(captured).length,
        hasMore: true,
        entries: [{ code: 'AIRMASS_HR', ...captured.AIRMASS_HR }],
      });
      const orderedColumns =
        'Records with ordered columns [` type `, ` temporal `, ` source `, ` community `, ` calculated `, ` inputs `, ` units `, ` name `, ` definition `, ` code `]';
      expect(text(browse)).toContain(orderedColumns);
      expect(text(browse)).toContain(
        `[null, \` ${temporalResolution.toUpperCase()} \`, null, \` RE \`, false, null, null, \` Air Mass (Hour-Based Parameter Set) \`, null, \` AIRMASS_HR \`]`,
      );
      const filtered = await runToolContract(searchParametersTool, {
        temporalResolution,
        filter: 'temperature 2',
        limit: 1,
      });
      expect(filtered.structuredContent).toMatchObject({
        total: 1,
        hasMore: false,
        entries: [{ code: 'T2M', ...captured.T2M }],
      });
      expect(text(filtered)).toContain(captured.T2M.definition);
      const last = await runToolContract(searchParametersTool, {
        temporalResolution,
        offset: Object.keys(captured).length - 1,
        limit: 1,
      });
      expect(last.structuredContent).toMatchObject({
        hasMore: false,
        entries: [{ code: 'T2M' }],
      });
      if (temporalResolution === 'climatology') {
        const tilted = await runToolContract(searchParametersTool, {
          temporalResolution,
          filter: 'SI_TILTED_AVG',
        });
        expect(tilted.structuredContent).toMatchObject({
          total: 1,
          entries: [{ code: 'SI_TILTED_AVG', ...captured.SI_TILTED_AVG }],
        });
        expect(text(tilted)).toContain(orderedColumns);
        expect(text(tilted)).toContain(
          "[null, ` CLIMATOLOGY `, ` POWER `, ` RE `, true, ` ['ALLSKY_SFC_SW_DWN_HR', 'ALLSKY_SFC_SW_DIFF_HR', 'ALLSKY_SFC_SW_DNI_HR', 'ALLSKY_SRF_ALB_HR', 'SG_SZA_HR', 'SG_SAA_HR'] `, null, null, null, ` SI_TILTED_AVG `]",
        );
      }
    },
  );

  it.each(['monthly', 'climatology'] as const)(
    'allows valid %s T2M data preflight with unrelated nullable dictionary entries',
    async (temporalResolution) => {
      entries = nullableDictionary(temporalResolution);
      body = payload({ T2M: temporalResolution === 'monthly' ? { '202401': 3 } : { JAN: 3 } });
      const result = await settle(
        temporalResolution === 'monthly'
          ? runToolContract(getTimeseriesTool, {
              temporalResolution,
              latitude: 47,
              longitude: -122,
              startYear: 2024,
              endYear: 2024,
              selection: input.selection,
            })
          : runToolContract(getClimatologyTool, {
              latitude: 47,
              longitude: -122,
              selection: input.selection,
            }),
      );
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({ rowCount: 1, rows: [{ T2M: 3 }] });
      expect(text(result)).toContain('T2M');
      expect(text(result)).toContain('3');
      expect(fetcher).toHaveBeenCalledTimes(3);
    },
  );

  it.each(['type', 'source', 'units', 'name', 'definition'] as const)(
    'rejects number and object dictionary %s values without weakening string validation',
    async (field) => {
      for (const invalid of [42, { invalid: true }]) {
        source.dispose();
        source = initPowerService({
          fetch: fetcher,
          config: { maxCanvasesPerProcess: 8, dataframeDropEnabled: false },
        });
        entries = { T2M: { [field]: invalid } };
        const result = await settle(
          runToolContract(searchParametersTool, { temporalResolution: 'monthly' }),
        );
        expect(result.isError).toBe(true);
        expect(result.structuredContent).toMatchObject({
          error: { code: JsonRpcErrorCode.SerializationError },
        });
        expect(text(result)).toContain(`T2M.${field}`);
      }
    },
  );

  it('browses blank filters to maximum 100 and handles offset past the end', async () => {
    entries = Object.fromEntries(
      Array.from({ length: 120 }, (_, i) => [`P${String(i).padStart(3, '0')}`, { inputs: null }]),
    );
    const first = await settle(runToolContract(searchParametersTool, { filter: '  ', limit: 100 }));
    expect(first.structuredContent).toMatchObject({ total: 120, hasMore: true, truncated: true });
    expect((first.structuredContent as { entries: unknown[] }).entries).toHaveLength(100);
    const last = await runToolContract(searchParametersTool, { offset: 130 });
    expect(last.structuredContent).toMatchObject({
      total: 120,
      entries: [],
      hasMore: false,
      truncated: false,
    });
    expect(text(last)).toContain('120');
  });

  describe('codes POWER lists but does not serve', () => {
    const gdd = ['GDD10', 'GDD13_3', 'GDD15_6', 'GDD4_4', 'GDD7_2'];
    beforeEach(() => {
      entries = {
        ...Object.fromEntries(
          gdd.map((code) => [code, { name: `Growing Degree Days ${code.slice(3)} C` }]),
        ),
        HDD18_3: { name: 'Heating Degree Days Below 18.3 C' },
        ALLSKY_SFC_SW_DWN_HR_MAX: { name: 'All Sky Irradiance Hour-Based Maximum' },
      };
    });
    it.each([
      ['daily', gdd],
      ['monthly', []],
      ['climatology', []],
    ] as const)(
      'offers growing degree days only where POWER serves them: %s',
      async (temporalResolution, codes) => {
        const result = await settle(
          runToolContract(searchParametersTool, { temporalResolution, filter: 'growing degree' }),
        );
        expect(result.structuredContent).toMatchObject({
          total: codes.length,
          hasMore: false,
          entries: codes.map((code) => ({ code })),
        });
        if (temporalResolution === 'daily')
          expect(result.structuredContent).not.toHaveProperty('notice');
        else {
          const { notice } = result.structuredContent as { notice: string };
          expect(notice).toMatch(/GDD10.*daily/s);
          expect(notice).not.toContain('No parameters matched');
          expect(text(result)).toContain(notice);
        }
      },
    );
    it.each([
      ['monthly', ['HDD18_3']],
      ['climatology', ['ALLSKY_SFC_SW_DWN_HR_MAX', 'HDD18_3']],
    ] as const)(
      'counts and pages %s browsing after the exclusion',
      async (temporalResolution, codes) => {
        for (const [offset, expected] of [...codes, undefined].entries()) {
          const page = await settle(
            runToolContract(searchParametersTool, { temporalResolution, offset, limit: 1 }),
          );
          expect(page.structuredContent).toMatchObject({
            total: codes.length,
            hasMore: offset + 1 < codes.length,
            entries: expected ? [{ code: expected }] : [],
          });
        }
      },
    );
  });

  it('carries zero-hit guidance through enrichment to both consumption paths', async () => {
    const result = await settle(
      runToolContract(searchParametersTool, { filter: 'no-such-parameter' }),
    );
    expect(result.structuredContent).toMatchObject({
      entries: [],
      total: 0,
      notice: expect.stringContaining('No parameters matched'),
    });
    const notice = (result.structuredContent as { notice: string }).notice;
    for (const term of ['precipitation', 'irradiance', 'dew point', 'cloud', 'wind']) {
      expect(notice).toContain(term);
      expect(text(result)).toContain(term);
    }
    expect(text(result)).toContain('No parameters matched');
  });

  describe('resolution suggestions (#76)', () => {
    it.each([
      { filter: '  ' },
      { filter: '---' },
      { filter: 'T2M', offset: 500 },
      { filter: 'T2M', limit: 101 },
    ])('only loads the primary dictionary for %j', async (args) => {
      const result = await settle(runToolContract(searchParametersTool, args));
      expect(result.isError).not.toBe(true);
      expect(fetcher).toHaveBeenCalledTimes(1);
    });
    it('reports full served counts for the same community and reuses cached dictionaries', async () => {
      const starts: number[] = [];
      const hit = { name: 'Tilted' };
      const dictionaries = new Map([
        ['daily', {}],
        ['hourly', { PRECTOT: hit, NO2: hit }],
        ['monthly', { GDD10: hit }],
        ['climatology', { A: hit, B: hit, C: hit }],
      ]);
      for (let i = 0; i < 4; i++) {
        fetcher.mockImplementationOnce(async (url) => {
          starts.push(Date.now());
          const params = new URL(String(url)).searchParams;
          expect(params.get('community')).toBe('SB');
          return Response.json(dictionaries.get(params.get('temporal')!));
        });
      }
      for (const filter of ['tilted', 'TÍLTED!']) {
        const result = await settle(
          runToolContract(searchParametersTool, { community: 'SB', filter, limit: 1, offset: 9 }),
        );
        expect(result.structuredContent).toMatchObject({
          total: 0,
          entries: [],
          notice: expect.stringMatching(/No parameters matched.*hourly \(1\).*climatology \(3\)/),
        });
        expect(text(result)).toContain('climatology (3)');
        expect(text(result)).not.toContain('monthly');
      }
      expect(starts.map((ms) => ms - starts[0]!)).toEqual([0, 2000, 4000, 6000]);
    });
    it('keeps alternate alias hits and reports partial coverage after a rejected dictionary', async () => {
      fetcher
        .mockResolvedValueOnce(Response.json({}))
        .mockResolvedValueOnce(Response.json({}, { status: 422 }))
        .mockResolvedValueOnce(Response.json({ T2M_MIN: {}, T2M_MIN_AVG: {} }))
        .mockResolvedValueOnce(Response.json({}));
      const result = await settle(
        runToolContract(searchParametersTool, { filter: 'low temperature', limit: 150 }),
      );
      const notice = (result.structuredContent as { notice: string }).notice;
      expect(notice).toContain('effective entry limit is 100');
      expect(notice).toContain('monthly (2)');
      expect(notice).toContain('Checked daily, monthly, climatology');
      expect(text(result)).toContain(notice);
    });
    it('bounds alternate retries by the shared six attempts and preserves the primary page', async () => {
      fetcher.mockResolvedValueOnce(Response.json({}));
      for (let attempt = 0; attempt < 5; attempt++)
        fetcher.mockResolvedValueOnce(Response.json({}, { status: 503 }));
      const pending = runToolContract(searchParametersTool, { filter: 'NO2' });
      await vi.advanceTimersByTimeAsync(POWER_LIMITS.deadlineMs);
      const result = await pending;
      expect(result.structuredContent).toMatchObject({
        entries: [],
        total: 0,
        notice: expect.stringContaining('Checked daily.'),
      });
      expect(text(result)).toContain('Checked daily.');
      expect(fetcher).toHaveBeenCalledTimes(6);
    });
    it('says to drop a word that repeats the selected resolution instead of pointing elsewhere', async () => {
      fetcher.mockResolvedValueOnce(
        Response.json({ WS10M: { name: 'Wind Speed at 10 Meters' }, PS: { name: 'Pressure' } }),
      );
      const result = await settle(
        runToolContract(searchParametersTool, {
          temporalResolution: 'hourly',
          filter: 'Hourly wind speed',
        }),
      );
      expect(result.structuredContent).toMatchObject({
        total: 0,
        entries: [],
        notice: expect.stringMatching(/No parameters matched.*Remove "hourly".*match 1 code there/),
      });
      expect(text(result)).toContain('match 1 code there');
      expect(fetcher).toHaveBeenCalledTimes(1);
    });
    it('answers a known miss promptly when another dictionary never arrives', async () => {
      fetcher.mockResolvedValueOnce(Response.json({})).mockImplementationOnce(
        (_url, init) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
              once: true,
            });
          }),
      );
      const started = Date.now();
      let settledMs = Number.POSITIVE_INFINITY;
      const pending = runToolContract(searchParametersTool, { filter: 'NO2' }).finally(() => {
        settledMs = Date.now() - started;
      });
      await vi.advanceTimersByTimeAsync(POWER_LIMITS.deadlineMs);
      const result = await pending;
      expect(settledMs).toBeLessThanOrEqual(15_000);
      expect(result.structuredContent).toMatchObject({
        total: 0,
        notice: expect.stringMatching(/No parameters matched.*Checked daily\./),
      });
    });
    it('stops at a rate limit without discarding earlier matches', async () => {
      fetcher
        .mockResolvedValueOnce(Response.json({}))
        .mockResolvedValueOnce(Response.json({ NO2_QA: {} }))
        .mockResolvedValueOnce(Response.json({}, { status: 429 }));
      const result = await settle(runToolContract(searchParametersTool, { filter: 'NO2' }));
      expect(result.structuredContent).toMatchObject({
        notice: expect.stringMatching(/hourly \(1\).*Checked daily, hourly/),
      });
      expect(text(result)).toContain('hourly (1)');
      expect(fetcher).toHaveBeenCalledTimes(3);
    });
    it('preserves a primary rejection without alternate requests', async () => {
      fetcher.mockResolvedValueOnce(Response.json({}, { status: 422 }));
      failure(
        await settle(runToolContract(searchParametersTool, { filter: 'NO2' })),
        'upstream_rejected',
      );
      expect(fetcher).toHaveBeenCalledTimes(1);
    });
    it('propagates caller cancellation during a secondary lookup', async () => {
      const controller = new AbortController();
      fetcher.mockResolvedValueOnce(Response.json({})).mockImplementationOnce(async () => {
        controller.abort(new DOMException('cancel discovery', 'AbortError'));
        return Response.json({});
      });
      const result = await settle(
        runToolContract(
          searchParametersTool,
          { filter: 'NO2' },
          { context: { signal: controller.signal } },
        ),
      );
      expect(result.structuredContent).toMatchObject({
        error: { code: JsonRpcErrorCode.RequestCancelled },
      });
      expect(fetcher).toHaveBeenCalledTimes(2);
    });
  });

  describe('search_parameters everyday-term aliases (#61)', () => {
    beforeEach(async () => {
      entries = JSON.parse(
        await readFile(new URL('../../fixtures/dictionary-ag-daily.json', import.meta.url), 'utf8'),
      );
    });

    it.each([
      ['soil moisture', ['GWETPROF', 'GWETROOT', 'GWETTOP']],
      ['surface soil-moisture', ['GWETTOP']],
      ['soil moisture 5 cm', ['GWETTOP']],
      ['soil moisture 1 m', ['GWETROOT']],
      ['root zone soil moisture', ['GWETROOT']],
      ['profile soil moisture', ['GWETPROF']],
      ['soil moisture percentile', []],
      ['high temperature', ['T2M_MAX']],
      ['highest temperature', ['T2M_MAX']],
      ['low temperature', ['T2M_MIN']],
      ['lowest temperature', ['T2M_MIN']],
      ['clouds', ['CLOUD_AMT']],
      ['cloudiness cloud cover', ['CLOUD_AMT']],
      ['sunlight', ['ALLSKY_SFC_SW_DWN']],
      ['irradiation insolation', ['ALLSKY_SFC_SW_DWN']],
      ['clouds od', []],
      ['direct sunlight', []],
      ['diffuse irradiation', []],
      ['sunlight duration', []],
      ['sunshine', []],
    ] as const)('respects everyday qualifiers for %s (#75)', async (filter, targets) => {
      const result = await settle(runToolContract(searchParametersTool, { filter }));
      const { entries: hits, notice } = result.structuredContent as {
        entries: { code: string }[];
        notice?: string;
      };
      const candidates = [
        'GWETPROF',
        'GWETROOT',
        'GWETTOP',
        'T2M_MAX',
        'T2M_MIN',
        'CLOUD_AMT',
        'ALLSKY_SFC_SW_DWN',
      ];
      expect(hits.map((entry) => entry.code).filter((code) => candidates.includes(code))).toEqual(
        targets,
      );
      for (const target of targets) {
        expect(notice).toContain(target);
        expect(text(result)).toContain(target);
      }
      if (filter === 'soil moisture') {
        expect(hits).toHaveLength(8);
        expect(notice).toContain('0');
        expect(notice).toContain('saturated');
        expect(text(result)).toContain(notice!);
      }
    });

    it.each(['monthly', 'climatology'] as const)(
      'names added extremes and averages even past the last %s page (#75)',
      async (temporalResolution) => {
        entries = { T2M_MAX: {}, T2M_MAX_AVG: {}, T2M_MIN: {}, T2M_MIN_AVG: {} };
        for (const [filter, code] of [
          ['highest temperature', 'T2M_MAX'],
          ['low temperature', 'T2M_MIN'],
        ] as const) {
          const result = await settle(
            runToolContract(searchParametersTool, { temporalResolution, filter, offset: 2 }),
          );
          expect(result.structuredContent).toMatchObject({
            total: 2,
            entries: [],
            notice: expect.stringContaining(`${code}_AVG`),
          });
          expect(text(result)).toContain(`${code}_AVG`);
        }
        expect(fetcher).toHaveBeenCalledTimes(1);
      },
    );

    it('characterization: preserves direct results, totals, and notices on working queries', async () => {
      const checkDirect = async (filter: string, expectedCodes: string[], hasNotice: boolean) => {
        const res = await settle(
          runToolContract(searchParametersTool, {
            community: 'AG',
            temporalResolution: 'daily',
            filter,
          }),
        );
        expect(res.isError, filter).not.toBe(true);
        const sc = res.structuredContent as {
          total: number;
          entries: { code: string }[];
          notice?: string;
        };
        expect(sc.total, filter).toBe(expectedCodes.length);
        expect(
          sc.entries.map((e) => e.code),
          filter,
        ).toEqual(expectedCodes);
        if (hasNotice) expect(sc.notice, filter).toEqual(expect.any(String));
        else expect(sc.notice, filter).toBeUndefined();
      };

      await checkDirect(
        'precipitation',
        [
          'IMERG_PRECLIQUID_PROB',
          'IMERG_PRECTOT',
          'IMERG_PRECTOT_COUNT',
          'PRECSNO',
          'PRECSNOLAND',
          'PRECTOTCORR',
        ],
        true,
      );
      await checkDirect('dew point', ['FROST_DAYS', 'T2MDEW'], false);
      await checkDirect(
        'GHI',
        [
          'ALLSKY_SFC_SW_DWN',
          'CLRSKY_SFC_SW_DWN',
          'ORIGINAL_ALLSKY_SFC_SW_DWN',
          'ORIGINAL_CLRSKY_SFC_SW_DWN',
        ],
        false,
      );
      await checkDirect(
        'wind speed 10m',
        ['U10M', 'V10M', 'WS10M', 'WS10M_MAX', 'WS10M_MIN', 'WS10M_RANGE'],
        false,
      );
      await checkDirect('PRECTOT', ['IMERG_PRECTOT', 'IMERG_PRECTOT_COUNT', 'PRECTOTCORR'], true);
      await checkDirect(
        'T2M',
        ['T2M', 'T2M_MAX', 'T2M_MIN', 'T2M_RANGE', 'T2MDEW', 'T2MWET'],
        false,
      );
    });

    it.each([
      ['rain', ['PRECTOTCORR'], 'rain', 'PRECTOTCORR', true],
      ['rainfall', ['PRECTOTCORR'], 'rainfall', 'PRECTOTCORR', true],
      ['snowfall', ['PRECSNO'], 'snowfall', 'PRECSNO', false],
      ['dewpoint', ['T2MDEW'], 'dewpoint', 'T2MDEW', false],
      ['cloud cover', ['CLOUD_AMT'], 'cloud cover', 'CLOUD_AMT', false],
      ['cloud-cover', ['CLOUD_AMT'], 'cloud cover', 'CLOUD_AMT', false],
      ['DHI', ['ALLSKY_SFC_SW_DIFF'], 'DHI', 'ALLSKY_SFC_SW_DIFF', false],
      ['dhi!', ['ALLSKY_SFC_SW_DIFF'], 'DHI', 'ALLSKY_SFC_SW_DIFF', false],
    ] as const)(
      'resolves everyday alias %s to %j with enrichment notice on both surfaces',
      async (filter, expectedCodes, matchedTerm, targetCode, expectsSnowCaveat) => {
        const res = await settle(
          runToolContract(searchParametersTool, {
            community: 'AG',
            temporalResolution: 'daily',
            filter,
          }),
        );
        expect(res.isError).not.toBe(true);
        const sc = res.structuredContent as {
          total: number;
          entries: { code: string }[];
          notice?: string;
        };
        expect(sc.total).toBe(expectedCodes.length);
        expect(sc.entries.map((e) => e.code)).toEqual(expectedCodes);
        expect(sc.notice).toContain(matchedTerm);
        expect(sc.notice).toContain(targetCode);
        if (expectsSnowCaveat) {
          expect(sc.notice).toMatch(/total precipitation.*snow/is);
          expect(sc.entries.map((e) => e.code)).not.toContain('PRECSNO');
        }
        expect(text(res)).toContain(sc.notice!);
      },
    );

    it('merges solar radiation and insolation aliases with direct matches, deduplicates, and surfaces page-1 notices when sorted past page 1', async () => {
      for (const filter of ['solar radiation', 'solar-radiation']) {
        const res = await settle(
          runToolContract(searchParametersTool, {
            community: 'AG',
            temporalResolution: 'daily',
            filter,
          }),
        );
        const sc = res.structuredContent as {
          total: number;
          entries: { code: string }[];
          notice?: string;
        };
        expect(sc.total).toBe(7);
        expect(sc.entries.map((e) => e.code)).toEqual([
          'ALLSKY_SFC_PAR_DIFF',
          'ALLSKY_SFC_PAR_DIRH',
          'ALLSKY_SFC_SW_DWN',
          'CLRSKY_SFC_PAR_DIFF',
          'CLRSKY_SFC_PAR_DIRH',
          'TOA_SW_DNI',
          'TOA_SW_DWN',
        ]);
        expect(sc.notice).toContain('solar radiation');
        expect(sc.notice).toContain('ALLSKY_SFC_SW_DWN');
        expect(text(res)).toContain(sc.notice!);
      }

      const insol = await settle(
        runToolContract(searchParametersTool, {
          community: 'AG',
          temporalResolution: 'daily',
          filter: 'insolation',
        }),
      );
      const insolSc = insol.structuredContent as {
        total: number;
        entries: { code: string }[];
        notice?: string;
      };
      expect(insolSc.total).toBe(6);
      expect(insolSc.entries.map((e) => e.code)).toEqual([
        'ALLSKY_KT',
        'ALLSKY_NKT',
        'ALLSKY_SFC_SW_DWN',
        'CLRSKY_KT',
        'CLRSKY_NKT',
        'MIDDAY_INSOL',
      ]);
      expect(insolSc.notice).toContain('insolation');
      expect(insolSc.notice).toContain('ALLSKY_SFC_SW_DWN');
      expect(text(insol)).toContain(insolSc.notice!);

      /** Page 1 carries the alias notice even when ALLSKY_SFC_SW_DWN sorts onto a later page. */
      const page1 = await settle(
        runToolContract(searchParametersTool, {
          community: 'AG',
          temporalResolution: 'daily',
          filter: 'solar radiation',
          offset: 0,
          limit: 1,
        }),
      );
      const page1Sc = page1.structuredContent as {
        total: number;
        hasMore: boolean;
        entries: { code: string }[];
        notice?: string;
      };
      expect(page1Sc.total).toBe(7);
      expect(page1Sc.hasMore).toBe(true);
      expect(page1Sc.entries.map((e) => e.code)).toEqual(['ALLSKY_SFC_PAR_DIFF']);
      expect(page1Sc.notice).toContain('ALLSKY_SFC_SW_DWN');
      expect(text(page1)).toContain(page1Sc.notice!);

      /** Offset past end preserves total, returns empty entries, and still reports alias notice. */
      const pastEnd = await settle(
        runToolContract(searchParametersTool, {
          community: 'AG',
          temporalResolution: 'daily',
          filter: 'rain',
          offset: 5,
          limit: 10,
        }),
      );
      expect(pastEnd.structuredContent).toMatchObject({
        total: 1,
        hasMore: false,
        entries: [],
        notice: expect.stringContaining('PRECTOTCORR'),
      });
    });

    it('matches combinations only when remaining tokens match the target entry and rejects substring traps', async () => {
      const checkCombos = async (filter: string, expectedCodes: string[], expectAlias: boolean) => {
        const res = await settle(
          runToolContract(searchParametersTool, {
            community: 'AG',
            temporalResolution: 'daily',
            filter,
          }),
        );
        const sc = res.structuredContent as {
          total: number;
          entries: { code: string }[];
          notice?: string;
        };
        expect(
          sc.entries.map((e) => e.code),
          filter,
        ).toEqual(expectedCodes);
        if (expectAlias) expect(sc.notice, filter).toMatch(/Matched everyday term/);
        else expect(sc.notice ?? '', filter).not.toMatch(/Matched everyday term/);
      };

      await checkCombos('rain total', ['PRECTOTCORR'], true);
      await checkCombos('dewpoint 2m', ['T2MDEW'], true);
      await checkCombos('DHI horizontal', ['ALLSKY_SFC_SW_DIFF'], true);
      await checkCombos(
        'all sky solar radiation',
        [
          'ALLSKY_SFC_PAR_DIFF',
          'ALLSKY_SFC_PAR_DIRH',
          'ALLSKY_SFC_SW_DWN',
          'CLRSKY_SFC_PAR_DIFF',
          'CLRSKY_SFC_PAR_DIRH',
        ],
        true,
      );

      /** Remaining tokens missing from target or substring traps do not trigger aliases. */
      await checkCombos('rain hourly', [], false);
      await checkCombos('rain daily', [], false);
      await checkCombos('rain snow', [], false);
      await checkCombos('solar radiation tilted', [], false);
      await checkCombos(
        'clear sky solar radiation',
        ['CLRSKY_SFC_PAR_DIFF', 'CLRSKY_SFC_PAR_DIRH'],
        false,
      );
      await checkCombos('cover', ['FRSEAICE', 'FRSNO', 'T2MWET'], false);
      await checkCombos('drain', [], false);
      await checkCombos('terrain', [], false);
      await checkCombos('brain', [], false);
      await checkCombos('groundcover', [], false);
    });

    it('treats duplicate alias tokens and co-occurring same-code synonyms as idempotent while still checking extra tokens', async () => {
      const checkAlias = async (
        filter: string,
        expectedCodes: string[],
        expectedTarget: string | undefined,
      ) => {
        const res = await settle(
          runToolContract(searchParametersTool, {
            community: 'AG',
            temporalResolution: 'daily',
            filter,
          }),
        );
        expect(res.isError, filter).not.toBe(true);
        const sc = res.structuredContent as {
          total: number;
          entries: { code: string }[];
          notice?: string;
        };
        expect(sc.total, filter).toBe(expectedCodes.length);
        expect(
          sc.entries.map((e) => e.code),
          filter,
        ).toEqual(expectedCodes);
        if (expectedTarget) {
          expect(sc.notice, filter).toMatch(/Matched everyday term/);
          expect(sc.notice, filter).toContain(expectedTarget);
          expect(text(res), filter).toContain(sc.notice!);
        } else {
          expect(sc.notice ?? '', filter).not.toMatch(/Matched everyday term/);
        }
      };

      /** Single-word and multi-word alias repeats. */
      await checkAlias('rain rain', ['PRECTOTCORR'], 'PRECTOTCORR');
      await checkAlias('rainfall rainfall', ['PRECTOTCORR'], 'PRECTOTCORR');
      await checkAlias('snowfall snowfall', ['PRECSNO'], 'PRECSNO');
      await checkAlias('dewpoint dewpoint', ['T2MDEW'], 'T2MDEW');
      await checkAlias('DHI DHI', ['ALLSKY_SFC_SW_DIFF'], 'ALLSKY_SFC_SW_DIFF');
      await checkAlias('cloud cover cloud cover', ['CLOUD_AMT'], 'CLOUD_AMT');
      await checkAlias(
        'solar radiation solar radiation',
        [
          'ALLSKY_SFC_PAR_DIFF',
          'ALLSKY_SFC_PAR_DIRH',
          'ALLSKY_SFC_SW_DWN',
          'CLRSKY_SFC_PAR_DIFF',
          'CLRSKY_SFC_PAR_DIRH',
          'TOA_SW_DNI',
          'TOA_SW_DWN',
        ],
        'ALLSKY_SFC_SW_DWN',
      );
      await checkAlias(
        'insolation insolation',
        ['ALLSKY_KT', 'ALLSKY_NKT', 'ALLSKY_SFC_SW_DWN', 'CLRSKY_KT', 'CLRSKY_NKT', 'MIDDAY_INSOL'],
        'ALLSKY_SFC_SW_DWN',
      );

      /** Co-occurring synonyms targeting the same code (both orders). */
      await checkAlias('rain rainfall', ['PRECTOTCORR'], 'PRECTOTCORR');
      await checkAlias('rainfall rain', ['PRECTOTCORR'], 'PRECTOTCORR');
      await checkAlias('solar radiation insolation', ['ALLSKY_SFC_SW_DWN'], 'ALLSKY_SFC_SW_DWN');
      await checkAlias('insolation solar radiation', ['ALLSKY_SFC_SW_DWN'], 'ALLSKY_SFC_SW_DWN');

      /** Repeats and co-occurring synonyms combined with valid qualifiers. */
      await checkAlias('rain rain total', ['PRECTOTCORR'], 'PRECTOTCORR');
      await checkAlias('rain rainfall total', ['PRECTOTCORR'], 'PRECTOTCORR');
      await checkAlias(
        'solar radiation insolation horizontal',
        ['ALLSKY_SFC_SW_DWN'],
        'ALLSKY_SFC_SW_DWN',
      );

      /** Repeats and synonyms still reject non-matching extra tokens and dangling phrase tails. */
      await checkAlias('rain rain hourly', [], undefined);
      await checkAlias('rain rainfall hourly', [], undefined);
      await checkAlias('cloud cover cover', [], undefined);
      await checkAlias('solar radiation insolation tilted', [], undefined);
    });

    it('blocks conflicting component qualifiers mentioned in NASA definitions while keeping valid qualifiers and direct hits intact', async () => {
      const checkQualifier = async (
        filter: string,
        expectedCodes: string[],
        expectedTarget: string | undefined,
      ) => {
        const res = await settle(
          runToolContract(searchParametersTool, {
            community: 'AG',
            temporalResolution: 'daily',
            filter,
          }),
        );
        expect(res.isError, filter).not.toBe(true);
        const sc = res.structuredContent as {
          total: number;
          entries: { code: string }[];
          notice?: string;
        };
        expect(
          sc.entries.map((e) => e.code),
          filter,
        ).toEqual(expectedCodes);
        if (expectedTarget) {
          expect(sc.notice, filter).toMatch(/Matched everyday term/);
          expect(sc.notice, filter).toContain(expectedTarget);
          expect(text(res), filter).toContain(sc.notice!);
        } else {
          expect(sc.notice ?? '', filter).not.toMatch(/Matched everyday term/);
        }
      };

      /** ALLSKY_SFC_SW_DWN definition mentions "(direct plus diffuse)" — never inject GHI on diffuse/direct queries. */
      await checkQualifier(
        'solar radiation diffuse',
        ['ALLSKY_SFC_PAR_DIFF', 'CLRSKY_SFC_PAR_DIFF', 'TOA_SW_DNI', 'TOA_SW_DWN'],
        undefined,
      );
      await checkQualifier(
        'solar radiation direct',
        [
          'ALLSKY_SFC_PAR_DIFF',
          'ALLSKY_SFC_PAR_DIRH',
          'CLRSKY_SFC_PAR_DIFF',
          'CLRSKY_SFC_PAR_DIRH',
          'TOA_SW_DNI',
          'TOA_SW_DWN',
        ],
        undefined,
      );
      await checkQualifier(
        'solar radiation diff',
        ['ALLSKY_SFC_PAR_DIFF', 'CLRSKY_SFC_PAR_DIFF', 'TOA_SW_DNI', 'TOA_SW_DWN'],
        undefined,
      );
      await checkQualifier(
        'solar radiation dir',
        [
          'ALLSKY_SFC_PAR_DIFF',
          'ALLSKY_SFC_PAR_DIRH',
          'CLRSKY_SFC_PAR_DIFF',
          'CLRSKY_SFC_PAR_DIRH',
          'TOA_SW_DNI',
          'TOA_SW_DWN',
        ],
        undefined,
      );
      await checkQualifier('insolation diffuse', ['MIDDAY_INSOL'], undefined);
      await checkQualifier('insolation direct', ['MIDDAY_INSOL'], undefined);
      await checkQualifier('insolation diff', ['MIDDAY_INSOL'], undefined);
      await checkQualifier('insolation dir', ['MIDDAY_INSOL'], undefined);
      await checkQualifier('solar radiation insolation diffuse', [], undefined);
      await checkQualifier(
        'solar radiation diffuse solar radiation',
        ['ALLSKY_SFC_PAR_DIFF', 'CLRSKY_SFC_PAR_DIFF', 'TOA_SW_DNI', 'TOA_SW_DWN'],
        undefined,
      );

      /** ALLSKY_SFC_SW_DIFF definition mentions "(scattered from original direct path by molecules or particles)". */
      await checkQualifier('DHI direct', [], undefined);
      await checkQualifier('DHI dir', [], undefined);
      await checkQualifier('DHI par', [], undefined);
      await checkQualifier('DHI original', [], undefined);

      /** CLOUD_AMT definition mentions "period" (contains "od", conflicting with CLOUD_OD). */
      await checkQualifier('cloud cover od', [], undefined);

      /** Valid qualifiers for each alias remain preserved. */
      await checkQualifier(
        'solar radiation horizontal',
        [
          'ALLSKY_SFC_PAR_DIFF',
          'ALLSKY_SFC_PAR_DIRH',
          'ALLSKY_SFC_SW_DWN',
          'CLRSKY_SFC_PAR_DIFF',
          'CLRSKY_SFC_PAR_DIRH',
          'TOA_SW_DNI',
          'TOA_SW_DWN',
        ],
        'ALLSKY_SFC_SW_DWN',
      );
      await checkQualifier(
        'solar radiation total',
        ['ALLSKY_SFC_SW_DWN', 'TOA_SW_DNI', 'TOA_SW_DWN'],
        'ALLSKY_SFC_SW_DWN',
      );
      await checkQualifier('solar radiation global', ['ALLSKY_SFC_SW_DWN'], 'ALLSKY_SFC_SW_DWN');
      await checkQualifier('solar radiation ghi', ['ALLSKY_SFC_SW_DWN'], 'ALLSKY_SFC_SW_DWN');
      await checkQualifier('DHI diffuse', ['ALLSKY_SFC_SW_DIFF'], 'ALLSKY_SFC_SW_DIFF');
      await checkQualifier('cloud cover period', ['CLOUD_AMT'], 'CLOUD_AMT');
    });

    it('skips alias targets absent from the dictionary and composes alias notices with cap, exclusion, and UTC-only notices', async () => {
      entries = {
        T2M: { name: 'Temperature at 2 Meters', definition: 'Air temperature.' },
      };
      const absent = await settle(
        runToolContract(searchParametersTool, { temporalResolution: 'daily', filter: 'rain' }),
      );
      expect(absent.structuredContent).toMatchObject({
        total: 0,
        entries: [],
        notice: expect.stringContaining('No parameters matched'),
      });

      /** Compose cap + exclusion (PRECTOT) + everyday alias + UTC-only on one page. */
      entries = {
        PRECTOT: { name: 'Precipitation rain legacy', definition: 'Legacy rain alias.' },
        PRECTOTCORR: {
          name: 'Precipitation Corrected',
          definition: 'Total precipitation at the surface.',
        },
        IMERG_PRECTOT: {
          name: 'IMERG rain precipitation',
          definition: 'IMERG rain estimate.',
        },
      };
      const composed = await settle(
        runToolContract(searchParametersTool, {
          community: 'SB',
          temporalResolution: 'daily',
          filter: 'rain',
          limit: 150,
        }),
      );
      const notice = (composed.structuredContent as { notice: string }).notice;
      expect(notice).toContain('effective entry limit is 100');
      expect(notice).toContain('Excluded PRECTOT');
      expect(notice).toContain('Matched everyday term "rain" to PRECTOTCORR');
      expect(notice).toContain('IMERG_PRECTOT is served only in UTC');
      expect(text(composed)).toContain(notice);
    });
  });

  it('returns actionable queue admission failures through the discovery contract', async () => {
    fetcher.mockImplementationOnce(
      async (_url, options) =>
        new Promise<Response>((_resolve, reject) => {
          options?.signal?.addEventListener('abort', () => reject(options.signal?.reason), {
            once: true,
          });
        }),
    );
    const pending = Array.from({ length: 34 }, () => runToolContract(searchParametersTool, {}));
    await vi.advanceTimersByTimeAsync(0);
    failure(await pending.at(-1)!, 'request_queue_full');
    source.dispose();
    await Promise.all(pending);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('completes four overlapping small monthly calls at four points without a refusal', async () => {
    const fake = fakePower(['T2M']);
    source.dispose();
    source = initPowerService({
      fetch: fake.fetch,
      config: { maxCanvasesPerProcess: 8, dataframeDropEnabled: false },
    });
    const points = [
      [47.6, -122.3],
      [40.7, -74],
      [34, -118.2],
      [41.9, -87.6],
    ] as const;
    const pending = points.map(([latitude, longitude]) =>
      runToolContract(getTimeseriesTool, {
        temporalResolution: 'monthly',
        latitude,
        longitude,
        startYear: 2019,
        endYear: 2019,
        selection: { mode: 'parameters', parameters: ['T2M'] },
      }),
    );
    await vi.advanceTimersByTimeAsync(30_000);
    for (const result of await Promise.all(pending)) {
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({ rowCount: 13, dataset: null });
    }
    expect(fake.requests).toHaveLength(4);
  });

  it('refuses a small call still waiting behind a stalled worst-case comparison with producer_capacity_exhausted before it reaches NASA', async () => {
    const stalled = vi.fn<typeof fetch>(
      async (_url, options) =>
        new Promise<Response>((_resolve, reject) => {
          options?.signal?.addEventListener('abort', () => reject(options.signal?.reason), {
            once: true,
          });
        }),
    );
    source.dispose();
    source = initPowerService({
      fetch: stalled,
      config: { maxCanvasesPerProcess: 8, dataframeDropEnabled: false },
    });
    /** Two sites, every hour since 2001, the 15-code hourly maximum: capped at the whole tenant budget. */
    const worst = runToolContract(compareLocationsTool, {
      temporalResolution: 'hourly',
      startDate: '2001-01-01',
      endDate: '2026-10-18',
      locations: [
        { latitude: 1, longitude: 1, label: 'a' },
        { latitude: 2, longitude: 2, label: 'b' },
      ],
      selection: {
        mode: 'parameters',
        parameters: Array.from({ length: 15 }, (_, i) => `P${i}`),
      },
    });
    await vi.advanceTimersByTimeAsync(0);
    const small = runToolContract(getTimeseriesTool, input);
    await vi.advanceTimersByTimeAsync(15_000);
    const refused = await small;
    failure(refused, 'producer_capacity_exhausted');
    expect(refused.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.RateLimited, data: { retryable: true } },
    });
    expect(stalled).toHaveBeenCalledTimes(1);
    source.dispose();
    await worst;
  });

  it('completes a retried large-body call while another call holds the rest of the tenant budget', async () => {
    const MiB = 1024 * 1024;
    const json = JSON.stringify(payload({ T2M: { '20240101': 0, '20240102': 1 } }));
    let attempts = 0;
    source.dispose();
    source = initPowerService({
      fetch: async (url) => {
        if (String(url).includes('/parameters?')) return Response.json(entries);
        if (String(url).endsWith('/configuration'))
          return Response.json({ settings: { start: '1981-01-01', end: '2025-12-31' } });
        attempts++;
        return attempts === 1
          ? streamedBody(12 * MiB, 'error')
          : new Response(json + ' '.repeat(13 * MiB));
      },
      config: { maxCanvasesPerProcess: 8, dataframeDropEnabled: false },
    });
    /** Leaves this call 20 MiB: the 13 MiB body it keeps fits, the 12 + 13 MiB it decoded would not. */
    const hold = Promise.withResolvers<void>();
    const holder = canvas.withProducer(
      POWER_LIMITS.tenantInflightBytes - 20 * MiB,
      createMockContext(),
      () => hold.promise,
    );
    try {
      const pending = runToolContract(getTimeseriesTool, input);
      await vi.advanceTimersByTimeAsync(15_000);
      const result = await pending;
      expect(result.structuredContent).toMatchObject({ rowCount: 2, dataset: null });
      expect(result.isError).not.toBe(true);
      expect(attempts).toBe(2);
    } finally {
      hold.resolve();
      await holder;
    }
  });

  it.each([
    [
      'a daily year',
      { temporalResolution: 'daily', startDate: '2024-01-01', endDate: '2024-12-31' },
      366,
    ],
    [
      'an hourly month',
      { temporalResolution: 'hourly', startDate: '2024-01-01', endDate: '2024-01-31' },
      744,
    ],
    ['a monthly span', { temporalResolution: 'monthly', startYear: 1990, endYear: 2024 }, 455],
  ] as const)(
    'sizes the canvas_required refusal for %s and every listed call re-sent fits inline',
    async (_shape, window, rowCount) => {
      const fake = fakePower(['T2M']);
      source.dispose();
      source = initPowerService({
        fetch: fake.fetch,
        config: { maxCanvasesPerProcess: 8, dataframeDropEnabled: false },
      });
      const args = {
        latitude: 47.6,
        longitude: -122.3,
        selection: { mode: 'parameters', parameters: ['T2M'] },
        ...window,
      };
      const refused = await settle(runRaw(getTimeseriesTool, args));
      const split = sizedRefusal(refused, rowCount);
      const keys = new Set<string>();
      let delivered = 0;
      for (const call of split.calls) {
        expect(Object.keys(call).sort()).toEqual(
          window.temporalResolution === 'monthly'
            ? ['endYear', 'startYear']
            : ['endDate', 'startDate'],
        );
        const result = await settle(runRaw(getTimeseriesTool, { ...args, ...call }));
        expect(result.isError).not.toBe(true);
        const output = result.structuredContent as {
          rowCount: number;
          dataset: null;
          rows: { periodKey: string }[];
        };
        expect(output).toMatchObject({ dataset: null, rowCount: output.rows.length });
        expect(output.rowCount).toBeLessThanOrEqual(split.inlineRows);
        delivered += output.rowCount;
        for (const row of output.rows) keys.add(row.periodKey);
      }
      expect(delivered).toBe(rowCount);
      expect(keys.size).toBe(rowCount);
      const [first, last] = [split.calls[0], split.calls.at(-1)];
      expect(first).toMatchObject(
        'startYear' in window ? { startYear: window.startYear } : { startDate: window.startDate },
      );
      expect(last).toMatchObject(
        'endYear' in window ? { endYear: window.endYear } : { endDate: window.endDate },
      );
    },
  );

  it('refuses a monthly year whose summaries overflow with parameter groups that re-send inline and cover every column and summary', async () => {
    /** A live 2020 monthly capture: two hour-of-day groups beside eleven codes POWER serves monthly. */
    const captured = JSON.parse(
      await readFile(new URL('../../fixtures/hour-wide-monthly.json', import.meta.url), 'utf8'),
    ) as {
      properties: { parameter: Record<string, Record<string, number>> };
      parameters: Record<string, object>;
    };
    const codes = [
      'ALLSKY_SFC_SW_DWN_HR',
      'ALLSKY_SFC_SW_DIFF_HR',
      'T2M',
      'RH2M',
      'WS10M',
      'PS',
      'PRECTOTCORR',
      'T2M_MAX',
      'T2M_MIN',
      'QV2M',
      'WS50M',
      'WD10M',
      'T2MDEW',
    ];
    entries = { ...dictionary, ...Object.fromEntries(codes.map((code) => [code, {}])) };
    source.dispose();
    source = initPowerService({
      fetch: async (url) => {
        if (String(url).includes('/parameters?')) return Response.json(entries);
        if (String(url).endsWith('/configuration'))
          return Response.json({ settings: { start: '1981-01-01', end: '2025-12-31' } });
        const requested = (new URL(String(url)).searchParams.get('parameters') ?? '').split(',');
        const keep = <T>(record: Record<string, T>) =>
          Object.fromEntries(
            Object.entries(record).filter(([key]) =>
              requested.some((code) => key === code || aliasMembership(code)?.(key) === true),
            ),
          );
        return Response.json({
          ...captured,
          properties: { ...captured.properties, parameter: keep(captured.properties.parameter) },
          parameters: keep(captured.parameters),
        });
      },
      config: { maxCanvasesPerProcess: 8, dataframeDropEnabled: false },
    });
    const args = {
      temporalResolution: 'monthly',
      latitude: 41.9,
      longitude: -93.6,
      startYear: 2020,
      endYear: 2020,
      selection: { mode: 'parameters', parameters: codes },
    };
    /** Every summary the complete capture normalizes to; each column has a month and an annual kind. */
    const expected = normalizePoint(
      PointPayloadSchema.parse(captured),
      PowerRequestSchema.parse(args),
      {
        endpointUrl: 'https://power.larc.nasa.gov/',
        fetchedAt: '2026-10-19T00:00:00Z',
        cacheHit: false,
      },
    ).summaries;
    expect(expected).toHaveLength(2 * Object.keys(captured.properties.parameter).length);
    const split = sizedRefusal(await settle(runRaw(getTimeseriesTool, args)), 13);
    expect(split.inlineRows).toBe(13);
    /** The groups the server listed for this selection (carrying T2M_MAX/T2M_MIN statistic metadata). */
    expect(split.calls).toEqual([
      { selection: { mode: 'parameters', parameters: ['ALLSKY_SFC_SW_DWN_HR'] } },
      { selection: { mode: 'parameters', parameters: codes.slice(1, -1) } },
      { selection: { mode: 'parameters', parameters: ['T2MDEW'] } },
    ]);
    const columns: string[] = [];
    const summaries: unknown[] = [];
    for (const call of split.calls) {
      const result = await settle(runRaw(getTimeseriesTool, { ...args, ...call }));
      expect(result.isError).not.toBe(true);
      expect(JSON.stringify(result.structuredContent).length).toBeLessThanOrEqual(40000);
      expect(text(result).length).toBeLessThanOrEqual(40000);
      const output = getTimeseriesTool.output.parse(result.structuredContent);
      expect(output).toMatchObject({ rowCount: 13, dataset: null });
      expect(output.rows).toHaveLength(13);
      expect(output.summaryCount).toBeUndefined();
      columns.push(...output.parameters.map((parameter) => parameter.code));
      summaries.push(...output.summaries);
    }
    expect(columns.sort()).toEqual(Object.keys(captured.properties.parameter).sort());
    const order = (items: unknown[]) =>
      (items as { parameter: string; periodKind: string }[]).toSorted((a, b) =>
        `${a.parameter} ${a.periodKind}`.localeCompare(`${b.parameter} ${b.periodKind}`),
      );
    expect(order(summaries)).toEqual(order(expected));
  });

  it.each([
    { limit: 1.5 },
    { limit: 0 },
    { limit: -1 },
    { offset: -1 },
    { filter: 'x'.repeat(257) },
    { community: 're' },
  ])('rejects invalid search boundary %j', async (args) => {
    const result = await runRaw(searchParametersTool, args);
    expect(result.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.InvalidParams },
    });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each([
    'presets',
    'communities',
    'coverage',
    'missing_data',
    'wind_surfaces',
    'dataframes',
  ] as const)('renders all %s reference fields without network access', async (topic) => {
    const result = await runToolContract(listReferenceTool, { topic });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      topic,
      verifiedOn: '2026-12-29',
      entries: expect.any(Array),
    });
    const data = result.structuredContent as {
      entries: { code: string; description: string }[];
      guidance: string[];
    };
    for (const entry of data.entries) {
      expect(text(result)).toContain(entry.code);
      expect(text(result)).toContain(entry.description);
    }
    for (const guidance of data.guidance) expect(text(result)).toContain(guidance);
    expect(text(result)).toContain(
      '[https://power.larc.nasa.gov/docs/services/api/](<https://power.larc.nasa.gov/docs/services/api/>)',
    );
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('documents HY omission in communities guidance while keeping HY rejected by CommunitySchema', async () => {
    const refResult = await runToolContract(listReferenceTool, { topic: 'communities' });
    expect(refResult.isError).not.toBe(true);
    const data = refResult.structuredContent as {
      entries: { code: string }[];
      guidance: string[];
    };
    expect(data.entries.map((entry) => entry.code)).toEqual(['RE', 'SB', 'AG']);
    expect(
      data.guidance.some(
        (line) => line.includes('HY') && line.includes('AG') && line.includes('SB'),
      ),
    ).toBe(true);
    expect(text(refResult)).toContain('HY');

    const rejected = await runRaw(searchParametersTool, {
      community: 'HY',
      temporalResolution: 'daily',
    });
    expect(rejected.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.InvalidParams },
    });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('accepts YYYY-M-D and YYYYMMDD dates on nasa_power_get_timeseries and normalizes request to YYYY-MM-DD', async () => {
    const result = await settle(
      runToolContract(getTimeseriesTool, {
        ...input,
        startDate: '2024-1-1',
        endDate: '20240102',
      }),
    );
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      request: { startDate: '2024-01-01', endDate: '2024-01-02' },
    });
    expect(text(result)).toContain('2024-01-01');
    expect(text(result)).toContain('2024-01-02');

    const bad = await runRaw(getTimeseriesTool, {
      ...input,
      startDate: '2025/6/1',
      endDate: '2025-06-02',
    });
    expect(bad.isError).toBe(true);
    expect(bad.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.InvalidParams },
    });
    expect(text(bad)).toContain('YYYY-MM-DD');
    expect(text(bad)).toContain('YYYY-M-D');
    expect(text(bad)).toContain('YYYYMMDD');
    expect(text(bad)).not.toContain('\\d{4}');
  });

  it('surfaces statistic metadata on both surfaces for monthly and climatology extremes', async () => {
    entries = { ...dictionary, T2M_MAX: {}, T2M_MAX_AVG: {} };
    body = payload({
      T2M: { JAN: 1, ANN: 10 },
      T2M_MAX: { JAN: 12, ANN: 42 },
      T2M_MAX_AVG: { JAN: 7, ANN: 35 },
    });
    const clim = await settle(
      runToolContract(getClimatologyTool, {
        latitude: 42.02,
        longitude: -93.62,
        selection: { mode: 'parameters', parameters: ['T2M', 'T2M_MAX', 'T2M_MAX_AVG'] },
      }),
    );
    expect(clim.isError).not.toBe(true);
    const climParams = (
      clim.structuredContent as { parameters: { code: string; statistic?: string }[] }
    ).parameters;
    expect(climParams.find((p) => p.code === 'T2M')?.statistic).toBeUndefined();
    expect(climParams.find((p) => p.code === 'T2M_MAX')?.statistic).toContain(
      'every year of the period',
    );
    expect(climParams.find((p) => p.code === 'T2M_MAX_AVG')?.statistic).toContain(
      'average monthly T2M_MAX_AVG',
    );
    expect(text(clim)).toContain('every year of the period');
    expect(text(clim)).toContain('average monthly T2M_MAX_AVG');
  });

  it('refuses custom-year climatology zone/return-period codes on both surfaces and succeeds for default period', async () => {
    entries = { ...dictionary, T_ZONES: {}, CD_DB_EXTREME_MAX_05: {} };
    body = payload({
      T_ZONES: { JAN: -999, ANN: 5 },
      CD_DB_EXTREME_MAX_05: { JAN: -999, ANN: 38 },
    });
    const refused = await settle(
      runRaw(getClimatologyTool, {
        latitude: 42.02,
        longitude: -93.62,
        startYear: 1991,
        endYear: 2020,
        selection: { mode: 'parameters', parameters: ['T2M', 'CD_DB_EXTREME_MAX_05'] },
      }),
    );
    failure(refused, 'unsupported_parameter');
    expect(refused.structuredContent).toMatchObject({
      error: {
        data: {
          parameters: ['CD_DB_EXTREME_MAX_05'],
          recovery: { hint: expect.stringContaining('nasa_power_get_design_conditions') },
        },
      },
    });
    expect(fetcher.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([
      '/api/temporal/climatology/configuration',
    ]);

    const ok = await settle(
      runRaw(getClimatologyTool, {
        latitude: 42.02,
        longitude: -93.62,
        startYear: 2001,
        endYear: 2025,
        selection: { mode: 'parameters', parameters: ['T_ZONES', 'CD_DB_EXTREME_MAX_05'] },
      }),
    );
    expect(ok.isError).not.toBe(true);
    expect(ok.structuredContent).toMatchObject({ omittedParameters: [] });
  });

  it('rewrites daily and hourly PRECTOT with notice on both surfaces and excludes PRECTOT in search_parameters', async () => {
    entries = {
      ...dictionary,
      PRECTOT: { name: 'Precipitation' },
      PRECTOTCORR: { name: 'Precipitation Corrected' },
      IMERG_PRECTOT: { name: 'Total Precipitation' },
    };
    body = payload({ PRECTOTCORR: { '20240101': 1.2, '20240102': 0.4 } });
    const dailyResult = await settle(
      runToolContract(getTimeseriesTool, {
        ...input,
        selection: { mode: 'parameters', parameters: ['PRECTOT', 'PRECTOTCORR'] },
      }),
    );
    expect(dailyResult.isError).not.toBe(true);
    expect(dailyResult.structuredContent).toMatchObject({
      omittedParameters: [],
      notice: expect.stringContaining('PRECTOTCORR'),
    });
    expect(text(dailyResult)).toContain('PRECTOT');
    expect(text(dailyResult)).toContain('PRECTOTCORR');

    const searchDaily = await settle(
      runToolContract(searchParametersTool, { temporalResolution: 'daily', filter: 'PRECTOT' }),
    );
    expect(searchDaily.isError).not.toBe(true);
    expect(searchDaily.structuredContent).toMatchObject({
      total: 2,
      entries: [{ code: 'IMERG_PRECTOT' }, { code: 'PRECTOTCORR' }],
      notice: expect.stringContaining('PRECTOTCORR'),
    });
    expect(text(searchDaily)).toContain('Excluded PRECTOT');

    const searchImerg = await settle(
      runToolContract(searchParametersTool, {
        temporalResolution: 'daily',
        filter: 'IMERG_PRECTOT',
      }),
    );
    expect(searchImerg.isError).not.toBe(true);
    expect(searchImerg.structuredContent).toMatchObject({
      total: 1,
      entries: [{ code: 'IMERG_PRECTOT' }],
      notice: expect.stringContaining('UTC'),
    });
    expect((searchImerg.structuredContent as { notice: string }).notice).not.toContain(
      'Excluded PRECTOT',
    );
  });

  it('accounts for PRECTOT alias notice in canvas_required split sizing', async () => {
    const fake = fakePower(['PRECTOTCORR']);
    source.dispose();
    source = initPowerService({
      fetch: fake.fetch,
      config: { maxCanvasesPerProcess: 8, dataframeDropEnabled: false },
    });
    const args = {
      temporalResolution: 'daily' as const,
      latitude: 47.6,
      longitude: -122.3,
      startDate: '2024-01-01',
      endDate: '2024-12-31',
      selection: { mode: 'parameters' as const, parameters: ['PRECTOT'] },
    };
    const refused = await settle(runRaw(getTimeseriesTool, args));
    const split = sizedRefusal(refused, 366);
    expect(text(refused)).toContain('PRECTOTCORR');
    for (const call of split.calls) {
      const part = await settle(runRaw(getTimeseriesTool, { ...args, ...call }));
      expect(part.isError).not.toBe(true);
      expect(part.structuredContent).toMatchObject({
        dataset: null,
        notice: expect.stringContaining('PRECTOTCORR'),
      });
    }
  });

  describe('power notices (#49 UTC-only, #52 all-null, #53 interim sources)', () => {
    it('characterization: mixed LST call keeps T2M intact and finalized MERRA2/SYN1DEG emits no notice', async () => {
      entries = { ...dictionary, IMERG_PRECTOT: {}, GWM_HEIGHT: {} };
      body = {
        ...payload({ T2M: { '20240101': 12.5, '20240102': 14.0 } }),
        header: { fill_value: -999, time_standard: 'LST', sources: ['MERRA2', 'SYN1DEG'] },
      } as typeof body;
      const finalized = await settle(runToolContract(getTimeseriesTool, input));
      expect(finalized.isError).not.toBe(true);
      expect(finalized.structuredContent).not.toHaveProperty('notice');

      body = {
        ...payload({
          T2M: { '20240101': 12.5, '20240102': 14.0 },
          IMERG_PRECTOT: { '20240101': 2.1, '20240102': 0.0 },
        }),
        header: { fill_value: -999, time_standard: 'UTC', sources: ['MERRA2', 'IMERG'] },
      } as typeof body;
      const validUtc = await settle(
        runToolContract(getTimeseriesTool, {
          ...input,
          timeStandard: 'UTC',
          selection: { mode: 'parameters', parameters: ['T2M', 'IMERG_PRECTOT'] },
        }),
      );
      expect(validUtc.isError).not.toBe(true);
      expect(validUtc.structuredContent).toMatchObject({
        rows: [
          { T2M: 12.5, IMERG_PRECTOT: 2.1 },
          { T2M: 14.0, IMERG_PRECTOT: 0.0 },
        ],
      });
      expect(validUtc.structuredContent).not.toHaveProperty('notice');

      body = {
        ...payload({ GWM_HEIGHT: { '20240101': -999, '20240102': 51.4 } }),
        header: { fill_value: -999, time_standard: 'LST', sources: ['GWM'] },
      } as typeof body;
      const gwm = await settle(
        runToolContract(getTimeseriesTool, {
          ...input,
          selection: { mode: 'parameters', parameters: ['GWM_HEIGHT'] },
        }),
      );
      expect(gwm.isError).not.toBe(true);
      expect(gwm.structuredContent).not.toHaveProperty('notice');
    });

    it('emits UTC-only notice under LST on both surfaces for IMERG and TEMPO, keeps T2M intact, and falls back to generic notice under UTC (#49)', async () => {
      entries = {
        ...dictionary,
        IMERG_PRECTOT: {},
        NO2_TROP_VCD: {},
        GWM_HEIGHT: {},
      };
      body = {
        ...payload({
          T2M: { '201501': 10, '201513': 10 },
          IMERG_PRECTOT: { '201501': -999, '201513': -999 },
        }),
        header: { fill_value: -999, time_standard: 'LST', sources: ['MERRA2'] },
      } as typeof body;
      const monthlyLst = await settle(
        runToolContract(getTimeseriesTool, {
          temporalResolution: 'monthly',
          latitude: 42.02,
          longitude: -93.62,
          community: 'AG',
          startYear: 2015,
          endYear: 2015,
          selection: { mode: 'parameters', parameters: ['T2M', 'IMERG_PRECTOT'] },
        }),
      );
      expect(monthlyLst.isError).not.toBe(true);
      expect(monthlyLst.structuredContent).toMatchObject({
        rows: [
          { T2M: 10, IMERG_PRECTOT: null },
          { T2M: 10, IMERG_PRECTOT: null },
        ],
        notice: expect.stringMatching(/IMERG_PRECTOT.*UTC.*timeStandard/s),
      });
      const lstNotice = (monthlyLst.structuredContent as { notice: string }).notice;
      expect(lstNotice).not.toContain('GWETTOP');
      expect(lstNotice).not.toContain('Try another code or window');
      expect(text(monthlyLst)).toContain(lstNotice);

      /** TEMPO hourly all-null under LST -> UTC-only notice; under UTC -> generic #52 notice. */
      body = {
        ...payload({ NO2_TROP_VCD: { '2024060100': -999, '2024060101': -999 } }),
        header: { fill_value: -999, time_standard: 'LST', sources: [] },
      } as typeof body;
      const hourlyLst = await settle(
        runToolContract(getTimeseriesTool, {
          temporalResolution: 'hourly',
          latitude: 42.02,
          longitude: -93.62,
          startDate: '2024-06-01',
          endDate: '2024-06-01',
          selection: { mode: 'parameters', parameters: ['NO2_TROP_VCD'] },
        }),
      );
      expect(hourlyLst.structuredContent).toMatchObject({
        notice: expect.stringMatching(/NO2_TROP_VCD.*TEMPO.*UTC/s),
      });
      expect(text(hourlyLst)).toContain((hourlyLst.structuredContent as { notice: string }).notice);

      body = {
        ...payload({ NO2_TROP_VCD: { '2024060100': -999, '2024060101': -999 } }),
        header: { fill_value: -999, time_standard: 'UTC', sources: [] },
      } as typeof body;
      const hourlyUtc = await settle(
        runToolContract(getTimeseriesTool, {
          temporalResolution: 'hourly',
          latitude: 42.02,
          longitude: -93.62,
          timeStandard: 'UTC',
          startDate: '2024-06-01',
          endDate: '2024-06-01',
          selection: { mode: 'parameters', parameters: ['NO2_TROP_VCD'] },
        }),
      );
      const utcNotice = (hourlyUtc.structuredContent as { notice: string }).notice;
      expect(utcNotice).toContain('No valid values for NO2_TROP_VCD in this window');
      expect(utcNotice).toContain('2023-08-02');
      expect(utcNotice).toContain('North America');
      expect(utcNotice).toContain('daylight');
      expect(utcNotice).not.toContain('timeStandard');
      expect(text(hourlyUtc)).toContain(utcNotice);

      /** GWM_HEIGHT all-null under LST must never trigger the UTC-only notice. */
      body = {
        ...payload({ GWM_HEIGHT: { '20240101': -999, '20240102': -999 } }),
        header: { fill_value: -999, time_standard: 'LST', sources: ['GWM'] },
      } as typeof body;
      const gwmAllNull = await settle(
        runToolContract(getTimeseriesTool, {
          ...input,
          selection: { mode: 'parameters', parameters: ['GWM_HEIGHT'] },
        }),
      );
      const gwmNotice = (gwmAllNull.structuredContent as { notice: string }).notice;
      expect(gwmNotice).toContain('No valid values for GWM_HEIGHT in this window');
      expect(gwmNotice).not.toContain('timeStandard');

      /** Climatology IMERG_PRECTOT all-null under LST -> UTC-only notice. */
      body = {
        ...payload({ IMERG_PRECTOT: { JAN: -999, ANN: -999 } }),
        header: { fill_value: -999, time_standard: 'LST', sources: [] },
      } as typeof body;
      const climLst = await settle(
        runToolContract(getClimatologyTool, {
          latitude: 42.02,
          longitude: -93.62,
          selection: { mode: 'parameters', parameters: ['IMERG_PRECTOT'] },
        }),
      );
      expect(climLst.structuredContent).toMatchObject({
        notice: expect.stringMatching(/IMERG_PRECTOT.*UTC/s),
      });
      expect(text(climLst)).toContain((climLst.structuredContent as { notice: string }).notice);
    });

    it('emits UTC-only search notice only when returned page entries include listed codes (#49)', async () => {
      entries = {
        IMERG_PRECTOT: { name: 'Total Precipitation' },
        IMERG_PRECTOT_COUNT: { name: 'Count of Precipitation Retrievals' },
        T2M: { name: 'Temperature at 2 Meters' },
      };
      const imergPage = await settle(
        runToolContract(searchParametersTool, { temporalResolution: 'daily', filter: 'IMERG' }),
      );
      expect(imergPage.isError).not.toBe(true);
      expect(imergPage.structuredContent).toMatchObject({
        entries: [{ code: 'IMERG_PRECTOT' }, { code: 'IMERG_PRECTOT_COUNT' }],
        notice: expect.stringMatching(/IMERG_PRECTOT.*IMERG_PRECTOT_COUNT.*UTC/s),
      });
      expect(text(imergPage)).toContain((imergPage.structuredContent as { notice: string }).notice);

      const t2mPage = await settle(
        runToolContract(searchParametersTool, { temporalResolution: 'daily', filter: 'T2M' }),
      );
      expect(t2mPage.isError).not.toBe(true);
      expect(t2mPage.structuredContent).not.toHaveProperty('notice');

      /** Pagination past UTC-only entries omits the UTC-only notice. */
      const pagedPast = await settle(
        runToolContract(searchParametersTool, {
          temporalResolution: 'daily',
          offset: 2,
          limit: 1,
        }),
      );
      expect(pagedPast.structuredContent).toMatchObject({ entries: [{ code: 'T2M' }] });
      expect(pagedPast.structuredContent).not.toHaveProperty('notice');
    });

    it('emits all-null notice with soil-wetness hint for SFMC and without hint for ALLSKY_NKT, keeping partial hour groups quiet (#52)', async () => {
      entries = {
        ...dictionary,
        SFMC: {},
        GWETROOT: {},
        ALLSKY_NKT: {},
        ALLSKY_SRF_ALB_HR: {},
      };
      body = {
        ...payload({
          SFMC: { '20220701': -999, '20220702': -999 },
          GWETROOT: { '20220701': 0.42, '20220702': 0.42 },
        }),
        header: { fill_value: -999, time_standard: 'LST', sources: ['MERRA2'] },
      } as typeof body;
      const soil = await settle(
        runToolContract(getTimeseriesTool, {
          ...input,
          startDate: '2022-07-01',
          endDate: '2022-07-02',
          selection: { mode: 'parameters', parameters: ['SFMC', 'GWETROOT'] },
        }),
      );
      expect(soil.isError).not.toBe(true);
      const soilNotice = (soil.structuredContent as { notice: string }).notice;
      expect(soilNotice).toBe(
        'No valid values for SFMC in this window: NASA returned only fill values. Try another code or window; for soil wetness, GWETTOP, GWETROOT and GWETPROF are served.',
      );
      expect(text(soil)).toContain(soilNotice);

      /** Partial-null hour group (nighttime null, midday valid) stays quiet; ALLSKY_NKT flags without soil-wetness hint. */
      body = {
        ...payload({
          ALLSKY_NKT: { '202201': -999, '202213': -999 },
          ALLSKY_SRF_ALB_00: { '202201': -999, '202213': -999 },
          ALLSKY_SRF_ALB_12: { '202201': 0.41, '202213': -999 },
        }),
        header: { fill_value: -999, time_standard: 'LST', sources: ['SYN1DEG', 'POWER'] },
      } as typeof body;
      const hourGroup = await settle(
        runToolContract(getTimeseriesTool, {
          temporalResolution: 'monthly',
          latitude: 42.02,
          longitude: -93.62,
          startYear: 2022,
          endYear: 2022,
          selection: { mode: 'parameters', parameters: ['ALLSKY_NKT', 'ALLSKY_SRF_ALB_HR'] },
        }),
      );
      expect(hourGroup.isError).not.toBe(true);
      const nktNotice = (hourGroup.structuredContent as { notice: string }).notice;
      expect(nktNotice).toBe(
        'No valid values for ALLSKY_NKT in this window: NASA returned only fill values. Try another code or window.',
      );
      expect(nktNotice).not.toContain('ALLSKY_SRF_ALB');
      expect(nktNotice).not.toContain('GWETTOP');
      expect(text(hourGroup)).toContain(nktNotice);
    });

    it('emits interim-source notice for GEOSIT, FLASHFLUX, and both on both surfaces (#53)', async () => {
      entries = { ...dictionary, ALLSKY_SFC_SW_DWN: {} };
      body = {
        ...payload({
          T2M: { '20240101': 3.5, '20240102': 5.6 },
          ALLSKY_SFC_SW_DWN: { '20240101': 2.3, '20240102': 2.1 },
        }),
        header: { fill_value: -999, time_standard: 'LST', sources: ['GEOSIT', 'FLASHFLUX'] },
      } as typeof body;
      const both = await settle(
        runToolContract(getTimeseriesTool, {
          ...input,
          selection: { mode: 'parameters', parameters: ['T2M', 'ALLSKY_SFC_SW_DWN'] },
        }),
      );
      expect(both.isError).not.toBe(true);
      const bothNotice = (both.structuredContent as { notice: string }).notice;
      expect(bothNotice).toContain('Part of this window');
      expect(bothNotice).toContain('GEOSIT');
      expect(bothNotice).toContain('MERRA-2');
      expect(bothNotice).toContain('FLASHFLUX');
      expect(bothNotice).toContain('CERES SYN1deg');
      expect(text(both)).toContain(bothNotice);
    });

    it('documents UTC-only IMERG/TEMPO on timeStandard and coverage, and GEOSIT/FLASHFLUX on coverage (#49, #53)', async () => {
      const tsDesc = PowerRequestSchema.options[1].shape.timeStandard.description ?? '';
      expect(tsDesc).toMatch(/IMERG.*TEMPO.*UTC/s);

      const coverage = await runToolContract(listReferenceTool, { topic: 'coverage' });
      const coverageGuidance = (coverage.structuredContent as { guidance: string[] }).guidance.join(
        ' ',
      );
      expect(coverageGuidance).toMatch(/IMERG.*TEMPO.*UTC/s);
      expect(coverageGuidance).toContain('GEOSIT');
      expect(coverageGuidance).toContain('MERRA-2');
      expect(coverageGuidance).toContain('FLASHFLUX');
      expect(coverageGuidance).toContain('CERES SYN1deg');
      expect(coverageGuidance).not.toMatch(/\b(?:19|20)\d{2}\b/);
      expect(text(coverage)).toContain('GEOSIT');
      expect(text(coverage)).toContain('FLASHFLUX');
      expect(text(coverage)).toContain('TEMPO');
    });

    it('emits climatology partial-coverage notices on captured 1991-2020 and tilted payloads while keeping NASA range intact (#59)', async () => {
      const partialFixture = JSON.parse(
        await readFile(
          new URL('../../fixtures/climatology-partial-coverage-1991-2020.json', import.meta.url),
          'utf8',
        ),
      );
      entries = {
        ...dictionary,
        ALLSKY_SFC_SW_DNI: {},
        ALLSKY_SFC_SW_DWN: {},
        ALLSKY_SFC_SW_DIFF: {},
        T2M: {},
        IMERG_PRECTOT: {},
        SI_EF_TILTED_SURFACE: {},
      };
      body = partialFixture;
      const custom1991 = await settle(
        runToolContract(getClimatologyTool, {
          latitude: 40,
          longitude: -100,
          community: 'RE',
          timeStandard: 'UTC',
          startYear: 1991,
          endYear: 2020,
          selection: {
            mode: 'parameters',
            parameters: [
              'ALLSKY_SFC_SW_DNI',
              'ALLSKY_SFC_SW_DWN',
              'ALLSKY_SFC_SW_DIFF',
              'T2M',
              'IMERG_PRECTOT',
            ],
          },
        }),
      );
      expect(custom1991.isError).not.toBe(true);
      const sc1991 = custom1991.structuredContent as {
        metadata: { range?: string };
        notice?: string;
      };
      expect(sc1991.metadata.range).toBe(partialFixture.header.range);
      expect(sc1991.notice).toContain('ALLSKY_SFC_SW_DNI');
      expect(sc1991.notice).toContain('2001');
      expect(sc1991.notice).toContain('IMERG_PRECTOT');
      expect(sc1991.notice).toContain('1998');
      expect(sc1991.notice).not.toContain('ALLSKY_SFC_SW_DWN');
      expect(sc1991.notice).not.toContain('T2M');
      expect(text(custom1991)).toContain(sc1991.notice!);

      /** Same payload under 2001-2020 or default climatology emits no partial-coverage notice. */
      const custom2001 = await settle(
        runToolContract(getClimatologyTool, {
          latitude: 40,
          longitude: -100,
          community: 'RE',
          timeStandard: 'UTC',
          startYear: 2001,
          endYear: 2020,
          selection: {
            mode: 'parameters',
            parameters: [
              'ALLSKY_SFC_SW_DNI',
              'ALLSKY_SFC_SW_DWN',
              'ALLSKY_SFC_SW_DIFF',
              'T2M',
              'IMERG_PRECTOT',
            ],
          },
        }),
      );
      expect(custom2001.structuredContent).not.toHaveProperty('notice');

      const defaultClim = await settle(
        runToolContract(getClimatologyTool, {
          latitude: 40,
          longitude: -100,
          community: 'RE',
          timeStandard: 'UTC',
          selection: {
            mode: 'parameters',
            parameters: ['ALLSKY_SFC_SW_DNI', 'IMERG_PRECTOT'],
          },
        }),
      );
      expect(defaultClim.structuredContent).not.toHaveProperty('notice');

      /** Captured tilted expansion checks returned SI_TILTED_* members individually. */
      body = JSON.parse(
        await readFile(
          new URL('../../fixtures/climatology-tilted-1991-2020.json', import.meta.url),
          'utf8',
        ),
      );
      const tilted = await settle(
        runToolContract(getClimatologyTool, {
          latitude: 40,
          longitude: -100,
          community: 'RE',
          timeStandard: 'UTC',
          startYear: 1991,
          endYear: 2020,
          selection: { mode: 'parameters', parameters: ['SI_EF_TILTED_SURFACE'] },
        }),
      );
      expect(tilted.isError).not.toBe(true);
      const tiltedNotice = (tilted.structuredContent as { notice: string }).notice;
      expect(tiltedNotice).toContain('SI_TILTED_AVG_OPTIMAL');
      expect(tiltedNotice).toContain('2001');
      expect(text(tilted)).toContain(tiltedNotice);
    });

    it('emits TEMPO and IMERG UTC coverage floors on captured Paris TEMPO and daily/climatology IMERG calls (#63)', async () => {
      entries = { ...dictionary, NO2_TROP_VCD: {}, IMERG_PRECTOT: {}, SFMC: {} };
      body = JSON.parse(
        await readFile(
          new URL('../../fixtures/tempo-paris-all-null.json', import.meta.url),
          'utf8',
        ),
      );
      const paris = await settle(
        runToolContract(getTimeseriesTool, {
          temporalResolution: 'hourly',
          latitude: 48.8566,
          longitude: 2.3522,
          timeStandard: 'UTC',
          startDate: '2024-06-01',
          endDate: '2024-06-03',
          selection: { mode: 'parameters', parameters: ['NO2_TROP_VCD', 'T2M'] },
        }),
      );
      expect(paris.isError).not.toBe(true);
      const parisNotice = (paris.structuredContent as { notice: string }).notice;
      expect(parisNotice).toContain('NO2_TROP_VCD');
      expect(parisNotice).toContain('2023-08-02');
      expect(parisNotice).toContain('North America');
      expect(parisNotice).toContain('daylight');
      expect(parisNotice).not.toContain('T2M');
      expect(text(paris)).toContain(parisNotice);

      /** Daily UTC IMERG + SFMC composes soil-wetness and 1998-01-01 floor hints. */
      body = {
        ...payload({
          IMERG_PRECTOT: { '19971230': -999, '19971231': -999 },
          SFMC: { '19971230': -999, '19971231': -999 },
        }),
        header: { fill_value: -999, time_standard: 'UTC', sources: [] },
      } as typeof body;
      const dailyImergSoil = await settle(
        runToolContract(getTimeseriesTool, {
          temporalResolution: 'daily',
          latitude: 42.02,
          longitude: -93.62,
          timeStandard: 'UTC',
          startDate: '1997-12-30',
          endDate: '1997-12-31',
          selection: { mode: 'parameters', parameters: ['IMERG_PRECTOT', 'SFMC'] },
        }),
      );
      const dailyNotice = (dailyImergSoil.structuredContent as { notice: string }).notice;
      expect(dailyNotice).toContain('GWETTOP, GWETROOT and GWETPROF');
      expect(dailyNotice).toContain('1998-01-01');
      expect(text(dailyImergSoil)).toContain(dailyNotice);

      /** Climatology UTC all-null IMERG emits 1998-01-01 floor hint. */
      body = {
        ...payload({ IMERG_PRECTOT: { JAN: -999, ANN: -999 } }),
        header: { fill_value: -999, time_standard: 'UTC', sources: [] },
      } as typeof body;
      const climImerg = await settle(
        runToolContract(getClimatologyTool, {
          latitude: 42.02,
          longitude: -93.62,
          timeStandard: 'UTC',
          startYear: 1991,
          endYear: 1995,
          selection: { mode: 'parameters', parameters: ['IMERG_PRECTOT'] },
        }),
      );
      const climNotice = (climImerg.structuredContent as { notice: string }).notice;
      expect(climNotice).toContain('IMERG_PRECTOT');
      expect(climNotice).toContain('1998-01-01');
      expect(text(climImerg)).toContain(climNotice);
    });

    it('accounts for persistent all-null and interim notices in canvas_required split sizing and recovery', async () => {
      const start = Date.UTC(2024, 0, 1);
      entries = { ...dictionary, SFMC: {} };
      source.dispose();
      source = initPowerService({
        fetch: async (url) => {
          const parsed = new URL(String(url));
          if (parsed.pathname.endsWith('/parameters')) return Response.json(entries);
          if (parsed.pathname.endsWith('/configuration'))
            return Response.json({ settings: { start: '1981-01-01', end: '2025-12-31' } });
          const startParam = parsed.searchParams.get('start') ?? '20240101';
          const endParam = parsed.searchParams.get('end') ?? '20241231';
          const series: Record<string, number> = {};
          for (let i = 0; i < 366; i++) {
            const key = new Date(start + i * 86_400_000)
              .toISOString()
              .slice(0, 10)
              .replaceAll('-', '');
            if (key >= startParam && key <= endParam) series[key] = -999;
          }
          return Response.json({
            type: 'Feature',
            geometry: { type: 'Point', coordinates: [-93.62, 42.02, 310] },
            properties: { parameter: { SFMC: series } },
            header: {
              fill_value: -999,
              time_standard: 'LST',
              sources: ['GEOSIT'],
              start: startParam,
              end: endParam,
            },
            parameters: { SFMC: { units: 'm3 m-3', longname: 'Surface Soil Moisture' } },
            messages: [],
          });
        },
        config: { maxCanvasesPerProcess: 8, dataframeDropEnabled: false },
      });
      const args = {
        temporalResolution: 'daily' as const,
        latitude: 42.02,
        longitude: -93.62,
        startDate: '2024-01-01',
        endDate: '2024-12-31',
        selection: { mode: 'parameters' as const, parameters: ['SFMC'] },
      };
      const refused = await settle(runRaw(getTimeseriesTool, args));
      const split = sizedRefusal(refused, 366);
      expect(text(refused)).toContain('GWETTOP, GWETROOT and GWETPROF');
      expect(text(refused)).toContain('GEOSIT');
      for (const call of split.calls) {
        const part = await settle(runRaw(getTimeseriesTool, { ...args, ...call }));
        expect(part.isError).not.toBe(true);
        expect(part.structuredContent).toMatchObject({
          dataset: null,
          notice: expect.stringMatching(/SFMC.*GWETTOP.*GEOSIT/s),
        });
        expect(JSON.stringify(part.structuredContent).length).toBeLessThanOrEqual(40_000);
        expect(text(part).length).toBeLessThanOrEqual(40_000);
      }
    });
  });

  describe('input handling characterization (#54, #56)', () => {
    it('characterizes null_as_absent, string_as_number, and stringified_object repairs on point and discovery tools', async () => {
      const ts = await settle(
        runRaw(getTimeseriesTool, {
          latitude: '47',
          longitude: '-122',
          startDate: '2024-1-1',
          endDate: '20240102',
          community: null,
          units: null,
          timeStandard: null,
          canvas_id: null,
          siteElevation: '12.5',
          windElevation: ' 50 ',
          windSurface: 'airport_ice',
          selection: '{"mode":"parameters","parameters":[" t2m "]}',
        }),
      );
      expect(ts.isError).not.toBe(true);
      expect(ts.structuredContent).toMatchObject({
        dataset: null,
        request: {
          community: 'RE',
          units: 'metric',
          timeStandard: 'LST',
          temporalResolution: 'daily',
          startDate: '2024-01-01',
          endDate: '2024-01-02',
          siteElevation: 12.5,
          windElevation: 50,
          windSurface: 'airportice',
          selection: { mode: 'parameters', parameters: ['T2M'] },
        },
      });

      body = payload({ T2M: { JAN: 1, ANN: 2 } });
      const clim = await settle(
        runRaw(getClimatologyTool, {
          latitude: 47,
          longitude: -122,
          startYear: '2001',
          endYear: '2020',
          community: null,
          siteElevation: null,
          windElevation: null,
          windSurface: null,
          canvas_id: null,
          selection: { mode: 'parameters', parameters: ['T2M'] },
        }),
      );
      expect(clim.isError).not.toBe(true);
      expect(clim.structuredContent).toMatchObject({
        dataset: null,
        request: {
          temporalResolution: 'climatology',
          community: 'RE',
          startYear: 2001,
          endYear: 2020,
        },
      });

      const search = await settle(
        runRaw(searchParametersTool, {
          community: null,
          temporalResolution: null,
          filter: '  ',
          offset: '1',
          limit: '1',
        }),
      );
      expect(search.isError).not.toBe(true);
      const sortedCodes = Object.keys(dictionary).sort((a, b) => a.localeCompare(b));
      expect(search.structuredContent).toMatchObject({
        community: 'RE',
        temporalResolution: 'daily',
        filter: '  ',
        offset: 1,
        limit: 1,
        total: sortedCodes.length,
        entries: [{ code: sortedCodes[1] }],
      });

      const ref = await runRaw(listReferenceTool, { topic: null });
      expect(ref.isError).not.toBe(true);
      expect(ref.structuredContent).toMatchObject({ topic: 'presets' });
    });

    it('matches hyphenated, slashed, punctuated, accented, and curly-apostrophe queries while preserving underscores and decimals (#54)', async () => {
      entries = {
        ALLSKY_SFC_SW_DWN: {
          name: 'All Sky Surface Shortwave Downward Irradiance',
          definition: "Irradiance incident on the earth's surface (0.5 deg grid).",
        },
        T2MDEW: {
          name: 'Dew/Frost Point at 2 Meters',
          definition: 'The dew/frost point temperature at 2 meters above the earth\u2019s surface.',
        },
        FROST_DAYS: {
          name: 'Frost Days',
          definition: 'Days below freezing; distinct from dew point.',
        },
        GDD4_4: {
          name: 'Growing Degree Days Above 4.4 C',
          definition: 'Accumulated degree days above 4.4 degrees C.',
        },
        HDD18_3: {
          name: 'Heating Degree Days Below 18.3 C',
          definition: 'Heating degree days.',
        },
        T2M_MAX: {
          name: 'Temperature at 2 Meters Maximum',
          definition: 'Maximum temperature; café climate benchmark.',
        },
        T2M: {
          name: 'Temperature at 2 Meters',
          definition: "Air temperature at the earth's surface (0.5 m step).",
        },
        AIRMASS_HR: {
          name: null,
          definition: null,
        },
      };

      const check = async (filter: string, expectedCodes: string[]) => {
        const res = await settle(
          runToolContract(searchParametersTool, { temporalResolution: 'daily', filter }),
        );
        expect(res.isError, filter).not.toBe(true);
        expect(res.structuredContent, filter).toMatchObject({
          filter,
          total: expectedCodes.length,
          entries: expectedCodes.map((code) => ({ code })),
        });
        expect(text(res), filter).toContain(filter);
        return res;
      };

      await check('all-sky', ['ALLSKY_SFC_SW_DWN']);
      await check('dew-point', ['FROST_DAYS', 'T2MDEW']);
      await check('degree-days', ['GDD4_4', 'HDD18_3']);
      await check('frost/dew', ['FROST_DAYS', 'T2MDEW']);
      await check('T2M,', ['T2M', 'T2M_MAX', 'T2MDEW']);
      await check('earth\u2019s surface', ['ALLSKY_SFC_SW_DWN', 'T2M', 'T2MDEW']);
      await check("earth's surface", ['ALLSKY_SFC_SW_DWN', 'T2M', 'T2MDEW']);
      await check('T2M_MAX', ['T2M_MAX']);
      await check('4.4', ['GDD4_4']);
      await check('0.5', ['ALLSKY_SFC_SW_DWN', 'T2M']);
      await check('cafe', ['T2M_MAX']);
      await check('Cafe\u0301', ['T2M_MAX']);
      await check('CAFÉ', ['T2M_MAX']);

      /** Entries with null name/definition never throw or match literal "null". */
      const nullMatch = await check('null', []);
      expect(nullMatch.structuredContent).toMatchObject({
        notice: expect.stringContaining('No parameters matched'),
      });
      expect(text(nullMatch)).toContain('No parameters matched');

      /** Non-blank filters that normalize to zero tokens return 0 matches + notice, never the full list. */
      for (const punct of ['--', '.', '...', "'''", '///']) {
        const empty = await check(punct, []);
        expect(empty.structuredContent, punct).toMatchObject({
          filter: punct,
          total: 0,
          entries: [],
          notice: expect.stringContaining('No parameters matched'),
        });
        expect(text(empty), punct).toContain('No parameters matched');
      }

      /** Blank and whitespace-only filters still browse all served codes. */
      const blank = await settle(
        runToolContract(searchParametersTool, { temporalResolution: 'daily', filter: '' }),
      );
      expect(blank.structuredContent).toMatchObject({
        filter: '',
        total: Object.keys(entries).length,
      });
      const spaces = await settle(
        runToolContract(searchParametersTool, { temporalResolution: 'daily', filter: '   ' }),
      );
      expect(spaces.structuredContent).toMatchObject({
        filter: '   ',
        total: Object.keys(entries).length,
      });

      /** Descriptions reflect punctuation- and accent-normalized matching. */
      expect(searchParametersTool.description).toMatch(/punctuation/i);
      expect(searchParametersTool.description).toMatch(/accent/i);
      expect(searchParametersTool.input.shape.filter.description).toMatch(/punctuation/i);
      expect(searchParametersTool.input.shape.filter.description).toMatch(/accent/i);
    });

    it('accepts blank optional fields as omitted across timeseries, climatology, search_parameters, and list_reference (#56)', async () => {
      /** Timeseries with all optional fields blank + flexible dates + CodeSchema trim/upper. */
      const tsBlank = await settle(
        runRaw(getTimeseriesTool, {
          latitude: 42.02,
          longitude: -93.62,
          temporalResolution: '',
          startDate: '2024-1-1',
          endDate: '20240102',
          community: '',
          units: '',
          timeStandard: '',
          canvas_id: '',
          siteElevation: '',
          windElevation: '',
          windSurface: '',
          selection: { mode: 'parameters', parameters: [' t2m '] },
        }),
      );
      expect(tsBlank.isError).not.toBe(true);
      expect(tsBlank.structuredContent).toMatchObject({
        dataset: null,
        request: {
          temporalResolution: 'daily',
          community: 'RE',
          units: 'metric',
          timeStandard: 'LST',
          startDate: '2024-01-01',
          endDate: '2024-01-02',
          selection: { mode: 'parameters', parameters: ['T2M'] },
        },
      });
      /** Empty siteElevation/windElevation/windSurface must NOT become 0 or add PSC/WSC. */
      expect(
        (tsBlank.structuredContent as { request: Record<string, unknown> }).request,
      ).not.toHaveProperty('siteElevation');
      expect(
        (tsBlank.structuredContent as { request: Record<string, unknown> }).request,
      ).not.toHaveProperty('windElevation');
      expect(new URL(String(fetcher.mock.calls.at(-1)?.[0])).searchParams.get('parameters')).toBe(
        'T2M',
      );
      expect(text(tsBlank)).toContain('2024-01-01');
      expect(text(tsBlank)).not.toContain('undefined');

      /** Combined new + existing: blank canvas_id + blank temporalResolution + string numbers + airport_ice alias. */
      const tsCombined = await settle(
        runRaw(getTimeseriesTool, {
          latitude: 42.02,
          longitude: -93.62,
          temporalResolution: '',
          startDate: '2024-1-1',
          endDate: '20240102',
          canvas_id: '',
          siteElevation: '-10',
          windElevation: ' 50 ',
          windSurface: 'airport_ice',
          selection: { mode: 'parameters', parameters: ['T2M'] },
        }),
      );
      expect(tsCombined.isError).not.toBe(true);
      expect(tsCombined.structuredContent).toMatchObject({
        dataset: null,
        request: {
          temporalResolution: 'daily',
          siteElevation: -10,
          windElevation: 50,
          windSurface: 'airportice',
        },
      });

      /** Climatology with every optional field blank succeeds inline with defaults. */
      body = payload({ T2M: { JAN: 1, ANN: 2 } });
      const climBlank = await settle(
        runRaw(getClimatologyTool, {
          latitude: 42.02,
          longitude: -93.62,
          community: '',
          units: '',
          timeStandard: '',
          canvas_id: '',
          windSurface: '',
          windElevation: '',
          siteElevation: '',
          startYear: '',
          endYear: '',
          selection: { mode: 'parameters', parameters: ['T2M'] },
        }),
      );
      expect(climBlank.isError).not.toBe(true);
      expect(climBlank.structuredContent).toMatchObject({
        dataset: null,
        request: {
          temporalResolution: 'climatology',
          community: 'RE',
          units: 'metric',
          timeStandard: 'LST',
        },
      });
      expect(
        (climBlank.structuredContent as { request: Record<string, unknown> }).request,
      ).not.toHaveProperty('startYear');
      expect(
        (climBlank.structuredContent as { request: Record<string, unknown> }).request,
      ).not.toHaveProperty('endYear');
      expect(text(climBlank)).toContain('climatology');

      /** search_parameters accepts blank community, temporalResolution, offset, limit. */
      const searchBlank = await settle(
        runRaw(searchParametersTool, {
          community: '',
          temporalResolution: '',
          filter: '',
          offset: '',
          limit: '',
        }),
      );
      expect(searchBlank.isError).not.toBe(true);
      expect(searchBlank.structuredContent).toMatchObject({
        community: 'RE',
        temporalResolution: 'daily',
        offset: 0,
        limit: 20,
      });

      /** search_parameters preserves string_as_number for offset and limit. */
      const searchNums = await settle(
        runRaw(searchParametersTool, {
          offset: '0',
          limit: ' 5 ',
        }),
      );
      expect(searchNums.isError).not.toBe(true);
      expect(searchNums.structuredContent).toMatchObject({ offset: 0, limit: 5 });

      /** list_reference accepts blank topic and defaults to presets. */
      const refBlank = await runRaw(listReferenceTool, { topic: '' });
      expect(refBlank.isError).not.toBe(true);
      expect(refBlank.structuredContent).toMatchObject({ topic: 'presets' });
      expect(text(refBlank)).toContain('presets');
    });

    it('rejects whitespace-only optional fields, invalid numeric strings, mismatched blank resolution windows, and blank required fields (#56)', async () => {
      const invalidCases: Array<[Parameters<typeof runRaw>[0], unknown]> = [
        /** Whitespace-only on every wrapped field. */
        [getTimeseriesTool, { ...input, community: '   ' }],
        [getTimeseriesTool, { ...input, units: '   ' }],
        [getTimeseriesTool, { ...input, timeStandard: '   ' }],
        [getTimeseriesTool, { ...input, canvas_id: '   ' }],
        [getTimeseriesTool, { ...input, siteElevation: '   ' }],
        [getTimeseriesTool, { ...input, windElevation: '   ', windSurface: 'airportice' }],
        [getTimeseriesTool, { ...input, windElevation: 50, windSurface: '   ' }],
        [getTimeseriesTool, { ...input, temporalResolution: ' ' }],
        /** Mismatched window with blank temporalResolution (selects daily, not monthly). */
        [
          getTimeseriesTool,
          { latitude: 42, longitude: -93, temporalResolution: '', startYear: 2024, endYear: 2024 },
        ],
        /** Invalid numeric string formats on wrapped numeric fields. */
        ...['   ', '01', '1e3', '-0', '1.50', 'NaN', 'Infinity', 'abc', true, false].map(
          (bad): [typeof getTimeseriesTool, unknown] => [
            getTimeseriesTool,
            { ...input, siteElevation: bad },
          ],
        ),
        [getClimatologyTool, { latitude: 42, longitude: -93, startYear: '   ', endYear: 2020 }],
        [getClimatologyTool, { latitude: 42, longitude: -93, startYear: '01', endYear: 2020 }],
        [searchParametersTool, { community: '   ' }],
        [searchParametersTool, { temporalResolution: '   ' }],
        [searchParametersTool, { offset: '   ' }],
        [searchParametersTool, { limit: '1e2' }],
        [searchParametersTool, { limit: true }],
        [listReferenceTool, { topic: '   ' }],
        /** Required fields still reject "". */
        [getTimeseriesTool, { ...input, latitude: '' }],
        [getTimeseriesTool, { ...input, longitude: '' }],
        [getTimeseriesTool, { ...input, startDate: '' }],
        [getTimeseriesTool, { ...input, endDate: '' }],
        [
          getTimeseriesTool,
          {
            temporalResolution: 'monthly',
            latitude: 42,
            longitude: -93,
            startYear: '',
            endYear: 2024,
          },
        ],
      ];

      for (const [toolDef, args] of invalidCases) {
        const res = await runRaw(toolDef, args);
        expect(res.isError, `${toolDef.name} ${JSON.stringify(args)}`).toBe(true);
        expect(res.structuredContent, `${toolDef.name} ${JSON.stringify(args)}`).toMatchObject({
          error: { code: JsonRpcErrorCode.InvalidParams },
        });
      }
      expect(fetcher).not.toHaveBeenCalled();
    });
  });
});
