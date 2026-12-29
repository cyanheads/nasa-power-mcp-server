/** @fileoverview POWER service behavior at the HTTP boundary. @module tests/services/power/power-service */
import { readFile } from 'node:fs/promises';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { ErrorHandler } from '@cyanheads/mcp-ts-core/utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { POWER_LIMITS } from '@/config/server-config.js';
import { RECOVERIES } from '@/services/power/errors.js';
import { createPowerService, type PowerService } from '@/services/power/power-service.js';
import { PowerRequestSchema, RegionRequestSchema } from '@/services/power/types.js';
import { fakePower, INDICATORS_HEADERS, streamedBody } from '../../fake-power.js';

const daily = (extra = {}) =>
  PowerRequestSchema.parse(
    Object.fromEntries(
      Object.entries({
        temporalResolution: 'daily',
        latitude: 47,
        longitude: -122,
        startDate: '1982-01-01',
        endDate: '1982-01-02',
        selection: { mode: 'parameters', parameters: ['T2M'] },
        ...extra,
      }).filter(([, value]) => value !== undefined),
    ),
  );
const point = {
  type: 'Feature',
  geometry: { type: 'Point', coordinates: [-122, 47, 0] },
  properties: { parameter: { T2M: { '19820101': 0 } } },
};
const dictionary = { T2M: { inputs: null }, PSC: {}, WSC: {}, ALLSKY_SFC_SW_DWN: {} };
let services: PowerService[] = [];
const service = (fetcher: typeof fetch) => {
  const instance = createPowerService({
    fetch: fetcher,
    now: Date.now,
    config: { maxCanvasesPerProcess: 8, dataframeDropEnabled: false },
  });
  services.push(instance);
  return instance;
};
const respond = (url: Parameters<typeof fetch>[0]) => {
  const path = String(url);
  if (path.includes('/parameters?')) return Response.json(dictionary);
  if (path.endsWith('/configuration')) return Response.json({ settings: { start: '1981-01-01' } });
  return Response.json(point);
};

describe('PowerService HTTP contract', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-19T00:00:00Z'));
  });
  afterEach(() => {
    for (const instance of services) instance.dispose();
    services = [];
    vi.useRealTimers();
  });
  it.each(['point', 'region'] as const)(
    'sends a NASA-valid optional user identifier for %s observations',
    async (geometry) => {
      const fetcher = vi.fn<typeof fetch>(async (input) => {
        const url = new URL(String(input));
        const user = url.searchParams.get('user');
        if (user !== null && user.length >= 15)
          return Response.json(
            { messages: ['Please supply a correct user (shorter then 15 characters).'] },
            { status: 422 },
          );
        if (url.pathname.endsWith('/regional'))
          return Response.json({ type: 'FeatureCollection', features: [point] });
        return respond(input);
      });
      const instance = service(fetcher);
      const ctx = createMockContext();
      const pending = (
        geometry === 'point'
          ? instance.point(daily(), ctx)
          : instance.region(
              RegionRequestSchema.parse({
                temporalResolution: 'daily',
                latitudeMin: 0,
                latitudeMax: 2,
                longitudeMin: 0,
                longitudeMax: 2,
                parameter: 'T2M',
                startDate: '1982-01-01',
                endDate: '1982-01-02',
              }),
              ctx,
            )
      ).catch((error) => error);
      await vi.advanceTimersByTimeAsync(5000);
      expect(await pending).toMatchObject({ rows: [{ T2M: 0 }] });
    },
  );
  it('serializes exact upstream URLs/options and correction aliases, caching immutable copies', async () => {
    const fetcher = vi.fn<typeof fetch>(async (url) => respond(url));
    const instance = service(fetcher);
    const ctx = createMockContext();
    const input = daily({ siteElevation: 0, windElevation: 50, windSurface: 'airport_ice' });
    const resultPromise = instance.point(input, ctx);
    await vi.advanceTimersByTimeAsync(5000);
    const result = await resultPromise;
    expect(fetcher.mock.calls.map((call) => String(call[0]))).toEqual([
      'https://power.larc.nasa.gov/api/temporal/daily/configuration',
      'https://power.larc.nasa.gov/api/system/manager/parameters?community=RE&temporal=daily',
      'https://power.larc.nasa.gov/api/temporal/daily/point?parameters=T2M%2CPSC%2CWSC&community=RE&format=JSON&units=metric&time-standard=LST&start=19820101&end=19820102&latitude=47&longitude=-122&site-elevation=0&wind-elevation=50&wind-surface=airportice',
    ]);
    for (const call of fetcher.mock.calls)
      expect(call[1]).toMatchObject({
        redirect: 'error',
        headers: { Accept: 'application/json' },
        signal: expect.any(AbortSignal),
      });
    result.rows[0]!.T2M = 999;
    const cached = await instance.point(input, ctx);
    expect(cached.rows[0]?.T2M).toBe(0);
    expect(cached.metadata).toMatchObject({ cacheHit: true, fetchedAt: result.metadata.fetchedAt });
    expect(fetcher).toHaveBeenCalledTimes(3);
  });
  it.each([
    ['hourly', { startDate: '2024-01-01', endDate: '2024-01-02' }, 'start=20240101&end=20240102'],
    ['hourly', { startDate: '2024-1-1', endDate: '20240102' }, 'start=20240101&end=20240102'],
    [
      'monthly',
      { startDate: undefined, endDate: undefined, startYear: 2024, endYear: 2024 },
      'start=2024&end=2024',
    ],
    ['climatology', { startDate: undefined, endDate: undefined }, null],
  ] as const)('uses %s source path and window encoding', async (resolution, window, query) => {
    const fetcher = vi.fn<typeof fetch>(async (url) => {
      if (String(url).includes('/point?'))
        return Response.json({ ...point, properties: { parameter: {} } });
      return respond(url);
    });
    const pending = service(fetcher).point(
      daily({ temporalResolution: resolution, ...window }),
      createMockContext(),
    );
    await vi.advanceTimersByTimeAsync(5000);
    await pending;
    const url = String(fetcher.mock.calls.at(-1)?.[0]);
    expect(url).toContain(`/api/temporal/${resolution}/point?`);
    if (query) expect(url).toContain(query);
    else expect(new URL(url).searchParams.has('start')).toBe(false);
  });
  it('normalizes YYYY-M-D and YYYYMMDD to YYYY-MM-DD with identical upstream URLs, cache hits, and reversed checks', async () => {
    const fetcher = vi.fn<typeof fetch>(async (url) => respond(url));
    const instance = service(fetcher);
    const ctx = createMockContext();
    const firstPromise = instance.point(daily({ startDate: '1982-1-1', endDate: '19820102' }), ctx);
    await vi.advanceTimersByTimeAsync(5000);
    const first = await firstPromise;
    expect(first.request).toMatchObject({ startDate: '1982-01-01', endDate: '1982-01-02' });
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(String(fetcher.mock.calls[2]?.[0])).toContain('start=19820101&end=19820102');

    for (const variant of [
      { startDate: '1982-01-01', endDate: '1982-01-02' },
      { startDate: '19820101', endDate: '1982-1-2' },
      { startDate: '19820101', endDate: '19820102' },
    ]) {
      const hit = await instance.point(daily(variant), ctx);
      expect(hit.request).toMatchObject({ startDate: '1982-01-01', endDate: '1982-01-02' });
      expect(hit.metadata.cacheHit).toBe(true);
    }
    expect(fetcher).toHaveBeenCalledTimes(3);

    for (const reversed of [
      { startDate: '2025-10-1', endDate: '2025-2-9' },
      { startDate: '20250605', endDate: '2025-6-1' },
      { temporalResolution: 'hourly', startDate: '2025-6-2', endDate: '20250601' },
    ]) {
      await expect(instance.point(daily(reversed), ctx)).rejects.toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'invalid_window' },
      });
    }
    expect(fetcher).toHaveBeenCalledTimes(3);
  });
  it('uses regional endpoint and hyphenated bounds', async () => {
    const fetcher = vi.fn<typeof fetch>(async (url) =>
      String(url).includes('/regional?')
        ? Response.json({ type: 'FeatureCollection', features: [] })
        : respond(url),
    );
    const pending = service(fetcher).region(
      RegionRequestSchema.parse({
        temporalResolution: 'daily',
        latitudeMin: 0,
        latitudeMax: 2,
        longitudeMin: 1,
        longitudeMax: 3,
        parameter: 'T2M',
        startDate: '1982-01-01',
        endDate: '1982-01-01',
      }),
      createMockContext(),
    );
    await vi.advanceTimersByTimeAsync(5000);
    expect((await pending).rows).toEqual([]);
    expect(String(fetcher.mock.calls.at(-1)?.[0])).toContain('/regional?');
    expect(String(fetcher.mock.calls.at(-1)?.[0])).toContain(
      'latitude-min=0&latitude-max=2&longitude-min=1&longitude-max=3',
    );
  });
  it.each(['point', 'region'] as const)(
    'preserves custom %s year windows on supported products',
    async (geometry) => {
      const fetcher = vi.fn<typeof fetch>(async (url) => {
        if (String(url).includes('/regional?'))
          return Response.json({ type: 'FeatureCollection', features: [] });
        if (String(url).includes('/point?'))
          return Response.json({ ...point, properties: { parameter: {} } });
        return respond(url);
      });
      const instance = service(fetcher);
      const pending =
        geometry === 'point'
          ? instance.point(
              daily({
                temporalResolution: 'climatology',
                startDate: undefined,
                endDate: undefined,
                startYear: 1991,
                endYear: 2020,
              }),
              createMockContext(),
            )
          : instance.region(
              RegionRequestSchema.parse({
                temporalResolution: 'monthly',
                latitudeMin: 0,
                latitudeMax: 2,
                longitudeMin: 0,
                longitudeMax: 2,
                parameter: 'T2M',
                startYear: 1991,
                endYear: 2020,
              }),
              createMockContext(),
            );
      await vi.advanceTimersByTimeAsync(5000);
      const result = await pending;
      const url = new URL(String(fetcher.mock.calls.at(-1)?.[0]));
      expect(url.searchParams.get('start')).toBe('1991');
      expect(url.searchParams.get('end')).toBe('2020');
      expect(result.request).toMatchObject({ startYear: 1991, endYear: 2020 });
    },
  );
  it.each([{ startYear: 1991 }, { endYear: 2020 }, { startYear: 1991, endYear: 2020 }])(
    'rejects raw regional climatology year fields before references: %j',
    async (years) => {
      const fetcher = vi.fn<typeof fetch>(async (url) => respond(url));
      const input = {
        ...RegionRequestSchema.parse({
          temporalResolution: 'climatology',
          latitudeMin: 0,
          latitudeMax: 2,
          longitudeMin: 0,
          longitudeMax: 2,
          parameter: 'T2M',
        }),
        ...years,
      };
      await expect(service(fetcher).region(input, createMockContext())).rejects.toMatchObject({
        data: {
          reason: 'invalid_window',
          recovery: {
            hint: 'Omit startYear and endYear for the region, or use nasa_power_get_climatology for custom years at a point.',
          },
        },
        message:
          'Regional climatology uses the precomputed source period and accepts no year fields.',
      });
      expect(fetcher).not.toHaveBeenCalled();
    },
  );
  /** The recovery every range refusal carries; its message states the range. */
  const inRange = 'Resend the request with dates or years inside the range this error states.';
  const yearsOf = (
    temporalResolution: 'monthly' | 'climatology',
    window: { startYear?: number; endYear?: number },
  ) => ({ temporalResolution, startDate: undefined, endDate: undefined, ...window });
  const span = {
    reason: 'invalid_window',
    message:
      'Climatology years must span at least two calendar years, with startYear before endYear.',
    hint: 'Resend with endYear after startYear, or omit both years to use the source product range.',
  };
  it.each<{ extra: object; reason: string; message?: string; hint?: string }>([
    {
      extra: { endDate: '1981-12-31' },
      reason: 'invalid_window',
      message:
        'Daily dates must fall within 1981-01-01 to 2026-10-19, with startDate on or before endDate.',
      hint: inRange,
    },
    {
      extra: { endDate: '2027-01-01' },
      reason: 'invalid_window',
      message: 'Daily dates must fall within 1981-01-01 to 2026-10-19.',
      hint: inRange,
    },
    {
      extra: { temporalResolution: 'hourly', startDate: '2000-12-31', endDate: '2001-01-01' },
      reason: 'invalid_window',
      message: 'Hourly dates must fall within 2001-01-01 to 2026-10-19.',
      hint: inRange,
    },
    {
      extra: yearsOf('monthly', { startYear: 2020, endYear: 2027 }),
      reason: 'invalid_window',
      message: 'Monthly years must fall within 1981 to 2026.',
      hint: inRange,
    },
    {
      extra: yearsOf('monthly', { startYear: 2021, endYear: 2020 }),
      reason: 'invalid_window',
      message: 'Monthly years must fall within 1981 to 2026, with startYear on or before endYear.',
      hint: inRange,
    },
    { extra: yearsOf('climatology', { startYear: 2020, endYear: 2020 }), ...span },
    { extra: yearsOf('climatology', { startYear: 2021, endYear: 2020 }), ...span },
    {
      extra: yearsOf('climatology', { startYear: 2020 }),
      reason: 'invalid_window',
      message: 'Climatology startYear and endYear must be sent together.',
      hint: 'Send both startYear and endYear, or omit both to use the source product range.',
    },
    { extra: { windElevation: 10 }, reason: 'invalid_correction' },
    {
      extra: { selection: { mode: 'parameters', parameters: ['PSC'] } },
      reason: 'invalid_correction',
    },
    {
      extra: {
        temporalResolution: 'hourly',
        startDate: '2024-01-01',
        endDate: '2024-01-01',
        selection: { mode: 'preset', preset: 'building_hvac' },
      },
      reason: 'unsupported_preset',
    },
  ])('rejects invalid preparation before HTTP: %j', async ({ extra, reason, message, hint }) => {
    const fetcher = vi.fn<typeof fetch>();
    await expect(service(fetcher).point(daily(extra), createMockContext())).rejects.toMatchObject({
      message: message ?? expect.any(String),
      data: { reason, recovery: { hint: hint ?? expect.any(String) } },
    });
    expect(fetcher).not.toHaveBeenCalled();
  });
  it.each(['WSC', 'PSC'])(
    'refuses regional %s before any request with a regional recovery',
    async (parameter) => {
      const fetcher = vi.fn<typeof fetch>();
      const request = RegionRequestSchema.parse({
        temporalResolution: 'monthly',
        latitudeMin: 40,
        latitudeMax: 43,
        longitudeMin: -90,
        longitudeMax: -87,
        parameter,
        startYear: 2020,
        endYear: 2020,
      });
      await expect(service(fetcher).region(request, createMockContext())).rejects.toMatchObject({
        message: `Regional requests do not support ${parameter}, a point-only correction.`,
        data: {
          reason: 'invalid_correction',
          recovery: {
            hint:
              parameter === 'WSC'
                ? 'Request WS10M or WS50M for the region, or use nasa_power_get_timeseries or nasa_power_get_climatology with windElevation and windSurface at a point.'
                : 'Request PS for the region, or use nasa_power_get_timeseries or nasa_power_get_climatology with siteElevation at a point.',
          },
        },
      });
      expect(fetcher).not.toHaveBeenCalled();
    },
  );
  it('retains pre-1984 solar rejection messages without retry', async () => {
    const fetcher = vi.fn<typeof fetch>(async (url) =>
      String(url).includes('/point?')
        ? Response.json({ messages: ['Solar begins in 1984'] }, { status: 422 })
        : respond(url),
    );
    const outcome = service(fetcher)
      .point(
        daily({ selection: { mode: 'parameters', parameters: ['ALLSKY_SFC_SW_DWN'] } }),
        createMockContext(),
      )
      .catch((error) => error);
    await vi.advanceTimersByTimeAsync(10000);
    expect(await outcome).toMatchObject({
      data: { reason: 'upstream_rejected', messages: ['Solar begins in 1984'], retryable: false },
    });
    expect(fetcher).toHaveBeenCalledTimes(3);
  });
  /** A fetcher whose product configuration reports `settings`; point observations are empty. */
  const configured = (settings: object) =>
    vi.fn<typeof fetch>(async (url) =>
      String(url).endsWith('/configuration')
        ? Response.json({ settings })
        : String(url).includes('/point?')
          ? Response.json({ ...point, properties: { parameter: {} } })
          : respond(url),
    );
  it.each([
    [
      'climatology years ending past',
      yearsOf('climatology', { startYear: 2025, endYear: 2026 }),
      { start: '1984-01-01', end: '2025-12-31' },
      'Climatology years must fall within 1984 to 2025.',
    ],
    [
      'climatology years starting before',
      yearsOf('climatology', { startYear: 1982, endYear: 1990 }),
      { start: '1984-01-01T00:00:00', end: '2025-12-31T00:00:00' },
      'Climatology years must fall within 1984 to 2025.',
    ],
    [
      'daily dates starting before',
      { startDate: '1985-01-01', endDate: '1985-01-02' },
      { start: '1990-01-01T00:00:00', end: '2026-10-18T00:00:00' },
      'Daily dates must fall within 1990-01-01 to 2026-10-18.',
    ],
    [
      'daily dates starting before an end-less',
      { startDate: '1985-01-01', endDate: '1985-01-02' },
      { start: '1990-01-01T00:00:00' },
      'Daily dates must fall within 1990-01-01 to 2026-10-19.',
    ],
  ])(
    'refuses %s the configured product window after its configuration request alone',
    async (_label, extra, settings, message) => {
      const fetcher = configured(settings);
      const pending = service(fetcher)
        .point(daily(extra), createMockContext())
        .catch((error) => error);
      await vi.advanceTimersByTimeAsync(5000);
      expect(await pending).toMatchObject({
        message,
        data: { reason: 'invalid_window', recovery: { hint: inRange } },
      });
      expect(fetcher.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([
        expect.stringMatching(/\/configuration$/),
      ]);
    },
  );
  it('bounds climatology by the configured end year, not the current year', async () => {
    const fetcher = configured({ start: '1981-01-01T00:00:00', end: '2030-12-31T00:00:00' });
    const instance = service(fetcher);
    const accepted = instance.point(
      daily(yearsOf('climatology', { startYear: 2028, endYear: 2030 })),
      createMockContext(),
    );
    await vi.advanceTimersByTimeAsync(5000);
    expect(await accepted).toMatchObject({ request: { startYear: 2028, endYear: 2030 } });
    expect(new URL(String(fetcher.mock.calls.at(-1)?.[0])).searchParams.get('end')).toBe('2030');
    const refused = instance
      .point(daily(yearsOf('climatology', { startYear: 2029, endYear: 2031 })), createMockContext())
      .catch((error) => error);
    await vi.advanceTimersByTimeAsync(5000);
    expect(await refused).toMatchObject({
      message: 'Climatology years must fall within 1981 to 2030.',
      data: { reason: 'invalid_window' },
    });
  });
  /** Each window sits on a bound; settings take POWER's live midnight-timestamp shape. */
  it.each([
    [
      'a daily window ending on the current UTC date',
      { startDate: '2026-10-18', endDate: '2026-10-19' },
      { start: '1981-01-01T00:00:00', end: '2026-10-19T00:00:00' },
      'start=20261018&end=20261019',
    ],
    [
      'an hourly window ending on the current UTC date',
      { temporalResolution: 'hourly', startDate: '2026-10-19', endDate: '2026-10-19' },
      { start: '2001-01-01T00:00:00', end: '2026-10-19T00:00:00' },
      'start=20261019&end=20261019',
    ],
    [
      'a monthly window ending in the current year',
      yearsOf('monthly', { startYear: 2026, endYear: 2026 }),
      { start: '1981-01-01T00:00:00', end: '2026-12-31T00:00:00' },
      'start=2026&end=2026',
    ],
    [
      'a daily window starting on the configured first day',
      { startDate: '1981-01-01', endDate: '1981-01-02' },
      { start: '1981-01-01T00:00:00', end: '2026-10-19T00:00:00' },
      'start=19810101&end=19810102',
    ],
    [
      'a climatology spanning exactly the configured years',
      yearsOf('climatology', { startYear: 1981, endYear: 2025 }),
      { start: '1981-01-01T00:00:00', end: '2025-12-31T00:00:00' },
      'start=1981&end=2025',
    ],
  ])('accepts %s and requests it', async (_label, extra, settings, query) => {
    const fetcher = configured(settings);
    const pending = service(fetcher)
      .point(daily(extra), createMockContext())
      .catch((error) => error);
    await vi.advanceTimersByTimeAsync(5000);
    expect(await pending).toMatchObject({ rows: [] });
    expect(String(fetcher.mock.calls.at(-1)?.[0])).toContain(`/point?`);
    expect(String(fetcher.mock.calls.at(-1)?.[0])).toContain(query);
  });
  it('expires data after ten minutes while retaining reference caches', async () => {
    const fetcher = vi.fn<typeof fetch>(async (url) => respond(url));
    const instance = service(fetcher);
    const ctx = createMockContext();
    const pending = instance.point(daily(), ctx);
    await vi.advanceTimersByTimeAsync(5000);
    await pending;
    await vi.advanceTimersByTimeAsync(POWER_LIMITS.dataTtlMs);
    const refreshed = await instance.point(daily(), ctx);
    expect(refreshed.metadata.cacheHit).toBe(false);
    expect(fetcher).toHaveBeenCalledTimes(4);
  });
  it('evicts least recently used entries at the 128-entry cache cap', async () => {
    const fetcher = vi.fn<typeof fetch>(async (url) => respond(url));
    const instance = service(fetcher);
    const ctx = createMockContext();
    for (let index = 0; index < 127; index++) {
      const pending = instance.point(daily({ longitude: index }), ctx);
      await vi.advanceTimersByTimeAsync(4000);
      await pending;
    }
    const before = fetcher.mock.calls.length;
    const pending = instance.point(daily({ longitude: 0 }), ctx);
    await vi.advanceTimersByTimeAsync(6000);
    await pending;
    expect(fetcher.mock.calls.length - before).toBe(1);
  });
  it('limits each cold HTTP load to two attempts, including references, under 55 seconds', async () => {
    const counts = new Map<string, number>();
    const starts: number[] = [];
    const fetcher = vi.fn<typeof fetch>(async (url) => {
      starts.push(Date.now());
      const key = String(url);
      const count = (counts.get(key) ?? 0) + 1;
      counts.set(key, count);
      return count === 1 ? Response.json({}, { status: 503 }) : respond(url);
    });
    const instance = service(fetcher);
    const ctx = createMockContext();
    const budget = instance.createCallBudget(ctx);
    const start = Date.now();
    const pending = instance.point(daily(), ctx, budget);
    await vi.advanceTimersByTimeAsync(15000);
    await pending;
    expect(budget.attempts).toBe(6);
    expect([...counts.values()]).toEqual([2, 2, 2]);
    expect(starts.every((stamp, i) => i === 0 || stamp - starts[i - 1]! >= 2000)).toBe(true);
    expect(starts.at(-1)! - start).toBeLessThan(55000);
  });
  it('shares twelve attempts across cold reference loads and multiple sites', async () => {
    const fetcher = vi.fn<typeof fetch>(async (url) => respond(url));
    const instance = service(fetcher);
    const ctx = createMockContext();
    const budget = instance.createCallBudget(ctx, true);
    const start = Date.now();
    const pending = (async () => {
      for (let index = 0; index < 11; index++)
        await instance.point(daily({ latitude: index }), ctx, budget);
    })().catch((error) => error);
    await vi.advanceTimersByTimeAsync(30000);
    expect(await pending).toMatchObject({
      message: expect.stringContaining('attempt budget exhausted'),
    });
    expect(fetcher).toHaveBeenCalledTimes(12);
    expect(budget.attempts).toBe(12);
    expect(Date.now() - start).toBeLessThan(55000);
  });
  it('does not retry malformed JSON or invalid scientific shapes', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => new Response('{'));
    const outcome = service(fetcher)
      .dictionary('RE', 'daily', createMockContext())
      .catch((error) => error);
    await vi.advanceTimersByTimeAsync(5000);
    expect(await outcome).toMatchObject({ data: { retryable: false } });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it('cancels a queued caller without starting its HTTP request', async () => {
    const fetcher = vi.fn<typeof fetch>(async (url) => respond(url));
    const instance = service(fetcher);
    await instance.dictionary('RE', 'daily', createMockContext());
    const controller = new AbortController();
    const pending = instance
      .configuration('daily', createMockContext({ signal: controller.signal }))
      .catch((error) => error);
    controller.abort();
    await vi.advanceTimersByTimeAsync(5000);
    await pending;
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it('stops a 429 call and applies its cooldown to the next caller', async () => {
    const starts: number[] = [];
    const fetcher = vi.fn<typeof fetch>(async (url) => {
      starts.push(Date.now());
      return starts.length === 1
        ? Response.json(
            { messages: ['slow down'] },
            { status: 429, headers: { 'Retry-After': '5' } },
          )
        : respond(url);
    });
    const instance = service(fetcher);
    const ctx = createMockContext();
    const outcome = await instance.dictionary('RE', 'daily', ctx).catch((error) => error);
    expect(outcome).toMatchObject({ data: { reason: 'upstream_rate_limited', retryAfter: '5' } });
    /** A comparison copies the message into `failed[].message`, its only carrier of the delay. */
    expect(outcome.message).toMatch(/retryAfter[\s\S]*5/);
    expect(fetcher).toHaveBeenCalledTimes(1);
    const pending = instance.dictionary('SB', 'daily', ctx);
    await vi.advanceTimersByTimeAsync(4999);
    expect(fetcher).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expect(starts[1]! - starts[0]!).toBeGreaterThanOrEqual(5000);
  });
  describe('a NASA 5xx on both attempts', () => {
    async function exhausted(status = 503) {
      const fetcher = vi.fn<typeof fetch>(async (url) =>
        String(url).includes('/point?')
          ? Response.json({ messages: ['Service temporarily unavailable'] }, { status })
          : respond(url),
      );
      const outcome = service(fetcher)
        .point(daily(), createMockContext())
        .catch((error) => error);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(fetcher.mock.calls.filter(([url]) => String(url).includes('/point?'))).toHaveLength(2);
      return outcome;
    }
    it('keeps the status, NASA messages and attempt count in data', async () => {
      expect(await exhausted()).toMatchObject({
        code: JsonRpcErrorCode.ServiceUnavailable,
        data: {
          status: 503,
          messages: ['Service temporarily unavailable'],
          retryAttempts: 2,
        },
      });
    });
    it('states the attempt count on its own line and leaves NASA text and data free of the internal operation', async () => {
      const error = await exhausted();
      expect(error.message).toBe(
        'NASA POWER HTTP 503.\nstatus: 503\nmessages[0]: Service temporarily unavailable\nretryAttempts: 2',
      );
      expect(error.data).not.toHaveProperty('operation');
    });
    it("keeps the attempt's code: a 504 on both attempts stays a Timeout", async () => {
      expect(await exhausted(504)).toMatchObject({
        code: JsonRpcErrorCode.Timeout,
        data: { status: 504, retryAttempts: 2 },
      });
    });
  });
  describe('a body read that fails on both attempts with an error that is not an McpError', () => {
    /** The first bytes arrive, then the read rejects with `failure()`, on every data attempt. */
    async function exhausted(failure: () => Error) {
      const fetcher = vi.fn<typeof fetch>(async (url) => {
        if (!String(url).includes('/point?')) return respond(url);
        let sent = false;
        return new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              if (sent) controller.error(failure());
              else {
                sent = true;
                controller.enqueue(new TextEncoder().encode('{"type":'));
              }
            },
          }),
        );
      });
      const outcome = service(fetcher)
        .point(daily(), createMockContext())
        .catch((error) => error);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(fetcher.mock.calls.filter(([url]) => String(url).includes('/point?'))).toHaveLength(2);
      return outcome;
    }
    /** Each keeps the code the framework classifies its bare failure as. */
    it.each([
      /** What a stalled body throws once the attempt's own timeout aborts the read. */
      [
        'the attempt timeout',
        () => new DOMException('The operation was aborted due to timeout', 'TimeoutError'),
        JsonRpcErrorCode.Timeout,
      ],
      [
        'a connection cut mid-body',
        () => new TypeError('terminated'),
        JsonRpcErrorCode.InternalError,
      ],
    ])(
      'states %s and the attempt count on its own line, free of the internal operation',
      async (_shape, failure, code) => {
        const error = await exhausted(failure);
        expect(error).toBeInstanceOf(McpError);
        expect(error).toMatchObject({
          code,
          message: `${failure().message}\nretryAttempts: 2`,
          data: { retryAttempts: 2 },
        });
        expect(code).toBe(ErrorHandler.determineErrorCode(failure()));
        expect(error.data).not.toHaveProperty('operation');
      },
    );
  });
  it('bounds decoded bodies regardless of Content-Length', async () => {
    const fetcher = vi.fn<typeof fetch>(
      async () =>
        new Response(new Uint8Array(POWER_LIMITS.bodyBytes + 1), {
          headers: { 'Content-Length': '1' },
        }),
    );
    const outcome = service(fetcher)
      .dictionary('RE', 'daily', createMockContext())
      .catch((error) => error);
    await vi.advanceTimersByTimeAsync(5000);
    expect(await outcome).toMatchObject({ data: { reason: 'dataset_limit' } });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  describe('held body bytes across a retried load', () => {
    const MiB = 1024 * 1024;
    /** Cold dictionary and configuration bodies the call holds before its data body. */
    const referenceBytes =
      JSON.stringify(dictionary).length +
      JSON.stringify({ settings: { start: '1981-01-01' } }).length;
    /** The point payload padded with trailing whitespace to `bytes`. */
    const padded = (bytes: number) => {
      const json = JSON.stringify(point);
      return new Response(json + ' '.repeat(bytes - json.length));
    };
    /** Every held-byte total one cold point call reports, its data load optionally failing once. */
    async function reported(failFirst?: () => Response) {
      let failed = !failFirst;
      const totals: number[] = [];
      const instance = service(
        vi.fn<typeof fetch>(async (url) => {
          if (!String(url).includes('/point?')) return respond(url);
          if (failed) return padded(8 * MiB);
          failed = true;
          return failFirst!();
        }),
      );
      const ctx = createMockContext();
      const budget = instance.createCallBudget(ctx, false, {
        onHeldBytes: (total) => totals.push(total),
      });
      const pending = instance.point(daily(), ctx, budget);
      await vi.advanceTimersByTimeAsync(10_000);
      await pending;
      return totals;
    }
    it.each([
      ['fails partway through its body', () => streamedBody(6 * MiB, 'error')],
      ['answers 503 with a whole body', () => streamedBody(6 * MiB, { status: 503 })],
    ])('releases the body of an attempt that %s before the retry counts', async (_shape, fail) => {
      const once = await reported();
      const retried = await reported(fail);
      /** The failed body was counted while it was held… */
      expect(retried).toContain(referenceBytes + 6 * MiB);
      /** …and left the count, so the retried call peaks and ends where a first-time success does. */
      expect(Math.max(...retried)).toBe(Math.max(...once));
      expect(retried.at(-1)).toBe(referenceBytes + 8 * MiB);
      expect(once.at(-1)).toBe(referenceBytes + 8 * MiB);
    });
    it("counts every attempt's body, discarded ones included, against the comparison ceiling", async () => {
      let data = 0;
      const instance = service(
        vi.fn<typeof fetch>(async (url) => {
          if (!String(url).includes('/point?')) return respond(url);
          data++;
          return data === 1 ? streamedBody(15 * MiB, 'error') : padded((data === 2 ? 15 : 3) * MiB);
        }),
      );
      const ctx = createMockContext();
      const budget = instance.createCallBudget(ctx, true);
      const first = instance.point(daily({ latitude: 1 }), ctx, budget);
      await vi.advanceTimersByTimeAsync(10_000);
      await first;
      const second = instance.point(daily({ latitude: 2 }), ctx, budget).catch((error) => error);
      await vi.advanceTimersByTimeAsync(5_000);
      /** 15 + 15 + 3 MiB decoded passes the 32 MiB ceiling though only 18 MiB is held. */
      expect(await second).toMatchObject({ data: { reason: 'dataset_limit' } });
      expect(data).toBe(3);
    });
  });
  it('refuses work beyond the shared overall deadline before HTTP starts', async () => {
    const fetcher = vi.fn<typeof fetch>(async (url) => respond(url));
    const instance = service(fetcher);
    const ctx = createMockContext();
    const budget = instance.createCallBudget(ctx);
    vi.setSystemTime(Date.now() + POWER_LIMITS.deadlineMs);
    await expect(instance.dictionary('RE', 'daily', ctx, budget)).rejects.toMatchObject({
      message: expect.stringContaining('deadline exceeded'),
    });
    expect(fetcher).not.toHaveBeenCalled();
  });
  it('reports the retry clock expiring first as the call deadline, without an internal label', async () => {
    const fetcher = vi.fn<typeof fetch>(
      async (_url, options) =>
        new Promise<Response>((_resolve, reject) => {
          options?.signal?.addEventListener('abort', () => reject(options.signal?.reason), {
            once: true,
          });
        }),
    );
    const instance = service(fetcher);
    const ctx = createMockContext();
    /** Fake time drives the retry clock; the budget's own timeout signal runs on real time, so it fires second. */
    const budget = instance.createCallBudget(ctx, false, { deadlineMs: 5_000 });
    const pending = instance.dictionary('RE', 'daily', ctx, budget).catch((error) => error);
    await vi.advanceTimersByTimeAsync(6_000);
    const error = await pending;
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.Timeout,
      message: 'NASA POWER call deadline exceeded.',
    });
    expect(error.data?.reason).toBeUndefined();
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it('sheds callers exceeding the bounded queue and settles pending work on disposal', async () => {
    const fetcher = vi.fn<typeof fetch>(
      async (_url, options) =>
        new Promise<Response>((_resolve, reject) => {
          options?.signal?.addEventListener('abort', () => reject(options.signal?.reason), {
            once: true,
          });
        }),
    );
    const instance = service(fetcher);
    const ctx = createMockContext();
    const calls = Array.from({ length: 34 }, () =>
      instance.dictionary('RE', 'daily', ctx).catch((error) => error),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(await calls.at(-1)).toMatchObject({ data: { reason: 'request_queue_full' } });
    instance.dispose();
    await Promise.all(calls);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});

describe('codes POWER lists but does not serve at a resolution', () => {
  /** The dictionary codes that answered HTTP 500 at each resolution in AG, RE and SB (2026-10-28 sweep). */
  const unserved = {
    monthly: [
      'GDD4_4',
      'GDD7_2',
      'GDD10',
      'GDD13_3',
      'GDD15_6',
      'ALLSKY_SFC_SW_DIFF_HR_MAX',
      'ALLSKY_SFC_SW_DIFF_HR_MIN',
      'ALLSKY_SFC_SW_DNI_HR_MAX',
      'ALLSKY_SFC_SW_DNI_HR_MIN',
      'ALLSKY_SFC_SW_DWN_HR_MAX',
      'ALLSKY_SFC_SW_DWN_HR_MIN',
    ],
    climatology: ['GDD4_4', 'GDD7_2', 'GDD10', 'GDD13_3', 'GDD15_6'],
  };
  const listed = [
    ...new Set([
      ...unserved.monthly,
      'T2M',
      'HDD18_3',
      'CDD18_3',
      'ALLSKY_SFC_SW_DWN_HR',
      'SI_TRACKER_AVG',
    ]),
  ];
  /** POWER's dictionary lists every code at every non-hourly resolution; its data endpoints answer 500. */
  const listing = vi.fn<typeof fetch>(async (url) => {
    const path = String(url);
    if (path.includes('/parameters?'))
      return Response.json(Object.fromEntries(listed.map((code) => [code, {}])));
    if (path.endsWith('/configuration')) return Response.json({});
    return Response.json({ header: 'Server Side Error' }, { status: 500 });
  });
  const windows = {
    daily: { startDate: '2023-06-01', endDate: '2023-06-03' },
    monthly: { startDate: undefined, endDate: undefined, startYear: 2023, endYear: 2023 },
    climatology: { startDate: undefined, endDate: undefined },
  } as const;
  const at = (resolution: keyof typeof windows, parameters: string[]) =>
    daily({
      temporalResolution: resolution,
      ...windows[resolution],
      selection: { mode: 'parameters', parameters },
    });
  const regionAt = (resolution: 'daily' | 'monthly' | 'climatology', parameter: string) =>
    RegionRequestSchema.parse({
      temporalResolution: resolution,
      latitudeMin: 40,
      latitudeMax: 42,
      longitudeMin: -95,
      longitudeMax: -93,
      parameter,
      ...(resolution === 'daily'
        ? windows.daily
        : resolution === 'monthly'
          ? { startYear: 2023, endYear: 2023 }
          : {}),
    });
  /** A climatology has no dates, so the GDD recovery names the window it can request at daily. */
  const familyHint = (code: string) =>
    code.startsWith('GDD')
      ? 'Growing degree day codes (GDD4_4, GDD7_2, GDD10, GDD13_3, GDD15_6) are served only at daily resolution: request the window at daily (for a climatology, its start and end years) and sum the daily values for each month, season or year, averaging those sums across years for a climatological value.'
      : expect.stringMatching(/_HR_MAX.*climatology/);
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-19T00:00:00Z'));
    listing.mockClear();
  });
  afterEach(() => {
    for (const instance of services) instance.dispose();
    services = [];
    vi.useRealTimers();
  });

  it.each(
    Object.entries(unserved).flatMap(([resolution, codes]) =>
      codes.map((code) => [resolution as 'monthly' | 'climatology', code] as const),
    ),
  )('rejects %s %s with its family recovery before any request', async (resolution, code) => {
    const outcome = service(listing)
      .point(at(resolution, [code]), createMockContext())
      .catch((error) => error);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await outcome).toMatchObject({
      data: {
        reason: 'unsupported_parameter',
        parameters: [code],
        recovery: { hint: familyHint(code) },
      },
      message: expect.stringContaining(code),
    });
    expect(listing).not.toHaveBeenCalled();
  });

  it('names only the unserved codes of a mixed selection and joins both family recoveries', async () => {
    const pending = service(listing)
      .point(
        at('monthly', ['T2M', 'GDD10', 'ALLSKY_SFC_SW_DWN_HR_MAX', 'HDD18_3']),
        createMockContext(),
      )
      .catch((error) => error);
    await vi.advanceTimersByTimeAsync(30_000);
    const outcome = await pending;
    expect(outcome).toMatchObject({
      data: {
        reason: 'unsupported_parameter',
        parameters: ['GDD10', 'ALLSKY_SFC_SW_DWN_HR_MAX'],
        recovery: {
          hint: expect.stringMatching(/Growing degree day.*daily.*_HR_MAX.*climatology/s),
        },
      },
    });
    expect(outcome.message).not.toContain('T2M');
    expect(listing).not.toHaveBeenCalled();
  });

  it.each(['monthly', 'climatology'] as const)(
    'rejects a %s region of GDD10 before any request',
    async (resolution) => {
      const outcome = service(listing)
        .region(regionAt(resolution, 'GDD10'), createMockContext())
        .catch((error) => error);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(await outcome).toMatchObject({
        data: {
          reason: 'unsupported_parameter',
          parameters: ['GDD10'],
          recovery: { hint: familyHint('GDD10') },
        },
      });
      expect(listing).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['daily', ['GDD4_4', 'GDD7_2', 'GDD10', 'GDD13_3', 'GDD15_6']],
    ['climatology', ['ALLSKY_SFC_SW_DWN_HR_MAX', 'ALLSKY_SFC_SW_DIFF_HR_MIN', 'SI_TRACKER_AVG']],
    ['monthly', ['ALLSKY_SFC_SW_DWN_HR', 'T2M']],
    ...(['daily', 'monthly', 'climatology'] as const).map(
      (resolution) => [resolution, ['HDD18_3', 'CDD18_3']] as const,
    ),
  ] as const)(
    'still validates served %s codes %j against the dictionary',
    async (resolution, codes) => {
      const instance = service(listing);
      const pending = instance.validateRequest(at(resolution, [...codes]), createMockContext());
      await vi.advanceTimersByTimeAsync(5000);
      await expect(pending).resolves.toBeUndefined();
      expect(listing.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([
        `/api/temporal/${resolution}/configuration`,
        '/api/system/manager/parameters',
      ]);
    },
  );

  it('still validates a daily region of GDD10', async () => {
    const pending = service(listing).validateRequest(
      regionAt('daily', 'GDD10'),
      createMockContext(),
    );
    await vi.advanceTimersByTimeAsync(5000);
    await expect(pending).resolves.toBeUndefined();
  });
});

describe('provenance headers held with a cached body', () => {
  const input = { latitude: 47.61, longitude: -122.33, startYear: 2020, endYear: 2024 };
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-23T00:00:00Z'));
  });
  afterEach(() => {
    for (const instance of services) instance.dispose();
    services = [];
    vi.useRealTimers();
  });
  /** One call advanced past the pacer's start gaps. */
  async function call(instance: PowerService) {
    const pending = instance.designConditions(input, createMockContext());
    await vi.advanceTimersByTimeAsync(5000);
    return pending;
  }

  it('reports the cold response headers again on a cache hit', async () => {
    const fake = fakePower([]);
    const instance = service(fake.fetch);
    const cold = await call(instance);
    const hit = await call(instance);
    expect(fake.requests.map((url) => url.pathname)).toEqual([
      '/api/application/indicators/point',
      '/api/application/zones/point',
    ]);
    expect(hit.metadata).toMatchObject({
      cacheHit: true,
      fetchedAt: cold.metadata.fetchedAt,
      api: { version: INDICATORS_HEADERS['x-app-version'] },
      sources: ['SRB', 'SYN1DEG', 'MERRA2', 'POWER'],
    });
    expect(hit.metadata.api).toEqual(cold.metadata.api);
  });

  it('replaces the headers with the body once the data TTL expires', async () => {
    const fake = fakePower([]);
    let version = 'v2.9.3';
    const instance = service(async (url) => {
      const response = await fake.fetch(url);
      if (!new URL(String(url)).pathname.endsWith('/indicators/point')) return response;
      return new Response(response.body, { headers: { 'x-app-version': version } });
    });
    expect((await call(instance)).metadata.api).toEqual({
      name: 'POWER Indicators API',
      version: 'v2.9.3',
    });
    version = 'v2.9.4';
    await vi.advanceTimersByTimeAsync(POWER_LIMITS.dataTtlMs);
    const refreshed = await call(instance);
    const hit = await call(instance);
    expect(fake.requests.map((url) => url.pathname)).toEqual([
      '/api/application/indicators/point',
      '/api/application/zones/point',
      '/api/application/indicators/point',
      '/api/application/zones/point',
    ]);
    expect([refreshed.metadata.cacheHit, hit.metadata.cacheHit]).toEqual([false, true]);
    expect([refreshed.metadata.api.version, hit.metadata.api.version]).toEqual([
      'v2.9.4',
      'v2.9.4',
    ]);
    /** That response named no sources, so neither the fresh nor the cached result invents them. */
    expect([refreshed.metadata.sources, hit.metadata.sources]).toEqual([undefined, undefined]);
  });
});

describe('characterization of untouched IMERG_PRECTOT and omitted-year climatology zones', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-19T00:00:00Z'));
  });
  afterEach(() => {
    for (const instance of services) instance.dispose();
    services = [];
    vi.useRealTimers();
  });

  it('passes IMERG_PRECTOT unchanged at daily and hourly resolutions', async () => {
    for (const temporalResolution of ['daily', 'hourly'] as const) {
      const fetcher = vi.fn<typeof fetch>(async (url) => {
        const path = String(url);
        if (path.includes('/parameters?')) return Response.json({ IMERG_PRECTOT: {} });
        if (path.endsWith('/configuration'))
          return Response.json({ settings: { start: '2001-01-01', end: '2026-10-19' } });
        return Response.json({
          type: 'Feature',
          geometry: { type: 'Point', coordinates: [-93.62, 42.02, 310.22] },
          properties: {
            parameter: {
              IMERG_PRECTOT:
                temporalResolution === 'daily' ? { '20220701': 1.5 } : { '2022070100': 0.2 },
            },
          },
          header: { fill_value: -999 },
          parameters: { IMERG_PRECTOT: { units: 'mm/day' } },
        });
      });
      const pending = service(fetcher).point(
        daily({
          temporalResolution,
          startDate: '2022-07-01',
          endDate: '2022-07-01',
          selection: { mode: 'parameters', parameters: ['IMERG_PRECTOT'] },
        }),
        createMockContext(),
      );
      await vi.advanceTimersByTimeAsync(5000);
      const result = await pending;
      expect(new URL(String(fetcher.mock.calls.at(-1)?.[0])).searchParams.get('parameters')).toBe(
        'IMERG_PRECTOT',
      );
      expect(result.omittedParameters).toEqual([]);
    }
  });

  it('allows omitted-year climatology for T_ZONES, TM_ZONES, H_ZONES and CD_DB_EXTREME_MAX_05', async () => {
    const codes = ['T_ZONES', 'TM_ZONES', 'H_ZONES', 'CD_DB_EXTREME_MAX_05'];
    const fetcher = vi.fn<typeof fetch>(async (url) => {
      const path = String(url);
      if (path.includes('/parameters?'))
        return Response.json(Object.fromEntries(codes.map((code) => [code, {}])));
      if (path.endsWith('/configuration'))
        return Response.json({
          settings: { start: '1981-01-01T00:00:00', end: '2025-12-31T00:00:00' },
        });
      return Response.json({
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [-93.62, 42.02, 310.22] },
        properties: {
          parameter: Object.fromEntries(codes.map((code) => [code, { JAN: -999, ANN: 5 }])),
        },
        header: { fill_value: -999 },
        parameters: {
          T_ZONES: { units: 'zones' },
          TM_ZONES: { units: 'zones' },
          H_ZONES: { units: 'zones' },
          CD_DB_EXTREME_MAX_05: { units: 'C' },
        },
      });
    });
    const pending = service(fetcher).point(
      daily({
        temporalResolution: 'climatology',
        startDate: undefined,
        endDate: undefined,
        selection: { mode: 'parameters', parameters: codes },
      }),
      createMockContext(),
    );
    await vi.advanceTimersByTimeAsync(5000);
    const result = await pending;
    expect(result.omittedParameters).toEqual([]);
    expect(result.rows.find((row) => row.periodKey === 'ANN')?.H_ZONES).toBe(5);
  });
});

describe('monthly/climatology statistic metadata (#50)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-19T00:00:00Z'));
  });
  afterEach(() => {
    for (const instance of services) instance.dispose();
    services = [];
    vi.useRealTimers();
  });

  const dict = {
    T2M: {},
    T2M_MAX: {},
    T2M_MIN: {},
    T2M_MAX_AVG: {},
    T2M_MIN_AVG: {},
    T2M_RANGE: {},
    ALLSKY_SFC_SW_DWN: {},
    ALLSKY_SFC_SW_DWN_HR: {},
    ALLSKY_SFC_SW_DWN_HR_MAX: {},
    SI_TILTED_MAX: {},
    SI_TRACKER_MIN: {},
    INSOL_CONSEC_2_MIN: {},
  };

  it.each(['monthly', 'climatology'] as const)(
    'populates statistic for whole-day extreme/range codes at %s and omits it on non-qualifying codes',
    async (temporalResolution) => {
      const periodKey = temporalResolution === 'monthly' ? '202401' : 'JAN';
      const selected =
        temporalResolution === 'monthly'
          ? [
              'T2M',
              'T2M_MAX',
              'T2M_MIN',
              'T2M_MAX_AVG',
              'T2M_MIN_AVG',
              'T2M_RANGE',
              'INSOL_CONSEC_2_MIN',
            ]
          : [
              'T2M',
              'T2M_MAX',
              'T2M_MIN',
              'T2M_MAX_AVG',
              'T2M_MIN_AVG',
              'T2M_RANGE',
              'ALLSKY_SFC_SW_DWN_HR_MAX',
              'SI_TILTED_MAX',
              'SI_TRACKER_MIN',
              'INSOL_CONSEC_2_MIN',
            ];
      const returnedSeries: Record<string, Record<string, number>> = {
        T2M: { [periodKey]: 10 },
        T2M_MAX: { [periodKey]: 25 },
        T2M_MIN: { [periodKey]: -5 },
        T2M_MAX_AVG: { [periodKey]: 18 },
        T2M_MIN_AVG: { [periodKey]: 2 },
        T2M_RANGE: { [periodKey]: 16 },
        INSOL_CONSEC_2_MIN: { [periodKey]: 1 },
        ...(temporalResolution === 'climatology'
          ? {
              ALLSKY_SFC_SW_DWN_00_MAX: { [periodKey]: 0 },
              SI_TILTED_MAX_HORIZONTAL: { [periodKey]: 5 },
              SI_TRACKER_MIN_DUAL: { [periodKey]: 3 },
            }
          : {}),
      };
      const fetcher = vi.fn<typeof fetch>(async (url) => {
        const path = String(url);
        if (path.includes('/parameters?')) return Response.json(dict);
        if (path.endsWith('/configuration'))
          return Response.json({ settings: { start: '1981-01-01', end: '2025-12-31' } });
        return Response.json({
          type: 'Feature',
          geometry: { type: 'Point', coordinates: [-93.62, 42.02, 310] },
          properties: { parameter: returnedSeries },
          header: { fill_value: -999 },
          parameters: Object.fromEntries(
            Object.keys(returnedSeries).map((code) => [code, { units: 'C' }]),
          ),
        });
      });
      const pending = service(fetcher).point(
        daily({
          temporalResolution,
          startDate: undefined,
          endDate: undefined,
          ...(temporalResolution === 'monthly' ? { startYear: 2024, endYear: 2024 } : {}),
          selection: { mode: 'parameters', parameters: selected },
        }),
        createMockContext(),
      );
      await vi.advanceTimersByTimeAsync(5000);
      const result = await pending;
      /** Zero extra HTTP calls: exactly config + dictionary + point. */
      expect(fetcher).toHaveBeenCalledTimes(3);
      const stat = (code: string) => result.parameters.find((p) => p.code === code)?.statistic;
      expect(stat('T2M_MAX')).toContain(
        temporalResolution === 'monthly' ? 'YYYY13' : 'every year of the period',
      );
      expect(stat('T2M_MIN')).toContain(
        temporalResolution === 'monthly' ? 'YYYY13' : 'every year of the period',
      );
      expect(stat('T2M_MAX_AVG')).toContain(
        temporalResolution === 'monthly' ? 'day-weighted' : 'average monthly T2M_MAX_AVG',
      );
      expect(stat('T2M_MIN_AVG')).toContain(
        temporalResolution === 'monthly' ? 'day-weighted' : 'average monthly T2M_MIN_AVG',
      );
      expect(stat('T2M_RANGE')).toContain('Mean daily range');
      for (const omitted of [
        'T2M',
        'INSOL_CONSEC_2_MIN',
        ...(temporalResolution === 'climatology'
          ? ['ALLSKY_SFC_SW_DWN_00_MAX', 'SI_TILTED_MAX_HORIZONTAL', 'SI_TRACKER_MIN_DUAL']
          : []),
      ]) {
        expect(stat(omitted), omitted).toBeUndefined();
      }
    },
  );
});

describe('custom-year climatology refusal and PRECTOT aliasing (#51)', () => {
  const zoneCodes = ['H_ZONES'] as const;
  const returnPeriodCodes = (['DB', 'WB'] as const).flatMap((kind) =>
    (['MAX', 'MIN'] as const).flatMap((stat) =>
      (['05', '10', '20', '50'] as const).map((period) => `CD_${kind}_EXTREME_${stat}_${period}`),
    ),
  );
  const allRestricted = [...zoneCodes, ...returnPeriodCodes];

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-19T00:00:00Z'));
  });
  afterEach(() => {
    for (const instance of services) instance.dispose();
    services = [];
    vi.useRealTimers();
  });

  const makeFetcher = (
    settings: Record<string, unknown> = {
      start: '1981-01-01T00:00:00',
      end: '2025-12-31T00:00:00',
    },
  ) =>
    vi.fn<typeof fetch>(async (url) => {
      const path = String(url);
      if (path.endsWith('/configuration')) return Response.json({ settings });
      if (path.includes('/parameters?'))
        return Response.json(
          Object.fromEntries(
            [
              'T2M',
              'PRECTOT',
              'PRECTOTCORR',
              'IMERG_PRECTOT',
              'T_ZONES',
              'TM_ZONES',
              ...allRestricted,
            ].map((c) => [c, {}]),
          ),
        );
      const parsed = new URL(path);
      const requested = (parsed.searchParams.get('parameters') ?? '').split(',');
      const seriesKey = path.includes('/climatology/')
        ? 'ANN'
        : path.includes('/hourly/')
          ? '2022070100'
          : '20220701';
      if (path.includes('/regional?'))
        return Response.json({
          type: 'FeatureCollection',
          features: [
            {
              type: 'Feature',
              geometry: { type: 'Point', coordinates: [-93.5, 41.5, 300] },
              properties: {
                parameter: Object.fromEntries(requested.map((c) => [c, { [seriesKey]: 1.2 }])),
              },
            },
          ],
          header: { fill_value: -999 },
          parameters: Object.fromEntries(requested.map((c) => [c, { units: 'mm/day' }])),
        });
      return Response.json({
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [-93.62, 42.02, 310] },
        properties: {
          parameter: Object.fromEntries(requested.map((c) => [c, { [seriesKey]: 5 }])),
        },
        header: { fill_value: -999 },
        parameters: Object.fromEntries(
          requested.map((c) => [c, { units: c.endsWith('_ZONES') ? 'zones' : 'C' }]),
        ),
      });
    });

  it.each(allRestricted)(
    'refuses %s on custom climatology years 1991-2020 before dictionary or data fetch',
    async (code) => {
      const fetcher = makeFetcher();
      const pending = service(fetcher)
        .point(
          daily({
            temporalResolution: 'climatology',
            startDate: undefined,
            endDate: undefined,
            startYear: 1991,
            endYear: 2020,
            selection: { mode: 'parameters', parameters: [code] },
          }),
          createMockContext(),
        )
        .catch((error) => error);
      await vi.advanceTimersByTimeAsync(5000);
      const error = await pending;
      expect(error).toMatchObject({
        data: {
          reason: 'unsupported_parameter',
          parameters: [code],
          recovery: { hint: expect.stringContaining('Omit startYear and endYear') },
        },
      });
      if (code.startsWith('CD_'))
        expect(error.data.recovery.hint).toContain('nasa_power_get_design_conditions');
      else expect(error.data.recovery.hint).not.toContain('nasa_power_get_design_conditions');
      expect(fetcher.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([
        '/api/temporal/climatology/configuration',
      ]);
    },
  );

  it('refuses sub-range 2001-2024 and mixed selections naming only affected codes, and allows explicit 2001-2025', async () => {
    const fetcher = makeFetcher();
    const instance = service(fetcher);
    const subRange = instance
      .point(
        daily({
          temporalResolution: 'climatology',
          startDate: undefined,
          endDate: undefined,
          startYear: 2001,
          endYear: 2024,
          selection: { mode: 'parameters', parameters: ['T2M', 'T_ZONES', 'H_ZONES'] },
        }),
        createMockContext(),
      )
      .catch((error) => error);
    await vi.advanceTimersByTimeAsync(5000);
    const err = await subRange;
    expect(err).toMatchObject({
      data: { reason: 'unsupported_parameter', parameters: ['H_ZONES'] },
    });
    expect(err.message).not.toContain('T2M');
    expect(fetcher.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([
      '/api/temporal/climatology/configuration',
    ]);

    const explicitDefault = instance.point(
      daily({
        temporalResolution: 'climatology',
        startDate: undefined,
        endDate: undefined,
        startYear: 2001,
        endYear: 2025,
        selection: { mode: 'parameters', parameters: ['T_ZONES', 'CD_DB_EXTREME_MAX_05'] },
      }),
      createMockContext(),
    );
    await vi.advanceTimersByTimeAsync(5000);
    const ok = await explicitDefault;
    expect(ok.omittedParameters).toEqual([]);
    expect(ok.rows.find((row) => row.periodKey === 'ANN')).toMatchObject({
      T_ZONES: 5,
      CD_DB_EXTREME_MAX_05: 5,
    });
  });

  it.each([
    ['daily', ['PRECTOT']],
    ['daily', ['PRECTOT', 'PRECTOTCORR']],
    ['daily', ['PRECTOTCORR', 'PRECTOT']],
    ['hourly', ['PRECTOT']],
    ['hourly', ['PRECTOT', 'PRECTOTCORR']],
  ] as const)(
    'rewrites and deduplicates %s %j to PRECTOTCORR with zero omittedParameters',
    async (temporalResolution, parameters) => {
      const fetcher = makeFetcher();
      const pending = service(fetcher).point(
        daily({
          temporalResolution,
          startDate: '2022-07-01',
          endDate: '2022-07-01',
          selection: { mode: 'parameters', parameters: [...parameters] },
        }),
        createMockContext(),
      );
      await vi.advanceTimersByTimeAsync(5000);
      const result = await pending;
      expect(new URL(String(fetcher.mock.calls.at(-1)?.[0])).searchParams.get('parameters')).toBe(
        'PRECTOTCORR',
      );
      expect(result.omittedParameters).toEqual([]);
      expect(result.request.selection).toMatchObject({ parameters: ['PRECTOTCORR'] });
    },
  );

  it('rewrites regional daily PRECTOT to PRECTOTCORR with zero omittedParameters', async () => {
    const fetcher = makeFetcher();
    const pending = service(fetcher).region(
      RegionRequestSchema.parse({
        temporalResolution: 'daily',
        latitudeMin: 41,
        latitudeMax: 43,
        longitudeMin: -95,
        longitudeMax: -93,
        startDate: '2022-07-01',
        endDate: '2022-07-01',
        parameter: 'PRECTOT',
      }),
      createMockContext(),
    );
    await vi.advanceTimersByTimeAsync(5000);
    const result = await pending;
    expect(new URL(String(fetcher.mock.calls.at(-1)?.[0])).searchParams.get('parameters')).toBe(
      'PRECTOTCORR',
    );
    expect(result.omittedParameters).toEqual([]);
    expect(result.request.parameter).toBe('PRECTOTCORR');
  });
});

describe('upstream size refusals, HTTP 408 string messages, and body dataset_limit (#62)', () => {
  const fullDict = Object.fromEntries(
    [
      'T2M',
      'RH2M',
      'WS2M',
      'T2MDEW',
      'PS',
      'PSC',
      'WSC',
      'PRECTOTCORR',
      'ALLSKY_SFC_SW_DWN',
      'ALLSKY_SFC_SW_DNI',
      'ALLSKY_SFC_SW_DIFF',
      'ALLSKY_KT',
    ].map((code) => [code, {}]),
  );
  const respondWith = (dataReply: (url: URL) => Response) =>
    vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/parameters')) return Response.json(fullDict);
      if (url.pathname.endsWith('/configuration'))
        return Response.json({ settings: { start: '1981-01-01', end: '2025-12-31' } });
      return dataReply(url);
    });

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-19T00:00:00Z'));
  });
  afterEach(() => {
    for (const instance of services) instance.dispose();
    services = [];
    vi.useRealTimers();
  });

  it('extracts string messages from captured NASA HTTP 408 responses', async () => {
    const raw = await readFile(
      new URL('../../fixtures/upstream-408-processing-timeout.json', import.meta.url),
      'utf8',
    );
    const fetcher = respondWith(
      () => new Response(raw, { status: 408, headers: { 'content-type': 'application/json' } }),
    );
    const outcome = service(fetcher)
      .point(daily(), createMockContext())
      .catch((error) => error);
    await vi.advanceTimersByTimeAsync(10_000);
    const error = (await outcome) as McpError;
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.Timeout,
      data: {
        status: 408,
        messages: ['The processing time limit has been exceeded for this request.'],
        retryAttempts: 2,
      },
    });
    expect(error.message).toBe(
      'NASA POWER HTTP 408.\nstatus: 408\nmessages[0]: The processing time limit has been exceeded for this request.\nretryAttempts: 2',
    );
  });

  it('falls back to raw body for blank string messages and filters non-string array messages', async () => {
    const blankBody = JSON.stringify({ header: 'NASA timeout header', messages: '   ' });
    const blankFetcher = respondWith(
      () =>
        new Response(blankBody, { status: 422, headers: { 'content-type': 'application/json' } }),
    );
    const blankOutcome = service(blankFetcher)
      .point(daily(), createMockContext())
      .catch((error) => error);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await blankOutcome).toMatchObject({
      data: { reason: 'upstream_rejected', status: 422, messages: [blankBody] },
    });

    const mixedFetcher = respondWith(() =>
      Response.json(
        { messages: ['Valid NASA message', 42, null, { nested: true }] },
        { status: 422 },
      ),
    );
    const mixedOutcome = service(mixedFetcher)
      .point(daily(), createMockContext())
      .catch((error) => error);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await mixedOutcome).toMatchObject({
      data: { reason: 'upstream_rejected', status: 422, messages: ['Valid NASA message'] },
    });
  });

  it('tailors recovery for captured hourly 422 extent refusals using effective parameter count', async () => {
    const raw = await readFile(
      new URL('../../fixtures/upstream-422-hourly-extent.json', import.meta.url),
      'utf8',
    );
    const verbatim =
      'The please shorten your requested time extent for a JSON formatted data request.';
    const cases: Array<{
      label: string;
      input: Record<string, unknown>;
      expectedCount: number;
      expectedDays: string;
    }> = [
      {
        label: '5 explicit parameters',
        input: {
          selection: { mode: 'parameters', parameters: ['T2M', 'RH2M', 'WS2M', 'T2MDEW', 'PS'] },
        },
        expectedCount: 5,
        expectedDays: '2,500',
      },
      {
        label: '2 explicit + implied PSC and WSC (4 effective)',
        input: {
          selection: { mode: 'parameters', parameters: ['T2M', 'RH2M'] },
          siteElevation: 100,
          windElevation: 50,
          windSurface: 'airport_ice',
        },
        expectedCount: 4,
        expectedDays: '3,125',
      },
      {
        label: 'deduplicated explicit PSC + siteElevation (2 effective)',
        input: {
          selection: { mode: 'parameters', parameters: ['T2M', 'PSC'] },
          siteElevation: 100,
        },
        expectedCount: 2,
        expectedDays: '6,250',
      },
      {
        label: 'solar_pv preset + implied PSC (6 effective)',
        input: {
          selection: { mode: 'preset', preset: 'solar_pv' },
          siteElevation: 50,
        },
        expectedCount: 6,
        expectedDays: '2,083',
      },
      {
        label: 'deduplicated PRECTOT alias (1 effective)',
        input: {
          selection: { mode: 'parameters', parameters: ['PRECTOT', 'PRECTOTCORR'] },
        },
        expectedCount: 1,
        expectedDays: '12,500',
      },
    ];
    for (const { label, input, expectedCount, expectedDays } of cases) {
      const fetcher = respondWith(
        () => new Response(raw, { status: 422, headers: { 'content-type': 'application/json' } }),
      );
      const outcome = service(fetcher)
        .point(
          daily({
            temporalResolution: 'hourly',
            community: 'RE',
            startDate: '2010-01-01',
            endDate: '2019-12-31',
            ...input,
          }),
          createMockContext(),
        )
        .catch((error) => error);
      await vi.advanceTimersByTimeAsync(5_000);
      const error = (await outcome) as McpError;
      expect(error, label).toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: {
          reason: 'upstream_rejected',
          retryable: false,
          status: 422,
          messages: [verbatim],
        },
      });
      expect(error.message, label).toContain(`messages[0]: ${verbatim}`);
      const hint = (error.data?.recovery as { hint?: string } | undefined)?.hint ?? '';
      expect(hint, label).toContain('300,000');
      expect(hint, label).toContain(expectedDays);
      expect(hint, label).toContain(
        `${expectedCount} effective ${expectedCount === 1 ? 'parameter' : 'parameters'}`,
      );
      expect(hint, label).toMatch(/approximate|rough|not guaranteed/i);
      expect(hint, label).toContain('nasa_power_list_reference topic coverage');
    }
  });

  it('matches hourly 422 extent wording resiliently if NASA fixes its typo or punctuation', async () => {
    const variant = 'PLEASE SHORTEN YOUR REQUESTED TIME EXTENT FOR A JSON-FORMATTED DATA REQUEST';
    const fetcher = respondWith(() => Response.json({ messages: [variant] }, { status: 422 }));
    const outcome = service(fetcher)
      .point(
        daily({
          temporalResolution: 'hourly',
          startDate: '2010-01-01',
          endDate: '2019-12-31',
          selection: { mode: 'parameters', parameters: ['T2M', 'RH2M', 'WS2M', 'T2MDEW', 'PS'] },
        }),
        createMockContext(),
      )
      .catch((error) => error);
    await vi.advanceTimersByTimeAsync(5_000);
    const error = (await outcome) as McpError;
    expect(error.data?.messages).toEqual([variant]);
    expect((error.data?.recovery as { hint?: string } | undefined)?.hint).toContain('2,500');
  });

  it('tailors recovery for captured daily regional 422 366-day refusals', async () => {
    const raw = await readFile(
      new URL('../../fixtures/upstream-422-region-366days.json', import.meta.url),
      'utf8',
    );
    const verbatim = 'Please do not request a time period greater than 366 days.';
    const fetcher = respondWith(
      () => new Response(raw, { status: 422, headers: { 'content-type': 'application/json' } }),
    );
    const outcome = service(fetcher)
      .region(
        RegionRequestSchema.parse({
          temporalResolution: 'daily',
          community: 'AG',
          latitudeMin: 40,
          latitudeMax: 43,
          longitudeMin: -100,
          longitudeMax: -97,
          parameter: 'T2M',
          startDate: '2020-01-01',
          endDate: '2021-01-01',
        }),
        createMockContext(),
      )
      .catch((error) => error);
    await vi.advanceTimersByTimeAsync(5_000);
    const error = (await outcome) as McpError;
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: {
        reason: 'upstream_rejected',
        retryable: false,
        status: 422,
        messages: [verbatim],
      },
    });
    expect(error.message).toContain(`messages[0]: ${verbatim}`);
    const hint = (error.data?.recovery as { hint?: string } | undefined)?.hint ?? '';
    expect(hint).toContain('366 days');
    expect(hint).toMatch(/split/i);
    expect(hint).toContain('nasa_power_list_reference topic coverage');
  });

  it('leaves unrelated 422s on hourly point and daily region with default upstream_rejected recovery', async () => {
    const pointFetcher = respondWith(() =>
      Response.json({ messages: ['The latitude must be between -90 and 90.'] }, { status: 422 }),
    );
    const pointErr = (await (() => {
      const p = service(pointFetcher)
        .point(
          daily({ temporalResolution: 'hourly', startDate: '2020-01-01', endDate: '2020-01-02' }),
          createMockContext(),
        )
        .catch((error) => error);
      return vi.advanceTimersByTimeAsync(5_000).then(() => p);
    })()) as McpError;
    expect(pointErr.data).toMatchObject({
      reason: 'upstream_rejected',
      status: 422,
      messages: ['The latitude must be between -90 and 90.'],
      recovery: { hint: RECOVERIES.upstream_rejected },
    });

    const regionFetcher = respondWith(() =>
      Response.json(
        { messages: ['Please do not request a region greater than 10 degrees.'] },
        { status: 422 },
      ),
    );
    const regionErr = (await (() => {
      const p = service(regionFetcher)
        .region(
          RegionRequestSchema.parse({
            temporalResolution: 'daily',
            latitudeMin: 40,
            latitudeMax: 42,
            longitudeMin: -100,
            longitudeMax: -98,
            parameter: 'T2M',
            startDate: '2020-01-01',
            endDate: '2020-01-02',
          }),
          createMockContext(),
        )
        .catch((error) => error);
      return vi.advanceTimersByTimeAsync(5_000).then(() => p);
    })()) as McpError;
    expect(regionErr.data).toMatchObject({
      reason: 'upstream_rejected',
      status: 422,
      messages: ['Please do not request a region greater than 10 degrees.'],
      recovery: { hint: RECOVERIES.upstream_rejected },
    });
  });

  it('reports structured bodyBytes and comparisonBodyBytes lower bounds with surface-tailored recoveries', async () => {
    const oversized = new Uint8Array(POWER_LIMITS.bodyBytes + 1);
    const pointFetcher = respondWith(() => new Response(oversized));
    const pointPending = service(pointFetcher)
      .point(daily(), createMockContext())
      .catch((error) => error);
    await vi.advanceTimersByTimeAsync(5_000);
    const pointErr = (await pointPending) as McpError;
    expect(pointErr.data).toMatchObject({
      reason: 'dataset_limit',
      limit: 'bodyBytes',
      unit: 'bytes',
      threshold: POWER_LIMITS.bodyBytes,
      lowerBound: true,
    });
    expect(Number(pointErr.data?.measured)).toBeGreaterThan(POWER_LIMITS.bodyBytes);
    expect(pointErr.message).toContain('limit: bodyBytes');
    expect(pointErr.message).toContain('unit: bytes');
    expect(pointErr.message).toContain(`threshold: ${POWER_LIMITS.bodyBytes}`);
    expect(pointErr.message).toContain('lowerBound: true');
    expect((pointErr.data?.recovery as { hint?: string } | undefined)?.hint).toMatch(
      /narrow.*date window.*parameters/i,
    );

    const regionFetcher = respondWith(() => new Response(oversized));
    const regionPending = service(regionFetcher)
      .region(
        RegionRequestSchema.parse({
          temporalResolution: 'daily',
          latitudeMin: 40,
          latitudeMax: 42,
          longitudeMin: -100,
          longitudeMax: -98,
          parameter: 'T2M',
          startDate: '2020-01-01',
          endDate: '2020-01-02',
        }),
        createMockContext(),
      )
      .catch((error) => error);
    await vi.advanceTimersByTimeAsync(5_000);
    const regionErr = (await regionPending) as McpError;
    expect(regionErr.data).toMatchObject({
      reason: 'dataset_limit',
      limit: 'bodyBytes',
      unit: 'bytes',
      threshold: POWER_LIMITS.bodyBytes,
      lowerBound: true,
    });
    expect((regionErr.data?.recovery as { hint?: string } | undefined)?.hint).toMatch(
      /date window|bounding box/i,
    );
    expect((regionErr.data?.recovery as { hint?: string } | undefined)?.hint).not.toMatch(
      /location/i,
    );

    const MiB = 1024 * 1024;
    const json = JSON.stringify(point);
    const padded = (bytes: number) => new Response(json + ' '.repeat(bytes - json.length));
    let calls = 0;
    const compInstance = service(
      respondWith(() => {
        calls++;
        return padded(calls <= 2 ? 15 * MiB : 3 * MiB);
      }),
    );
    const ctx = createMockContext();
    const budget = compInstance.createCallBudget(ctx, true);
    const first = compInstance.point(daily({ latitude: 1 }), ctx, budget);
    await vi.advanceTimersByTimeAsync(10_000);
    await first;
    const second = compInstance.point(daily({ latitude: 2 }), ctx, budget);
    await vi.advanceTimersByTimeAsync(10_000);
    await second;
    const third = compInstance.point(daily({ latitude: 3 }), ctx, budget).catch((error) => error);
    await vi.advanceTimersByTimeAsync(5_000);
    const compErr = (await third) as McpError;
    expect(compErr.data).toMatchObject({
      reason: 'dataset_limit',
      limit: 'comparisonBodyBytes',
      unit: 'bytes',
      threshold: POWER_LIMITS.comparisonBodyBytes,
      lowerBound: true,
    });
    expect(Number(compErr.data?.measured)).toBeGreaterThan(POWER_LIMITS.comparisonBodyBytes);
    expect((compErr.data?.recovery as { hint?: string } | undefined)?.hint).toMatch(
      /fewer locations/i,
    );
  });
});
