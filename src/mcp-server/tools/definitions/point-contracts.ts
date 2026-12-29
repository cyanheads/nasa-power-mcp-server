/** @fileoverview Shared point output and source presentation. @module mcp-server/tools/definitions/point-contracts */
import type { Context } from '@cyanheads/mcp-ts-core';
import { z } from '@cyanheads/mcp-ts-core';
import { composeNotices, getCanvasService } from '@/services/canvas/index.js';
import { estimatePointBytes } from '@/services/canvas/producer-estimate.js';
import {
  DatasetHandleSchema,
  datasetNotices,
  getPowerService,
  normalizeDateWindow,
  PowerDatasetSchema,
  type PowerRequest,
} from '@/services/power/index.js';
import { rewriteAliasedParameters } from '@/services/power/unserved-parameters.js';

/** Full scientific envelope with exact row count and optional staged pointers. */
export const PointOutputSchema = PowerDatasetSchema.extend({
  rowCount: z.number().int().describe('Exact full normalized observation count'),
  dataset: DatasetHandleSchema.nullable().describe(
    'Full-table handle when observations are staged (on overflow or when canvas_id is supplied under DuckDB); null when returned inline without staging',
  ),
  summaryCount: z
    .number()
    .int()
    .optional()
    .describe('Exact complete summary count when summaries are staged; summaries then holds one'),
  summaryDataset: DatasetHandleSchema.optional().describe(
    'Complete summaries ordered by summaryIndex; SQL NULL units restore an omitted source unit',
  ),
});

/** Source retrieval and presentation share one producer reservation and the deadline started at tool entry. */
export async function presentPoint(
  request: PowerRequest,
  canvasId: string | undefined,
  ctx: Context,
  sourceTool: string,
  compactSplit?: boolean,
) {
  const normalized = normalizeDateWindow(request);
  const aliasNotice =
    normalized.selection.mode === 'parameters'
      ? rewriteAliasedParameters(normalized.selection.parameters, normalized.temporalResolution)
          .notice
      : undefined;
  const canvas = getCanvasService();
  await canvas.verifyCanvasToken(canvasId, ctx);
  return canvas.withProducer(estimatePointBytes(normalized), ctx, async (producerCtx, lease) => {
    const power = getPowerService();
    const budget = power.createCallBudget(producerCtx, false, {
      deadlineMs: lease.remainingMs(),
      onHeldBytes: lease.bodyBytes,
    });
    const callCtx = { ...producerCtx, signal: budget.signal };
    const dataset = await power.point(normalized, callCtx, budget);
    const availability = await power.interimAvailability(normalized, [dataset], callCtx, budget);
    const dataNotice = composeNotices(aliasNotice, datasetNotices(dataset, availability));
    return canvas.presentPoint(
      dataset,
      canvasId,
      callCtx,
      sourceTool,
      lease,
      dataNotice,
      dataNotice,
      compactSplit,
    );
  });
}
