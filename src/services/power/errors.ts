/** @fileoverview POWER classified failures and recoveries. @module services/power/errors */
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import type { Resolution } from './types.js';

/** Reference bodies are fetched whole, independent of observation inputs or local pagination. */
export const REFERENCE_LIMIT_RECOVERY =
  'Retry later; if the reference response still exceeds the size limit, report it to the server maintainer. Local filters, pagination, and observation inputs cannot reduce this upstream reference response.';

/** Indicators point responses have a fixed summary shape independent of the requested year span. */
export const DESIGN_CONDITIONS_LIMIT_RECOVERY =
  'Retry later; if the design-conditions response still exceeds the size limit, report it to the server maintainer. Year range changes do not reduce the fixed Indicators summary response.';

/** PRUVE uses its own station catalog, separate from the observation dictionaries. */
export const STATION_REJECTION_RECOVERY =
  'Check the NASA message and choose a different station comparison window.';

/** Approximate NASA POWER hourly JSON value ceiling (parameters × hours). */
export const HOURLY_JSON_APPROX_VALUES = 300_000;

/** Limit names reported on `dataset_limit` refusals. */
export type DatasetLimitName =
  'bodyBytes' | 'comparisonBodyBytes' | 'columns' | 'rows' | 'rowBytes' | 'inlineCharacters';

/** Units paired with each `dataset_limit` threshold and measurement. */
export type DatasetLimitUnit = 'bytes' | 'columns' | 'rows' | 'characters';

/** Caller surface used to tailor `dataset_limit` narrowing guidance. */
export type DatasetLimitSurface =
  | 'point'
  | 'climatology'
  | 'region'
  | 'comparison'
  | 'design_conditions'
  | 'station_validation'
  | 'reference'
  | 'generic';

/** Structured bounds reported when a dataset exceeds a configured workload limit. */
export type DatasetLimitDetails = {
  readonly message: string;
  readonly limit: DatasetLimitName;
  readonly unit: DatasetLimitUnit;
  readonly threshold: number;
  readonly measured: number;
  readonly lowerBound?: boolean;
  readonly surface?: DatasetLimitSurface;
};

/** Context for tailoring upstream HTTP 422 size-refusal recoveries on data endpoints. */
export type UpstreamDataContext = {
  readonly kind: 'point' | 'region';
  readonly temporalResolution: Resolution;
  readonly effectiveParameterCount: number;
};

const DAILY_REGION_366_RE = /time\s+period\s+greater\s+than\s+366\s+days/i;
const HOURLY_EXTENT_RE = /shorten\s+(?:the\s+|your\s+)?(?:requested\s+)?time\s+extent/i;
const JSON_WORD_RE = /\bjson\b/i;

/** Recoveries shared with the tool error contracts. */
export const RECOVERIES = {
  unsupported_parameter:
    'Use nasa_power_search_parameters with the same community and temporalResolution to choose supported parameter codes.',
  unsupported_preset:
    'Use nasa_power_list_reference topic presets to choose a preset supported at this temporal resolution.',
  invalid_window: 'Resend the request with dates or years inside the range this error states.',
  invalid_region:
    'Send ordered bounds spanning 2 to 10 degrees per axis; split antimeridian regions into separate calls.',
  invalid_correction:
    'Use nasa_power_list_reference topic wind_surfaces and supply both windElevation and windSurface for corrected wind speed.',
  upstream_rejected:
    'Inspect the returned NASA messages, then use nasa_power_list_reference topic coverage or nasa_power_search_parameters to revise the request.',
  upstream_rate_limited:
    'Wait for the reported retry delay before repeating this request; reuse an existing result when possible.',
  request_queue_full: 'Wait for pending requests to finish, then retry a smaller request.',
  dataset_limit:
    'Narrow the date window, region, selected parameters, or location count and retry the producing tool.',
} as const;

/**
 * Return a tailored `upstream_rejected` recovery hint when NASA POWER refuses a data request
 * with HTTP 422 for exceeding its daily regional 366-day limit or hourly JSON extent guideline.
 * Returns `undefined` for unrelated 422s so the default recovery stays unchanged.
 */
export function upstreamSizeRejectionRecovery(
  context: UpstreamDataContext,
  status: number,
  messages: readonly string[],
): string | undefined {
  if (status !== 422) return undefined;
  if (
    context.kind === 'region' &&
    context.temporalResolution === 'daily' &&
    messages.some((message) => DAILY_REGION_366_RE.test(message))
  )
    return 'NASA POWER limits daily regional requests to 366 days per call. Split the date window into calls of at most 366 days each and retry, or check nasa_power_list_reference topic coverage for sizing guidance.';
  if (
    context.kind === 'point' &&
    context.temporalResolution === 'hourly' &&
    context.effectiveParameterCount > 0 &&
    messages.some((message) => HOURLY_EXTENT_RE.test(message) && JSON_WORD_RE.test(message))
  ) {
    const count = context.effectiveParameterCount;
    const approxDays = Math.max(1, Math.floor(HOURLY_JSON_APPROX_VALUES / (count * 24)));
    return `NASA POWER limits hourly JSON requests to roughly 300,000 values (parameters × hours). Shorten the date window (roughly ~${approxDays.toLocaleString('en-US')} days or less for ${count} effective ${count === 1 ? 'parameter' : 'parameters'}, approximate and not guaranteed to fit) or select fewer parameters, and check nasa_power_list_reference topic coverage for sizing guidance.`;
  }
  return undefined;
}

/** Tailor `dataset_limit` narrowing advice to the breached bound and caller surface. */
export function datasetLimitRecovery(
  limit: DatasetLimitName,
  surface: DatasetLimitSurface = 'generic',
): string {
  if (surface === 'reference') return REFERENCE_LIMIT_RECOVERY;
  if (surface === 'design_conditions') return DESIGN_CONDITIONS_LIMIT_RECOVERY;
  if (surface === 'station_validation')
    return 'Shorten the daily station comparison window and retry.';
  if (limit === 'columns') {
    if (surface === 'region')
      return 'Request a single concrete parameter code rather than one that expands into many columns, and retry.';
    if (surface === 'comparison')
      return 'Select fewer parameters (or replace broad alias expansions with specific parameter codes) across the compared locations and retry.';
    return 'Select fewer parameters (or replace broad alias expansions with specific parameter codes) and retry.';
  }
  if (limit === 'inlineCharacters') {
    if (surface === 'climatology')
      return 'Select fewer parameters (or replace broad alias expansions with specific parameter codes) so the complete climatology envelope fits within the 40,000-character response budget, then retry.';
    if (surface === 'point')
      return 'Select fewer parameters or narrow the date window so the complete response envelope fits within the 40,000-character response budget, then retry.';
    if (surface === 'region')
      return 'Narrow the date window or use a smaller latitude/longitude bounding box so the complete regional envelope fits within the 40,000-character response budget, then retry.';
    if (surface === 'comparison')
      return 'Compare fewer locations, select fewer parameters, or narrow the date window so the complete response envelope fits within the 40,000-character response budget, then retry.';
    return 'Reduce the selected parameters, date window, region, or location count so the complete response envelope fits within the 40,000-character response budget, then retry.';
  }
  if (limit === 'comparisonBodyBytes' || surface === 'comparison')
    return 'Narrow the date window, select fewer parameters, or compare fewer locations per call, then retry.';
  if (surface === 'region')
    return 'Narrow the date window or use a smaller latitude/longitude bounding box, then retry.';
  if (surface === 'climatology')
    return 'Select fewer parameters (or replace broad alias expansions with specific parameter codes) and retry.';
  if (surface === 'point') return 'Narrow the date window or select fewer parameters, then retry.';
  return RECOVERIES.dataset_limit;
}

/** Create a `dataset_limit` failure carrying structured limit metrics and tailored recovery. */
export function datasetLimitError({
  message,
  limit,
  unit,
  threshold,
  measured,
  lowerBound,
  surface = 'generic',
}: DatasetLimitDetails): McpError {
  return powerError('dataset_limit', message, {
    limit,
    unit,
    threshold,
    measured,
    ...(lowerBound ? { lowerBound: true } : {}),
    recovery: { hint: datasetLimitRecovery(limit, surface) },
  });
}
/**
 * Append client-actionable error data to `message`, one `path: value` line per fact. Values keep
 * their own line breaks and markup: the framework escapes the whole message for `content[]`, so a
 * CommonMark parse reads it back exactly. Keys the framework renders itself are skipped, except
 * `retryAfter`, which a comparison's `failed[].message` copy would otherwise lose.
 */
export function describePowerError(message: string, data: Record<string, unknown>): string {
  const lines: string[] = [];
  const visit = (value: unknown, path: string): void => {
    if (Array.isArray(value)) {
      if (!value.length) lines.push(`${path}: []`);
      for (const [index, entry] of value.entries()) visit(entry, `${path}[${index}]`);
    } else if (value !== null && typeof value === 'object') {
      const entries = Object.entries(value);
      if (!entries.length) lines.push(`${path}: {}`);
      for (const [key, entry] of entries) visit(entry, `${path}.${key}`);
    } else if (value !== undefined) lines.push(`${path}: ${String(value)}`);
  };
  for (const [key, value] of Object.entries(data)) {
    if (!['reason', 'retryable', 'recovery', 'requestId'].includes(key)) visit(value, key);
  }
  return lines.length ? `${message}\n${lines.join('\n')}` : message;
}
/**
 * A window refusal stating the range in force: `<Product> <dates|years> must fall within <start>
 * to <end>.`, with the ordering `rule` appended when that is what failed.
 */
export function windowError(
  resolution: Resolution,
  start: string,
  end: string,
  rule?: string,
): McpError {
  const product = `${resolution[0]?.toUpperCase()}${resolution.slice(1)}`;
  const unit = resolution === 'daily' || resolution === 'hourly' ? 'dates' : 'years';
  return powerError(
    'invalid_window',
    `${product} ${unit} must fall within ${start} to ${end}${rule ? `, ${rule}` : ''}.`,
  );
}
/** Create an advertised service failure. */
export function powerError(
  reason: keyof typeof RECOVERIES,
  message: string,
  data: Record<string, unknown> = {},
): McpError {
  const limited = reason === 'upstream_rate_limited' || reason === 'request_queue_full';
  return new McpError(
    limited ? JsonRpcErrorCode.RateLimited : JsonRpcErrorCode.ValidationError,
    describePowerError(message, data),
    {
      reason,
      retryable: limited,
      recovery: { hint: RECOVERIES[reason] },
      ...data,
    },
  );
}
/** Scientific shapes are deterministic failures and must never be retried. */
export function shapeError(message: string): McpError {
  return new McpError(JsonRpcErrorCode.SerializationError, message, { retryable: false });
}
