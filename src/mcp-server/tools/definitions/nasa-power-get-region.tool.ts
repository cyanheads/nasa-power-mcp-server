/** @fileoverview Retrieve complete native-grid regional data. @module mcp-server/tools/definitions/nasa-power-get-region.tool */
import { tool, z } from '@cyanheads/mcp-ts-core';
import { CanvasIdSchema } from '@cyanheads/mcp-ts-core/canvas';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { formatFaithfully } from '@/services/canvas/format.js';
import { composeNotices, getCanvasService } from '@/services/canvas/index.js';
import { estimateRegionBytes } from '@/services/canvas/producer-estimate.js';
import {
  DatasetHandleSchema,
  datasetNotices,
  getPowerService,
  normalizeDateWindow,
  optionalBlank,
  RECOVERIES,
  RegionalDatasetSchema,
  RegionRequestSchema,
} from '@/services/power/index.js';
import { rewriteAliasedParameters } from '@/services/power/unserved-parameters.js';

const regionCanvasId = optionalBlank(
  CanvasIdSchema.optional(),
  'Live canvas_id from a prior response; under DuckDB, stages even inline-fitting regions onto that canvas for SQL joins',
);
const regionCompactSplit = z
  .boolean()
  .optional()
  .describe(
    'When true and an oversized refusal includes a split, return a factored splitPlan (groups, windows, optional skip, and callCount) instead of full calls',
  );

/** Retrieve one parameter across the complete returned native grid. */
export const getRegionTool = tool('nasa_power_get_region', {
  title: 'Get NASA POWER region',
  description:
    'Retrieve one parameter over ordered latitude/longitude bounds spanning 2–10 degrees per axis, at daily, monthly or climatology resolution. Regional climatology uses the precomputed source period and accepts no year fields; use nasa_power_get_climatology for custom years at a point. Split antimeridian regions into separate calls. Returns cell identities and separate per-period equal-weight cell statistics, not area-weighted estimates. Oversized observations and summaries, or any call supplying a live canvas_id under DuckDB, stage completely with SQL handles; query summaryDataset in summaryIndex order. Pass compactSplit: true to receive a compact factored splitPlan instead of repeating bounds across split refusals.',
  annotations: { readOnlyHint: true, openWorldHint: true },
  input: z.discriminatedUnion('temporalResolution', [
    RegionRequestSchema.options[0].extend({
      canvas_id: regionCanvasId,
      compactSplit: regionCompactSplit,
    }),
    RegionRequestSchema.options[1].extend({
      canvas_id: regionCanvasId,
      compactSplit: regionCompactSplit,
    }),
    RegionRequestSchema.options[2].extend({
      canvas_id: regionCanvasId,
      compactSplit: regionCompactSplit,
    }),
  ]),
  output: RegionalDatasetSchema.extend({
    rowCount: z.number().int().describe('Exact full normalized observation count'),
    dataset: DatasetHandleSchema.nullable().describe(
      'Full-table handle when observations are staged (on overflow or when canvas_id is supplied under DuckDB); null when returned inline without staging',
    ),
    summaryCount: z
      .number()
      .int()
      .optional()
      .describe('Exact complete cross-cell summary count when summaries are staged'),
    summaryDataset: DatasetHandleSchema.optional().describe(
      'Complete cross-cell summaries ordered by summaryIndex; SQL NULL units restore an omitted source unit',
    ),
  }),
  enrichment: {
    notice: z
      .string()
      .optional()
      .describe(
        'Non-fatal guidance, such as parameter aliasing (PRECTOT to PRECTOTCORR), UTC-only parameters requested under LST, all-null parameters, interim data sources (GEOSIT/FLASHFLUX), or why an inline result was not staged on a supplied canvas_id',
      ),
  },
  errors: [
    {
      reason: 'unsupported_parameter',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A selected code is unavailable for the community and resolution',
      recovery:
        'Use nasa_power_search_parameters with the same community and temporalResolution to choose supported parameter codes.',
      thrownBy: 'service',
    },
    {
      reason: 'invalid_window',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The requested window is reversed or outside source coverage',
      recovery: RECOVERIES.invalid_window,
      thrownBy: 'service',
    },
    {
      reason: 'invalid_correction',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The parameter is a point-only correction, PSC or WSC',
      recovery:
        'Request WS10M or WS50M instead of WSC, or PS instead of PSC, for the region; corrected values need nasa_power_get_timeseries or nasa_power_get_climatology at a point.',
      thrownBy: 'service',
    },
    {
      reason: 'upstream_rejected',
      code: JsonRpcErrorCode.ValidationError,
      when: 'NASA rejects the scientific request or reference lookup',
      recovery:
        'Inspect the returned NASA messages (daily regional requests cover at most 366 days per call), then use nasa_power_list_reference topic coverage or nasa_power_search_parameters to revise the request.',
      thrownBy: 'service',
    },
    {
      reason: 'upstream_rate_limited',
      code: JsonRpcErrorCode.RateLimited,
      when: 'NASA rate limits a request or shared reference lookup',
      recovery:
        'Wait for the reported retry delay before repeating this request; reuse an existing result when possible.',
      thrownBy: 'service',
      retryable: true,
    },
    {
      reason: 'request_queue_full',
      code: JsonRpcErrorCode.RateLimited,
      when: 'Source scheduling capacity is exhausted',
      recovery: 'Wait for pending requests to finish, then retry a smaller request.',
      thrownBy: 'service',
      retryable: true,
    },
    {
      reason: 'canvas_required',
      code: JsonRpcErrorCode.ConfigurationError,
      when: 'Oversized observations or summaries require an enabled workspace',
      recovery:
        'Re-send the request as the calls or splitPlan listed in the error (pass compactSplit: true for a factored splitPlan), each sized to fit inline, or use the npm or Docker distribution with CANVAS_PROVIDER_TYPE=duckdb.',
      thrownBy: 'service',
    },
    {
      reason: 'canvas_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'The supplied canvas token is absent or expired',
      recovery:
        'Check canvas_id against the producing response, or rerun the producing tool to stage a fresh dataset.',
      thrownBy: 'service',
    },
    {
      reason: 'producer_capacity_exhausted',
      code: JsonRpcErrorCode.RateLimited,
      when: 'Other data calls hold the in-flight capacity this call needs past its admission wait',
      recovery:
        'Another data call is in flight and holds the capacity this call needs; retry when it returns.',
      thrownBy: 'service',
      retryable: true,
    },
    {
      reason: 'canvas_capacity_exhausted',
      code: JsonRpcErrorCode.RateLimited,
      when: 'Canvas count, table or retained staging capacity is exhausted',
      recovery:
        'Inspect the error details to follow any listed split calls or splitPlan (pass compactSplit: true for a factored splitPlan), omit canvas_id or use another live canvas when a table cap is reached, narrow the request when retained memory is full, or wait for staged tables to expire before retrying.',
      thrownBy: 'service',
      retryable: true,
    },
    {
      reason: 'canvas_busy',
      code: JsonRpcErrorCode.RateLimited,
      when: 'Another query, staging or removal occupies the supplied canvas',
      recovery: 'A query or operation is already in flight; retry this call when it returns.',
      thrownBy: 'service',
      retryable: true,
    },
    {
      reason: 'invalid_region',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Regional axes are reversed or span outside 2–10 degrees',
      recovery:
        'Send ordered bounds spanning 2 to 10 degrees per axis; split antimeridian regions into separate calls.',
      thrownBy: 'service',
    },
    {
      reason: 'dataset_limit',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The complete native-grid dataset exceeds workload bounds',
      recovery:
        'Narrow the date window or use a smaller latitude/longitude bounding box based on the reported limit and measured size, then retry nasa_power_get_region.',
      thrownBy: 'service',
    },
  ],
  async handler(input, ctx) {
    const { canvas_id, compactSplit, ...request } = input;
    const normalized = normalizeDateWindow(request);
    const aliasNotice = rewriteAliasedParameters(
      [normalized.parameter],
      normalized.temporalResolution,
    ).notice;
    const canvas = getCanvasService();
    await canvas.verifyCanvasToken(canvas_id, ctx);
    return canvas.withProducer(estimateRegionBytes(normalized), ctx, async (producerCtx, lease) => {
      const power = getPowerService();
      const budget = power.createCallBudget(producerCtx, false, {
        deadlineMs: lease.remainingMs(),
        onHeldBytes: lease.bodyBytes,
      });
      const callCtx = { ...producerCtx, signal: budget.signal };
      const dataset = await power.region(normalized, callCtx, budget);
      const availability = await power.interimAvailability(normalized, [dataset], callCtx, budget);
      const dataNotice = composeNotices(aliasNotice, datasetNotices(dataset, availability));
      return canvas.presentRegion(
        dataset,
        canvas_id,
        callCtx,
        'nasa_power_get_region',
        lease,
        dataNotice,
        dataNotice,
        compactSplit,
      );
    });
  },
  format: formatFaithfully,
});
