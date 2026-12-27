/** @fileoverview Retrieve complete point timeseries data. @module mcp-server/tools/definitions/nasa-power-get-timeseries.tool */
import { tool, z } from '@cyanheads/mcp-ts-core';
import { CanvasIdSchema } from '@cyanheads/mcp-ts-core/canvas';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { formatFaithfully } from '@/services/canvas/format.js';
import { optionalBlank, PowerRequestSchema, RECOVERIES } from '@/services/power/index.js';
import { PointOutputSchema, presentPoint } from './point-contracts.js';

const timeseriesCanvasId = optionalBlank(
  CanvasIdSchema.optional(),
  'Live canvas_id from a prior response; under DuckDB, stages even inline-fitting results onto that canvas for SQL joins',
);
const timeseriesCompactSplit = z
  .boolean()
  .optional()
  .describe(
    'When true and an oversized refusal includes a split, return a factored splitPlan (groups, windows, optional skip, and callCount) instead of full calls',
  );

/** Retrieve source observations with complete scientific provenance. */
export const getTimeseriesTool = tool('nasa_power_get_timeseries', {
  title: 'Get NASA POWER timeseries',
  description:
    'Retrieve complete hourly, daily or monthly observations at latitude/longitude. Hourly and daily require startDate/endDate; monthly requires startYear/endYear. Use nasa_power_search_parameters for codes and nasa_power_list_reference for presets. Large results, or any call supplying a live canvas_id under DuckDB, stage a full-table handle; oversized summaries stage as summaryDataset with exact summaryCount, queried in summaryIndex order. Pass compactSplit: true to receive a compact factored splitPlan instead of repeating shared fields in split refusals.',
  annotations: { readOnlyHint: true, openWorldHint: true },
  input: z.discriminatedUnion('temporalResolution', [
    PowerRequestSchema.options[0].extend({
      canvas_id: timeseriesCanvasId,
      compactSplit: timeseriesCompactSplit,
    }),
    PowerRequestSchema.options[1].extend({
      canvas_id: timeseriesCanvasId,
      compactSplit: timeseriesCompactSplit,
    }),
    PowerRequestSchema.options[2].extend({
      canvas_id: timeseriesCanvasId,
      compactSplit: timeseriesCompactSplit,
    }),
  ]),
  output: PointOutputSchema,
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
      when: 'Selected parameter is unavailable for this community and resolution',
      recovery:
        'Use nasa_power_search_parameters with the same community and temporalResolution to choose supported parameter codes.',
      thrownBy: 'service',
    },
    {
      reason: 'unsupported_preset',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Preset is unavailable at this resolution',
      recovery:
        'Use nasa_power_list_reference topic presets to choose a preset supported at this temporal resolution.',
      thrownBy: 'service',
    },
    {
      reason: 'invalid_window',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Window is reversed, impossible or outside source coverage',
      recovery: RECOVERIES.invalid_window,
      thrownBy: 'service',
    },
    {
      reason: 'invalid_correction',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Wind settings are unpaired or correction inputs are missing',
      recovery:
        'Use nasa_power_list_reference topic wind_surfaces and supply both windElevation and windSurface for corrected wind speed.',
      thrownBy: 'service',
    },
    {
      reason: 'upstream_rejected',
      code: JsonRpcErrorCode.ValidationError,
      when: 'NASA rejects the scientific request',
      recovery:
        'Inspect the returned NASA messages (hourly JSON requests cover roughly 300,000 values of parameters × hours per call), then use nasa_power_list_reference topic coverage or nasa_power_search_parameters to revise the request.',
      thrownBy: 'service',
    },
    {
      reason: 'upstream_rate_limited',
      code: JsonRpcErrorCode.RateLimited,
      when: 'NASA responds with a rate limit',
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
      reason: 'dataset_limit',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Complete data exceeds a bounded workload limit',
      recovery:
        'Narrow the date window or select fewer parameters based on the reported limit and measured size, then retry nasa_power_get_timeseries.',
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
      when: 'The supplied workspace token is absent or expired',
      recovery:
        'Check canvas_id against the producing response, or rerun the producing tool to stage a fresh dataset.',
      thrownBy: 'service',
    },
  ],
  handler(input, ctx) {
    const { canvas_id, compactSplit, ...request } = input;
    return presentPoint(request, canvas_id, ctx, 'nasa_power_get_timeseries', compactSplit);
  },
  format: formatFaithfully,
});
