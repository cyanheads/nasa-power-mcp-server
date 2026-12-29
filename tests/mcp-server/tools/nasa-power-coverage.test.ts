/** @fileoverview Coverage signals through the paced source and both tool surfaces. @module tests/mcp-server/tools/nasa-power-coverage */
import {
  createInMemoryStorage,
  createMockContext,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { compareLocationsTool } from '@/mcp-server/tools/definitions/nasa-power-compare-locations.tool.js';
import { getClimatologyTool } from '@/mcp-server/tools/definitions/nasa-power-get-climatology.tool.js';
import { getRegionTool } from '@/mcp-server/tools/definitions/nasa-power-get-region.tool.js';
import { getTimeseriesTool } from '@/mcp-server/tools/definitions/nasa-power-get-timeseries.tool.js';
import { initCanvasService } from '@/services/canvas/index.js';
import { initPowerService } from '@/services/power/power-service.js';
import { markdownText } from '../../markdown-text.js';

const solar = 'ALLSKY_SFC_SW_DWN';
const daily = {
  temporalResolution: 'daily',
  startDate: '2026-09-29',
  endDate: '2026-12-20',
} as const;
const location = { latitude: 42, longitude: -94 };
const locations = Array.from({ length: 10 }, (_, index) => ({
  ...location,
  latitude: 42 + index,
  label: String(index),
}));
const selection = { mode: 'parameters' as const, parameters: [solar, 'T2M'] };
const point = { ...daily, ...location, selection };
const region = {
  ...daily,
  parameter: solar,
  latitudeMin: 42,
  latitudeMax: 44,
  longitudeMin: -94,
  longitudeMax: -92,
};
const config = { maxCanvasesPerProcess: 8, dataframeDropEnabled: false };
const dashboard = {
  merra2: { last: '2026/11/30' },
  syn1deg: { last: '2026/09/29' },
  geosit: { last: '2026/12/26' },
  flashflux: { last: '2026/12/24' },
};
const response = vi.fn((_signal?: AbortSignal | null): Response | Promise<Response> =>
  Response.json(dashboard),
);
/** The dashboard after `ms`, or never once the request is aborted. */
const delayed = (ms: number) => (signal?: AbortSignal | null) =>
  new Promise<Response>((resolve, reject) => {
    const timer = setTimeout(() => resolve(Response.json(dashboard)), ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        reject(signal.reason);
      },
      { once: true },
    );
  });
let source: ReturnType<typeof initPowerService>;
let canvas: ReturnType<typeof initCanvasService>;
let sources: string[];
let calls: string[];
const fetcher = vi.fn<typeof fetch>(async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  calls.push(url.pathname);
  if (url.pathname === '/api/system/resources/dashboard/availability')
    return response(init?.signal);
  if (url.pathname.endsWith('/configuration'))
    return Response.json({ settings: { start: '1981-01-01', end: '2025-12-31' } });
  if (url.pathname.endsWith('/parameters'))
    return Response.json({ [solar]: {}, T2M: {}, MIDDAY_INSOL_MAX: {} });
  const query = url.searchParams;
  const codes = query.get('parameters')?.split(',') ?? [];
  const parameter = Object.fromEntries(
    codes.map((code) => [
      code,
      code === 'MIDDAY_INSOL_MAX'
        ? { ANN: 5 }
        : { '20260929': 0, '20261220': code === solar ? -999 : 7 },
    ]),
  );
  const feature = {
    type: 'Feature',
    geometry: { type: 'Point', coordinates: [-94, Number(query.get('latitude') ?? 42), 1] },
    properties: { parameter },
  };
  return Response.json({
    ...(url.pathname.endsWith('/regional')
      ? { type: 'FeatureCollection', features: [feature] }
      : feature),
    header: { fill_value: -999, time_standard: query.get('time-standard'), sources },
    parameters: Object.fromEntries(codes.map((code) => [code, { units: 'C' }])),
  });
});

async function verify(pending: ReturnType<typeof runToolContract>, ...expected: string[]) {
  await vi.advanceTimersByTimeAsync(30_000);
  const result = await pending;
  expect(result.isError).not.toBe(true);
  const text = markdownText(
    result.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('\n'),
  );
  for (const phrase of expected) {
    expect(result.structuredContent).toMatchObject({ notice: expect.stringContaining(phrase) });
    expect(text).toContain(phrase);
  }
}

describe('coverage handoff before presentation', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-29T00:00:00Z'));
    calls = [];
    sources = ['GEOSIT', 'FLASHFLUX'];
    response.mockReset();
    source = initPowerService({ fetch: fetcher, config });
    canvas = initCanvasService({ storage: createInMemoryStorage(), config });
  });
  afterEach(async () => {
    source.dispose();
    await canvas.shutdown();
    vi.useRealTimers();
  });

  it('looks up both products once after observations, caches for an hour, then refreshes', async () => {
    await verify(
      runToolContract(getTimeseriesTool, point),
      'GEOSIT coverage begins 2026-12-01',
      'FLASHFLUX coverage begins 2026-09-30',
    );
    expect(calls.at(-1)).toBe('/api/system/resources/dashboard/availability');
    await verify(runToolContract(getRegionTool, region), '2026-09-30');
    expect(response).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(3_600_000);
    await verify(runToolContract(getTimeseriesTool, point), '2026-09-30');
    expect(response).toHaveBeenCalledTimes(2);
  });

  it('waits for the feed when it answers slowly after sitting idle', async () => {
    response.mockImplementationOnce(delayed(6_500));
    await verify(
      runToolContract(getTimeseriesTool, point),
      'GEOSIT coverage begins 2026-12-01',
      'FLASHFLUX coverage begins 2026-09-30',
    );
  });

  it('charges a feed that never answers to one call, then asks again five minutes later', async () => {
    response.mockImplementation(delayed(86_400_000));
    await verify(runToolContract(getTimeseriesTool, point), 'Part of this window');
    expect(response).toHaveBeenCalledTimes(1);
    await verify(runToolContract(getRegionTool, region), 'Part of this window');
    expect(response).toHaveBeenCalledTimes(1);
    response.mockImplementation(() => Response.json(dashboard));
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    await verify(runToolContract(getTimeseriesTool, point), 'GEOSIT coverage begins 2026-12-01');
    expect(response).toHaveBeenCalledTimes(2);
  });

  it('combines a trailing UTC solar gap with dated UTC meteorology on successful sites', async () => {
    sources = ['MERRA2', ' geosit '];
    await verify(
      runToolContract(compareLocationsTool, {
        ...daily,
        selection,
        locations: locations.slice(0, 2),
        timeStandard: 'UTC',
      }),
      'last valid UTC date 2026-09-29',
      '2026-12-02',
      'LST',
    );
    expect(response).toHaveBeenCalledTimes(1);
  });

  it('keeps all ten locations when no attempt remains for dashboard coverage', async () => {
    await verify(
      runToolContract(compareLocationsTool, {
        ...daily,
        selection: { ...selection, parameters: ['T2M'] },
        locations,
      }),
      'Part of this window',
    );
    expect(calls.filter((path) => path.endsWith('/point'))).toHaveLength(10);
    expect(response).not.toHaveBeenCalled();
  });

  it('evaluates regional solar gaps without looking up final-only data', async () => {
    sources = ['SYN1DEG'];
    await verify(
      runToolContract(getRegionTool, { ...region, timeStandard: 'UTC' }),
      'last valid UTC date 2026-09-29',
      'LST',
    );
    expect(response).not.toHaveBeenCalled();
  });

  it('names partial coverage on climatology and comparisons without looking up interim dates', async () => {
    const window = {
      startYear: 1991,
      endYear: 2020,
      selection: { ...selection, parameters: ['MIDDAY_INSOL_MAX'] },
    };
    await verify(
      runToolContract(getClimatologyTool, { ...window, ...location }),
      'MIDDAY_INSOL_MAX (earliest year 2001)',
    );
    await verify(
      runToolContract(compareLocationsTool, {
        ...window,
        temporalResolution: 'climatology',
        locations: locations.slice(0, 2),
      }),
      'MIDDAY_INSOL_MAX (earliest year 2001 at',
    );
    expect(response).not.toHaveBeenCalled();
  });

  it.each([
    () => Response.json({ merra2: { last: '2026/02/29' } }),
    () => Response.json({ merra2: { last: '2026/12/31' } }),
    () => Response.json({ messages: ['no dashboard'] }, { status: 503 }),
    () => new Response('{'),
  ])(
    'keeps the undated caveat when the dashboard cannot resolve a boundary (%#)',
    async (result) => {
      response.mockImplementationOnce(result);
      await verify(
        runToolContract(getTimeseriesTool, point),
        'Part of this window',
        'GEOSIT',
        'FLASHFLUX',
      );
      expect(response).toHaveBeenCalledTimes(1);
    },
  );

  it('preserves cancellation and skips an optional lookup without presentation headroom', async () => {
    const control = new AbortController();
    const ctx = createMockContext({ signal: control.signal });
    const request = { ...daily, timeStandard: 'LST' as const };
    const sites = [{ metadata: { sources } }];
    const short = source.createCallBudget(ctx, false, { deadlineMs: 3000 });
    expect(await source.interimAvailability(request, sites, ctx, short)).toBeUndefined();
    expect(response).not.toHaveBeenCalled();
    const budget = source.createCallBudget(ctx);
    response.mockImplementationOnce(() => {
      control.abort(new Error('cancelled lookup'));
      return Response.json(dashboard);
    });
    await expect(source.interimAvailability(request, sites, ctx, budget)).rejects.toThrow(
      'cancelled lookup',
    );
  });
});
