/** @fileoverview Native staging, isolation and workload contracts. @module tests/services/canvas/canvas-service */
import { readFile } from 'node:fs/promises';
import type { Context } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import {
  createInMemoryStorage,
  createMockContext,
  getEnrichment,
} from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { POWER_LIMITS } from '@/config/server-config.js';
import { ComparisonOutputSchema } from '@/mcp-server/tools/definitions/comparison-contracts.js';
import { canvasError } from '@/services/canvas/errors.js';
import { formatFaithfully } from '@/services/canvas/format.js';
import {
  type CanvasService,
  CompactProvenanceSchema,
  composeNotices,
  createCanvasService,
  DescribedTableSchema,
  type ProducerLease,
  ProvenanceSchema,
} from '@/services/canvas/index.js';
import { PRODUCER_CAP_BYTES } from '@/services/canvas/producer-estimate.js';
import { normalizePoint, PointPayloadSchema } from '@/services/power/normalize.js';
import { aliasMembership } from '@/services/power/presets.js';
import { PowerRequestSchema } from '@/services/power/types.js';
import { dataset, nativeFixture } from './fixture.js';

async function capturedComparison() {
  return ComparisonOutputSchema.omit({ rowCount: true, dataset: true }).parse(
    JSON.parse(
      await readFile(new URL('../../fixtures/comparison-full.json', import.meta.url), 'utf8'),
    ),
  );
}

async function widePoint(parameters: string[]) {
  const payload = PointPayloadSchema.parse(
    JSON.parse(
      await readFile(new URL('../../fixtures/hour-wide-climatology.json', import.meta.url), 'utf8'),
    ),
  );
  const keep = new Set(
    Object.keys(payload.properties.parameter).filter((code) =>
      parameters.some(
        (selected) => code === selected || aliasMembership(selected)?.(code) === true,
      ),
    ),
  );
  payload.properties.parameter = Object.fromEntries(
    Object.entries(payload.properties.parameter).filter(([code]) => keep.has(code)),
  );
  return normalizePoint(
    payload,
    PowerRequestSchema.parse({
      latitude: 41.9,
      longitude: -93.6,
      temporalResolution: 'climatology',
      selection: { mode: 'parameters', parameters },
    }),
    {
      endpointUrl: 'https://power.larc.nasa.gov/',
      fetchedAt: '2026-10-29T00:00:00Z',
      cacheHit: false,
    },
  );
}

function oversizedRegionalDataset() {
  const base = dataset(365);
  const summaries = base.rows.map((row) => ({
    parameter: 'T2M',
    periodKey: row.periodKey,
    periodKind: row.periodKind,
    units: 'C',
    validCellCount: row.T2M === null ? 0 : 3,
    missingCellCount: row.T2M === null ? 3 : 0,
    min: typeof row.T2M === 'number' ? row.T2M : null,
    mean: typeof row.T2M === 'number' ? row.T2M : null,
    max: typeof row.T2M === 'number' ? row.T2M : null,
  }));
  return {
    ...base,
    cellCount: 3,
    request: {
      latitudeMin: 45,
      latitudeMax: 47,
      longitudeMin: -123,
      longitudeMax: -121,
      parameter: 'T2M',
      temporalResolution: 'daily' as const,
      startDate: '2024-01-01',
      endDate: '2024-12-30',
    },
    summaries,
    rows: base.rows.flatMap((row) =>
      [0, 1, 2].map((cell) => ({ ...row, cellId: `cell_${cell}`, latitude: 45 + cell })),
    ),
  };
}

describe('CanvasService with DuckDB', () => {
  let fixture: Awaited<ReturnType<typeof nativeFixture>>;
  beforeEach(async () => {
    fixture = await nativeFixture();
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await fixture.close();
  });
  const source = 'nasa_power_get_timeseries';
  async function stage() {
    return fixture.service.present(dataset(), undefined, fixture.ctx, source);
  }

  it('keeps small and empty results inline without acquiring a canvas', async () => {
    for (const count of [0, 1]) {
      const data = dataset(count);
      expect(await fixture.service.present(data, undefined, fixture.ctx, source)).toEqual({
        ...data,
        rowCount: count,
        dataset: null,
      });
    }
    expect(fixture.canvas.countForTenant(fixture.ctx)).toBe(0);
  });
  it('stages every row with explicit scientific types and whole-row preview', async () => {
    const data = dataset();
    const result = await stage();
    expect(result.rowCount).toBe(400);
    expect(result.rows.length).toBeGreaterThan(0);
    expect(result.rows.length).toBeLessThan(400);
    expect(result.rows).toEqual(data.rows.slice(0, result.rows.length));
    expect(JSON.stringify(result.rows).length).toBeLessThanOrEqual(POWER_LIMITS.inlineCharacters);
    const handle = result.dataset!;
    expect(handle.rowCount).toBe(400);
    const described = await fixture.service.describe(handle.canvas_id, {}, fixture.ctx);
    expect(described.tables).toHaveLength(1);
    expect(described.tables[0]?.columns).toEqual(
      expect.arrayContaining([
        { name: 'year', type: 'INTEGER', nullable: true },
        { name: 'month', type: 'INTEGER', nullable: true },
        { name: 'hour', type: 'INTEGER', nullable: true },
        { name: 'periodKey', type: 'VARCHAR', nullable: false },
        { name: 'periodKind', type: 'VARCHAR', nullable: false },
      ]),
    );
    expect(described.tables[0]).toMatchObject({
      rowCount: 400,
      columns: expect.arrayContaining([
        { name: 'T2M', type: 'DOUBLE', nullable: true, units: 'C', valueKind: 'number' },
        {
          name: 'ORT',
          type: 'VARCHAR',
          nullable: true,
          units: 'direction',
          valueKind: 'orientation',
        },
      ]),
      provenance: {
        sourceTool: source,
        envelope: { metadata: data.metadata, parameters: data.parameters },
      },
    });
    const queried = await fixture.service.query(
      handle.canvas_id,
      { sql: `SELECT T2M, ORT FROM ${handle.table} WHERE T2M > 0 ORDER BY T2M`, rowLimit: 1000 },
      fixture.ctx,
    );
    expect(queried.rows).toHaveLength(200);
    expect(queried.rows[0]).toEqual({ T2M: 200.125, ORT: 'south | ``` facing' });
    expect(queried.rows.at(-1)?.T2M).toBe(399.125);
  });
  it('mints a fresh token on every omitted-token spill, and reuses only explicit tokens', async () => {
    const one = (await stage()).dataset!;
    const two = (await stage()).dataset!;
    expect(one.canvas_id).not.toBe(two.canvas_id);
    const another = await fixture.service.present(dataset(), one.canvas_id, fixture.ctx, source);
    expect(another.dataset?.canvas_id).toBe(one.canvas_id);
    expect((await fixture.service.describe(one.canvas_id, {}, fixture.ctx)).tables).toHaveLength(2);
    expect((await fixture.service.describe(two.canvas_id, {}, fixture.ctx)).tables).toHaveLength(1);
    await expect(
      fixture.service.query(two.canvas_id, { sql: `SELECT * FROM ${one.table}` }, fixture.ctx),
    ).rejects.toMatchObject({ data: { reason: 'missing_table' } });
  });
  it('stages comparison label as VARCHAR without coercing caller text', async () => {
    const data = dataset();
    const rows = data.rows.map((row) => ({ ...row, label: 'site | north\n``` literal' }));
    const result = await fixture.service.present(
      { ...data, rows },
      undefined,
      fixture.ctx,
      'nasa_power_compare_locations',
    );
    const handle = result.dataset!;
    expect(
      (await fixture.service.describe(handle.canvas_id, {}, fixture.ctx)).tables[0]?.columns,
    ).toEqual(expect.arrayContaining([{ name: 'label', type: 'VARCHAR', nullable: true }]));
    expect(
      (
        await fixture.service.query(
          handle.canvas_id,
          { sql: `SELECT label FROM ${handle.table} LIMIT 1` },
          fixture.ctx,
        )
      ).rows,
    ).toEqual([{ label: 'site | north\n``` literal' }]);
  });
  it('requires a valid explicit capability under auth none and rejects wrong tenants uniformly', async () => {
    const handle = (await stage()).dataset!;
    const stranger = { ...fixture.ctx, tenantId: 'authenticated-other-tenant' };
    for (const ctx of [fixture.ctx, stranger]) {
      await expect(fixture.service.describe('abcdefghij', {}, ctx)).rejects.toMatchObject({
        data: { reason: 'canvas_not_found', recovery: { hint: expect.any(String) } },
      });
    }
    await expect(fixture.service.describe(handle.canvas_id, {}, stranger)).rejects.toMatchObject({
      data: { reason: 'canvas_not_found' },
    });
    await expect(
      fixture.service.present(dataset(), handle.canvas_id, stranger, source),
    ).rejects.toMatchObject({ data: { reason: 'canvas_not_found' } });
    expect(
      (
        await fixture.service.describe(
          handle.canvas_id,
          {},
          { ...fixture.ctx, requestId: 'another-anonymous-request' },
        )
      ).tables,
    ).toHaveLength(1);
  });
  it('caps SQL rows accurately and returns an exact empty result beyond the end', async () => {
    const handle = (await stage()).dataset!;
    expect(
      await fixture.service.query(
        handle.canvas_id,
        { sql: `SELECT T2M FROM ${handle.table}`, rowLimit: 2 },
        fixture.ctx,
      ),
    ).toMatchObject({
      rows: expect.any(Array),
      shownCount: 2,
      truncated: true,
      countSemantics: 'materialized_prefix',
    });
    expect(
      await fixture.service.query(
        handle.canvas_id,
        { sql: `SELECT T2M FROM ${handle.table} OFFSET 400` },
        fixture.ctx,
      ),
    ).toMatchObject({
      rows: [],
      rowCount: 0,
      shownCount: 0,
      truncated: false,
      countSemantics: 'exact',
    });
    const all = await fixture.service.query(
      handle.canvas_id,
      { sql: `SELECT * FROM ${handle.table} ORDER BY CAST(periodKey AS INTEGER)`, rowLimit: 1000 },
      fixture.ctx,
    );
    expect(all).toMatchObject({
      rowCount: 400,
      shownCount: 400,
      truncated: false,
      countSemantics: 'exact',
    });
    expect(all.rows).toEqual(dataset().rows);
  });
  it('passes the caller signal to the native describe, which rejects as cancelled', async () => {
    const handle = (await stage()).dataset!;
    const controller = new AbortController();
    const describe = fixture.provider.describe.bind(fixture.provider);
    vi.spyOn(fixture.provider, 'describe').mockImplementationOnce(async (...args) => {
      controller.abort();
      return describe(...args);
    });
    await expect(
      fixture.service.describe(handle.canvas_id, {}, { ...fixture.ctx, signal: controller.signal }),
    ).rejects.toMatchObject({ data: { reason: 'cancelled' } });
  });
  it('stops a whole-canvas describe between tables once the caller aborts', async () => {
    const handle = (await stage()).dataset!;
    await fixture.service.present(dataset(), handle.canvas_id, fixture.ctx, source);
    const controller = new AbortController();
    const get = fixture.storage.get.bind(fixture.storage);
    /** Every provenance read completes, as one already under way does; the first aborts the caller. */
    const read = vi.spyOn(fixture.storage, 'get').mockImplementation(async (key, context) => {
      const provenance = await get(key, context);
      controller.abort();
      return provenance;
    });
    await expect(
      fixture.service.describe(handle.canvas_id, {}, { ...fixture.ctx, signal: controller.signal }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(read).toHaveBeenCalledTimes(1);
  });
  it('aborts a query still running at the query deadline', async () => {
    const handle = (await stage()).dataset!;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      /** `AbortSignal.timeout` runs on the real clock; this one fires on the fake clock instead. */
      vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
        const controller = new AbortController();
        setTimeout(
          () => controller.abort(new DOMException('The operation timed out.', 'TimeoutError')),
          ms,
        );
        return controller.signal;
      });
      const query = fixture.provider.query.bind(fixture.provider);
      const reached = Promise.withResolvers<AbortSignal | undefined>();
      /** A native query that runs until its signal aborts, then ends as the engine ends one. */
      vi.spyOn(fixture.provider, 'query').mockImplementationOnce(async (...args) => {
        const signal = args[3]?.signal;
        reached.resolve(signal);
        await new Promise((resolve) => signal?.addEventListener('abort', resolve, { once: true }));
        return query(...args);
      });
      const outcome = fixture.service
        .query(handle.canvas_id, { sql: `SELECT T2M FROM ${handle.table}` }, fixture.ctx)
        .catch((error: unknown) => error);
      const signal = await reached.promise;
      await vi.advanceTimersByTimeAsync(POWER_LIMITS.queryMs - 1);
      expect(signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(signal?.aborted).toBe(true);
      expect(await outcome).toMatchObject({ data: { reason: 'cancelled' } });
    } finally {
      vi.useRealTimers();
    }
  });
  it.each([
    ['SELECT FROM', 'invalid_sql'],
    ['SELECT missing_column FROM TABLE_NAME', 'invalid_sql'],
    ['SELECT * FROM absent_table', 'missing_table'],
    ['SELECT 1; SELECT 2', 'multi_statement'],
    ['DROP TABLE TABLE_NAME', 'non_select_statement'],
    ['SELECT * FROM information_schema.tables', 'system_catalog_access'],
    ["SELECT current_setting('memory_limit')", 'denied_function'],
    ["SELECT * FROM read_csv('/etc/passwd')", 'denied_function'],
    ["SELECT * FROM '/etc/passwd'", 'sql_read_only'],
    ['SELECT CAST(ORT AS INTEGER) FROM TABLE_NAME WHERE ORT IS NOT NULL', 'sql_execution_error'],
  ])('classifies unsafe or invalid SQL: %s', async (sql, reason) => {
    const handle = (await stage()).dataset!;
    await expect(
      fixture.service.query(
        handle.canvas_id,
        { sql: sql.replaceAll('TABLE_NAME', handle.table) },
        fixture.ctx,
      ),
    ).rejects.toMatchObject({ data: { reason, recovery: { hint: expect.any(String) } } });
  });
  it('drops only the named table idempotently and removes its provenance', async () => {
    const handle = (await stage()).dataset!;
    const retained = (
      await fixture.service.present(dataset(), handle.canvas_id, fixture.ctx, source)
    ).dataset!;
    expect(
      await fixture.service.drop(handle.canvas_id, { table: handle.table }, fixture.ctx),
    ).toMatchObject({ dropped: true });
    expect(
      await fixture.service.drop(handle.canvas_id, { table: handle.table }, fixture.ctx),
    ).toMatchObject({ dropped: false });
    expect(
      (await fixture.service.describe(handle.canvas_id, {}, fixture.ctx)).tables.map(
        (item) => item.table,
      ),
    ).toEqual([retained.table]);
    await expect(
      fixture.service.describe(handle.canvas_id, { table: handle.table }, fixture.ctx),
    ).rejects.toMatchObject({ data: { reason: 'missing_table' } });
    await expect(
      fixture.service.drop('abcdefghij', { table: handle.table }, fixture.ctx),
    ).rejects.toMatchObject({
      data: {
        reason: 'canvas_not_found',
        recovery: { hint: 'The canvas has expired or is absent; there is nothing left to remove.' },
      },
    });
  });
  it('retains table TTL through describe, slides it on query, and reconciles expired metadata', async () => {
    const handle = (await stage()).dataset!;
    const first = await fixture.service.describe(handle.canvas_id, {}, fixture.ctx);
    fixture.advance(10 * 60_000);
    expect(
      (await fixture.service.describe(handle.canvas_id, {}, fixture.ctx)).tables[0]?.expiresAt,
    ).toBe(first.tables[0]?.expiresAt);
    await fixture.service.query(
      handle.canvas_id,
      { sql: `SELECT T2M FROM ${handle.table} LIMIT 1` },
      fixture.ctx,
    );
    expect(
      Date.parse(
        (await fixture.service.describe(handle.canvas_id, {}, fixture.ctx)).tables[0]!.expiresAt!,
      ),
    ).toBeGreaterThan(Date.parse(first.tables[0]!.expiresAt!));
    fixture.advance(POWER_LIMITS.tableTtlMs + 1);
    await fixture.registry.sweep();
    await fixture.service.reconcile();
    await expect(fixture.service.describe(handle.canvas_id, {}, fixture.ctx)).rejects.toMatchObject(
      { data: { reason: 'canvas_not_found' } },
    );
    fixture.advance(POWER_LIMITS.canvasAbsoluteTtlMs);
    await fixture.service.reconcile();
    await expect(fixture.service.describe(handle.canvas_id, {}, fixture.ctx)).rejects.toMatchObject(
      { data: { reason: 'canvas_not_found' } },
    );
  });
  it('enforces table and tenant canvas caps without evicting live tables', async () => {
    const handle = (await stage()).dataset!;
    for (let i = 1; i < POWER_LIMITS.tablesPerCanvas; i++)
      await fixture.service.present(dataset(), handle.canvas_id, fixture.ctx, source);
    await expect(
      fixture.service.present(dataset(), handle.canvas_id, fixture.ctx, source),
    ).rejects.toMatchObject({ data: { reason: 'canvas_capacity_exhausted', retryable: true } });
    for (let i = 1; i < POWER_LIMITS.canvasesPerTenant; i++) await stage();
    await expect(stage()).rejects.toMatchObject({ data: { reason: 'canvas_capacity_exhausted' } });
    expect((await fixture.service.describe(handle.canvas_id, {}, fixture.ctx)).tables).toHaveLength(
      8,
    );
  });
  it.each([false, true])(
    'offers only available canvas-count recovery when drop is %s and still carries rowCount, inlineRows and calls: []',
    async (dropEnabled) => {
      await fixture.close();
      fixture = await nativeFixture(dropEnabled);
      for (let i = 0; i < POWER_LIMITS.canvasesPerTenant; i++) await stage();
      const refusal = await stage().catch((error: McpError) => error);
      expect(refusal).toMatchObject({
        code: JsonRpcErrorCode.RateLimited,
        data: {
          reason: 'canvas_capacity_exhausted',
          retryable: true,
          rowCount: 400,
          inlineRows: expect.any(Number),
          calls: [],
          recovery: {
            hint: dropEnabled
              ? 'Reuse an explicit live canvas_id, drop all tables from a canvas, or wait for canvas expiry.'
              : 'Reuse an explicit live canvas_id, or wait for canvas expiry.',
          },
        },
      });
      expect((refusal as McpError).message).toMatch(
        /\nrowCount: 400\ninlineRows: \d+\ncalls: \[\]$/,
      );
    },
  );

  it('composes unique non-empty trimmed notices in order', () => {
    expect(composeNotices()).toBeUndefined();
    expect(composeNotices(undefined, '', '   ')).toBeUndefined();
    expect(composeNotices('  First notice. ', undefined, 'Second notice.', 'First notice.')).toBe(
      'First notice. Second notice.',
    );
  });

  it('counts splitNotice in split planning while excluding non-persistent notice from split sizing', async () => {
    const disabled = createCanvasService({
      storage: fixture.storage,
      config: { maxCanvasesPerProcess: 8, dataframeDropEnabled: false },
    });
    const seenOutputs: object[] = [];
    const customSplit = (fits: (output: object) => boolean) => {
      const probe = { probe: true };
      fits(probe);
      return { inlineRows: 10, calls: [{ startDate: '2024-01-01', endDate: '2024-01-02' }] };
    };
    const originalFits = (disabled as unknown as { fits(o: object): boolean }).fits.bind(disabled);
    vi.spyOn(disabled as unknown as { fits(o: object): boolean }, 'fits').mockImplementation(
      (output: object) => {
        if ('probe' in output) seenOutputs.push(output);
        return originalFits(output);
      },
    );
    try {
      const refusal = await disabled
        .present(dataset(), undefined, fixture.ctx, source, {
          split: customSplit,
          notice: 'Deferral notice.',
          splitNotice: 'Persistent data notice.',
        })
        .catch((error: McpError) => error);
      expect(refusal).toMatchObject({
        data: {
          reason: 'canvas_required',
          recovery: { hint: expect.stringContaining('Deferral notice.') },
        },
      });
      expect(seenOutputs).toEqual([{ probe: true, notice: 'Persistent data notice.' }]);

      seenOutputs.length = 0;
      const noSplitNotice = await disabled
        .present(dataset(), undefined, fixture.ctx, source, {
          split: customSplit,
          notice: 'Deferral only.',
        })
        .catch((error: McpError) => error);
      expect(noSplitNotice).toMatchObject({
        data: {
          reason: 'canvas_required',
          recovery: { hint: expect.stringContaining('Deferral only.') },
        },
      });
      expect(seenOutputs).toEqual([{ probe: true }]);
    } finally {
      await disabled.shutdown();
    }
  });

  it('verifies canvas tokens pre-fetch without rejecting for busy or table cap', async () => {
    const handle = (await stage()).dataset!;
    await expect(
      fixture.service.verifyCanvasToken(undefined, fixture.ctx),
    ).resolves.toBeUndefined();
    await expect(
      fixture.service.verifyCanvasToken(handle.canvas_id, fixture.ctx),
    ).resolves.toBeUndefined();
    await expect(
      fixture.service.verifyCanvasToken('abcdefghij', fixture.ctx),
    ).rejects.toMatchObject({ data: { reason: 'canvas_not_found' } });
    await expect(
      fixture.service.verifyCanvasToken(handle.canvas_id, createMockContext({ tenantId: 'other' })),
    ).rejects.toMatchObject({ data: { reason: 'canvas_not_found' } });

    // Fill to table cap: pre-fetch verify still passes and neither verify nor inline fallback slides TTL
    for (let i = 1; i < POWER_LIMITS.tablesPerCanvas; i++)
      await fixture.service.present(dataset(), handle.canvas_id, fixture.ctx, source);
    fixture.advance(20 * 60_000);
    await expect(
      fixture.service.verifyCanvasToken(handle.canvas_id, fixture.ctx),
    ).resolves.toBeUndefined();
    const fallbackCtx = createMockContext();
    const fallback = await fixture.service.present(
      dataset(2),
      handle.canvas_id,
      fallbackCtx,
      source,
    );
    expect(fallback).toMatchObject({ rowCount: 2, dataset: null });
    expect(getEnrichment(fallbackCtx)?.notice).toContain('without staging');

    // Sliding-TTL expiry still triggers on original schedule (pre-sweep), proving TTL did not slide
    fixture.advance(POWER_LIMITS.canvasTtlMs - 20 * 60_000 + 1);
    await expect(
      fixture.service.verifyCanvasToken(handle.canvas_id, fixture.ctx),
    ).rejects.toMatchObject({ data: { reason: 'canvas_not_found' } });
    await expect(fixture.service.describe(handle.canvas_id, {}, fixture.ctx)).rejects.toMatchObject(
      { data: { reason: 'canvas_not_found' } },
    );

    // Absolute-cap expiry caught pre-sweep even when real reads slide TTL within the cap
    const absHandle = (await stage()).dataset!;
    for (let elapsed = 0; elapsed < POWER_LIMITS.canvasAbsoluteTtlMs; elapsed += 30 * 60_000) {
      fixture.advance(30 * 60_000);
      if (elapsed + 30 * 60_000 < POWER_LIMITS.canvasAbsoluteTtlMs) {
        await fixture.service.describe(absHandle.canvas_id, {}, fixture.ctx);
      }
    }
    fixture.advance(1);
    await expect(
      fixture.service.verifyCanvasToken(absHandle.canvas_id, fixture.ctx),
    ).rejects.toMatchObject({ data: { reason: 'canvas_not_found' } });

    // External provider destruction is caught pre-sweep without touching CanvasRegistry
    const destroyedHandle = (await stage()).dataset!;
    await fixture.provider.destroyCanvas(destroyedHandle.canvas_id, fixture.ctx);
    await expect(
      fixture.service.verifyCanvasToken(destroyedHandle.canvas_id, fixture.ctx),
    ).rejects.toMatchObject({ data: { reason: 'canvas_not_found' } });

    // Column metadata omits own `units` key when parameter has no units
    const unitless = dataset();
    unitless.parameters = [
      { code: 'T2M', valueKind: 'number', extra: {} },
      { code: 'ORT', units: 'direction', valueKind: 'orientation', extra: {} },
    ];
    const unitlessHandle = (await fixture.service.present(unitless, undefined, fixture.ctx, source))
      .dataset!;
    const t2mColumn = unitlessHandle.columns.find((col) => col.name === 'T2M');
    expect(t2mColumn).toBeDefined();
    expect(Object.hasOwn(t2mColumn!, 'units')).toBe(false);

    // Already aborted signal rejects with AbortError
    const controller = new AbortController();
    controller.abort();
    await expect(
      fixture.service.verifyCanvasToken(handle.canvas_id, {
        ...fixture.ctx,
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('handles #55 inline-with-canvas_id edge cases: 0 rows, >40k handle fallback, busy, preview fallback, mid-fetch expiry, and abort', async () => {
    const seed = (await stage()).dataset!;

    // 1. 0 rows -> returns inline with dataset null and notice (never dataset_limit)
    const emptyCtx = createMockContext();
    const emptyOut = await fixture.service.present(dataset(0), seed.canvas_id, emptyCtx, source, {
      notice: 'Base notice.',
    });
    expect(emptyOut).toMatchObject({ rowCount: 0, rows: [], dataset: null });
    expect(getEnrichment(emptyCtx)?.notice).toContain('Base notice.');
    expect(getEnrichment(emptyCtx)?.notice).toContain('0 rows');

    // 2. Full rows + handle > 40k, but 1..20 preview + handle <= 40k -> stages with preview
    const small50 = dataset(50);
    const measure = (value: object) =>
      Math.max(
        JSON.stringify(value).length,
        formatFaithfully(value).reduce((sum, block) => sum + block.text.length, 0),
      );
    const inlineSize = measure({ ...small50, rowCount: 50, dataset: null });
    const padPreview = 40_000 - inlineSize - 200;
    const tightForAllRows = {
      ...small50,
      metadata: { ...small50.metadata, pad: 'x'.repeat(padPreview) },
    };
    expect(measure({ ...tightForAllRows, rowCount: 50, dataset: null })).toBeLessThanOrEqual(
      40_000,
    );
    const previewStaged = await fixture.service.present(
      tightForAllRows,
      seed.canvas_id,
      createMockContext(),
      source,
    );
    expect(previewStaged.dataset).toMatchObject({ canvas_id: seed.canvas_id, rowCount: 50 });
    expect(previewStaged.rows.length).toBeGreaterThan(0);
    expect(previewStaged.rows.length).toBeLessThan(50);
    expect(previewStaged.rows.length).toBeLessThanOrEqual(20);

    // 3. Even 1 row + handle > 40k -> returns complete inline rows with dataset null and notice
    const oneRow = dataset(1);
    const oneInlineSize = measure({ ...oneRow, rowCount: 1, dataset: null });
    const nearCap = {
      ...oneRow,
      metadata: { ...oneRow.metadata, pad: 'x'.repeat(40_000 - oneInlineSize - 50) },
    };
    expect(measure({ ...nearCap, rowCount: 1, dataset: null })).toBeLessThanOrEqual(40_000);
    const budgetCtx = createMockContext();
    const budgetOut = await fixture.service.present(nearCap, seed.canvas_id, budgetCtx, source);
    expect(budgetOut).toMatchObject({ rowCount: 1, rows: nearCap.rows, dataset: null });
    expect(getEnrichment(budgetCtx)?.notice).toContain('without staging');

    // 4. Busy canvas on inline call -> returns complete inline with dataset null and notice
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const origQuery = fixture.provider.query.bind(fixture.provider);
    vi.spyOn(fixture.provider, 'query').mockImplementationOnce(async (...args) => {
      entered.resolve();
      await release.promise;
      return origQuery(...args);
    });
    const inFlight = fixture.service.query(seed.canvas_id, { sql: 'SELECT 1' }, fixture.ctx);
    await entered.promise;
    try {
      await expect(
        fixture.service.verifyCanvasToken(seed.canvas_id, fixture.ctx),
      ).resolves.toBeUndefined();
      const busyCtx = createMockContext();
      const busyOut = await fixture.service.present(dataset(2), seed.canvas_id, busyCtx, source, {
        notice: 'Caller notice.',
      });
      expect(busyOut).toMatchObject({ rowCount: 2, dataset: null });
      expect(getEnrichment(busyCtx)?.notice).toContain('Caller notice.');
      expect(getEnrichment(busyCtx)?.notice).toContain('busy');
    } finally {
      release.resolve();
      await inFlight;
    }

    // 5. Cancellation during staging on inline call rethrows AbortError (never degrades!)
    const abortCtrl = new AbortController();
    const origReg = fixture.provider.registerTable.bind(fixture.provider);
    vi.spyOn(fixture.provider, 'registerTable').mockImplementationOnce(async (...args) => {
      abortCtrl.abort();
      return origReg(...args);
    });
    await expect(
      fixture.service.present(
        dataset(2),
        seed.canvas_id,
        createMockContext({ signal: abortCtrl.signal }),
        source,
      ),
    ).rejects.toMatchObject({ name: 'AbortError' });

    // 6. Mid-fetch sliding-TTL expiry throws canvas_not_found even on 0-row result
    fixture.advance(POWER_LIMITS.canvasTtlMs + 1);
    await expect(
      fixture.service.present(dataset(0), seed.canvas_id, createMockContext(), source),
    ).rejects.toMatchObject({ data: { reason: 'canvas_not_found' } });
  });
  it('refuses disabled native staging and over-bound rows without partial success', async () => {
    const service = createCanvasService({
      storage: fixture.storage,
      config: { maxCanvasesPerProcess: 8, dataframeDropEnabled: false },
    });
    try {
      /** Without a split planner no call list exists, and the message still says so. */
      const refusal = await service
        .present(dataset(), undefined, fixture.ctx, source)
        .catch((error: McpError) => error);
      expect(refusal).toMatchObject({ data: { reason: 'canvas_required', calls: [] } });
      expect((refusal as McpError).message).toMatch(/\ninlineRows: \d+\ncalls: \[\]$/);
      await expect(service.describe('abcdefghij', {}, fixture.ctx)).rejects.toMatchObject({
        data: { reason: 'canvas_unavailable' },
      });
      await expect(service.drop('abcdefghij', { table: 'any' }, fixture.ctx)).rejects.toMatchObject(
        { message: 'Explicit dataframe removal is disabled.' },
      );
      const data = dataset(1);
      data.rows = Array(250001).fill(data.rows[0]);
      await expect(service.present(data, undefined, fixture.ctx, source)).rejects.toMatchObject({
        data: { reason: 'dataset_limit' },
      });
    } finally {
      await service.shutdown();
    }
  });

  it('emits actionable continuation notices on truncated queries and executes every continuation recipe on DuckDB (#64)', async () => {
    const handle = (await stage()).dataset!;

    // Default rowLimit (100) truncated
    const defaultCtx = createMockContext();
    const defaultRes = await fixture.service.query(
      handle.canvas_id,
      { sql: `SELECT periodKey, T2M FROM ${handle.table} ORDER BY CAST(periodKey AS INTEGER)` },
      defaultCtx,
    );
    expect(defaultRes).toMatchObject({ shownCount: 100, truncated: true });
    const defaultNotice = getEnrichment(defaultCtx)?.notice;
    expect(defaultNotice).toContain('ORDER BY');
    expect(defaultNotice).toContain('OFFSET 100');
    expect(defaultNotice).not.toContain('LIMIT 100 OFFSET 100');
    expect(defaultNotice).toContain('SELECT COUNT(*) FROM (unpaged_query)');
    expect(defaultNotice).not.toContain('<query>');
    expect(defaultNotice).toContain('trailing semicolon');
    expect(defaultNotice).toContain('-- comment');
    expect(defaultNotice).not.toContain('effective row limit');

    // Follow bare OFFSET recipe across multiple pages (175 rows, rowLimit: 50) -> truncated stays true through Hop 3
    const paged175 = (
      await fixture.service.present(dataset(175), handle.canvas_id, fixture.ctx, source)
    ).dataset!;
    const base175Sql = `SELECT periodKey, T2M FROM ${paged175.table} ORDER BY CAST(periodKey AS INTEGER)`;

    const hop1Ctx = createMockContext();
    const hop1 = await fixture.service.query(
      handle.canvas_id,
      { sql: base175Sql, rowLimit: 50 },
      hop1Ctx,
    );
    expect(hop1).toMatchObject({
      shownCount: 50,
      truncated: true,
      countSemantics: 'materialized_prefix',
    });
    expect(hop1.rows[0]?.periodKey).toBe('0');
    expect(hop1.rows.at(-1)?.periodKey).toBe('49');
    expect(getEnrichment(hop1Ctx)?.notice).toContain('OFFSET 50');
    expect(getEnrichment(hop1Ctx)?.notice).not.toContain('LIMIT 50 OFFSET 50');

    const hop2Ctx = createMockContext();
    const hop2 = await fixture.service.query(
      handle.canvas_id,
      { sql: `${base175Sql} OFFSET 50`, rowLimit: 50 },
      hop2Ctx,
    );
    expect(hop2).toMatchObject({
      shownCount: 50,
      truncated: true,
      countSemantics: 'materialized_prefix',
    });
    expect(hop2.rows[0]?.periodKey).toBe('50');
    expect(hop2.rows.at(-1)?.periodKey).toBe('99');
    expect(getEnrichment(hop2Ctx)?.notice).toContain('OFFSET by 50');

    const hop3Ctx = createMockContext();
    const hop3 = await fixture.service.query(
      handle.canvas_id,
      { sql: `${base175Sql} OFFSET 100`, rowLimit: 50 },
      hop3Ctx,
    );
    expect(hop3).toMatchObject({
      shownCount: 50,
      truncated: true,
      countSemantics: 'materialized_prefix',
    });
    expect(hop3.rows[0]?.periodKey).toBe('100');
    expect(hop3.rows.at(-1)?.periodKey).toBe('149');
    expect(getEnrichment(hop3Ctx)?.notice).toContain('OFFSET by 50');

    const hop4Ctx = createMockContext();
    const hop4 = await fixture.service.query(
      handle.canvas_id,
      { sql: `${base175Sql} OFFSET 150`, rowLimit: 50 },
      hop4Ctx,
    );
    expect(hop4).toMatchObject({ shownCount: 25, truncated: false, countSemantics: 'exact' });
    expect(hop4.rows[0]?.periodKey).toBe('150');
    expect(hop4.rows.at(-1)?.periodKey).toBe('174');
    expect(getEnrichment(hop4Ctx)?.notice).toBeUndefined();

    // Exact-multiple final page (100 rows, rowLimit: 50): Hop 2 returns 50 rows with truncated: false and no notice
    const exact100 = (
      await fixture.service.present(dataset(100), handle.canvas_id, fixture.ctx, source)
    ).dataset!;
    const exact100Sql = `SELECT periodKey, T2M FROM ${exact100.table} ORDER BY CAST(periodKey AS INTEGER)`;
    const exactP1Ctx = createMockContext();
    const exactP1 = await fixture.service.query(
      handle.canvas_id,
      { sql: exact100Sql, rowLimit: 50 },
      exactP1Ctx,
    );
    expect(exactP1).toMatchObject({
      shownCount: 50,
      truncated: true,
      countSemantics: 'materialized_prefix',
    });
    expect(getEnrichment(exactP1Ctx)?.notice).toContain('OFFSET 50');

    const exactP2Ctx = createMockContext();
    const exactP2 = await fixture.service.query(
      handle.canvas_id,
      { sql: `${exact100Sql} OFFSET 50`, rowLimit: 50 },
      exactP2Ctx,
    );
    expect(exactP2).toMatchObject({ shownCount: 50, truncated: false, countSemantics: 'exact' });
    expect(exactP2.rows[0]?.periodKey).toBe('50');
    expect(exactP2.rows.at(-1)?.periodKey).toBe('99');
    expect(getEnrichment(exactP2Ctx)?.notice).toBeUndefined();

    // OFFSET-only query: truncated, then advance OFFSET in place by shownCount (10 + 50 = 60) keeping truncated accurate
    const offsetCtx = createMockContext();
    const offsetP1 = await fixture.service.query(
      handle.canvas_id,
      {
        sql: `SELECT periodKey, T2M FROM ${handle.table} ORDER BY CAST(periodKey AS INTEGER) OFFSET 10`,
        rowLimit: 50,
      },
      offsetCtx,
    );
    expect(offsetP1.truncated).toBe(true);
    expect(offsetP1.rows[0]?.periodKey).toBe('10');
    expect(getEnrichment(offsetCtx)?.notice).toContain('OFFSET');
    const offsetP2 = await fixture.service.query(
      handle.canvas_id,
      {
        sql: `SELECT periodKey, T2M FROM ${handle.table} ORDER BY CAST(periodKey AS INTEGER) OFFSET 60`,
        rowLimit: 50,
      },
      createMockContext(),
    );
    expect(offsetP2).toMatchObject({
      shownCount: 50,
      truncated: true,
      countSemantics: 'materialized_prefix',
    });
    expect(offsetP2.rows[0]?.periodKey).toBe('60');

    // Outer LIMIT 120: advance OFFSET by 50 and respect overall LIMIT 120 (Page 2 LIMIT 70 OFFSET 50 -> truncated, final LIMIT 20 OFFSET 100 -> exact)
    const outerLimitCtx = createMockContext();
    const outerP1 = await fixture.service.query(
      handle.canvas_id,
      {
        sql: `SELECT periodKey, T2M FROM ${handle.table} ORDER BY CAST(periodKey AS INTEGER) LIMIT 120`,
        rowLimit: 50,
      },
      outerLimitCtx,
    );
    expect(outerP1).toMatchObject({ shownCount: 50, truncated: true });
    expect(getEnrichment(outerLimitCtx)?.notice).toContain('LIMIT');
    const outerP2 = await fixture.service.query(
      handle.canvas_id,
      {
        sql: `SELECT periodKey, T2M FROM ${handle.table} ORDER BY CAST(periodKey AS INTEGER) LIMIT 70 OFFSET 50`,
        rowLimit: 50,
      },
      createMockContext(),
    );
    expect(outerP2).toMatchObject({
      shownCount: 50,
      truncated: true,
      countSemantics: 'materialized_prefix',
    });
    expect(outerP2.rows[0]?.periodKey).toBe('50');
    const outerFinalCtx = createMockContext();
    const outerFinal = await fixture.service.query(
      handle.canvas_id,
      {
        sql: `SELECT periodKey, T2M FROM ${handle.table} ORDER BY CAST(periodKey AS INTEGER) LIMIT 20 OFFSET 100`,
        rowLimit: 50,
      },
      outerFinalCtx,
    );
    expect(outerFinal).toMatchObject({ shownCount: 20, truncated: false, countSemantics: 'exact' });
    expect(outerFinal.rows[0]?.periodKey).toBe('100');
    expect(outerFinal.rows.at(-1)?.periodKey).toBe('119');
    expect(getEnrichment(outerFinalCtx)?.notice).toBeUndefined();

    // Nested subquery with inner LIMIT: outer query has neither clause, so appending bare OFFSET 50 continues with truncated: true
    const nestedCtx = createMockContext();
    const nestedBaseSql = `SELECT * FROM (SELECT periodKey, T2M FROM ${handle.table} ORDER BY CAST(periodKey AS INTEGER) LIMIT 120) ORDER BY CAST(periodKey AS INTEGER)`;
    const nestedP1 = await fixture.service.query(
      handle.canvas_id,
      { sql: nestedBaseSql, rowLimit: 50 },
      nestedCtx,
    );
    expect(nestedP1).toMatchObject({ shownCount: 50, truncated: true });
    expect(getEnrichment(nestedCtx)?.notice).toContain('OFFSET 50');
    const nestedP2 = await fixture.service.query(
      handle.canvas_id,
      { sql: `${nestedBaseSql} OFFSET 50`, rowLimit: 50 },
      createMockContext(),
    );
    expect(nestedP2).toMatchObject({
      shownCount: 50,
      truncated: true,
      countSemantics: 'materialized_prefix',
    });
    expect(nestedP2.rows[0]?.periodKey).toBe('50');
    const nestedP3 = await fixture.service.query(
      handle.canvas_id,
      { sql: `${nestedBaseSql} OFFSET 100`, rowLimit: 50 },
      createMockContext(),
    );
    expect(nestedP3).toMatchObject({ shownCount: 20, truncated: false, countSemantics: 'exact' });
    expect(nestedP3.rows[0]?.periodKey).toBe('100');

    // Sizing recipe SELECT COUNT(*) FROM (unpaged_query) runs cleanly on DuckDB (plain SELECT and WITH CTE)
    const sized = await fixture.service.query(
      handle.canvas_id,
      { sql: `SELECT COUNT(*) AS total FROM (SELECT periodKey, T2M FROM ${handle.table})` },
      createMockContext(),
    );
    expect(sized).toMatchObject({
      shownCount: 1,
      truncated: false,
      countSemantics: 'exact',
    });
    expect(Number(sized.rows[0]?.total)).toBe(400);

    const sizedCte = await fixture.service.query(
      handle.canvas_id,
      {
        sql: `SELECT COUNT(*) AS total FROM (WITH subset AS (SELECT periodKey, T2M FROM ${handle.table} WHERE CAST(periodKey AS INTEGER) < 175) SELECT periodKey, T2M FROM subset ORDER BY CAST(periodKey AS INTEGER))`,
      },
      createMockContext(),
    );
    expect(sizedCte).toMatchObject({
      shownCount: 1,
      truncated: false,
      countSemantics: 'exact',
    });
    expect(Number(sizedCte.rows[0]?.total)).toBe(175);

    // Capped (1001) composes cap + continuation when truncated, cap-only when complete or empty
    const capTruncCtx = createMockContext();
    await fixture.service.query(
      handle.canvas_id,
      { sql: `SELECT a.T2M FROM ${handle.table} a CROSS JOIN ${handle.table} b`, rowLimit: 1001 },
      capTruncCtx,
    );
    const capTruncNotice = getEnrichment(capTruncCtx)?.notice;
    expect(capTruncNotice).toContain(
      'The effective row limit is 1000; larger requested limits are capped.',
    );
    expect(capTruncNotice).toContain('OFFSET 1000');
    expect(capTruncNotice).not.toContain('LIMIT 1000 OFFSET 1000');
    expect(capTruncNotice).toContain('SELECT COUNT(*) FROM (unpaged_query)');

    const capEmptyCtx = createMockContext();
    await fixture.service.query(
      handle.canvas_id,
      { sql: `SELECT T2M FROM ${handle.table} OFFSET 400`, rowLimit: 1001 },
      capEmptyCtx,
    );
    expect(getEnrichment(capEmptyCtx)?.notice).toBe(
      'The effective row limit is 1000; larger requested limits are capped.',
    );
  });

  it('compacts sibling provenance by explicit registration batch, handling order, identical calls, drops, TTL expiry and summaryDataset (#66)', async () => {
    const captured = await capturedComparison();
    const first = await fixture.service.presentComparison(
      captured,
      undefined,
      fixture.ctx,
      'nasa_power_compare_locations',
    );
    const canvasId = first.dataset!.canvas_id;
    const obs1 = first.dataset!.table;
    const buck1 = first.summaryDatasets!.buckets.table;
    const loc1 = first.summaryDatasets!.locations.table;

    // Two identical calls under a frozen clock stay separate registration groups
    const second = await fixture.service.presentComparison(
      captured,
      canvasId,
      fixture.ctx,
      'nasa_power_compare_locations',
    );
    const obs2 = second.dataset!.table;
    const buck2 = second.summaryDatasets!.buckets.table;
    const loc2 = second.summaryDatasets!.locations.table;

    // Force deterministic ordering where summary tables sort BEFORE their observation tables
    const origDescribe = fixture.provider.describe.bind(fixture.provider);
    vi.spyOn(fixture.provider, 'describe').mockImplementation(async (id, ctx, opts) => {
      const result = await origDescribe(id, ctx, opts);
      if (opts?.tableName) return result;
      const rank = [loc1, buck1, obs1, loc2, buck2, obs2];
      return [...result].sort((a, b) => rank.indexOf(a.name) - rank.indexOf(b.name));
    });

    const full = await fixture.service.describe(canvasId, {}, fixture.ctx);
    expect(full.tables.map((item) => item.table)).toEqual([loc1, buck1, obs1, loc2, buck2, obs2]);
    expect(full.tables[0]!.provenance.createdAt).toBe(full.tables[3]!.provenance.createdAt);
    expect(full.tables[0]!.provenance.envelope).toBeDefined();

    const compact = await fixture.service.describe(
      canvasId,
      { compactProvenance: true },
      fixture.ctx,
    );
    expect(compact.tables.map((item) => item.table)).toEqual(full.tables.map((item) => item.table));
    expect(compact.tables.map((item) => item.columns)).toEqual(
      full.tables.map((item) => item.columns),
    );

    const byName = new Map(compact.tables.map((entry) => [entry.table, entry.provenance]));
    expect(byName.get(obs1)).toEqual(full.tables.find((t) => t.table === obs1)!.provenance);
    expect(byName.get(obs2)).toEqual(full.tables.find((t) => t.table === obs2)!.provenance);
    for (const [summary, canonical] of [
      [loc1, obs1],
      [buck1, obs1],
      [loc2, obs2],
      [buck2, obs2],
    ] as const) {
      expect(byName.get(summary)).toEqual({
        sourceTool: 'nasa_power_compare_locations',
        createdAt: full.tables.find((t) => t.table === canonical)!.provenance.createdAt,
        sameAs: canonical,
      });
    }
    expect(JSON.stringify(compact).length).toBeLessThan(JSON.stringify(full).length * 0.5);

    // Explicit summary lookup keeps full provenance even when compactProvenance is true
    const explicit = await fixture.service.describe(
      canvasId,
      { table: loc1, compactProvenance: true },
      fixture.ctx,
    );
    expect(explicit.tables).toHaveLength(1);
    expect(explicit.tables[0]!.provenance.envelope).toEqual(
      full.tables.find((t) => t.table === loc1)!.provenance.envelope,
    );

    // Subsequent non-compact describe still returns full provenance (core.storage unchanged)
    const fullAgain = await fixture.service.describe(
      canvasId,
      { compactProvenance: false },
      fixture.ctx,
    );
    expect(fullAgain.tables.every((t) => t.provenance.envelope !== undefined)).toBe(true);

    // Strict union schema rejects a mixed object containing both envelope and sameAs
    const mixed = {
      ...full.tables[0]!.provenance,
      sameAs: obs1,
    };
    expect(ProvenanceSchema.safeParse(mixed).success).toBe(false);
    expect(CompactProvenanceSchema.safeParse(mixed).success).toBe(false);
    expect(
      DescribedTableSchema.safeParse({ ...compact.tables[0]!, provenance: mixed }).success,
    ).toBe(false);

    // Dropping obs1 promotes the first remaining sibling (loc1) as canonical; buck1 points to loc1
    await fixture.service.drop(canvasId, { table: obs1 }, fixture.ctx);
    const afterDrop = await fixture.service.describe(
      canvasId,
      { compactProvenance: true },
      fixture.ctx,
    );
    const afterDropMap = new Map(afterDrop.tables.map((entry) => [entry.table, entry.provenance]));
    expect(afterDropMap.get(loc1)).toEqual(full.tables.find((t) => t.table === loc1)!.provenance);
    expect(afterDropMap.get(buck1)).toEqual({
      sourceTool: 'nasa_power_compare_locations',
      createdAt: full.tables.find((t) => t.table === loc1)!.provenance.createdAt,
      sameAs: loc1,
    });

    // Dropping loc1 leaves only buck1 from batch 1 -> buck1 gets full provenance
    await fixture.service.drop(canvasId, { table: loc1 }, fixture.ctx);
    const singleSurvivor = await fixture.service.describe(
      canvasId,
      { compactProvenance: true },
      fixture.ctx,
    );
    expect(singleSurvivor.tables.find((entry) => entry.table === buck1)!.provenance).toEqual(
      full.tables.find((t) => t.table === buck1)!.provenance,
    );

    // Per-table TTL expiry of obs2: touch loc2 and buck2 at +20m, advance past 30m, sweep
    fixture.advance(20 * 60_000);
    await fixture.service.query(canvasId, { sql: `SELECT * FROM ${loc2} LIMIT 1` }, fixture.ctx);
    await fixture.service.query(canvasId, { sql: `SELECT * FROM ${buck2} LIMIT 1` }, fixture.ctx);
    fixture.advance(11 * 60_000);
    await fixture.registry.sweep();
    const afterExpiry = await fixture.service.describe(
      canvasId,
      { compactProvenance: true },
      fixture.ctx,
    );
    const afterExpiryMap = new Map(
      afterExpiry.tables.map((entry) => [entry.table, entry.provenance]),
    );
    expect(afterExpiryMap.has(obs2)).toBe(false);
    expect(afterExpiryMap.get(loc2)).toEqual(full.tables.find((t) => t.table === loc2)!.provenance);
    expect(afterExpiryMap.get(buck2)).toEqual({
      sourceTool: 'nasa_power_compare_locations',
      createdAt: full.tables.find((t) => t.table === loc2)!.provenance.createdAt,
      sameAs: loc2,
    });
    vi.restoreAllMocks();

    // summaryDataset producers (region and point climatology) compact summary onto observation table
    const regionalOut = await fixture.service.presentRegion(
      oversizedRegionalDataset(),
      undefined,
      fixture.ctx,
      'nasa_power_get_region',
    );
    const regionalCompact = await fixture.service.describe(
      regionalOut.dataset!.canvas_id,
      { compactProvenance: true },
      fixture.ctx,
    );
    const regObs = regionalCompact.tables.find((t) => t.table === regionalOut.dataset!.table);
    const regSum = regionalCompact.tables.find(
      (t) => t.table === regionalOut.summaryDataset!.table,
    );
    expect(regObs?.provenance).toMatchObject({
      sourceTool: 'nasa_power_get_region',
      envelope: expect.any(Object),
    });
    expect(regSum?.provenance).toEqual({
      sourceTool: 'nasa_power_get_region',
      createdAt: regObs!.provenance.createdAt,
      sameAs: regionalOut.dataset!.table,
    });

    const wide = await widePoint([
      'ALLSKY_SFC_SW_DWN_HR',
      'ALLSKY_SFC_SW_DIFF_HR',
      'SI_TRACKER_AVG',
      'T2M',
      'RH2M',
      'WS10M',
      'PS',
      'PRECTOTCORR',
    ]);
    const pointOut = await fixture.service.presentPoint(
      wide,
      undefined,
      fixture.ctx,
      'nasa_power_get_climatology',
    );
    expect(pointOut.summaryDataset).toBeDefined();
    const pointCompact = await fixture.service.describe(
      pointOut.dataset!.canvas_id,
      { compactProvenance: true },
      fixture.ctx,
    );
    const ptObs = pointCompact.tables.find((t) => t.table === pointOut.dataset!.table);
    const ptSum = pointCompact.tables.find((t) => t.table === pointOut.summaryDataset!.table);
    expect(ptObs?.provenance).toMatchObject({
      sourceTool: 'nasa_power_get_climatology',
      envelope: expect.any(Object),
    });
    expect(ptSum?.provenance).toEqual({
      sourceTool: 'nasa_power_get_climatology',
      createdAt: ptObs!.provenance.createdAt,
      sameAs: pointOut.dataset!.table,
    });

    // Missing storage provenance on a sibling summary table still throws InternalError under compactProvenance
    await fixture.storage.delete(
      `power/canvas/${fixture.ctx.tenantId}/${pointOut.dataset!.canvas_id}/${pointOut.summaryDataset!.table}`,
      fixture.ctx,
    );
    await expect(
      fixture.service.describe(
        pointOut.dataset!.canvas_id,
        { compactProvenance: true },
        fixture.ctx,
      ),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.InternalError,
      message: 'The analytical engine could not complete this operation.',
    });
  });

  it('characterizes #55 inline fallback when retained-byte capacity is exhausted on a supplied canvas_id', async () => {
    const sized = (targetBytes: number) => {
      const base = dataset(1);
      const template = { ...base.rows[0]!, label: 'x'.repeat(16_000) };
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
    const chunkA = sized(30_000_000);
    const chunkB = sized(30_000_000);
    const first = (await fixture.service.present(chunkA, undefined, fixture.ctx, source)).dataset!;
    await fixture.service.present(chunkB, first.canvas_id, fixture.ctx, source);
    const held =
      Buffer.byteLength(JSON.stringify(chunkA.rows)) +
      Buffer.byteLength(JSON.stringify(chunkB.rows));
    const filler = sized(POWER_LIMITS.tenantRetainedBytes - held - 1_000);
    await fixture.service.present(filler, first.canvas_id, fixture.ctx, source);

    // Inline-fitting 2-row dataset (~24 KB) exceeds remaining tenant retained-byte headroom
    const inlineBase = dataset(2);
    const inlineData = {
      ...inlineBase,
      rows: inlineBase.rows.map((row) => ({ ...row, label: 'z'.repeat(12_000) })),
    };
    const inlineCtx = createMockContext();
    const out = await fixture.service.present(inlineData, first.canvas_id, inlineCtx, source, {
      notice: 'Caller notice.',
    });
    expect(out).toMatchObject({ rowCount: 2, rows: inlineData.rows, dataset: null });
    expect(getEnrichment(inlineCtx)?.notice).toContain('Caller notice.');
    expect(getEnrichment(inlineCtx)?.notice).toContain('without staging');
  });

  describe('#60: distinct table-cap and retained-byte diagnostics, precedence, isolation and non-sliding expiry', () => {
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
    const rowBytes = (rows: unknown[]) => Buffer.byteLength(JSON.stringify(rows));

    it.each([false, true])(
      'reports table counts and non-self-reuse recovery on table pressure alone (dropEnabled=%s)',
      async (dropEnabled) => {
        await fixture.close();
        fixture = await nativeFixture(dropEnabled);
        const first = (await stage()).dataset!;
        for (let i = 1; i < POWER_LIMITS.tablesPerCanvas - 1; i++)
          await fixture.service.present(dataset(), first.canvas_id, fixture.ctx, source);
        // Boundary: 7/8 tables accepts one more observation table (reaches 8/8)
        const eighth = await fixture.service.present(
          dataset(),
          first.canvas_id,
          fixture.ctx,
          source,
        );
        expect(eighth.dataset?.canvas_id).toBe(first.canvas_id);

        const refusal = await fixture.service
          .present(dataset(), first.canvas_id, fixture.ctx, source)
          .catch((error: McpError) => error);
        expect(refusal).toBeInstanceOf(McpError);
        expect(refusal).toMatchObject({
          code: JsonRpcErrorCode.RateLimited,
          data: {
            reason: 'canvas_capacity_exhausted',
            retryable: true,
            heldTables: POWER_LIMITS.tablesPerCanvas,
            maxTables: POWER_LIMITS.tablesPerCanvas,
            requiredTables: 1,
          },
        });
        const data = (refusal as McpError).data as Record<string, unknown>;
        expect(data).not.toHaveProperty('calls');
        expect(data).not.toHaveProperty('rowCount');
        expect(data).not.toHaveProperty('scope');
        expect(data).not.toHaveProperty('limitBytes');
        expect(data).not.toHaveProperty('canvasRetainedBytes');
        expect(data).not.toHaveProperty('canvasExpiresAt');

        const message = (refusal as McpError).message;
        expect(message).toContain(`heldTables: ${POWER_LIMITS.tablesPerCanvas}`);
        expect(message).toContain(`maxTables: ${POWER_LIMITS.tablesPerCanvas}`);
        expect(message).toContain('requiredTables: 1');

        const hint = (data.recovery as { hint: string }).hint;
        expect(hint).toContain('Omit canvas_id');
        expect(hint).toContain('different live canvas_id');
        expect(hint).toContain('expire');
        expect(hint).not.toMatch(/reuse a canvas_id|reuse the same/i);
        if (dropEnabled) expect(hint).toContain('nasa_power_dataframe_drop');
        else expect(hint).not.toMatch(/nasa_power_dataframe_drop|\bdrop\b/i);

        // 3-table comparison summary staging (1 observation + 2 summaries) on a 6-table canvas -> heldTables: 6, requiredTables: 3
        const captured = await capturedComparison();
        const sixCanvas = (await stage()).dataset!;
        for (let i = 1; i < POWER_LIMITS.tablesPerCanvas - 2; i++)
          await fixture.service.present(dataset(), sixCanvas.canvas_id, fixture.ctx, source);
        const cmpRefusal = await fixture.service
          .presentComparison(
            captured,
            sixCanvas.canvas_id,
            fixture.ctx,
            'nasa_power_compare_locations',
          )
          .catch((error: McpError) => error);
        expect(cmpRefusal).toMatchObject({
          code: JsonRpcErrorCode.RateLimited,
          data: {
            reason: 'canvas_capacity_exhausted',
            retryable: true,
            heldTables: 6,
            maxTables: POWER_LIMITS.tablesPerCanvas,
            requiredTables: 3,
          },
        });
        expect((cmpRefusal as McpError).message).toContain(
          'heldTables: 6\nmaxTables: 8\nrequiredTables: 3',
        );
      },
    );

    it.each([false, true])(
      'reports tenant retained-byte limits without leaking cross-canvas state and without sliding TTL (dropEnabled=%s)',
      async (dropEnabled) => {
        await fixture.close();
        fixture = await nativeFixture(dropEnabled, { ttlMs: 60_000, absoluteCapMs: 120_000 });
        const chunkA = sized(31_000_000);
        const chunkB = sized(28_000_000);
        const requestChunk = sized(20_000_000);
        const bytesA = rowBytes(chunkA.rows);
        const bytesB = rowBytes(chunkB.rows);
        const requiredBytes = rowBytes(requestChunk.rows);
        expect(bytesA + bytesB).toBeLessThan(POWER_LIMITS.tenantRetainedBytes);
        expect(bytesA + bytesB + requiredBytes).toBeGreaterThan(POWER_LIMITS.tenantRetainedBytes);

        // Stage canvasA at T0 and canvasB at T0+10s under the same shared 'default' tenant
        const canvasA = (await fixture.service.present(chunkA, undefined, fixture.ctx, source))
          .dataset!;
        const canvasAExpiry = canvasA.expiresAt;
        fixture.advance(10_000);
        const canvasB = (await fixture.service.present(chunkB, undefined, fixture.ctx, source))
          .dataset!;
        const canvasBExpiry = canvasB.expiresAt;
        expect(canvasBExpiry).not.toBe(canvasAExpiry);

        // Advance halfway through canvasB's 60s TTL (now = T0+40s, canvasB expires at T0+70s)
        fixture.advance(30_000);

        // 1. Omitted canvas_id: discloses only scope, limitBytes, requiredBytes — zero canvas/tenant usage
        const noIdRefusal = await fixture.service
          .present(requestChunk, undefined, fixture.ctx, source)
          .catch((error: McpError) => error);
        expect(noIdRefusal).toMatchObject({
          code: JsonRpcErrorCode.RateLimited,
          data: {
            reason: 'canvas_capacity_exhausted',
            retryable: true,
            scope: 'tenant',
            limitBytes: POWER_LIMITS.tenantRetainedBytes,
            requiredBytes,
          },
        });
        const noIdData = (noIdRefusal as McpError).data as Record<string, unknown>;
        expect(noIdData).not.toHaveProperty('canvasRetainedBytes');
        expect(noIdData).not.toHaveProperty('canvasExpiresAt');
        expect(noIdData).not.toHaveProperty('heldTables');
        const noIdSerialized = `${(noIdRefusal as McpError).message}\n${JSON.stringify(noIdData)}`;
        expect(noIdSerialized).toContain('scope: tenant');
        expect(noIdSerialized).toContain(`limitBytes: ${POWER_LIMITS.tenantRetainedBytes}`);
        expect(noIdSerialized).toContain(`requiredBytes: ${requiredBytes}`);
        expect(noIdSerialized).not.toContain(canvasA.canvas_id);
        expect(noIdSerialized).not.toContain(canvasB.canvas_id);
        expect(noIdSerialized).not.toContain(String(bytesA));
        expect(noIdSerialized).not.toContain(String(bytesB));
        expect(noIdSerialized).not.toContain(String(bytesA + bytesB));
        expect(noIdSerialized).not.toContain(canvasAExpiry);
        expect(noIdSerialized).not.toContain(canvasBExpiry);

        const noIdHint = (noIdData.recovery as { hint: string }).hint;
        expect(noIdHint).toMatch(/narrow/i);
        expect(noIdHint).toMatch(/expire/i);
        expect(noIdHint).toMatch(/not free enough capacity|insufficient/i);
        expect(noIdHint).not.toMatch(/omit canvas_id|different live canvas_id|reuse a canvas_id/i);
        if (dropEnabled) expect(noIdHint).toContain('nasa_power_dataframe_drop');
        else expect(noIdHint).not.toMatch(/nasa_power_dataframe_drop|\bdrop\b/i);

        // 2. Supplied canvas_id (canvasB): discloses ONLY canvasB's own bytes & unslid expiry — never canvasA or tenant total
        const withIdRefusal = await fixture.service
          .present(requestChunk, canvasB.canvas_id, fixture.ctx, source)
          .catch((error: McpError) => error);
        expect(withIdRefusal).toMatchObject({
          code: JsonRpcErrorCode.RateLimited,
          data: {
            reason: 'canvas_capacity_exhausted',
            retryable: true,
            scope: 'tenant',
            limitBytes: POWER_LIMITS.tenantRetainedBytes,
            requiredBytes,
            canvasRetainedBytes: bytesB,
            canvasExpiresAt: canvasBExpiry,
          },
        });
        const withIdData = (withIdRefusal as McpError).data as Record<string, unknown>;
        const withIdSerialized = `${(withIdRefusal as McpError).message}\n${JSON.stringify(withIdData)}`;
        expect(withIdSerialized).toContain(`canvasRetainedBytes: ${bytesB}`);
        expect(withIdSerialized).toContain(`canvasExpiresAt: ${canvasBExpiry}`);
        expect(withIdSerialized).not.toContain(canvasA.canvas_id);
        expect(withIdSerialized).not.toContain(String(bytesA));
        expect(withIdSerialized).not.toContain(String(bytesA + bytesB));
        expect(withIdSerialized).not.toContain(canvasAExpiry);

        const withIdHint = (withIdData.recovery as { hint: string }).hint;
        expect(withIdHint).toMatch(/narrow/i);
        expect(withIdHint).toMatch(/expire/i);
        expect(withIdHint).toMatch(/not free enough capacity|insufficient/i);
        expect(withIdHint).not.toMatch(
          /omit canvas_id|different live canvas_id|reuse a canvas_id/i,
        );
        if (dropEnabled) expect(withIdHint).toContain('nasa_power_dataframe_drop');
        else expect(withIdHint).not.toMatch(/nasa_power_dataframe_drop|\bdrop\b/i);

        // 3. Non-sliding canvas TTL proof: advance past original T0+70s (before a slid T0+100s) -> expired
        fixture.advance(30_001);
        await expect(
          fixture.service.present(requestChunk, canvasB.canvas_id, fixture.ctx, source),
        ).rejects.toMatchObject({ data: { reason: 'canvas_not_found' } });
        await expect(
          fixture.service.describe(canvasB.canvas_id, {}, fixture.ctx),
        ).rejects.toMatchObject({ data: { reason: 'canvas_not_found' } });
      },
    );

    it('keeps table TTL unslid on retained-byte refusal and tracks legitimate query slide capped by absoluteCapMs', async () => {
      // Part 1: Default 1h canvas TTL / 30m table TTL — refusal at +15m slides neither table nor canvas TTL
      const chunkA = sized(31_000_000);
      const chunkB = sized(31_000_000);
      const requestChunk = sized(20_000_000);
      const c1 = (await fixture.service.present(chunkA, undefined, fixture.ctx, source)).dataset!;
      await fixture.service.present(chunkB, undefined, fixture.ctx, source);
      const initialDescribe = await fixture.service.describe(c1.canvas_id, {}, fixture.ctx);
      const expectedCanvasExpiry = initialDescribe.expiresAt;
      const expectedTableExpiry = initialDescribe.tables[0]!.expiresAt!;

      fixture.advance(15 * 60_000);
      const refusal = await fixture.service
        .present(requestChunk, c1.canvas_id, fixture.ctx, source)
        .catch((error: McpError) => error);
      expect(refusal).toMatchObject({
        data: {
          reason: 'canvas_capacity_exhausted',
          scope: 'tenant',
          canvasExpiresAt: expectedCanvasExpiry,
        },
      });
      // Advance +16m (total +31m > 30m table TTL, < 45m if refusal had slid table TTL)
      fixture.advance(16 * 60_000);
      await fixture.registry.sweep();
      await fixture.service.reconcile();
      await expect(fixture.service.describe(c1.canvas_id, {}, fixture.ctx)).rejects.toMatchObject({
        data: { reason: 'canvas_not_found' },
      });
      expect(expectedTableExpiry).toBeDefined();

      // Part 2: Legitimate query slides canvas expiry and clamps at absoluteCapMs
      await fixture.close();
      fixture = await nativeFixture(false, { ttlMs: 60_000, absoluteCapMs: 100_000 });
      const c2 = (await fixture.service.present(chunkA, undefined, fixture.ctx, source)).dataset!;
      await fixture.service.present(chunkB, undefined, fixture.ctx, source);
      fixture.advance(50_000);
      await fixture.service.query(
        c2.canvas_id,
        { sql: `SELECT T2M FROM ${c2.table} LIMIT 1` },
        fixture.ctx,
      );
      const afterQueryExpiry = (await fixture.service.describe(c2.canvas_id, {}, fixture.ctx))
        .expiresAt;
      fixture.advance(20_000);
      const clampedRefusal = await fixture.service
        .present(requestChunk, c2.canvas_id, fixture.ctx, source)
        .catch((error: McpError) => error);
      expect(clampedRefusal).toMatchObject({
        data: {
          reason: 'canvas_capacity_exhausted',
          scope: 'tenant',
          canvasExpiresAt: afterQueryExpiry,
        },
      });
    });

    it('enforces process retained-byte limits, tenant-before-process precedence, and retained-bytes-before-table-cap precedence', async () => {
      await fixture.close();
      fixture = await nativeFixture(false, { maxCanvasesPerProcess: 8, maxCanvasesPerTenant: 4 });
      const tenantA = createMockContext({ tenantId: 'tenant-a' });
      const tenantB = createMockContext({ tenantId: 'tenant-b' });
      const tenantC = createMockContext({ tenantId: 'tenant-c' });
      const chunk31 = sized(31_000_000);
      const chunk20 = sized(20_000_000);
      const bytes31 = rowBytes(chunk31.rows);
      const bytes20 = rowBytes(chunk20.rows);

      // Fill tenant-a (~62 MiB) and tenant-b (~62 MiB) -> process holds ~124 MiB (< 128 MiB)
      const a1 = (await fixture.service.present(chunk31, undefined, tenantA, source)).dataset!;
      await fixture.service.present(chunk31, a1.canvas_id, tenantA, source);
      const b1 = (await fixture.service.present(chunk31, undefined, tenantB, source)).dataset!;
      await fixture.service.present(chunk31, b1.canvas_id, tenantB, source);
      const processHeld = bytes31 * 4;
      expect(processHeld).toBeLessThan(POWER_LIMITS.processRetainedBytes);
      expect(processHeld + bytes20).toBeGreaterThan(POWER_LIMITS.processRetainedBytes);

      // 1. Process limit without canvas_id (tenant-c holds 0 bytes): scope='process', zero cross-tenant leak
      const procNoId = await fixture.service
        .present(chunk20, undefined, tenantC, source)
        .catch((error: McpError) => error);
      expect(procNoId).toMatchObject({
        code: JsonRpcErrorCode.RateLimited,
        data: {
          reason: 'canvas_capacity_exhausted',
          retryable: true,
          scope: 'process',
          limitBytes: POWER_LIMITS.processRetainedBytes,
          requiredBytes: bytes20,
        },
      });
      const procNoIdData = (procNoId as McpError).data as Record<string, unknown>;
      expect(procNoIdData).not.toHaveProperty('canvasRetainedBytes');
      expect(procNoIdData).not.toHaveProperty('canvasExpiresAt');
      const procNoIdText = `${(procNoId as McpError).message}\n${JSON.stringify(procNoIdData)}`;
      expect(procNoIdText).not.toContain(String(processHeld));
      expect(procNoIdText).not.toContain(String(bytes31 * 2));

      // 2. Tenant-before-process precedence: tenant-a exceeds BOTH tenant (82 > 64) and process (144 > 128) -> 'tenant' wins
      const bothScopes = await fixture.service
        .present(chunk20, undefined, tenantA, source)
        .catch((error: McpError) => error);
      expect(bothScopes).toMatchObject({
        data: {
          reason: 'canvas_capacity_exhausted',
          scope: 'tenant',
          limitBytes: POWER_LIMITS.tenantRetainedBytes,
          requiredBytes: bytes20,
        },
      });

      // 3. Simultaneous table-cap + process retained-byte refusal on tenant-c's 8-table canvas: retained-byte ('process') wins over table cap!
      const small = dataset();
      const smallBytes = rowBytes(small.rows);
      const c1 = (await fixture.service.present(small, undefined, tenantC, source)).dataset!;
      for (let i = 1; i < POWER_LIMITS.tablesPerCanvas; i++)
        await fixture.service.present(small, c1.canvas_id, tenantC, source);
      const c1Expiry = (await fixture.service.describe(c1.canvas_id, {}, tenantC)).expiresAt;

      const procOverTable = await fixture.service
        .present(chunk20, c1.canvas_id, tenantC, source)
        .catch((error: McpError) => error);
      expect(procOverTable).toMatchObject({
        data: {
          reason: 'canvas_capacity_exhausted',
          retryable: true,
          scope: 'process',
          limitBytes: POWER_LIMITS.processRetainedBytes,
          requiredBytes: bytes20,
          canvasRetainedBytes: smallBytes * POWER_LIMITS.tablesPerCanvas,
          canvasExpiresAt: c1Expiry,
        },
      });
      const procOverTableData = (procOverTable as McpError).data as Record<string, unknown>;
      expect(procOverTableData).not.toHaveProperty('heldTables');
      expect(procOverTableData).not.toHaveProperty('maxTables');
      expect(procOverTableData).not.toHaveProperty('requiredTables');
      expect((procOverTableData.recovery as { hint: string }).hint).not.toMatch(
        /omit canvas_id|different live canvas_id/i,
      );

      // 4. Simultaneous table-cap + tenant retained-byte refusal on tenant-a's 8-table canvas: 'tenant' wins over table cap!
      for (let i = 2; i < POWER_LIMITS.tablesPerCanvas; i++)
        await fixture.service.present(small, a1.canvas_id, tenantA, source);
      const a1Expiry = (await fixture.service.describe(a1.canvas_id, {}, tenantA)).expiresAt;
      const a1Retained = bytes31 * 2 + smallBytes * (POWER_LIMITS.tablesPerCanvas - 2);

      const tenantOverTable = await fixture.service
        .present(chunk20, a1.canvas_id, tenantA, source)
        .catch((error: McpError) => error);
      expect(tenantOverTable).toMatchObject({
        data: {
          reason: 'canvas_capacity_exhausted',
          retryable: true,
          scope: 'tenant',
          limitBytes: POWER_LIMITS.tenantRetainedBytes,
          requiredBytes: bytes20,
          canvasRetainedBytes: a1Retained,
          canvasExpiresAt: a1Expiry,
        },
      });
      const tenantOverTableData = (tenantOverTable as McpError).data as Record<string, unknown>;
      expect(tenantOverTableData).not.toHaveProperty('heldTables');
      expect((tenantOverTableData.recovery as { hint: string }).hint).not.toMatch(
        /omit canvas_id|different live canvas_id/i,
      );

      // 5. Busy canvas STILL beats both retained-byte and table-cap checks
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const origQuery = fixture.provider.query.bind(fixture.provider);
      vi.spyOn(fixture.provider, 'query').mockImplementationOnce(async (...args) => {
        entered.resolve();
        await release.promise;
        return origQuery(...args);
      });
      const inFlight = fixture.service.query(a1.canvas_id, { sql: 'SELECT 1' }, tenantA);
      await entered.promise;
      try {
        await expect(
          fixture.service.present(chunk20, a1.canvas_id, tenantA, source),
        ).rejects.toMatchObject({ data: { reason: 'canvas_busy', retryable: true } });
      } finally {
        release.resolve();
        await inFlight;
      }
    });

    it('counts observation and summary bytes together in requiredBytes on retained-byte refusal', async () => {
      const wide = await widePoint([
        'ALLSKY_SFC_SW_DWN_HR',
        'ALLSKY_SFC_SW_DIFF_HR',
        'SI_TRACKER_AVG',
        'T2M',
        'RH2M',
        'WS10M',
        'PS',
        'PRECTOTCORR',
      ]);
      const obsBytes = rowBytes(wide.rows);
      const summaryRows = wide.summaries.map((summary, summaryIndex) => ({
        ...summary,
        summaryIndex,
      }));
      const summaryBytes = rowBytes(summaryRows);
      expect(summaryBytes).toBeGreaterThan(0);

      // Pack tenant retained bytes so obsBytes alone would fit, while obsBytes + summaryBytes overflows
      const chunkA = sized(30_000_000);
      const chunkB = sized(30_000_000);
      const c1 = (await fixture.service.present(chunkA, undefined, fixture.ctx, source)).dataset!;
      await fixture.service.present(chunkB, c1.canvas_id, fixture.ctx, source);
      let held = rowBytes(chunkA.rows) + rowBytes(chunkB.rows);
      const filler = sized(POWER_LIMITS.tenantRetainedBytes - held - obsBytes - 1_000);
      await fixture.service.present(filler, c1.canvas_id, fixture.ctx, source);
      held += rowBytes(filler.rows);
      // Add one precise padding table so remaining headroom lies strictly in (obsBytes, obsBytes + summaryBytes)
      const targetHeadroom = obsBytes + Math.floor(summaryBytes / 2);
      const needBytes = POWER_LIMITS.tenantRetainedBytes - held - targetHeadroom;
      if (needBytes > 1_000) {
        const padBase = dataset(1);
        const padRow = { ...padBase.rows[0]!, label: 'p'.repeat(needBytes - 200) };
        const padDs = { ...padBase, rows: [padRow] };
        const padBytes = rowBytes(padDs.rows);
        if (held + padBytes + obsBytes <= POWER_LIMITS.tenantRetainedBytes) {
          await fixture.service.present(padDs, c1.canvas_id, fixture.ctx, source);
          held += padBytes;
        }
      }
      expect(held + obsBytes).toBeLessThanOrEqual(POWER_LIMITS.tenantRetainedBytes);
      expect(held + obsBytes + summaryBytes).toBeGreaterThan(POWER_LIMITS.tenantRetainedBytes);

      const refusal = await fixture.service
        .presentPoint(wide, c1.canvas_id, fixture.ctx, 'nasa_power_get_climatology')
        .catch((error: McpError) => error);
      expect(refusal).toMatchObject({
        code: JsonRpcErrorCode.RateLimited,
        data: {
          reason: 'canvas_capacity_exhausted',
          retryable: true,
          scope: 'tenant',
          limitBytes: POWER_LIMITS.tenantRetainedBytes,
          requiredBytes: obsBytes + summaryBytes,
          canvasRetainedBytes: held,
        },
      });
    });

    it('uses an accurate general default canvas_capacity_exhausted recovery in errors.ts', () => {
      const err = canvasError(
        'canvas_capacity_exhausted',
        'Analytical workspace capacity is exhausted.',
      );
      const hint = (err.data?.recovery as { hint?: string } | undefined)?.hint ?? '';
      expect(err.data?.retryable).toBe(true);
      expect(hint).not.toMatch(/reuse a canvas_id/i);
      expect(hint).not.toContain('nasa_power_dataframe_drop');
      expect(hint).toContain('omit canvas_id');
      expect(hint).toMatch(/narrow/i);
      expect(hint).toMatch(/expire/i);
    });
  });
});

describe('producer admission', () => {
  const MiB = 1024 * 1024;
  let service: CanvasService;
  beforeEach(() => {
    vi.useFakeTimers();
    service = createCanvasService({
      storage: createInMemoryStorage(),
      config: { maxCanvasesPerProcess: 8, dataframeDropEnabled: false },
    });
  });
  afterEach(async () => {
    await service.shutdown();
    vi.useRealTimers();
  });
  /** One producing call that runs until released or aborted, exposing its lease and outcome. */
  function call(estimate: number, ctx: Context = createMockContext()) {
    const gate = Promise.withResolvers<void>();
    const state: { lease?: ProducerLease; signal?: AbortSignal; ran: boolean } = { ran: false };
    const outcome = service
      .withProducer(estimate, ctx, async (runCtx, lease) => {
        state.ran = true;
        state.lease = lease;
        state.signal = runCtx.signal;
        runCtx.signal.throwIfAborted();
        await new Promise<void>((resolve, reject) => {
          gate.promise.then(resolve);
          runCtx.signal.addEventListener('abort', () => reject(runCtx.signal.reason), {
            once: true,
          });
        });
        return estimate;
      })
      .then(
        (value) => ({ value }),
        (error: unknown) => ({ error }),
      );
    let settled = false;
    void outcome.then(() => {
      settled = true;
    });
    return {
      state,
      outcome,
      release: () => gate.resolve(),
      get settled() {
        return settled;
      },
    };
  }
  const tick = () => vi.advanceTimersByTimeAsync(0);

  it('runs two overlapping small calls at once and admits the rest in arrival order as each returns', async () => {
    const calls = Array.from({ length: 4 }, () => call(64 * 1024));
    await tick();
    expect(calls.map((item) => item.state.ran)).toEqual([true, true, false, false]);
    calls[0]!.release();
    expect(await calls[0]!.outcome).toEqual({ value: 64 * 1024 });
    await tick();
    expect(calls.map((item) => item.state.ran)).toEqual([true, true, true, false]);
    calls[1]!.release();
    await tick();
    expect(calls[3]!.state.ran).toBe(true);
    calls[2]!.release();
    calls[3]!.release();
    for (const item of calls) expect(await item.outcome).toEqual({ value: 64 * 1024 });
  });

  it('admits a small call beside an in-flight large call only while both estimates fit the tenant ceiling', async () => {
    const regional = call(PRODUCER_CAP_BYTES.single);
    const small = call(MiB);
    await tick();
    expect([regional.state.ran, small.state.ran]).toEqual([true, true]);
    regional.release();
    small.release();
    await Promise.all([regional.outcome, small.outcome]);
    const comparison = call(PRODUCER_CAP_BYTES.comparison);
    const sameTenant = call(MiB);
    const otherTenant = call(MiB, createMockContext({ tenantId: 'other' }));
    await tick();
    expect([comparison.state.ran, sameTenant.state.ran, otherTenant.state.ran]).toEqual([
      true,
      false,
      true,
    ]);
    comparison.release();
    otherTenant.release();
    await tick();
    expect(sameTenant.state.ran).toBe(true);
    sameTenant.release();
    expect(await sameTenant.outcome).toEqual({ value: MiB });
  });

  it('refuses a small call still waiting behind a worst-case call after exactly the admission wait', async () => {
    const worst = call(PRODUCER_CAP_BYTES.comparison);
    const small = call(MiB);
    await vi.advanceTimersByTimeAsync(POWER_LIMITS.queueWaitMs - 1);
    expect(small.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const { error } = (await small.outcome) as { error: McpError };
    expect(error).toBeInstanceOf(McpError);
    expect(error.code).toBe(JsonRpcErrorCode.RateLimited);
    expect(error.data).toMatchObject({
      reason: 'producer_capacity_exhausted',
      retryable: true,
      recovery: {
        hint: 'Another data call is in flight and holds the capacity this call needs; retry when it returns.',
      },
    });
    expect(small.state.ran).toBe(false);
    worst.release();
    expect(await worst.outcome).toEqual({ value: PRODUCER_CAP_BYTES.comparison });
  });

  it('rejects an aborted waiter with its own reason and leaves no reservation, as does an abort right after admission', async () => {
    const [first, second] = [call(MiB), call(MiB)];
    const waiting = new AbortController();
    const aborted = call(MiB, createMockContext({ signal: waiting.signal }));
    const racing = new AbortController();
    const raced = call(MiB, createMockContext({ signal: racing.signal }));
    await tick();
    waiting.abort();
    await tick();
    expect(await aborted.outcome).toMatchObject({ error: { name: 'AbortError' } });
    expect(aborted.state.ran).toBe(false);
    first.release();
    await first.outcome;
    expect(raced.state.ran).toBe(true);
    racing.abort();
    expect(await raced.outcome).toMatchObject({ error: { name: 'AbortError' } });
    second.release();
    await Promise.all([first.outcome, second.outcome]);
    const whole = call(POWER_LIMITS.tenantInflightBytes);
    await tick();
    expect(whole.state.ran).toBe(true);
    whole.release();
    expect(await whole.outcome).toEqual({ value: POWER_LIMITS.tenantInflightBytes });
  });

  it('grows a reservation atomically and refuses growth past the tenant ceiling', async () => {
    const growing = call(MiB);
    await tick();
    const lease = growing.state.lease!;
    lease.rowBytes(40 * MiB);
    lease.bodyBytes(10 * MiB);
    const blocked = call(20 * MiB);
    const other = call(60 * MiB, createMockContext({ tenantId: 'other' }));
    await tick();
    expect([blocked.state.ran, other.state.ran]).toEqual([false, true]);
    let refusal: unknown;
    try {
      lease.rowBytes(60 * MiB);
    } catch (error) {
      refusal = error;
    }
    expect(refusal).toMatchObject({
      code: JsonRpcErrorCode.RateLimited,
      data: { reason: 'producer_capacity_exhausted', retryable: true },
    });
    expect(growing.state.signal?.aborted).toBe(true);
    expect(growing.state.signal?.reason).toBe(refusal);
    expect(await growing.outcome).toEqual({ error: refusal });
    await tick();
    expect(blocked.state.ran).toBe(true);
    blocked.release();
    other.release();
    await Promise.all([blocked.outcome, other.outcome]);
  });

  it('starts the call deadline at tool entry, so admission wait is subtracted from it', async () => {
    const [first, second] = [call(MiB), call(MiB)];
    const late = call(MiB);
    await vi.advanceTimersByTimeAsync(10_000);
    first.release();
    await tick();
    expect(late.state.lease?.remainingMs()).toBe(POWER_LIMITS.deadlineMs - 10_000);
    await vi.advanceTimersByTimeAsync(POWER_LIMITS.deadlineMs - 10_000 - 1);
    expect(late.state.signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(late.state.signal?.aborted).toBe(true);
    expect(await late.outcome).toMatchObject({ error: { name: 'TimeoutError' } });
    second.release();
    await second.outcome;
  });

  it('admits a worst-case comparison waiting behind a steady stream of overlapping small calls before its admission wait ends', async () => {
    /** Each small call runs 1 s and a new one arrives every 500 ms, so one is always in flight. */
    const stream = [call(64 * 1024)];
    const worst = call(PRODUCER_CAP_BYTES.comparison);
    await tick();
    expect([stream[0]!.state.ran, worst.state.ran]).toEqual([true, false]);
    let admittedAt: number | undefined;
    for (let at = 500; at < POWER_LIMITS.queueWaitMs; at += 500) {
      await vi.advanceTimersByTimeAsync(500);
      stream.at(-2)?.release();
      await tick();
      if (worst.state.ran) {
        admittedAt = at;
        break;
      }
      stream.push(call(64 * 1024));
      await tick();
    }
    expect(worst.state.ran).toBe(true);
    /** Arrivals overtake a fresh waiter; once it has waited its overtake window they queue behind it. */
    expect(stream[1]!.state.ran).toBe(true);
    expect(admittedAt).toBe(POWER_LIMITS.queueOvertakeMs + 500);
    expect(stream.at(-1)!.state.ran).toBe(false);
    worst.release();
    await tick();
    expect(stream.at(-1)!.state.ran).toBe(true);
    for (const item of stream) item.release();
    expect(await worst.outcome).toEqual({ value: PRODUCER_CAP_BYTES.comparison });
    await Promise.all(stream.map((item) => item.outcome));
  });

  it('lets a queued call that fits overtake a waiting call only inside its overtake window', async () => {
    const holder = call(20 * MiB);
    const first = call(MiB);
    /** 20 MiB in flight leaves the tenant too little for a single-site worst case. */
    const worst = call(PRODUCER_CAP_BYTES.single);
    const early = call(MiB);
    await tick();
    expect([holder, first, worst, early].map((item) => item.state.ran)).toEqual([
      true,
      true,
      false,
      false,
    ]);
    await vi.advanceTimersByTimeAsync(1_000);
    first.release();
    await tick();
    expect([worst.state.ran, early.state.ran]).toEqual([false, true]);
    const late = call(MiB);
    await vi.advanceTimersByTimeAsync(POWER_LIMITS.queueOvertakeMs - 1_000);
    early.release();
    await tick();
    expect([worst.state.ran, late.state.ran]).toEqual([false, false]);
    holder.release();
    await tick();
    expect([worst.state.ran, late.state.ran]).toEqual([true, true]);
    for (const item of [worst, late]) item.release();
    await Promise.all([holder, first, worst, early, late].map((item) => item.outcome));
  });

  it.each([
    ['times out', () => vi.advanceTimersByTimeAsync(POWER_LIMITS.queueWaitMs - 6_000)],
    ['is aborted', (abort: AbortController) => Promise.resolve(abort.abort())],
  ] as const)(
    'admits a queued call that fits once the waiter it queued behind %s',
    async (_exit, leave) => {
      /** 48 MiB in flight: a second single-site worst case waits, a 1 MiB call fits. */
      const holder = call(PRODUCER_CAP_BYTES.single);
      const abort = new AbortController();
      const blocked = call(PRODUCER_CAP_BYTES.single, createMockContext({ signal: abort.signal }));
      await vi.advanceTimersByTimeAsync(6_000);
      const small = call(MiB);
      await tick();
      expect(small.state.ran).toBe(false);
      await leave(abort);
      await blocked.outcome;
      await tick();
      expect(small.state.ran).toBe(true);
      holder.release();
      small.release();
      expect(await small.outcome).toEqual({ value: MiB });
    },
  );

  it('rejects every waiter on shutdown, aborts admitted calls and refuses new work', async () => {
    const admitted = [call(MiB), call(MiB)];
    const waiters = [call(MiB), call(MiB)];
    await tick();
    await service.shutdown();
    await Promise.all([...admitted, ...waiters].map((item) => item.outcome));
    /** Waiter admission timers and admitted call deadlines are all cleared. */
    expect(vi.getTimerCount()).toBe(0);
    for (const item of waiters) {
      expect(await item.outcome).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ServiceUnavailable,
          message: 'Analytical workspace is shutting down.',
        },
      });
      expect(item.state.ran).toBe(false);
    }
    for (const item of admitted)
      expect(await item.outcome).toMatchObject({ error: expect.any(Error) });
    await expect(
      service.withProducer(MiB, createMockContext(), async () => 1),
    ).rejects.toMatchObject({ message: 'Analytical workspace is shutting down.' });
    await expect(
      service.present(dataset(), undefined, createMockContext(), 'nasa_power_get_timeseries'),
    ).rejects.toMatchObject({ message: 'Analytical workspace is shutting down.' });
  });
});
