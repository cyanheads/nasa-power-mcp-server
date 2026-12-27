/** @fileoverview Retrieve complete point climatology data. @module mcp-server/tools/definitions/nasa-power-get-climatology.tool */
import { tool, z } from '@cyanheads/mcp-ts-core';
import { CanvasIdSchema } from '@cyanheads/mcp-ts-core/canvas';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { formatFaithfully } from '@/services/canvas/format.js';
import {
  NormalizedClimatologyRequestSchema,
  optionalBlank,
  PowerRequestSchema,
  RECOVERIES,
} from '@/services/power/index.js';
import { PointOutputSchema, presentPoint } from './point-contracts.js';
/** Retrieve source observations with complete scientific provenance. */
export const getClimatologyTool = tool('nasa_power_get_climatology', {
  title: 'Get NASA POWER climatology',
  description:
    'Retrieve complete monthly and annual climatology at latitude/longitude. Optionally supply both startYear and endYear, covering at least two calendar years; omitted years use the source product range. Use nasa_power_list_reference for presets and tilted solar aliases. Small profiles remain inline unless a live canvas_id is supplied under DuckDB, in which case they stage onto that canvas too; larger profiles return a complete table handle and bounded preview, preserving orientation text. Oversized summaries stage as summaryDataset with exact summaryCount, queried in summaryIndex order. Pass compactSplit: true to receive a compact factored splitPlan instead of repeating shared fields in split refusals.',
  annotations: { readOnlyHint: true, openWorldHint: true },
  input: PowerRequestSchema.options[3].omit({ temporalResolution: true }).extend({
    canvas_id: optionalBlank(
      CanvasIdSchema.optional(),
      'Live canvas_id from a prior response; under DuckDB, stages even inline-fitting profiles onto that canvas for SQL joins',
    ),
    compactSplit: z
      .boolean()
      .optional()
      .describe(
        'When true and an oversized refusal includes a split, return a factored splitPlan (groups, windows, optional skip, and callCount) instead of full calls',
      ),
  }),
  output: PointOutputSchema.extend({
    request: NormalizedClimatologyRequestSchema.describe(
      'Normalized climatology request and corrections',
    ),
  }),
  enrichment: {
    notice: z
      .string()
      .optional()
      .describe(
        'Non-fatal guidance, such as partial climatology coverage when a parameter starts after startYear, UTC-only parameters requested under LST, all-null parameters, interim data sources (GEOSIT/FLASHFLUX), or why an inline result was not staged on a supplied canvas_id',
      ),
  },
  errors: [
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
      when: 'Years are unpaired, span under two calendar years or fall outside source coverage',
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
        'Inspect the returned NASA messages, then use nasa_power_list_reference topic coverage or nasa_power_search_parameters to revise the request.',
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
        'Select fewer parameters (or replace broad alias expansions with specific parameter codes) based on the reported limit and measured size, then retry nasa_power_get_climatology.',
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
  ],
  async handler(input, ctx) {
    const { canvas_id, compactSplit, ...request } = input;
    const output = await presentPoint(
      { ...request, temporalResolution: 'climatology' },
      canvas_id,
      ctx,
      'nasa_power_get_climatology',
      compactSplit,
    );
    return {
      ...output,
      request: { ...output.request, temporalResolution: 'climatology' as const },
    };
  },
  format: formatFaithfully,
});
