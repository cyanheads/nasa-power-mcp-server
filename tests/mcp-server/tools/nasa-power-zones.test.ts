/** @fileoverview POWER zone routing, categorical metadata and shared budgets. @module tests/mcp-server/tools/nasa-power-zones */
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createInMemoryStorage, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { compareLocationsTool } from '@/mcp-server/tools/definitions/nasa-power-compare-locations.tool.js';
import { getClimatologyTool } from '@/mcp-server/tools/definitions/nasa-power-get-climatology.tool.js';
import { getDesignConditionsTool } from '@/mcp-server/tools/definitions/nasa-power-get-design-conditions.tool.js';
import { initCanvasService } from '@/services/canvas/index.js';
import { initPowerService } from '@/services/power/power-service.js';
import { fakePower } from '../../fake-power.js';
import { markdownText } from '../../markdown-text.js';

const point = { latitude: 43.07, longitude: -89.4 };
const years = { startYear: 1981, endYear: 1995 };
const select = (...parameters: string[]) => ({ mode: 'parameters' as const, parameters });
const selection = select('T_ZONES', 'TM_ZONES');
const config = { maxCanvasesPerProcess: 8, dataframeDropEnabled: false };
let power: ReturnType<typeof initPowerService>;
let canvas: ReturnType<typeof initCanvasService>;
let zones: (url: URL, signal?: AbortSignal | null) => Response | Promise<Response>;
const calls: URL[] = [];
const starts: number[] = [];
let latencyMs = 0;
function response(T_ZONES: number, TM_ZONES: number) {
  return Response.json({
    type: 'Feature',
    geometry: { type: 'Point', coordinates: [-89.4, 43.07, 280.98] },
    properties: { parameter: { T_ZONES, TM_ZONES } },
    header: { api: { name: 'POWER Zones API' }, sources: ['merra2'], fill_value: -999 },
    parameters: { T_ZONES: { units: 'Zones' }, TM_ZONES: { units: 'Zones' } },
    messages: ['3A = 31, 3B = 32'],
  });
}
beforeEach(() => {
  vi.useFakeTimers();
  calls.length = starts.length = latencyMs = 0;
  const fake = fakePower(['T_ZONES', 'TM_ZONES', 'H_ZONES', 'T2M', 'PSC']);
  zones = () => response(6, 61);
  power = initPowerService({
    config,
    fetch: async (input, init) => {
      const url = new URL(String(input));
      calls.push(url);
      starts.push(Date.now());
      if (latencyMs)
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, latencyMs);
          init?.signal?.addEventListener(
            'abort',
            () => {
              clearTimeout(timer);
              reject(init.signal?.reason);
            },
            { once: true },
          );
        });
      if (url.pathname.endsWith('/zones/point')) return zones(url, init?.signal);
      if (url.pathname.endsWith('/climatology/configuration'))
        return Response.json({ settings: { end: '2025-12-31' } });
      return fake.fetch(url);
    },
  });
  canvas = initCanvasService({ config, storage: createInMemoryStorage() });
});
afterEach(async () => {
  power.dispose();
  await canvas.shutdown();
  vi.useRealTimers();
});
async function settle(pending: ReturnType<typeof runToolContract>) {
  await vi.advanceTimersByTimeAsync(54_000);
  const result = await pending;
  return {
    data: result.structuredContent,
    text: markdownText(
      result.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('\n'),
    ),
  };
}
it.each([{}, { startYear: 2001, endYear: 2025 }])(
  'keeps the precomputed path for %j',
  async (window) => {
    const { data } = await settle(
      runToolContract(getClimatologyTool, { ...point, ...window, selection }),
    );
    expect(data).toMatchObject({ rowCount: 13, summaries: [], omittedParameters: [] });
    expect(calls.map((u) => u.pathname)).toEqual([
      '/api/temporal/climatology/configuration',
      '/api/system/manager/parameters',
      '/api/temporal/climatology/point',
    ]);
    expect(calls[2]?.searchParams.get('parameters')).toBe('T_ZONES,TM_ZONES');
  },
);
it('explains the USDA code without changing numeric metadata', async () => {
  const { data, text } = await settle(
    runToolContract(getClimatologyTool, { ...point, selection: select('H_ZONES', 'T2M') }),
  );
  expect(data).toMatchObject({
    parameters: [
      { code: 'H_ZONES', encoding: expect.stringContaining('5b'), valueKind: 'categorical' },
      { code: 'T2M', valueKind: 'number' },
    ],
  });
  expect(text).toContain('5b');
});
it('serves selected custom zones on both surfaces', async () => {
  const { data, text } = await settle(
    runToolContract(getClimatologyTool, { ...point, ...years, selection }),
  );
  expect(data).toMatchObject({
    rowCount: 13,
    summaries: [],
    omittedParameters: [],
    metadata: {
      api: { name: 'POWER Zones API' },
      endpointUrl: expect.stringContaining('/zones/point?'),
      zonesEndpointUrl: expect.stringContaining('/zones/point?'),
    },
  });
  expect(data).toHaveProperty(
    'rows.12',
    expect.objectContaining({ periodKey: 'ANN', T_ZONES: 6, TM_ZONES: 61 }),
  );
  expect(text).toContain('61');
  expect(text).toContain('precomputed');
});
it('attaches design zones without dropping zero', async () => {
  zones = () => response(0, 1);
  const { data, text } = await settle(runToolContract(getDesignConditionsTool, point));
  expect(data).toMatchObject({
    climateZone: { label: '0A', thermalZone: 0, moistureSubtype: 'A', code: 1 },
  });
  expect(text).toContain('0A');
  expect(starts.map((start) => start - (starts[0] ?? 0))).toEqual([0, 2000, 4000]);
});

it.each([
  [2, 22, '2B', 'B'],
  [4, 43, '4C', 'C'],
  [7, 70, '7', null],
  [8, 80, '8', null],
] as const)(
  'labels thermal zone %i and code %i',
  async (thermalZone, code, label, moistureSubtype) => {
    zones = () => response(thermalZone, code);
    const { data, text } = await settle(runToolContract(getDesignConditionsTool, point));
    expect(data).toHaveProperty('climateZone', { label, thermalZone, moistureSubtype, code });
    expect(text).toContain(`label: ${label}`);
    expect(text).toContain(`moistureSubtype: ${moistureSubtype}`);
  },
);

it.each([
  ['fill', () => response(-999, -999)],
  ['mismatch', () => response(4, 31)],
  ['invalid suffix', () => response(4, 49)],
  ['unexpected suffix', () => response(8, 81)],
  ['missing', () => Response.json({})],
  ['rate limit', () => Response.json({ messages: ['Quota exceeded'] }, { status: 429 })],
] as const)('preserves Indicators when Zones returns %s', async (_, reply) => {
  zones = reply;
  const { data, text } = await settle(runToolContract(getDesignConditionsTool, point));
  expect(data).toHaveProperty('climateZone', null);
  expect(data).toHaveProperty('indicators.0.code', 'CD_CM');
  expect(text).toContain('climateZone: null');
  expect(text).toContain('POWER Zones API');
  expect(text).toContain('CD_CM');
});

it('returns Indicators promptly when the optional zone lookup never answers', async () => {
  zones = (_, signal) =>
    new Promise((_resolve, reject) => {
      signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  let settled = false;
  const pending = runToolContract(getDesignConditionsTool, point).finally(() => {
    settled = true;
  });
  await vi.advanceTimersByTimeAsync(20_000);
  expect(settled).toBe(true);
  const { data, text } = await settle(pending);
  expect(data).toHaveProperty('climateZone', null);
  expect(data).toHaveProperty('indicators.0.code', 'CD_CM');
  expect(text).toContain('POWER Zones API climate zone unavailable. The lookup timed out.');
});

it('propagates caller cancellation while fetching the optional zone', async () => {
  const abort = new AbortController();
  zones = () => {
    abort.abort();
    return response(4, 43);
  };
  const { data } = await settle(
    runToolContract(getDesignConditionsTool, point, { context: { signal: abort.signal } }),
  );
  expect(data).toMatchObject({ error: { code: JsonRpcErrorCode.RequestCancelled } });
});

it('reuses a successful Zones response across tools and keeps corrections on climatology', async () => {
  const window = { startYear: 2001, endYear: 2005 };
  zones = () => response(0, 1);
  const first = await settle(runToolContract(getDesignConditionsTool, { ...point, ...window }));
  expect(first.data).toHaveProperty('climateZone.label', '0A');
  const { data, text } = await settle(
    runToolContract(getClimatologyTool, {
      ...point,
      ...window,
      units: 'imperial',
      timeStandard: 'UTC',
      siteElevation: 100,
      selection: select('t_zones'),
    }),
  );
  expect(data).toMatchObject({
    parameters: [
      { code: 'PSC' },
      {
        code: 'T_ZONES',
        valueKind: 'categorical',
        units: 'Zones',
        encoding: expect.stringContaining('ASHRAE'),
      },
    ],
    metadata: {
      endpointUrl: expect.stringContaining('/climatology/point?parameters=PSC'),
      zonesEndpointUrl: expect.stringContaining('/zones/point?'),
      messages: ['3A = 31, 3B = 32'],
    },
  });
  expect(data).toHaveProperty('rows.0.T_ZONES', null);
  expect(data).toHaveProperty('rows.12.T_ZONES', 0);
  expect(data).not.toHaveProperty('rows.12.TM_ZONES');
  expect(text).toContain('ASHRAE');
  expect(calls.filter((url) => url.pathname.endsWith('/zones/point')).map((u) => u.search)).toEqual(
    ['?latitude=43.07&longitude=-89.4&start=2001&end=2005&format=JSON'],
  );
});

it('keeps fills null and composes all-null guidance with the Zones notice', async () => {
  zones = () => response(-999, -999);
  const { data, text } = await settle(
    runToolContract(getClimatologyTool, { ...point, ...years, selection: select('TM_ZONES') }),
  );
  expect(data).toHaveProperty('rows.12.TM_ZONES', null);
  expect(data).not.toHaveProperty('rows.12.T_ZONES');
  expect(text).toContain('No valid values for TM_ZONES');
  expect(text).toContain('precomputed');
});

const locations = Array.from({ length: 20 }, (_, i) => ({
  latitude: 40 + i,
  longitude: -90,
  label: String(i),
}));

it('assembles all ten mixed sites before splitting for a client without a canvas', async () => {
  const present = vi.spyOn(canvas, 'presentComparison');
  const { data, text } = await settle(
    runToolContract(compareLocationsTool, {
      ...years,
      locations,
      selection: select('T_ZONES', 'T2M'),
    }),
  );
  expect(calls).toHaveLength(22);
  expect(starts.map((start) => start - (starts[0] ?? 0))).toEqual(
    Array.from({ length: 22 }, (_, i) => i * 2000),
  );
  const assembled = present.mock.calls[0]?.[0];
  expect(assembled).toHaveProperty('locations.9.metadata.zonesEndpointUrl');
  expect(assembled).toHaveProperty('partial', false);
  expect(assembled).toHaveProperty('deferredLocations', locations.slice(10));
  expect(assembled?.rows).toHaveLength(130);
  expect(present.mock.calls[0]?.[5]).toContain('precomputed');
  expect(present.mock.calls[0]?.[5]).toContain('deferredLocations');
  expect(data).toHaveProperty('error.data.reason', 'canvas_required');
  expect(data).toHaveProperty('error.data.deferredLocations', locations.slice(10));
  expect(text).toContain('canvas_required');
  expect(text).toContain('precomputed');
  expect(text).toContain('deferredLocations');
});

it.each([
  ['mixed zones', select('T_ZONES', 'T2M'), 3_000],
  ['one source', select('T2M'), 6_000],
] as const)(
  'keeps finished sites and names the rest when the deadline cuts a %s comparison short',
  async (_, chosen, delayMs) => {
    latencyMs = delayMs;
    const present = vi.spyOn(canvas, 'presentComparison');
    const args = { ...years, locations: locations.slice(0, 10), selection: chosen };
    const started = Date.now();
    let settledMs = 0;
    const pending = runToolContract(compareLocationsTool, args).finally(() => {
      settledMs = Date.now() - started;
    });
    await vi.advanceTimersByTimeAsync(60_000);
    await pending;
    expect(settledMs).toBeLessThan(55_000);
    const assembled = present.mock.calls[0]?.[0];
    const finished = assembled?.locations.length ?? 0;
    expect(finished).toBeGreaterThan(2);
    expect(assembled).toHaveProperty('partial', true);
    expect(assembled).toHaveProperty(
      'failed',
      Array.from({ length: 10 - finished }, (_unused, i) =>
        expect.objectContaining({
          locationId: `location_${finished + i + 1}`,
          reason: 'call_deadline',
          recovery: expect.stringContaining('Repeat this call'),
        }),
      ),
    );

    const before = calls.length;
    const repeated = runToolContract(compareLocationsTool, args);
    await vi.advanceTimersByTimeAsync(60_000);
    await repeated;
    expect(present.mock.calls[1]?.[0]).toMatchObject({ partial: false, failed: [] });
    const fetched = calls
      .slice(before)
      .filter((url) => url.pathname.endsWith('/climatology/point'));
    expect(fetched.length).toBeLessThanOrEqual(10 - finished);
  },
);

it('fails a required point and only the affected site on an operational error', async () => {
  zones = (u) =>
    u.searchParams.get('latitude') === '40'
      ? response(4, 43)
      : Response.json({ messages: ['Rejected'] }, { status: 422 });
  const result = await settle(
    runToolContract(getClimatologyTool, { ...point, ...years, selection }),
  );
  expect(result.data).toHaveProperty('error.data.reason', 'upstream_rejected');
  expect(result.text).toContain('upstream_rejected');
  const { data, text } = await settle(
    runToolContract(compareLocationsTool, {
      ...years,
      locations: locations.slice(0, 2),
      selection,
    }),
  );
  expect(data).toMatchObject({
    partial: true,
    failed: [{ locationId: 'location_2', reason: 'upstream_rejected' }],
    locations: [
      {
        locationId: 'location_1',
        metadata: { zonesEndpointUrl: expect.stringContaining('/zones/point?') },
      },
    ],
  });
  expect(text).toContain('upstream_rejected');
  expect(text).toContain('precomputed');
});

it('retries a transient Zones failure and preserves pre-fetch exclusions', async () => {
  const refused = await settle(
    runToolContract(getClimatologyTool, {
      ...point,
      ...years,
      selection: select('TM_ZONES', 'H_ZONES', 'CD_DB_EXTREME_MAX_05'),
    }),
  );
  expect(refused.data).toHaveProperty('error.data.parameters', ['H_ZONES', 'CD_DB_EXTREME_MAX_05']);
  expect(refused.text).toContain('T2M_MIN_AVG');
  expect(refused.text).toContain('nasa_power_get_design_conditions');
  expect(calls.map((u) => u.pathname)).toEqual(['/api/temporal/climatology/configuration']);
  let attempt = 0;
  zones = () => (++attempt === 1 ? Response.json({}, { status: 503 }) : response(7, 70));
  const { data } = await settle(
    runToolContract(getClimatologyTool, { ...point, ...years, selection }),
  );
  expect(data).toHaveProperty('rows.12.TM_ZONES', 70);
  expect(attempt).toBe(2);
});
