/** @fileoverview Real dataframe handlers and both response surfaces. @module tests/mcp-server/tools/nasa-power-dataframe */
import { readFile } from 'node:fs/promises';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ComparisonOutputSchema } from '@/mcp-server/tools/definitions/comparison-contracts.js';
import { dataframeDescribeTool } from '@/mcp-server/tools/definitions/nasa-power-dataframe-describe.tool.js';
import { dataframeDropTool } from '@/mcp-server/tools/definitions/nasa-power-dataframe-drop.tool.js';
import { dataframeQueryTool } from '@/mcp-server/tools/definitions/nasa-power-dataframe-query.tool.js';
import { markdownText } from '../../markdown-text.js';
import { dataset, nativeFixture } from '../../services/canvas/fixture.js';

async function capturedComparison() {
  return ComparisonOutputSchema.omit({ rowCount: true, dataset: true }).parse(
    JSON.parse(
      await readFile(new URL('../../fixtures/comparison-full.json', import.meta.url), 'utf8'),
    ),
  );
}

describe('dataframe tool contract', () => {
  let fixture: Awaited<ReturnType<typeof nativeFixture>>;
  beforeEach(async () => {
    fixture = await nativeFixture();
  });
  afterEach(async () => {
    await fixture.close();
  });
  async function stage() {
    return (
      await fixture.service.present(dataset(), undefined, fixture.ctx, 'nasa_power_get_timeseries')
    ).dataset!;
  }
  it('clamps oversized query limits with a bounded result and notice on both paths', async () => {
    const handle = await stage();
    const result = await runToolContract(dataframeQueryTool, {
      canvas_id: handle.canvas_id,
      sql: `SELECT a.T2M FROM ${handle.table} a CROSS JOIN ${handle.table} b`,
      rowLimit: 1001,
    });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      shownCount: 1000,
      truncated: true,
      countSemantics: 'materialized_prefix',
    });
    const cappedNotice = (result.structuredContent as { notice?: string }).notice;
    expect(cappedNotice).toContain(
      'The effective row limit is 1000; larger requested limits are capped.',
    );
    expect(cappedNotice).toContain('ORDER BY');
    expect(cappedNotice).toContain('OFFSET 1000');
    expect(cappedNotice).not.toContain('LIMIT 1000 OFFSET 1000');
    expect(cappedNotice).toContain('SELECT COUNT(*) FROM (unpaged_query)');
    expect(cappedNotice).not.toContain('<query>');
    const rendered = result.content
      .filter((block) => block.type === 'text')
      .map((block) => block.text)
      .join('');
    expect(markdownText(rendered)).toContain(cappedNotice!);

    const exact = await runToolContract(dataframeQueryTool, {
      canvas_id: handle.canvas_id,
      sql: `SELECT a.T2M FROM ${handle.table} a CROSS JOIN ${handle.table} b`,
      rowLimit: 1000,
    });
    expect(exact.structuredContent).toMatchObject({ shownCount: 1000, truncated: true });
    const exactNotice = (exact.structuredContent as { notice?: string }).notice;
    expect(exactNotice).toBeDefined();
    expect(exactNotice).not.toContain('effective row limit');
    expect(exactNotice).toContain('ORDER BY');
    expect(exactNotice).toContain('OFFSET 1000');
    expect(exactNotice).not.toContain('LIMIT 1000 OFFSET 1000');
    expect(exactNotice).toContain('SELECT COUNT(*) FROM (unpaged_query)');
    expect(exactNotice).not.toContain('<query>');
    const exactRendered = exact.content
      .filter((block) => block.type === 'text')
      .map((block) => block.text)
      .join('');
    expect(markdownText(exactRendered)).toContain(exactNotice!);
    expect(exactRendered).not.toContain('effective row limit');

    const exactComplete = await runToolContract(dataframeQueryTool, {
      canvas_id: handle.canvas_id,
      sql: `SELECT T2M FROM ${handle.table}`,
      rowLimit: 1000,
    });
    expect(exactComplete.structuredContent).toMatchObject({
      shownCount: 400,
      truncated: false,
      countSemantics: 'exact',
    });
    expect(exactComplete.structuredContent).not.toHaveProperty('notice');
  });
  it('returns a value longer than 40,000 characters whole, with the effective-limit notice on both surfaces', async () => {
    const handle = await stage();
    const label = 'x'.repeat(40001);
    const result = await runToolContract(dataframeQueryTool, {
      canvas_id: handle.canvas_id,
      sql: `SELECT repeat('x', 40001) AS label FROM ${handle.table} LIMIT 1`,
      rowLimit: 1001,
    });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toEqual({
      canvas_id: handle.canvas_id,
      columns: ['label'],
      rows: [{ label }],
      rowCount: 1,
      shownCount: 1,
      truncated: false,
      countSemantics: 'exact',
      notice: 'The effective row limit is 1000; larger requested limits are capped.',
    });
    const rendered = result.content
      .filter((block) => block.type === 'text')
      .map((block) => block.text)
      .join('');
    expect(rendered).toContain(label);
    expect(rendered).toContain(
      'The effective row limit is 1000; larger requested limits are capped.',
    );
  });

  it('renders query structured rows and real multiline strings on the content surface', async () => {
    const handle = await stage();
    const result = await runToolContract(dataframeQueryTool, {
      canvas_id: handle.canvas_id,
      sql: `SELECT label, ORT, T2M FROM ${handle.table} WHERE T2M > 0 ORDER BY T2M`,
      rowLimit: 2,
    });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      canvas_id: handle.canvas_id,
      shownCount: 2,
      truncated: true,
      countSemantics: 'materialized_prefix',
      rows: [
        { label: 'Seattle\nobservations', ORT: 'south | ``` facing', T2M: 200.125 },
        { label: 'Seattle\nobservations', ORT: 'south | ``` facing', T2M: 201.125 },
      ],
    });
    const text = result.content
      .filter((block) => block.type === 'text')
      .map((block) => block.text)
      .join('\n');
    for (const value of [
      handle.canvas_id,
      'label',
      'Seattle\nobservations',
      'south | ``` facing',
      '200.125',
      '201.125',
      'materialized_prefix',
    ])
      expect(text).toContain(value);
  });
  it('describes the real schema and nested scientific provenance on both surfaces', async () => {
    const handle = await stage();
    const ctx = {
      ...createMockContext({ errors: dataframeDescribeTool.errors }),
      state: fixture.ctx.state,
    };
    const output = await dataframeDescribeTool.handler(
      dataframeDescribeTool.input.parse({ canvas_id: handle.canvas_id }),
      ctx,
    );
    expect(dataframeDescribeTool.output!.parse(output)).toEqual(output);
    expect(output.tables[0]).toMatchObject({
      table: handle.table,
      rowCount: 400,
      provenance: {
        sourceTool: 'nasa_power_get_timeseries',
        envelope: { metadata: dataset().metadata },
      },
    });
    const text = dataframeDescribeTool.format!(dataframeDescribeTool.output!.parse(output))
      .filter((block) => block.type === 'text')
      .map((block) => block.text)
      .join('\n');
    for (const value of [
      handle.canvas_id,
      handle.table,
      'source\nline',
      'sourceTool',
      'T2M',
      'DOUBLE',
      'direction',
      '400',
    ])
      expect(text).toContain(value);
    expect(text).toMatch(/\]\(<?https:\/\/power\.larc\.nasa\.gov\/>?\)/);
  });
  it('mirrors classified failures and recovery text into content and structuredContent', async () => {
    const handle = await stage();
    for (const [sql, reason] of [
      ['SELECT FROM', 'invalid_sql'],
      ['SELECT * FROM not_here', 'missing_table'],
      ['SELECT 1; SELECT 2', 'multi_statement'],
      ["SELECT current_setting('memory_limit')", 'denied_function'],
    ]) {
      const result = await runToolContract(dataframeQueryTool, {
        canvas_id: handle.canvas_id,
        sql: sql!,
      });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: { data: { reason, recovery: { hint: expect.any(String) } } },
      });
      const text = result.content
        .filter((block) => block.type === 'text')
        .map((block) => block.text)
        .join('\n');
      expect(text).toContain(reason!);
    }
  });
  it('rejects malformed tokens, empty or oversized SQL and invalid row bounds at the public boundary', async () => {
    for (const input of [
      { canvas_id: 'bad', sql: 'SELECT 1' },
      { canvas_id: 'abcdefghij', sql: '' },
      { canvas_id: 'abcdefghij', sql: 'x'.repeat(16385) },
      { canvas_id: 'abcdefghij', sql: 'SELECT 1', rowLimit: 0 },
      { canvas_id: 'abcdefghij', sql: 'SELECT 1', rowLimit: -1 },
      { canvas_id: 'abcdefghij', sql: 'SELECT 1', rowLimit: 1.5 },
    ]) {
      const result = await runToolContract(dataframeQueryTool, input);
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: { code: JsonRpcErrorCode.InvalidParams, data: { reason: 'invalid_arguments' } },
      });
      expect(
        result.content
          .filter((block) => block.type === 'text')
          .map((block) => block.text)
          .join('\n'),
      ).toContain('invalid_arguments');
    }
    const handle = await stage();
    const longest = await runToolContract(dataframeQueryTool, {
      canvas_id: handle.canvas_id,
      sql: 'SELECT 1 AS one'.padEnd(16384, ' '),
    });
    expect(longest.structuredContent).toMatchObject({
      rows: [{ one: 1 }],
      countSemantics: 'exact',
    });
  });
  it('returns exact empty rows on both query surfaces beyond the staged end', async () => {
    const handle = await stage();
    const result = await runToolContract(dataframeQueryTool, {
      canvas_id: handle.canvas_id,
      sql: `SELECT T2M FROM ${handle.table} OFFSET 400`,
      rowLimit: 1001,
    });
    expect(result.structuredContent).toMatchObject({
      rows: [],
      rowCount: 0,
      shownCount: 0,
      truncated: false,
      countSemantics: 'exact',
      notice: 'The effective row limit is 1000; larger requested limits are capped.',
    });
    expect(
      result.content
        .filter((block) => block.type === 'text')
        .map((block) => block.text)
        .join('\n'),
    ).toContain('exact');
  });
  it('drops the real table and formats both idempotent outcomes completely', async () => {
    const handle = await stage();
    await fixture.service.present(
      dataset(),
      handle.canvas_id,
      fixture.ctx,
      'nasa_power_get_timeseries',
    );
    for (const dropped of [true, false]) {
      const output = await dataframeDropTool.handler(
        dataframeDropTool.input.parse({ canvas_id: handle.canvas_id, table: handle.table }),
        createMockContext({ errors: dataframeDropTool.errors }),
      );
      expect(output).toEqual({ canvas_id: handle.canvas_id, table: handle.table, dropped });
      const text = dataframeDropTool.format!(output)
        .filter((block) => block.type === 'text')
        .map((block) => block.text)
        .join('\n');
      for (const value of [handle.canvas_id, handle.table, String(dropped)])
        expect(text).toContain(value);
    }
  });

  it('characterizes string/null rowLimit, blank/null describe table, and required canvas_id rejection', async () => {
    const handle = await stage();
    const strLimit = await runToolContract(dataframeQueryTool, {
      canvas_id: handle.canvas_id,
      sql: `SELECT T2M FROM ${handle.table}`,
      rowLimit: '2',
    } as unknown as Parameters<typeof runToolContract<typeof dataframeQueryTool>>[1]);
    expect(strLimit.isError).not.toBe(true);
    expect(strLimit.structuredContent).toMatchObject({ shownCount: 2, truncated: true });

    const nullLimit = await runToolContract(dataframeQueryTool, {
      canvas_id: handle.canvas_id,
      sql: `SELECT T2M FROM ${handle.table}`,
      rowLimit: null,
    } as unknown as Parameters<typeof runToolContract<typeof dataframeQueryTool>>[1]);
    expect(nullLimit.isError).not.toBe(true);
    expect(nullLimit.structuredContent).toMatchObject({ shownCount: 100, truncated: true });

    for (const table of ['', null]) {
      const described = await runToolContract(dataframeDescribeTool, {
        canvas_id: handle.canvas_id,
        table,
      } as unknown as Parameters<typeof runToolContract<typeof dataframeDescribeTool>>[1]);
      expect(described.isError).not.toBe(true);
      expect(described.structuredContent).toMatchObject({
        canvas_id: handle.canvas_id,
        tables: [expect.objectContaining({ table: handle.table })],
      });
    }

    for (const bad of [
      runToolContract(dataframeQueryTool, { canvas_id: '', sql: 'SELECT 1' }),
      runToolContract(dataframeDescribeTool, { canvas_id: '' }),
      runToolContract(dataframeDropTool, { canvas_id: '', table: handle.table }),
      runToolContract(dataframeDropTool, { canvas_id: handle.canvas_id, table: '' }),
    ]) {
      const result = await bad;
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: { code: JsonRpcErrorCode.InvalidParams },
      });
    }
  });

  it('treats blank rowLimit as omitted default 100 and rejects whitespace or non-canonical numeric strings (#56)', async () => {
    const handle = await stage();
    const blank = await runToolContract(dataframeQueryTool, {
      canvas_id: handle.canvas_id,
      sql: `SELECT T2M FROM ${handle.table}`,
      rowLimit: '',
    } as unknown as Parameters<typeof runToolContract<typeof dataframeQueryTool>>[1]);
    expect(blank.isError).not.toBe(true);
    expect(blank.structuredContent).toMatchObject({ shownCount: 100, truncated: true });

    const spaced = await runToolContract(dataframeQueryTool, {
      canvas_id: handle.canvas_id,
      sql: `SELECT T2M FROM ${handle.table}`,
      rowLimit: ' 3 ',
    } as unknown as Parameters<typeof runToolContract<typeof dataframeQueryTool>>[1]);
    expect(spaced.isError).not.toBe(true);
    expect(spaced.structuredContent).toMatchObject({ shownCount: 3, truncated: true });

    for (const bad of ['   ', '01', '1e2', '-0', '1.50', 'NaN', 'Infinity', 'abc', true, false]) {
      const res = await runToolContract(dataframeQueryTool, {
        canvas_id: handle.canvas_id,
        sql: `SELECT T2M FROM ${handle.table}`,
        rowLimit: bad,
      } as unknown as Parameters<typeof runToolContract<typeof dataframeQueryTool>>[1]);
      expect(res.isError, String(bad)).toBe(true);
      expect(res.structuredContent, String(bad)).toMatchObject({
        error: { code: JsonRpcErrorCode.InvalidParams },
      });
    }
  });

  it('emits identical continuation guidance on both query surfaces when truncated and none when complete or empty (#64)', async () => {
    const handle = await stage();
    const textOf = (res: Awaited<ReturnType<typeof runToolContract>>) =>
      res.content
        .filter((block) => block.type === 'text')
        .map((block) => block.text)
        .join('\n');

    const truncatedCases: [string, string, number | undefined, number][] = [
      [
        'default rowLimit (100)',
        `SELECT periodKey, T2M FROM ${handle.table} ORDER BY CAST(periodKey AS INTEGER)`,
        undefined,
        100,
      ],
      [
        'explicit rowLimit (50)',
        `SELECT periodKey, T2M FROM ${handle.table} ORDER BY CAST(periodKey AS INTEGER)`,
        50,
        50,
      ],
      [
        'OFFSET-only query',
        `SELECT periodKey, T2M FROM ${handle.table} ORDER BY CAST(periodKey AS INTEGER) OFFSET 10`,
        50,
        50,
      ],
      [
        'outer LIMIT query',
        `SELECT periodKey, T2M FROM ${handle.table} ORDER BY CAST(periodKey AS INTEGER) LIMIT 120`,
        50,
        50,
      ],
      [
        'nested subquery with inner LIMIT',
        `SELECT * FROM (SELECT periodKey, T2M FROM ${handle.table} ORDER BY CAST(periodKey AS INTEGER) LIMIT 120) ORDER BY CAST(periodKey AS INTEGER)`,
        50,
        50,
      ],
    ];
    for (const [label, sql, rowLimit, expectedLimit] of truncatedCases) {
      const res = await runToolContract(dataframeQueryTool, {
        canvas_id: handle.canvas_id,
        sql,
        ...(rowLimit === undefined ? {} : { rowLimit }),
      });
      expect(res.isError, label).not.toBe(true);
      const sc = res.structuredContent as {
        shownCount: number;
        truncated: boolean;
        notice?: string;
      };
      expect(sc.truncated, label).toBe(true);
      expect(sc.shownCount, label).toBe(expectedLimit);
      expect(sc.notice, label).toBeDefined();
      expect(sc.notice, label).not.toContain('effective row limit');
      expect(sc.notice, label).toContain('ORDER BY');
      expect(sc.notice, label).toContain(`OFFSET ${expectedLimit}`);
      expect(sc.notice, label).not.toContain(`LIMIT ${expectedLimit} OFFSET ${expectedLimit}`);
      expect(sc.notice, label).toContain('SELECT COUNT(*) FROM (unpaged_query)');
      expect(sc.notice, label).not.toContain('<query>');
      expect(sc.notice, label).toContain('trailing semicolon');
      expect(sc.notice, label).toContain('-- comment');
      expect(markdownText(textOf(res)), label).toContain(sc.notice!);
    }

    for (const [label, sql, rowLimit] of [
      [
        'complete exact LIMIT',
        `SELECT periodKey, T2M FROM ${handle.table} ORDER BY CAST(periodKey AS INTEGER) LIMIT 50`,
        50,
      ],
      [
        'empty past end',
        `SELECT periodKey, T2M FROM ${handle.table} ORDER BY CAST(periodKey AS INTEGER) OFFSET 400`,
        50,
      ],
    ] as const) {
      const res = await runToolContract(dataframeQueryTool, {
        canvas_id: handle.canvas_id,
        sql,
        rowLimit,
      });
      expect(res.isError, label).not.toBe(true);
      expect(res.structuredContent, label).not.toHaveProperty('notice');
      expect(markdownText(textOf(res)), label).not.toContain(
        'SELECT COUNT(*) FROM (unpaged_query)',
      );
    }
  });

  it('supports compactProvenance on whole-canvas describe with boolean input repairs and preserves explicit table provenance (#66)', async () => {
    const captured = await capturedComparison();
    const presented = await fixture.service.presentComparison(
      captured,
      undefined,
      fixture.ctx,
      'nasa_power_compare_locations',
    );
    const canvasId = presented.dataset!.canvas_id;
    const obsTable = presented.dataset!.table;
    const summaryTables = [
      presented.summaryDatasets!.buckets.table,
      presented.summaryDatasets!.locations.table,
    ];
    const textOf = (res: Awaited<ReturnType<typeof runToolContract>>) =>
      res.content
        .filter((block) => block.type === 'text')
        .map((block) => block.text)
        .join('\n');

    type DescribeResultWire = {
      tables: {
        table: string;
        provenance: { sourceTool: string; createdAt: string; envelope?: unknown; sameAs?: string };
      }[];
    };

    const fullDefault = await runToolContract(dataframeDescribeTool, { canvas_id: canvasId });
    expect(fullDefault.isError).not.toBe(true);
    const fullJsonSize = JSON.stringify(fullDefault.structuredContent).length;
    const fullTextSize = textOf(fullDefault).length;

    for (const [label, extra] of [
      ['omitted', {}],
      ['false', { compactProvenance: false }],
      ['blank string', { compactProvenance: '' }],
      ['null', { compactProvenance: null }],
      ['string false', { compactProvenance: 'false' }],
    ] as const) {
      const res = await runToolContract(dataframeDescribeTool, {
        canvas_id: canvasId,
        ...extra,
      } as unknown as Parameters<typeof runToolContract<typeof dataframeDescribeTool>>[1]);
      expect(res.isError, label).not.toBe(true);
      const wire = res.structuredContent as DescribeResultWire;
      expect(wire.tables, label).toHaveLength(3);
      for (const entry of wire.tables) {
        expect(entry.provenance.envelope, `${label}:${entry.table}`).toBeDefined();
        expect(entry.provenance.sameAs, `${label}:${entry.table}`).toBeUndefined();
      }
    }

    for (const [label, extra] of [
      ['true with omitted table', { compactProvenance: true }],
      ['string true with omitted table', { compactProvenance: 'true' }],
      ['true with empty table', { table: '', compactProvenance: true }],
      ['true with null table', { table: null, compactProvenance: true }],
    ] as const) {
      const res = await runToolContract(dataframeDescribeTool, {
        canvas_id: canvasId,
        ...extra,
      } as unknown as Parameters<typeof runToolContract<typeof dataframeDescribeTool>>[1]);
      expect(res.isError, label).not.toBe(true);
      const wire = res.structuredContent as DescribeResultWire;
      expect(wire.tables, label).toHaveLength(3);
      const obsEntry = wire.tables.find((entry) => entry.table === obsTable);
      expect(obsEntry?.provenance.envelope, label).toBeDefined();
      expect(obsEntry?.provenance.sameAs, label).toBeUndefined();
      for (const summaryTable of summaryTables) {
        const entry = wire.tables.find((item) => item.table === summaryTable);
        expect(entry?.provenance, `${label}:${summaryTable}`).toEqual({
          sourceTool: 'nasa_power_compare_locations',
          createdAt: obsEntry!.provenance.createdAt,
          sameAs: obsTable,
        });
      }
      const rendered = textOf(res);
      expect(rendered, label).toContain('sameAs');
      expect(rendered, label).toContain(obsTable);
      expect(JSON.stringify(wire).length, label).toBeLessThan(fullJsonSize * 0.5);
      expect(rendered.length, label).toBeLessThan(fullTextSize * 0.5);
    }

    const explicitSummary = await runToolContract(dataframeDescribeTool, {
      canvas_id: canvasId,
      table: summaryTables[0]!,
      compactProvenance: true,
    });
    expect(explicitSummary.isError).not.toBe(true);
    const explicitWire = explicitSummary.structuredContent as DescribeResultWire;
    expect(explicitWire.tables).toHaveLength(1);
    expect(explicitWire.tables[0]?.provenance.envelope).toBeDefined();
    expect(explicitWire.tables[0]?.provenance.sameAs).toBeUndefined();
    expect(textOf(explicitSummary)).toContain('envelope');
    expect(textOf(explicitSummary)).not.toContain('sameAs');

    for (const bad of [' ', 'yes', 1, 0]) {
      const res = await runToolContract(dataframeDescribeTool, {
        canvas_id: canvasId,
        compactProvenance: bad,
      } as unknown as Parameters<typeof runToolContract<typeof dataframeDescribeTool>>[1]);
      expect(res.isError, String(bad)).toBe(true);
      expect(res.structuredContent, String(bad)).toMatchObject({
        error: {
          code: JsonRpcErrorCode.InvalidParams,
          data: { reason: 'invalid_arguments', recovery: { hint: expect.any(String) } },
        },
      });
      expect(textOf(res), String(bad)).toContain('invalid_arguments');
    }
  });
});
