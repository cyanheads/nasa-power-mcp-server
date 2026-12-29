/** @fileoverview Compare bounded POWER observations across locations. @module mcp-server/tools/definitions/nasa-power-compare-locations.tool */
import { tool, z } from '@cyanheads/mcp-ts-core';
import { CanvasIdSchema } from '@cyanheads/mcp-ts-core/canvas';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { formatFaithfully } from '@/services/canvas/format.js';
import { CompareRequestSchema, optionalBlank, RECOVERIES } from '@/services/power/index.js';
import { ComparisonOutputSchema, presentComparison } from './comparison-contracts.js';

const compareCanvasId = optionalBlank(
  CanvasIdSchema.optional(),
  'Live canvas_id from a prior response; under DuckDB, stages even inline-fitting comparisons onto that canvas for SQL joins',
);
const compareCompactSplit = z
  .boolean()
  .optional()
  .describe(
    'When true and an oversized refusal includes a split, return a factored splitPlan (groups, windows, optional skip, and callCount) instead of full calls',
  );

/** Compare sites without inventing scientific rankings or unit conversions. */
export const compareLocationsTool = tool('nasa_power_compare_locations', {
  title: 'Compare NASA POWER locations',
  description:
    'Compare 2–20 labeled coordinates with a shared parameter selection and window; climatology is the default resolution. One call compares the first 10 locations (the first 9 when 11 arrive) and returns the rest in deferredLocations, ready to send as locations in a second call. Duplicate labels retain separate input-position identities. Returns per-site provenance and valid-only annual/seasonal summaries; operational site failures preserve successes. Sort by a selected numeric code or a numeric member returned in expansions, including when selecting a group. Sorting uses observation means, monthly annual records or climatology ANN, with nulls last and stable ties; differing or unknown units cannot sort. Oversized observations and summaries, or any call supplying a live canvas_id under DuckDB, stage completely; summaryDatasets handles and summaryIndex preserve complete ordered summary arrays. Pass compactSplit: true to receive a compact factored splitPlan instead of repeating sites or selections across split refusals.',
  annotations: { readOnlyHint: true, openWorldHint: true },
  input: z.discriminatedUnion('temporalResolution', [
    CompareRequestSchema.options[0].extend({
      canvas_id: compareCanvasId,
      compactSplit: compareCompactSplit,
    }),
    CompareRequestSchema.options[1].extend({
      canvas_id: compareCanvasId,
      compactSplit: compareCompactSplit,
    }),
    CompareRequestSchema.options[2].extend({
      canvas_id: compareCanvasId,
      compactSplit: compareCompactSplit,
    }),
    CompareRequestSchema.options[3].extend({
      canvas_id: compareCanvasId,
      compactSplit: compareCompactSplit,
    }),
  ]),
  output: ComparisonOutputSchema,
  enrichment: {
    notice: z
      .string()
      .optional()
      .describe(
        'Non-fatal guidance, such as deferred input locations, parameter aliasing (PRECTOT to PRECTOTCORR), partial climatology coverage when a parameter starts after startYear, UTC-only parameters requested under LST, all-null parameters, interim data sources (GEOSIT/FLASHFLUX), or why an inline result was not staged on a supplied canvas_id',
      ),
  },
  errors: [
    {
      reason: 'invalid_window',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The window is reversed or outside source coverage, or climatology years are unpaired or span under two calendar years',
      recovery: RECOVERIES.invalid_window,
      thrownBy: 'service',
    },
    {
      reason: 'invalid_correction',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Correction inputs are unsupported or missing required dependencies',
      recovery:
        'Use nasa_power_list_reference topic wind_surfaces and supply both windElevation and windSurface for corrected wind speed.',
      thrownBy: 'service',
    },
    {
      reason: 'upstream_rejected',
      code: JsonRpcErrorCode.ValidationError,
      when: 'NASA rejects the scientific request or reference lookup',
      recovery:
        'Inspect the returned NASA messages (hourly JSON requests cover roughly 300,000 values of parameters × hours per call), then use nasa_power_list_reference topic coverage or nasa_power_search_parameters to revise the request.',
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
      reason: 'unsupported_preset',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The selected preset is unavailable at this resolution',
      recovery:
        'Use nasa_power_list_reference topic presets to choose a preset supported at this temporal resolution.',
      thrownBy: 'service',
    },
    {
      reason: 'all_locations_failed',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'Every requested location failed operationally',
      recovery:
        'Inspect each location failure and retry corrected locations with nasa_power_compare_locations.',
      thrownBy: 'service',
    },
    {
      reason: 'unsupported_parameter',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Selection or sort is unsupported or requested units are incomparable',
      recovery:
        'Use nasa_power_search_parameters with the same community and temporalResolution to choose supported parameter codes.',
      thrownBy: 'service',
    },
    {
      reason: 'dataset_limit',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The complete merged dataset exceeds workload bounds',
      recovery:
        'Narrow the date window, select fewer parameters, or compare fewer locations per call based on the reported limit and measured size, then retry nasa_power_compare_locations.',
      thrownBy: 'service',
    },
  ],
  handler(input, ctx) {
    const { canvas_id, compactSplit, ...request } = input;
    return presentComparison(request, canvas_id, ctx, compactSplit);
  },
  format: formatFaithfully,
});
