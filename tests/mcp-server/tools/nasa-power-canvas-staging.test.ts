/** @fileoverview End-to-end tests for canvas-count split refusals (#47), explicit canvas_id inline staging (#55), and shared notice/retryable contracts. @module tests/mcp-server/tools/nasa-power-canvas-staging */
import { readFile } from 'node:fs/promises';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import {
  createInMemoryStorage,
  type MockContextOptions,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { POWER_LIMITS } from '@/config/server-config.js';
import { compareLocationsTool } from '@/mcp-server/tools/definitions/nasa-power-compare-locations.tool.js';
import { dataframeQueryTool } from '@/mcp-server/tools/definitions/nasa-power-dataframe-query.tool.js';
import { getClimatologyTool } from '@/mcp-server/tools/definitions/nasa-power-get-climatology.tool.js';
import { getRegionTool } from '@/mcp-server/tools/definitions/nasa-power-get-region.tool.js';
import { getTimeseriesTool } from '@/mcp-server/tools/definitions/nasa-power-get-timeseries.tool.js';
import { initCanvasService } from '@/services/canvas/index.js';
import type { SplitPlan } from '@/services/canvas/inline-split.js';
import { initPowerService } from '@/services/power/index.js';
import { aliasMembership } from '@/services/power/presets.js';
import { fakePower } from '../../fake-power.js';
import { markdownText } from '../../markdown-text.js';
import { dataset, nativeFixture } from '../../services/canvas/fixture.js';

const text = (result: Awaited<ReturnType<typeof runToolContract>>) =>
  result.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('\n');

const FAKE_TIMERS = {
  toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] as (
    | 'setTimeout'
    | 'clearTimeout'
    | 'setInterval'
    | 'clearInterval'
    | 'Date'
  )[],
};

async function settle<T>(promise: Promise<T>, ms = 6_000): Promise<T> {
  let settled = false;
  void promise.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  let remaining = ms;
  while (!settled) {
    if (vi.getTimerCount() > 0 && remaining > 0) {
      const step = Math.min(2_000, remaining);
      remaining -= step;
      await vi.advanceTimersByTimeAsync(step);
    } else if (vi.getTimerCount() > 0) {
      break;
    } else {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }
  return promise;
}

describe('characterization: pre-change baseline invariants', () => {
  let fixture: Awaited<ReturnType<typeof nativeFixture>>;
  let source: ReturnType<typeof initPowerService>;
  let fake: ReturnType<typeof fakePower>;

  beforeEach(async () => {
    fixture = await nativeFixture(false);
    fake = fakePower(['T2M', 'ALLSKY_SFC_SW_DWN', 'RH2M']);
    vi.useFakeTimers(FAKE_TIMERS);
    source = initPowerService({
      fetch: fake.fetch,
      config: { maxCanvasesPerProcess: 8, dataframeDropEnabled: false },
    });
  });

  afterEach(async () => {
    source.dispose();
    vi.restoreAllMocks();
    vi.useRealTimers();
    await fixture.close();
  });

  it('keeps omitted canvas_id inline across all four producing tools under duckdb without acquiring a canvas', async () => {
    const ts = await settle(
      runToolContract(getTimeseriesTool, {
        temporalResolution: 'daily',
        latitude: 47.6,
        longitude: -122.3,
        startDate: '2024-01-01',
        endDate: '2024-01-05',
        selection: { mode: 'parameters', parameters: ['T2M'] },
      }),
    );
    expect(ts.isError).not.toBe(true);
    expect(ts.structuredContent).toMatchObject({ rowCount: 5, dataset: null });

    const clim = await settle(
      runToolContract(getClimatologyTool, {
        latitude: 42.02,
        longitude: -93.62,
        selection: { mode: 'parameters', parameters: ['T2M'] },
      }),
    );
    expect(clim.isError).not.toBe(true);
    expect(clim.structuredContent).toMatchObject({ rowCount: 13, dataset: null });

    const reg = await settle(
      runToolContract(getRegionTool, {
        temporalResolution: 'climatology',
        latitudeMin: 40,
        latitudeMax: 42,
        longitudeMin: -122,
        longitudeMax: -120,
        parameter: 'ALLSKY_SFC_SW_DWN',
      }),
    );
    expect(reg.isError).not.toBe(true);
    expect(reg.structuredContent).toMatchObject({ rowCount: 52, dataset: null });

    const cmp = await settle(
      runToolContract(compareLocationsTool, {
        temporalResolution: 'climatology',
        locations: [
          { latitude: 40, longitude: -100, label: 'a' },
          { latitude: 42, longitude: -100, label: 'b' },
        ],
        selection: { mode: 'parameters', parameters: ['T2M'] },
      }),
    );
    expect(cmp.isError).not.toBe(true);
    expect(cmp.structuredContent).toMatchObject({ rowCount: 26, dataset: null });
    expect(fixture.canvas.countForTenant(fixture.ctx)).toBe(0);
  });

  it('leaves CANVAS_PROVIDER_TYPE=none unchanged when a stale canvas_id is supplied', async () => {
    const disabled = initCanvasService({
      storage: createInMemoryStorage(),
      config: { maxCanvasesPerProcess: 8, dataframeDropEnabled: false },
    });
    try {
      const small = await settle(
        runToolContract(getClimatologyTool, {
          latitude: 42.02,
          longitude: -93.62,
          selection: { mode: 'parameters', parameters: ['T2M'] },
          canvas_id: 'abcdefghij',
        }),
      );
      expect(small.isError).not.toBe(true);
      expect(small.structuredContent).toMatchObject({ rowCount: 13, dataset: null });

      const large = await settle(
        runToolContract(getTimeseriesTool, {
          temporalResolution: 'monthly',
          latitude: 40,
          longitude: 116,
          startYear: 1984,
          endYear: 2025,
          selection: { mode: 'parameters', parameters: ['ALLSKY_SFC_SW_DWN'] },
          canvas_id: 'abcdefghij',
        }),
      );
      expect(large.isError).toBe(true);
      expect(large.structuredContent).toMatchObject({
        error: { data: { reason: 'canvas_required', rowCount: 546, calls: expect.any(Array) } },
      });
      expect(text(large)).toContain('canvas_required');
    } finally {
      await disabled.shutdown();
    }
  });
});

describe('#47: canvas-count refusal lists inline-sized calls across all four producing tools', () => {
  let fixture: Awaited<ReturnType<typeof nativeFixture>>;
  let source: ReturnType<typeof initPowerService>;
  let fake: ReturnType<typeof fakePower>;

  async function setupCap1(dropEnabled: boolean, tenantCap = 1, processCap = 1) {
    fixture = await nativeFixture(dropEnabled, {
      maxCanvasesPerProcess: processCap,
      maxCanvasesPerTenant: tenantCap,
    });
    fake = fakePower(['T2M', 'ALLSKY_SFC_SW_DWN']);
    vi.useFakeTimers(FAKE_TIMERS);
    source = initPowerService({
      fetch: fake.fetch,
      config: { maxCanvasesPerProcess: processCap, dataframeDropEnabled: dropEnabled },
    });
  }

  afterEach(async () => {
    source?.dispose();
    vi.restoreAllMocks();
    vi.useRealTimers();
    await fixture?.close();
  });

  function assertCapacitySplit(
    result: Awaited<ReturnType<typeof runToolContract>>,
    expectedRowCount: number,
    dropEnabled: boolean,
  ) {
    expect(result.isError).toBe(true);
    const { error } = result.structuredContent as {
      error: {
        code: number;
        message: string;
        data: {
          reason: string;
          retryable: boolean;
          rowCount: number;
          inlineRows: number;
          calls: Record<string, unknown>[];
          deferredLocations?: unknown[];
          recovery: { hint: string };
        };
      };
    };
    expect(error.code).toBe(JsonRpcErrorCode.RateLimited);
    expect(error.data.reason).toBe('canvas_capacity_exhausted');
    expect(error.data.retryable).toBe(true);
    expect(error.data.rowCount).toBe(expectedRowCount);
    expect(error.data.inlineRows).toBeGreaterThan(0);
    expect(error.data.inlineRows).toBeLessThanOrEqual(expectedRowCount);
    expect(error.data.calls.length).toBeGreaterThan(1);
    expect(error.data.recovery.hint).toContain(
      `The complete result has ${expectedRowCount} rows and at most ${error.data.inlineRows} fit inline in one call. Re-send it as the ${error.data.calls.length} calls listed in calls`,
    );
    expect(error.data.recovery.hint).not.toContain('CANVAS_PROVIDER_TYPE=duckdb');
    if (dropEnabled) expect(error.data.recovery.hint).toContain('drop all tables from a canvas');
    else expect(error.data.recovery.hint).not.toContain('drop all tables');

    const rawText = text(result);
    const rendered = markdownText(rawText);
    expect(rendered).toContain('canvas_capacity_exhausted');
    expect(rendered).toContain('retryable');
    expect(rendered).toContain(`rowCount: ${expectedRowCount}\n`);
    expect(rendered).toContain(`inlineRows: ${error.data.inlineRows}\n`);
    expect(rendered).toContain(error.data.recovery.hint);
    const callLines = rendered.split('\n').filter((line) => line.startsWith('calls'));
    expect(callLines).toEqual(
      error.data.calls.map((call, index) => `calls[${index}]: ${JSON.stringify(call)}`),
    );
    for (const call of error.data.calls) expect(rawText).toContain(`\`${JSON.stringify(call)}\``);
    return error.data;
  }

  it.each([false, true])(
    'sizes process canvas-count refusal on timeseries (dropEnabled=%s) and every listed call re-sends inline',
    async (dropEnabled) => {
      await setupCap1(dropEnabled, 4, 1);
      const first = await settle(
        runToolContract(getTimeseriesTool, {
          temporalResolution: 'monthly',
          latitude: 40,
          longitude: 116,
          startYear: 1984,
          endYear: 2025,
          selection: { mode: 'parameters', parameters: ['ALLSKY_SFC_SW_DWN'] },
        }),
      );
      expect(first.isError).not.toBe(true);
      expect((first.structuredContent as { dataset: unknown }).dataset).not.toBeNull();

      const args = {
        temporalResolution: 'monthly' as const,
        latitude: 39,
        longitude: 116,
        startYear: 1984,
        endYear: 2025,
        selection: { mode: 'parameters' as const, parameters: ['ALLSKY_SFC_SW_DWN'] },
      };
      const refused = await settle(runToolContract(getTimeseriesTool, args));
      const data = assertCapacitySplit(refused, 546, dropEnabled);

      let total = 0;
      for (const call of data.calls) {
        const res = await settle(runToolContract(getTimeseriesTool, { ...args, ...call }));
        expect(res.isError).not.toBe(true);
        const out = res.structuredContent as { rowCount: number; dataset: null };
        expect(out.dataset).toBeNull();
        total += out.rowCount;
      }
      expect(total).toBe(546);
    },
  );

  it('sizes tenant canvas-count refusal on climatology (including summary staging), region, and 11-site deferred comparison', async () => {
    await setupCap1(false, 1, 4);
    await fixture.service.present(dataset(), undefined, fixture.ctx, 'nasa_power_get_timeseries');

    // Climatology using real captured 58-column hour-wide-climatology (triggers summary-staging path)
    const wideRaw = JSON.parse(
      await readFile(new URL('../../fixtures/hour-wide-climatology.json', import.meta.url), 'utf8'),
    ) as {
      properties: { parameter: Record<string, Record<string, number | string>> };
      parameters?: Record<string, unknown>;
      [key: string]: unknown;
    };
    const wideCodes = [
      'ALLSKY_SFC_SW_DWN_HR',
      'ALLSKY_SFC_SW_DIFF_HR',
      'SI_TRACKER_AVG',
      'T2M',
      'RH2M',
      'WS10M',
      'PS',
      'PRECTOTCORR',
    ];
    const baseFetch = fake.fetch;
    source.dispose();
    source = initPowerService({
      fetch: async (input) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        if (url.pathname.endsWith('/parameters'))
          return Response.json(
            Object.fromEntries(['T2M', 'ALLSKY_SFC_SW_DWN', ...wideCodes].map((c) => [c, {}])),
          );
        if (
          url.pathname.endsWith('/climatology/point') &&
          url.searchParams.get('latitude') === '41.9'
        ) {
          const codes = (url.searchParams.get('parameters') ?? '').split(',');
          const keep = (key: string) =>
            codes.some((code) => key === code || aliasMembership(code)?.(key) === true);
          const narrow = <T>(record: Record<string, T>) =>
            Object.fromEntries(Object.entries(record).filter(([key]) => keep(key)));
          return Response.json({
            ...wideRaw,
            properties: { ...wideRaw.properties, parameter: narrow(wideRaw.properties.parameter) },
            ...(wideRaw.parameters ? { parameters: narrow(wideRaw.parameters) } : {}),
          });
        }
        return baseFetch(input);
      },
      config: { maxCanvasesPerProcess: 4, dataframeDropEnabled: false },
    });

    const climArgs = {
      latitude: 41.9,
      longitude: -93.6,
      selection: { mode: 'parameters' as const, parameters: wideCodes },
    };
    const climRefused = await settle(runToolContract(getClimatologyTool, climArgs));
    const climData = assertCapacitySplit(climRefused, 13, false);
    for (const call of climData.calls) {
      const res = await settle(runToolContract(getClimatologyTool, { ...climArgs, ...call }));
      expect(res.isError).not.toBe(true);
      expect(res.structuredContent).toMatchObject({ rowCount: 13, dataset: null });
    }

    // Region (daily 31 days over 2x2 deg box = 620 rows)
    const regArgs = {
      temporalResolution: 'daily' as const,
      latitudeMin: 40,
      latitudeMax: 42,
      longitudeMin: -122,
      longitudeMax: -120,
      startDate: '2024-01-01',
      endDate: '2024-01-31',
      parameter: 'T2M',
    };
    const regRefused = await settle(runToolContract(getRegionTool, regArgs));
    const regData = assertCapacitySplit(regRefused, 620, false);
    let regTotal = 0;
    for (const call of regData.calls) {
      const res = await settle(runToolContract(getRegionTool, { ...regArgs, ...call }));
      expect(res.isError).not.toBe(true);
      const out = res.structuredContent as { rowCount: number; dataset: null };
      expect(out.dataset).toBeNull();
      regTotal += out.rowCount;
    }
    expect(regTotal).toBe(620);

    // 11-site deferred comparison (compares first 9, defers 10..11)
    const sites = Array.from({ length: 11 }, (_, i) => ({
      latitude: 30 + i,
      longitude: -100,
      label: `site ${i + 1}`,
    }));
    const cmpArgs = {
      temporalResolution: 'daily' as const,
      startDate: '2024-01-01',
      endDate: '2024-01-31',
      locations: sites,
      selection: { mode: 'parameters' as const, parameters: ['T2M'] },
    };
    const cmpRefused = await settle(runToolContract(compareLocationsTool, cmpArgs), 25_000);
    const cmpData = assertCapacitySplit(cmpRefused, 9 * 31, false);
    expect(cmpData.deferredLocations).toStrictEqual(sites.slice(9));
    expect(cmpData.recovery.hint).toContain('Input locations 10–11 were not compared');
    expect(markdownText(text(cmpRefused))).toContain('Input locations 10–11 were not compared');
    expect(markdownText(text(cmpRefused))).toContain('deferredLocations');
    for (const call of cmpData.calls) {
      const res = await settle(
        runToolContract(compareLocationsTool, { ...cmpArgs, ...call }),
        25_000,
      );
      expect(res.isError).not.toBe(true);
      expect(res.structuredContent).toMatchObject({ dataset: null });
    }
  });

  it.each([false, true])(
    'keeps table-count canvas_capacity_exhausted refusal free of calls and reports counts & recovery on oversized requests (dropEnabled=%s)',
    async (dropEnabled) => {
      await setupCap1(dropEnabled, 4, 4);
      const first = (
        await fixture.service.present(
          dataset(),
          undefined,
          fixture.ctx,
          'nasa_power_get_timeseries',
        )
      ).dataset!;
      for (let i = 1; i < POWER_LIMITS.tablesPerCanvas; i++)
        await fixture.service.present(
          dataset(),
          first.canvas_id,
          fixture.ctx,
          'nasa_power_get_timeseries',
        );
      fixture.advance(20 * 60_000);
      const refused = await settle(
        runToolContract(getTimeseriesTool, {
          temporalResolution: 'monthly',
          latitude: 40,
          longitude: 116,
          startYear: 1984,
          endYear: 2025,
          selection: { mode: 'parameters', parameters: ['ALLSKY_SFC_SW_DWN'] },
          canvas_id: first.canvas_id,
        }),
      );
      expect(refused.isError).toBe(true);
      const { error } = refused.structuredContent as {
        error: {
          code: number;
          data: {
            reason: string;
            retryable: boolean;
            heldTables: number;
            maxTables: number;
            requiredTables: number;
            recovery: { hint: string };
          };
        };
      };
      expect(error.code).toBe(JsonRpcErrorCode.RateLimited);
      expect(error.data.reason).toBe('canvas_capacity_exhausted');
      expect(error.data.retryable).toBe(true);
      expect(error.data.heldTables).toBe(POWER_LIMITS.tablesPerCanvas);
      expect(error.data.maxTables).toBe(POWER_LIMITS.tablesPerCanvas);
      expect(error.data.requiredTables).toBe(1);
      expect(error.data).not.toHaveProperty('calls');
      expect(error.data).not.toHaveProperty('rowCount');
      expect(error.data.recovery.hint).toContain('Omit canvas_id');
      expect(error.data.recovery.hint).not.toMatch(/reuse a canvas_id/i);
      if (dropEnabled) expect(error.data.recovery.hint).toContain('nasa_power_dataframe_drop');
      else expect(error.data.recovery.hint).not.toMatch(/nasa_power_dataframe_drop|\bdrop\b/i);

      const rendered = markdownText(text(refused));
      expect(rendered).toContain('canvas_capacity_exhausted');
      expect(rendered).toContain(`heldTables: ${POWER_LIMITS.tablesPerCanvas}`);
      expect(rendered).toContain(`maxTables: ${POWER_LIMITS.tablesPerCanvas}`);
      expect(rendered).toContain('requiredTables: 1');
      expect(rendered).toContain(error.data.recovery.hint);

      // Refused tool call at t+20m must not slide canvas TTL past its original expiry
      fixture.advance(POWER_LIMITS.canvasTtlMs - 20 * 60_000 + 1);
      await expect(
        fixture.service.verifyCanvasToken(first.canvas_id, fixture.ctx),
      ).rejects.toMatchObject({ data: { reason: 'canvas_not_found' } });
      await expect(
        fixture.service.describe(first.canvas_id, {}, fixture.ctx),
      ).rejects.toMatchObject({ data: { reason: 'canvas_not_found' } });
    },
  );

  it('surfaces retained-byte refusal on both structuredContent and content[] without sliding canvas TTL', async () => {
    await setupCap1(false, 4, 4);
    const sized = (targetBytes: number) => {
      const base = dataset(1);
      const template = { ...base.rows[0]!, label: 'x'.repeat(24_000) };
      const perRow = Buffer.byteLength(JSON.stringify(template)) + 1;
      const count = Math.max(1, Math.floor(targetBytes / perRow));
      return {
        ...base,
        rows: Array.from({ length: count }, (_, index) => ({
          ...template,
          periodKey: String(index),
        })),
      };
    };
    const chunkA = sized(31_000_000);
    const chunkB = sized(31_000_000);
    const c1 = (
      await fixture.service.present(chunkA, undefined, fixture.ctx, 'nasa_power_get_timeseries')
    ).dataset!;
    await fixture.service.present(chunkB, c1.canvas_id, fixture.ctx, 'nasa_power_get_timeseries');
    const heldSoFar =
      Buffer.byteLength(JSON.stringify(chunkA.rows)) +
      Buffer.byteLength(JSON.stringify(chunkB.rows));
    const filler = sized(POWER_LIMITS.tenantRetainedBytes - heldSoFar - 5_000);
    await fixture.service.present(filler, c1.canvas_id, fixture.ctx, 'nasa_power_get_timeseries');
    const c1Retained = heldSoFar + Buffer.byteLength(JSON.stringify(filler.rows));
    const preCallExpiry = (await fixture.service.describe(c1.canvas_id, {}, fixture.ctx)).expiresAt;

    fixture.advance(20 * 60_000);
    const refused = await settle(
      runToolContract(getTimeseriesTool, {
        temporalResolution: 'monthly',
        latitude: 40,
        longitude: 116,
        startYear: 1984,
        endYear: 2025,
        selection: { mode: 'parameters', parameters: ['ALLSKY_SFC_SW_DWN'] },
        canvas_id: c1.canvas_id,
      }),
    );
    expect(refused.isError).toBe(true);
    const { error } = refused.structuredContent as {
      error: {
        code: number;
        data: {
          reason: string;
          retryable: boolean;
          scope: string;
          limitBytes: number;
          requiredBytes: number;
          canvasRetainedBytes: number;
          canvasExpiresAt: string;
          recovery: { hint: string };
        };
      };
    };
    expect(error.code).toBe(JsonRpcErrorCode.RateLimited);
    expect(error.data).toMatchObject({
      reason: 'canvas_capacity_exhausted',
      retryable: true,
      scope: 'tenant',
      limitBytes: POWER_LIMITS.tenantRetainedBytes,
      canvasRetainedBytes: c1Retained,
    });
    expect(error.data.requiredBytes).toBeGreaterThan(5_000);
    expect(error.data.canvasExpiresAt).toBe(preCallExpiry);
    expect(error.data.recovery.hint).not.toMatch(
      /reuse a canvas_id|omit canvas_id|nasa_power_dataframe_drop/i,
    );

    const rendered = markdownText(text(refused));
    expect(rendered).toContain('scope: tenant');
    expect(rendered).toContain(`limitBytes: ${POWER_LIMITS.tenantRetainedBytes}`);
    expect(rendered).toContain(`requiredBytes: ${error.data.requiredBytes}`);
    expect(rendered).toContain(`canvasRetainedBytes: ${c1Retained}`);
    expect(rendered).toContain(`canvasExpiresAt: ${error.data.canvasExpiresAt}`);
    expect(rendered).toContain(error.data.recovery.hint);

    // Canvas still expires on its original schedule (t0 + canvasTtlMs), proving neither verify nor refusal slid TTL
    fixture.advance(POWER_LIMITS.canvasTtlMs - 20 * 60_000 + 1);
    await expect(
      fixture.service.verifyCanvasToken(c1.canvas_id, fixture.ctx),
    ).rejects.toMatchObject({ data: { reason: 'canvas_not_found' } });
    await expect(fixture.service.describe(c1.canvas_id, {}, fixture.ctx)).rejects.toMatchObject({
      data: { reason: 'canvas_not_found' },
    });
  });
});

describe('#55: explicit canvas_id pre-fetch verification and inline staging across all four tools', () => {
  let fixture: Awaited<ReturnType<typeof nativeFixture>>;
  let source: ReturnType<typeof initPowerService>;
  let fake: ReturnType<typeof fakePower>;

  beforeEach(async () => {
    fixture = await nativeFixture(true, { ttlMs: 60_000, absoluteCapMs: 120_000 });
    fake = fakePower(['T2M', 'ALLSKY_SFC_SW_DWN', 'RH2M']);
    vi.useFakeTimers(FAKE_TIMERS);
    source = initPowerService({
      fetch: (input) => fake.fetch(input),
      config: { maxCanvasesPerProcess: 8, dataframeDropEnabled: true },
    });
  });

  afterEach(async () => {
    source.dispose();
    vi.restoreAllMocks();
    vi.useRealTimers();
    await fixture.close();
  });

  it('rejects unknown, wrong-tenant, and pre-sweep sliding-TTL expired canvas_id with zero NASA requests on all four tools', async () => {
    const seed = (
      await fixture.service.present(dataset(), undefined, fixture.ctx, 'nasa_power_get_timeseries')
    ).dataset!;

    const cases = [
      {
        name: 'timeseries small',
        call: (canvas_id: string, context: MockContextOptions = {}) =>
          runToolContract(
            getTimeseriesTool,
            {
              temporalResolution: 'daily',
              latitude: 47.6,
              longitude: -122.3,
              startDate: '2024-01-01',
              endDate: '2024-01-05',
              selection: { mode: 'parameters', parameters: ['T2M'] },
              canvas_id,
            },
            { context },
          ),
      },
      {
        name: 'timeseries large',
        call: (canvas_id: string, context: MockContextOptions = {}) =>
          runToolContract(
            getTimeseriesTool,
            {
              temporalResolution: 'monthly',
              latitude: 40,
              longitude: 116,
              startYear: 1984,
              endYear: 2025,
              selection: { mode: 'parameters', parameters: ['ALLSKY_SFC_SW_DWN'] },
              canvas_id,
            },
            { context },
          ),
      },
      {
        name: 'climatology small',
        call: (canvas_id: string, context: MockContextOptions = {}) =>
          runToolContract(
            getClimatologyTool,
            {
              latitude: 42.02,
              longitude: -93.62,
              selection: { mode: 'parameters', parameters: ['T2M'] },
              canvas_id,
            },
            { context },
          ),
      },
      {
        name: 'region small',
        call: (canvas_id: string, context: MockContextOptions = {}) =>
          runToolContract(
            getRegionTool,
            {
              temporalResolution: 'climatology',
              latitudeMin: 40,
              latitudeMax: 42,
              longitudeMin: -122,
              longitudeMax: -120,
              parameter: 'ALLSKY_SFC_SW_DWN',
              canvas_id,
            },
            { context },
          ),
      },
      {
        name: 'comparison small',
        call: (canvas_id: string, context: MockContextOptions = {}) =>
          runToolContract(
            compareLocationsTool,
            {
              temporalResolution: 'climatology',
              locations: [
                { latitude: 40, longitude: -100, label: 'a' },
                { latitude: 42, longitude: -100, label: 'b' },
              ],
              selection: { mode: 'parameters', parameters: ['T2M'] },
              canvas_id,
            },
            { context },
          ),
      },
    ];

    const fetchSpy = vi.spyOn(fake, 'fetch');
    // Unknown token & wrong-tenant token
    for (const c of cases) {
      for (const [id, ctx] of [
        ['abcdefghij', undefined],
        [seed.canvas_id, { tenantId: 'other-tenant' }],
      ] as const) {
        const res = await c.call(id, ctx);
        expect(res.isError, `${c.name} (${id})`).toBe(true);
        expect(res.structuredContent).toMatchObject({
          error: { code: JsonRpcErrorCode.NotFound, data: { reason: 'canvas_not_found' } },
        });
        expect(text(res)).toContain('canvas_not_found');
      }
    }
    // Sliding-TTL expiry BEFORE registry.sweep() runs
    fixture.advance(60_001);
    for (const c of cases) {
      const res = await c.call(seed.canvas_id);
      expect(res.isError, `${c.name} expired pre-sweep`).toBe(true);
      expect(res.structuredContent).toMatchObject({
        error: { code: JsonRpcErrorCode.NotFound, data: { reason: 'canvas_not_found' } },
      });
    }
    expect(fake.requests).toHaveLength(0);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('stages inline results onto a live canvas_id across all four tools, keeps >20 rows when fitting 40k, and supports SQL JOIN', async () => {
    const seed = (
      await fixture.service.present(dataset(), undefined, fixture.ctx, 'nasa_power_get_timeseries')
    ).dataset!;

    // 1. Small timeseries (5 rows)
    const ts = await settle(
      runToolContract(getTimeseriesTool, {
        temporalResolution: 'daily',
        latitude: 47.6,
        longitude: -122.3,
        startDate: '2024-01-01',
        endDate: '2024-01-05',
        selection: { mode: 'parameters', parameters: ['T2M'] },
        canvas_id: seed.canvas_id,
      }),
    );
    expect(ts.isError).not.toBe(true);
    const tsOut = ts.structuredContent as {
      rowCount: number;
      rows: unknown[];
      dataset: { canvas_id: string; table: string; rowCount: number };
    };
    expect(tsOut.rowCount).toBe(5);
    expect(tsOut.rows).toHaveLength(5);
    expect(tsOut.dataset).toMatchObject({ canvas_id: seed.canvas_id, rowCount: 5 });
    expect(text(ts)).toContain(tsOut.dataset.table);
    expect(ts.structuredContent).not.toHaveProperty('notice');

    // 2. Small climatology (13 rows)
    const clim = await settle(
      runToolContract(getClimatologyTool, {
        latitude: 42.02,
        longitude: -93.62,
        selection: { mode: 'parameters', parameters: ['T2M'] },
        canvas_id: seed.canvas_id,
      }),
    );
    expect(clim.isError).not.toBe(true);
    const climOut = clim.structuredContent as {
      rowCount: number;
      rows: unknown[];
      dataset: { canvas_id: string; table: string; rowCount: number };
    };
    expect(climOut.rowCount).toBe(13);
    expect(climOut.rows).toHaveLength(13);
    expect(climOut.dataset).toMatchObject({ canvas_id: seed.canvas_id, rowCount: 13 });

    // 3. Small region (52 rows > 20! All 52 rows preserved beside dataset handle)
    const reg = await settle(
      runToolContract(getRegionTool, {
        temporalResolution: 'climatology',
        latitudeMin: 40,
        latitudeMax: 42,
        longitudeMin: -122,
        longitudeMax: -120,
        parameter: 'ALLSKY_SFC_SW_DWN',
        canvas_id: seed.canvas_id,
      }),
    );
    expect(reg.isError).not.toBe(true);
    const regOut = reg.structuredContent as {
      rowCount: number;
      rows: unknown[];
      dataset: { canvas_id: string; table: string; rowCount: number };
    };
    expect(regOut.rowCount).toBe(52);
    expect(regOut.rows).toHaveLength(52);
    expect(regOut.dataset).toMatchObject({ canvas_id: seed.canvas_id, rowCount: 52 });
    expect(JSON.stringify(reg.structuredContent).length).toBeLessThanOrEqual(40_000);
    expect(text(reg).length).toBeLessThanOrEqual(40_000);

    // 4. Small comparison (26 rows > 20! All 26 rows preserved beside dataset handle)
    const cmp = await settle(
      runToolContract(compareLocationsTool, {
        temporalResolution: 'climatology',
        locations: [
          { latitude: 40, longitude: -100, label: 'a' },
          { latitude: 42, longitude: -100, label: 'b' },
        ],
        selection: { mode: 'parameters', parameters: ['T2M'] },
        canvas_id: seed.canvas_id,
      }),
    );
    expect(cmp.isError).not.toBe(true);
    const cmpOut = cmp.structuredContent as {
      rowCount: number;
      rows: unknown[];
      dataset: { canvas_id: string; table: string; rowCount: number };
    };
    expect(cmpOut.rowCount).toBe(26);
    expect(cmpOut.rows).toHaveLength(26);
    expect(cmpOut.dataset).toMatchObject({ canvas_id: seed.canvas_id, rowCount: 26 });

    // 5. Real SQL JOIN across climatology and region tables on the shared canvas_id, plus offset past end
    const joined = await runToolContract(dataframeQueryTool, {
      canvas_id: seed.canvas_id,
      sql: `SELECT c.periodKey, c.T2M, COUNT(*) AS cells FROM ${climOut.dataset.table} c JOIN ${regOut.dataset.table} r ON c.periodKey = r.periodKey GROUP BY c.periodKey, c.T2M ORDER BY c.periodKey`,
    });
    expect(joined.isError).not.toBe(true);
    expect(joined.structuredContent).toMatchObject({ rowCount: 13, shownCount: 13 });

    const pastEnd = await runToolContract(dataframeQueryTool, {
      canvas_id: seed.canvas_id,
      sql: `SELECT periodKey FROM ${climOut.dataset.table} OFFSET 20`,
    });
    expect(pastEnd.isError).not.toBe(true);
    expect(pastEnd.structuredContent).toMatchObject({ rows: [], rowCount: 0, shownCount: 0 });
  });

  it('returns complete inline rows with dataset null and composed notice when canvas is at table cap on an inline deferred comparison', async () => {
    const seed = (
      await fixture.service.present(dataset(), undefined, fixture.ctx, 'nasa_power_get_timeseries')
    ).dataset!;
    for (let i = 1; i < POWER_LIMITS.tablesPerCanvas; i++)
      await fixture.service.present(
        dataset(),
        seed.canvas_id,
        fixture.ctx,
        'nasa_power_get_timeseries',
      );

    // 11-site daily 1-day comparison fits inline (9 rows) and carries a deferral notice
    const sites = Array.from({ length: 11 }, (_, i) => ({
      latitude: 30 + i,
      longitude: -100,
      label: `site ${i + 1}`,
    }));
    const res = await settle(
      runToolContract(compareLocationsTool, {
        temporalResolution: 'daily',
        startDate: '2024-01-01',
        endDate: '2024-01-01',
        locations: sites,
        selection: { mode: 'parameters', parameters: ['T2M'] },
        canvas_id: seed.canvas_id,
      }),
      25_000,
    );
    expect(res.isError).not.toBe(true);
    const out = res.structuredContent as {
      rowCount: number;
      rows: unknown[];
      dataset: null;
      notice: string;
    };
    expect(out.rowCount).toBe(9);
    expect(out.rows).toHaveLength(9);
    expect(out.dataset).toBeNull();
    expect(out.notice).toContain('Input locations 10–11 were not compared');
    expect(out.notice).toMatch(/without staging|not staged/i);
    const rendered = markdownText(text(res));
    expect(rendered).toContain('Input locations 10–11 were not compared');
    expect(rendered).toMatch(/without staging|not staged/i);
  });

  it('still cancels mid-fetch when caller aborts after pre-fetch verifyCanvasToken resolves', async () => {
    const seed = (
      await fixture.service.present(dataset(), undefined, fixture.ctx, 'nasa_power_get_timeseries')
    ).dataset!;
    const controller = new AbortController();
    const baseFetch = fake.fetch;
    source.dispose();
    source = initPowerService({
      fetch: async (input, init) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        if (url.pathname.endsWith('/point')) {
          controller.abort();
          init?.signal?.throwIfAborted();
        }
        return baseFetch(input);
      },
      config: { maxCanvasesPerProcess: 8, dataframeDropEnabled: true },
    });
    const res = await settle(
      runToolContract(
        getClimatologyTool,
        {
          latitude: 42.02,
          longitude: -93.62,
          selection: { mode: 'parameters', parameters: ['T2M'] },
          canvas_id: seed.canvas_id,
        },
        { context: { signal: controller.signal } },
      ),
    );
    expect(res.isError).toBe(true);
    expect(res.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.RequestCancelled },
    });
  });
});

describe('fold-ins: retryable upstream_rate_limited and updated schema descriptions', () => {
  it('declares retryable: true on upstream_rate_limited for get_region and compare_locations', () => {
    for (const def of [
      getTimeseriesTool,
      getClimatologyTool,
      getRegionTool,
      compareLocationsTool,
    ]) {
      const entry = def.errors?.find((e) => e.reason === 'upstream_rate_limited');
      expect(entry, def.name).toBeDefined();
      expect(entry?.retryable, `${def.name} upstream_rate_limited retryable`).toBe(true);
    }
  });

  it('declares optional enrichment.notice on all four producing tools', () => {
    for (const def of [
      getTimeseriesTool,
      getClimatologyTool,
      getRegionTool,
      compareLocationsTool,
    ]) {
      expect(def.enrichment?.notice, `${def.name} enrichment.notice`).toBeDefined();
    }
  });

  it('declares accurate general canvas_capacity_exhausted recovery without self-reuse or disabled drop tool on all four producing tools (#60)', () => {
    for (const def of [
      getTimeseriesTool,
      getClimatologyTool,
      getRegionTool,
      compareLocationsTool,
    ]) {
      const entry = def.errors?.find((e) => e.reason === 'canvas_capacity_exhausted');
      expect(entry, def.name).toBeDefined();
      expect(entry?.retryable, `${def.name} canvas_capacity_exhausted retryable`).toBe(true);
      expect(entry?.recovery, def.name).not.toMatch(/reuse a canvas_id/i);
      expect(entry?.recovery, def.name).not.toContain('nasa_power_dataframe_drop');
      expect(entry?.recovery, def.name).toContain('omit canvas_id');
      expect(entry?.recovery, def.name).toMatch(/narrow/i);
      expect(entry?.recovery, def.name).toMatch(/expire/i);
    }
  });
});

describe('#58: compactSplit on canvas-count refusals, producer wiring, and reservation atomicity', () => {
  let fixture: Awaited<ReturnType<typeof nativeFixture>>;
  let source: ReturnType<typeof initPowerService>;
  let fake: ReturnType<typeof fakePower>;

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

  afterEach(async () => {
    source?.dispose();
    vi.restoreAllMocks();
    vi.useRealTimers();
    await fixture?.close();
  });

  it('returns factored splitPlan on canvas-count canvas_capacity_exhausted for region and 11-site deferred comparison without duckdb advice', async () => {
    fixture = await nativeFixture(true, { maxCanvasesPerProcess: 4, maxCanvasesPerTenant: 1 });
    fake = fakePower([
      'T2M',
      'ALLSKY_SFC_SW_DWN',
      'ALLSKY_SFC_SW_DNI',
      'ALLSKY_SFC_SW_DIFF',
      'ALLSKY_KT',
    ]);
    vi.useFakeTimers(FAKE_TIMERS);
    source = initPowerService({
      fetch: fake.fetch,
      config: { maxCanvasesPerProcess: 4, dataframeDropEnabled: true },
    });
    await fixture.service.present(dataset(), undefined, fixture.ctx, 'nasa_power_get_timeseries');

    // Daily region tiled refusal with compactSplit: true
    const regArgs = {
      temporalResolution: 'daily' as const,
      latitudeMin: 40,
      latitudeMax: 50,
      longitudeMin: -125,
      longitudeMax: -115,
      startDate: '2024-01-01',
      endDate: '2024-01-03',
      parameter: 'T2M',
    };
    const fullReg = await settle(runToolContract(getRegionTool, regArgs));
    const fullRegCalls = (
      fullReg.structuredContent as { error: { data: { calls: Record<string, unknown>[] } } }
    ).error.data.calls;
    const compactReg = await settle(
      runToolContract(getRegionTool, { ...regArgs, compactSplit: true }),
    );
    expect(compactReg.isError).toBe(true);
    const regErr = (
      compactReg.structuredContent as {
        error: {
          data: {
            reason: string;
            retryable: boolean;
            calls?: unknown;
            splitPlan: SplitPlan;
            recovery: { hint: string };
          };
        };
      }
    ).error.data;
    expect(regErr.reason).toBe('canvas_capacity_exhausted');
    expect(regErr.retryable).toBe(true);
    expect(regErr.calls).toBeUndefined();
    expect(regErr.recovery.hint).toContain('splitPlan.groups');
    expect(regErr.recovery.hint).toContain('drop all tables from a canvas');
    expect(regErr.recovery.hint).not.toContain('CANVAS_PROVIDER_TYPE=duckdb');
    const expandedReg = expandSplitPlan(regErr.splitPlan);
    expect(expandedReg).toEqual(fullRegCalls);
    const renderedReg = markdownText(text(compactReg));
    expect(renderedReg).toContain(`splitPlan.callCount: ${fullRegCalls.length}`);
    for (const group of regErr.splitPlan.groups)
      expect(text(compactReg)).toContain(`\`${JSON.stringify(group)}\``);

    // 11-site deferred default solar_pv climatology comparison on canvas-count exhaustion (#58 + #65)
    const sites = Array.from({ length: 11 }, (_, i) => ({
      latitude: 30 + i,
      longitude: -100 - i,
      label: `site ${i + 1}`,
    }));
    const cmpArgs = { locations: sites };
    const fullCmp = await settle(runToolContract(compareLocationsTool, cmpArgs), 35_000);
    const fullCmpCalls = (
      fullCmp.structuredContent as { error: { data: { calls: Record<string, unknown>[] } } }
    ).error.data.calls;
    expect(fullCmpCalls.length).toBeGreaterThan(1);
    const compactCmp = await settle(
      runToolContract(compareLocationsTool, { ...cmpArgs, compactSplit: true }),
      35_000,
    );
    const cmpErr = (
      compactCmp.structuredContent as {
        error: {
          data: {
            reason: string;
            calls?: unknown;
            splitPlan: SplitPlan;
            deferredLocations: unknown[];
            recovery: { hint: string };
          };
        };
      }
    ).error.data;
    expect(cmpErr.reason).toBe('canvas_capacity_exhausted');
    expect(cmpErr.calls).toBeUndefined();
    expect(cmpErr.deferredLocations).toStrictEqual(sites.slice(9));
    expect(cmpErr.recovery.hint).toContain('Input locations 10–11 were not compared');
    expect(cmpErr.recovery.hint).not.toContain('CANVAS_PROVIDER_TYPE=duckdb');
    const expandedCmp = expandSplitPlan(cmpErr.splitPlan);
    expect(expandedCmp).toEqual(fullCmpCalls);
    for (const call of expandedCmp) {
      const res = await settle(
        runToolContract(compareLocationsTool, { ...cmpArgs, ...call }),
        35_000,
      );
      expect(res.isError).not.toBe(true);
      expect(res.structuredContent).toMatchObject({ dataset: null });
    }
  });

  it('strips compactSplit from request echoes and normalizes boolean/string/blank/null inputs across all four producers', async () => {
    fixture = await nativeFixture(false);
    fake = fakePower(['T2M', 'ALLSKY_SFC_SW_DWN']);
    vi.useFakeTimers(FAKE_TIMERS);
    source = initPowerService({
      fetch: fake.fetch,
      config: { maxCanvasesPerProcess: 8, dataframeDropEnabled: false },
    });

    const producers = [
      {
        def: getTimeseriesTool,
        base: {
          temporalResolution: 'daily',
          latitude: 47.6,
          longitude: -122.3,
          startDate: '2024-01-01',
          endDate: '2024-01-02',
          selection: { mode: 'parameters', parameters: ['T2M'] },
        },
      },
      {
        def: getClimatologyTool,
        base: {
          latitude: 42.02,
          longitude: -93.62,
          selection: { mode: 'parameters', parameters: ['T2M'] },
        },
      },
      {
        def: getRegionTool,
        base: {
          temporalResolution: 'climatology',
          latitudeMin: 40,
          latitudeMax: 42,
          longitudeMin: -122,
          longitudeMax: -120,
          parameter: 'ALLSKY_SFC_SW_DWN',
        },
      },
      {
        def: compareLocationsTool,
        base: {
          temporalResolution: 'climatology',
          locations: [
            { latitude: 40, longitude: -100, label: 'a' },
            { latitude: 42, longitude: -100, label: 'b' },
          ],
          selection: { mode: 'parameters', parameters: ['T2M'] },
        },
      },
    ];

    const runRaw = (def: Parameters<typeof runToolContract>[0], input: unknown) =>
      runToolContract(def, input as never);
    for (const { def, base } of producers) {
      expect(def.description, def.name).toContain('compactSplit');
      expect(def.errors?.find((e) => e.reason === 'canvas_required')?.recovery, def.name).toContain(
        'compactSplit',
      );
      expect(
        def.errors?.find((e) => e.reason === 'canvas_capacity_exhausted')?.recovery,
        def.name,
      ).toContain('compactSplit');

      for (const val of [true, false, 'true', 'false', '', null]) {
        const res = await settle(runRaw(def, { ...base, compactSplit: val }));
        expect(res.isError, `${def.name} compactSplit=${JSON.stringify(val)}`).not.toBe(true);
        const sc = res.structuredContent as { request: Record<string, unknown> };
        expect(sc.request, def.name).not.toHaveProperty('compactSplit');
      }

      const invalid = await runRaw(def, { ...base, compactSplit: ' ' });
      expect(invalid.isError, `${def.name} whitespace compactSplit`).toBe(true);
      expect(invalid.structuredContent).toMatchObject({
        error: { data: { reason: 'invalid_arguments' } },
      });
    }

    // Staged call also strips compactSplit from provenance envelope
    const staged = await settle(
      runRaw(getTimeseriesTool, {
        temporalResolution: 'monthly',
        latitude: 40,
        longitude: 116,
        startYear: 1984,
        endYear: 2025,
        selection: { mode: 'parameters', parameters: ['ALLSKY_SFC_SW_DWN'] },
        compactSplit: true,
      }),
    );
    expect(staged.isError).not.toBe(true);
    const stagedOut = staged.structuredContent as {
      request: Record<string, unknown>;
      dataset: { canvas_id: string; table: string };
    };
    expect(stagedOut.request).not.toHaveProperty('compactSplit');
    const described = await fixture.service.describe(
      stagedOut.dataset.canvas_id,
      { table: stagedOut.dataset.table },
      fixture.ctx,
    );
    expect(described.tables[0]?.provenance.envelope.request).not.toHaveProperty('compactSplit');
  });

  it('keeps canvas-count reservation atomic across concurrent oversized staging calls', async () => {
    fixture = await nativeFixture(false, { maxCanvasesPerProcess: 1, maxCanvasesPerTenant: 1 });
    const [a, b] = await Promise.allSettled([
      fixture.service.present(dataset(), undefined, fixture.ctx, 'nasa_power_get_timeseries', {
        compactSplit: true,
      }),
      fixture.service.present(dataset(), undefined, fixture.ctx, 'nasa_power_get_timeseries', {
        compactSplit: true,
      }),
    ]);
    const fulfilled = [a, b].filter((r) => r.status === 'fulfilled');
    const rejected = [a, b].filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]!.reason).toMatchObject({
      data: { reason: 'canvas_capacity_exhausted' },
    });
    expect(fixture.canvas.countForTenant(fixture.ctx)).toBe(1);
  });
});
