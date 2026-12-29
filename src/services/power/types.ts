/** @fileoverview Scientific request, source and output contracts. @module services/power/types */
import { z } from '@cyanheads/mcp-ts-core';
import { POWER_LIMITS } from '../../config/server-config.js';
import { type Preset, WIND_SURFACES } from './presets.js';

/** JSON-compatible metadata preserves unfamiliar upstream fields. */
export type JsonValue =
  null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
export const JsonValueSchema: z.ZodType<JsonValue> = z.lazy(() =>
  z.union([
    z.null(),
    z.boolean(),
    z.number(),
    z.string(),
    z.array(JsonValueSchema),
    z.record(z.string(), JsonValueSchema),
  ]),
);
const extra = z.record(z.string(), JsonValueSchema).describe('Additional upstream JSON fields');
/** Parameter/community codes are normalized before service validation. */
export const CodeSchema = z
  .string()
  .trim()
  .toUpperCase()
  .min(1)
  .max(128)
  .regex(/^[A-Z][A-Z0-9_]*$/)
  .describe('NASA POWER parameter code');
export const CommunitySchema = z
  .enum(['RE', 'SB', 'AG'])
  .describe('NASA community controlling parameter units');
export const ResolutionSchema = z
  .enum(['hourly', 'daily', 'monthly', 'climatology'])
  .describe('Source temporal resolution');
export type Community = z.infer<typeof CommunitySchema>;
export type Resolution = z.infer<typeof ResolutionSchema>;
/** Explicit preset or parameter selection. */
export const SelectionSchema = z
  .discriminatedUnion('mode', [
    z
      .strictObject({
        mode: z.literal('preset').describe('Select a named group'),
        preset: z
          .enum(['solar_pv', 'wind_turbine', 'building_hvac', 'agroclimatology', 'water_balance'])
          .describe('Parameter group from nasa_power_list_reference topic presets'),
      })
      .describe('Named preset selection'),
    z
      .strictObject({
        mode: z.literal('parameters').describe('Select exact codes'),
        parameters: z
          .array(CodeSchema)
          .min(1)
          .max(20)
          .describe(
            'Unique codes from nasa_power_search_parameters for the selected community and temporalResolution; PSC/WSC corrections count toward the effective limit',
          ),
      })
      .describe('Explicit parameter selection'),
  ])
  .describe('Parameter selection');
export type Selection = z.infer<typeof SelectionSchema>;
const hourlySelection = z
  .discriminatedUnion('mode', [
    SelectionSchema.options[0],
    SelectionSchema.options[1]
      .extend({
        parameters: SelectionSchema.options[1].shape.parameters.max(15),
      })
      .describe('Explicit hourly parameter selection'),
  ])
  .default({ mode: 'preset', preset: 'solar_pv' })
  .describe('Hourly parameter selection; at most 15 effective codes including PSC/WSC corrections');
const latitude = z.number().min(-90).max(90).describe('Latitude in degrees north');
const longitude = z.number().min(-180).max(180).describe('Longitude in degrees east');
const DATE_PATTERN = /^(?:\d{4}-\d{1,2}-\d{1,2}|\d{8})$/;
const DATE_FORMAT_MESSAGE =
  'Expected a real Gregorian date in YYYY-MM-DD, YYYY-M-D or YYYYMMDD format (for example, 2025-06-01, 2025-6-1 or 20250601)';

/** Normalize YYYY-MM-DD, YYYY-M-D or YYYYMMDD to padded YYYY-MM-DD, or undefined if not a real Gregorian date. */
export function normalizeDate(value: string): string | undefined {
  let year: number;
  let month: number;
  let day: number;
  if (/^\d{8}$/.test(value)) {
    year = Number(value.slice(0, 4));
    month = Number(value.slice(4, 6));
    day = Number(value.slice(6, 8));
  } else if (/^\d{4}-\d{1,2}-\d{1,2}$/.test(value)) {
    const [y, m, d] = value.split('-');
    year = Number(y);
    month = Number(m);
    day = Number(d);
  } else {
    return undefined;
  }
  if (month < 1 || month > 12 || day < 1 || day > 31) return undefined;
  const candidate = new Date(0);
  candidate.setUTCFullYear(year, month - 1, day);
  if (
    candidate.getUTCFullYear() !== year ||
    candidate.getUTCMonth() !== month - 1 ||
    candidate.getUTCDate() !== day
  )
    return undefined;
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/** Validate real padded Gregorian YYYY-MM-DD dates without manufacturing timestamps. */
export function isDate(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(value) && normalizeDate(value) === value;
}

/** Drop own keys whose value is `undefined` so blank-omitted fields match truly absent keys. */
function stripUndefined<T extends Record<string, unknown>>(record: T): T {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (value !== undefined) out[key] = value;
  }
  return out as T;
}

/** Normalize date-window fields (`startDate`, `endDate`) to padded `YYYY-MM-DD` when present. */
export function normalizeDateWindow<T extends { temporalResolution: Resolution }>(request: T): T {
  const cleaned = stripUndefined(request as Record<string, unknown>) as T;
  if (cleaned.temporalResolution !== 'hourly' && cleaned.temporalResolution !== 'daily')
    return cleaned;
  const dated = cleaned as T & { startDate: string; endDate: string };
  return {
    ...dated,
    startDate: normalizeDate(dated.startDate) ?? dated.startDate,
    endDate: normalizeDate(dated.endDate) ?? dated.endDate,
  };
}

/** Map an empty form-client string to `undefined` while leaving whitespace strings untouched. */
export function optionalBlank<T extends z.ZodType>(schema: T, description: string) {
  return z.preprocess((value) => (value === '' ? undefined : value), schema).describe(description);
}

/**
 * Map an empty form-client string to `undefined` and preserve framework `string_as_number`
 * parsing (trimmed finite decimal strings where `String(n) === trimmed`), which `z.preprocess`
 * otherwise bypasses.
 */
function parseOptionalNumericInput(value: unknown): unknown {
  if (value === '') return undefined;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.length > 0) {
      const parsed = Number(trimmed);
      if (Number.isFinite(parsed) && String(parsed) === trimmed) return parsed;
    }
  }
  return value;
}

/** Wrap an optional or defaulted numeric input field so `""` omits it and decimal strings parse. */
export function optionalBlankNumber<T extends z.ZodType>(schema: T, description: string) {
  return z.preprocess(parseOptionalNumericInput, schema).describe(description);
}

/** True only for a form-client blank sort `{ parameter: '', direction: '' }` with no extra keys. */
function isBlankSort(value: unknown): boolean {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  if (keys.length !== 2) return false;
  const record = value as Record<string, unknown>;
  return (
    Object.hasOwn(record, 'parameter') &&
    Object.hasOwn(record, 'direction') &&
    record.parameter === '' &&
    record.direction === ''
  );
}

const date = z
  .string()
  .regex(DATE_PATTERN, DATE_FORMAT_MESSAGE)
  .refine(
    (value) => !DATE_PATTERN.test(value) || normalizeDate(value) !== undefined,
    DATE_FORMAT_MESSAGE,
  )
  .describe('Inclusive Gregorian date in YYYY-MM-DD, YYYY-M-D or YYYYMMDD format');
/** Daily comparisons use the same coordinate and calendar inputs as observations. */
export const StationRequestSchema = z.strictObject({
  latitude,
  longitude,
  parameter: CodeSchema.describe(
    'One daily PRUVE station code, for example T2M, WS10M_MAX or ALLSKY_SFC_SW_DWN',
  ),
  startDate: date,
  endDate: date,
});
const year = z.number().int().min(1981).max(9999).describe('Calendar year');
const UNITS_DESCRIPTION = 'Requested units mode; response units remain authoritative';
const TIME_STANDARD_DESCRIPTION =
  'Local solar time or UTC. IMERG and TEMPO require UTC and return fill values under LST. For recent daily solar data, interim FLASHFLUX values may be available only under LST.';
const SITE_ELEVATION_DESCRIPTION =
  'Site elevation in meters; supplying it adds PSC to the effective parameter selection';
const WIND_ELEVATION_DESCRIPTION =
  'Wind correction height in meters; requires windSurface and adds WSC to the effective parameter selection';
const WIND_SURFACE_DESCRIPTION =
  'Wind surface paired with windElevation; airport_ice and airport ice alias airportice';
const SORT_DESCRIPTION =
  'Sort by a selected numeric parameter or a numeric member of a selected group, using comparable annual values or observation means. Group codes, orientations and climate zone categories are not sortable.';

const common = {
  community: CommunitySchema.default('RE'),
  units: z.enum(['metric', 'imperial']).default('metric').describe(UNITS_DESCRIPTION),
  timeStandard: z.enum(['LST', 'UTC']).default('LST').describe(TIME_STANDARD_DESCRIPTION),
};
const commonInput = {
  community: optionalBlank(
    CommunitySchema.default('RE'),
    'NASA community controlling parameter units',
  ),
  units: optionalBlank(common.units, UNITS_DESCRIPTION),
  timeStandard: optionalBlank(common.timeStandard, TIME_STANDARD_DESCRIPTION),
};
const point = {
  ...common,
  latitude,
  longitude,
  selection: SelectionSchema.default({ mode: 'preset', preset: 'solar_pv' }),
  siteElevation: z.number().optional().describe(SITE_ELEVATION_DESCRIPTION),
  windElevation: z.number().min(10).max(300).optional().describe(WIND_ELEVATION_DESCRIPTION),
  windSurface: z
    .enum([
      ...(Object.keys(WIND_SURFACES) as (keyof typeof WIND_SURFACES)[]),
      'airport_ice',
      'airport ice',
    ])
    .optional()
    .describe(WIND_SURFACE_DESCRIPTION),
};
const pointInput = {
  ...point,
  ...commonInput,
  siteElevation: optionalBlankNumber(point.siteElevation, SITE_ELEVATION_DESCRIPTION),
  windElevation: optionalBlankNumber(point.windElevation, WIND_ELEVATION_DESCRIPTION),
  windSurface: optionalBlank(point.windSurface, WIND_SURFACE_DESCRIPTION),
};
const windows = {
  hourly: {
    temporalResolution: z.literal('hourly').describe('Hourly observations'),
    startDate: date,
    endDate: date,
  },
  daily: {
    temporalResolution: z
      .literal(['daily', ''])
      .default('daily')
      .transform((value): 'daily' => (value === '' ? 'daily' : value))
      .describe('Daily observations'),
    startDate: date,
    endDate: date,
  },
  monthly: {
    temporalResolution: z.literal('monthly').describe('Monthly and annual observations'),
    startYear: year,
    endYear: year,
  },
  climatology: {
    temporalResolution: z.literal('climatology').describe('Monthly and annual climatology'),
    startYear: optionalBlankNumber(year.optional(), 'Calendar year'),
    endYear: optionalBlankNumber(year.optional(), 'Calendar year'),
  },
};
/** Strict point request retaining resolution/window discrimination. */
export const PowerRequestSchema = z.discriminatedUnion('temporalResolution', [
  z
    .strictObject({ ...pointInput, ...windows.hourly, selection: hourlySelection })
    .describe('Hourly point request'),
  z.strictObject({ ...pointInput, ...windows.daily }).describe('Daily point request'),
  z.strictObject({ ...pointInput, ...windows.monthly }).describe('Monthly point request'),
  z.strictObject({ ...pointInput, ...windows.climatology }).describe('Climatology point request'),
]);
export type PowerRequest = z.infer<typeof PowerRequestSchema>;
const region = {
  ...common,
  latitudeMin: latitude,
  latitudeMax: latitude,
  longitudeMin: longitude,
  longitudeMax: longitude,
  parameter: CodeSchema.describe(
    'One code from nasa_power_search_parameters for the selected community and temporalResolution; point corrections PSC/WSC are unsupported',
  ),
};
const regionInput = {
  ...region,
  ...commonInput,
};
/** Region requests intentionally exclude point-only correction fields. */
export const RegionRequestSchema = z.discriminatedUnion('temporalResolution', [
  z.strictObject({ ...regionInput, ...windows.daily }).describe('Daily regional request'),
  z.strictObject({ ...regionInput, ...windows.monthly }).describe('Monthly regional request'),
  z
    .strictObject(
      { ...regionInput, temporalResolution: windows.climatology.temporalResolution },
      {
        error: (issue) =>
          issue.code === 'unrecognized_keys' &&
          issue.keys.some((key) => key === 'startYear' || key === 'endYear')
            ? 'Regional climatology accepts no year fields. Omit startYear and endYear, or use nasa_power_get_climatology for custom point years.'
            : undefined,
      },
    )
    .describe('Precomputed regional climatology; use point climatology for custom years'),
]);
export type RegionRequest = z.infer<typeof RegionRequestSchema>;
const { latitude: _lat, longitude: _lon, ...comparisonShared } = pointInput;
/** One labeled comparison coordinate, accepted, echoed and deferred in the same shape. */
export const ComparisonLocationSchema = z
  .strictObject({
    latitude,
    longitude,
    label: z.string().min(1).max(120).describe('Verbatim caller label'),
  })
  .describe('One labeled coordinate in stable input order');
const sortOutput = z
  .strictObject({
    parameter: CodeSchema.describe(
      'Selected numeric parameter code to sort; units must be known and identical across successful locations',
    ),
    direction: z.enum(['asc', 'desc']).describe('Numeric sort direction'),
  })
  .optional()
  .describe(SORT_DESCRIPTION);
const comparison = {
  ...comparisonShared,
  locations: z
    .array(ComparisonLocationSchema)
    .min(2)
    .max(2 * POWER_LIMITS.comparedLocations)
    .describe(
      'Locations in stable input order. One call compares the first 10 (the first 9 when 11 arrive) and returns the rest as deferredLocations',
    ),
  sort: z
    .preprocess((value) => (isBlankSort(value) ? undefined : value), sortOutput)
    .describe(SORT_DESCRIPTION),
};
/** Comparison orchestration contract, separate from the point service. */
export const CompareRequestSchema = z.discriminatedUnion('temporalResolution', [
  z
    .strictObject({ ...comparison, ...windows.hourly, selection: hourlySelection })
    .describe('Hourly comparison request'),
  z
    .strictObject({
      ...comparison,
      ...windows.daily,
      temporalResolution: z.literal('daily').describe('Daily comparison'),
    })
    .describe('Daily comparison request'),
  z.strictObject({ ...comparison, ...windows.monthly }).describe('Monthly comparison request'),
  z
    .strictObject({
      ...comparison,
      ...windows.climatology,
      temporalResolution: z
        .literal(['climatology', ''])
        .default('climatology')
        .transform((value): 'climatology' => (value === '' ? 'climatology' : value))
        .describe('Climatology comparison'),
    })
    .describe('Climatology comparison request'),
]);
export type CompareRequest = z.infer<typeof CompareRequestSchema>;
/** Output echoes validated requests; window fields occur once instead of repeating input branches. */
const normalizedWindow = {
  temporalResolution: ResolutionSchema,
  startDate: z.string().optional().describe('Inclusive start date for hourly or daily data'),
  endDate: z.string().optional().describe('Inclusive end date for hourly or daily data'),
  startYear: z
    .number()
    .int()
    .optional()
    .describe('Start calendar year for monthly or custom climatology data'),
  endYear: z
    .number()
    .int()
    .optional()
    .describe('End calendar year for monthly or custom climatology data'),
};
const normalizedPoint = {
  ...point,
  selection: z
    .object({
      mode: z.enum(['preset', 'parameters']).describe('Normalized selection mode'),
      preset: SelectionSchema.options[0].shape.preset.optional(),
      parameters: z
        .array(z.string().describe('Normalized unique parameter code'))
        .optional()
        .describe('Codes in first-seen order for explicit selection'),
    })
    .describe('Normalized preset or explicit code selection'),
};
/** Compact typed scientific request provenance; input schemas own validation. */
export const NormalizedPowerRequestSchema = z.object({ ...normalizedPoint, ...normalizedWindow });
/** Climatology echoes have no date window. */
export const NormalizedClimatologyRequestSchema = NormalizedPowerRequestSchema.omit({
  startDate: true,
  endDate: true,
}).extend({
  temporalResolution: z.literal('climatology').describe('Monthly and annual climatology'),
});
/** Regional provenance retains every bound and the single effective parameter. */
export const NormalizedRegionRequestSchema = z.object({ ...region, ...normalizedWindow });
const { latitude: _outputLat, longitude: _outputLon, ...normalizedComparison } = normalizedPoint;
/** Comparison provenance keeps the compared locations in input order and the requested sort. */
export const NormalizedCompareRequestSchema = z.object({
  ...normalizedComparison,
  ...normalizedWindow,
  locations: z
    .array(ComparisonLocationSchema)
    .min(2)
    .max(POWER_LIMITS.comparedLocations)
    .describe('Compared locations in input order; location_N is input position N'),
  sort: sortOutput,
});
/** Exact period classifications prevent annual/monthly mixing. */
export const PeriodKindSchema = z
  .enum(['hour', 'day', 'month', 'annual', 'climatology_month', 'climatology_annual'])
  .describe('Original source period classification; annual records remain separate');
export type PeriodKind = z.infer<typeof PeriodKindSchema>;
/** Parameter metadata, including dynamic tilted-profile members. */
export const ParameterMetadataSchema = z.object({
  code: CodeSchema,
  longName: z.string().optional().describe('Long parameter name supplied by NASA'),
  encoding: z.string().optional().describe('How to decode the numeric POWER zone category'),
  units: z.string().optional().describe('Exact source units without conversion'),
  valueKind: z
    .enum(['number', 'categorical', 'orientation'])
    .describe('Numeric measurement, numeric category code or orientation text'),
  statistic: z
    .string()
    .optional()
    .describe(
      'Period aggregation semantics for monthly and climatology whole-day extreme or range codes',
    ),
  extra,
});
export type ParameterMetadata = z.infer<typeof ParameterMetadataSchema>;
/** Provenance uses only fields actually returned by NASA. */
export const PowerMetadataSchema = z.object({
  endpointUrl: z.string().describe('Exact NASA endpoint URL used for retrieval'),
  zonesEndpointUrl: z
    .string()
    .optional()
    .describe('POWER Zones API source for custom-year thermal codes'),
  fetchedAt: z.string().describe('Original retrieval timestamp, retained on cache hits'),
  cacheHit: z.boolean().describe('Whether this response reuses cached source data'),
  api: z
    .object({
      name: z.string().optional().describe('Reported source API name'),
      version: z.string().optional().describe('Reported source API version'),
    })
    .optional()
    .describe('Reported API identity'),
  sources: z
    .array(z.string().describe('Source dataset identifier'))
    .optional()
    .describe('Source datasets reported by NASA'),
  fillValue: z.number().optional().describe('Original source missing-value sentinel'),
  timeStandard: z
    .string()
    .optional()
    .describe('Actual response time standard; LST has no UTC offset'),
  unitsMode: z.enum(['metric', 'imperial']).describe('Requested units mode'),
  messages: z
    .array(z.string().describe('Unmodified upstream message'))
    .describe('NASA messages preserved as data'),
  reportedStart: z.string().optional().describe('Original source start-window identifier'),
  reportedEnd: z.string().optional().describe('Original source end-window identifier'),
  range: z.string().optional().describe('Original climatology range explanation'),
  requestedCoordinates: z
    .object({ latitude, longitude })
    .optional()
    .describe('Requested point coordinates'),
  returnedCoordinates: z
    .object({
      latitude,
      longitude,
      elevation: z.number().nullable().describe('Returned elevation in meters, unknown when null'),
    })
    .optional()
    .describe('Returned point coordinates and source elevation; not proof of a grid center'),
  extra,
});
export type PowerMetadata = z.infer<typeof PowerMetadataSchema>;
/** One observation, with explicitly typed dynamic scientific columns. */
export const ObservationRowSchema = z
  .object({
    periodKey: z.string().describe('Original lossless upstream period identifier'),
    periodKind: PeriodKindSchema,
    date: z.string().nullable().describe('Normalized date/hour text; null for undated aggregates'),
    year: z.number().nullable().describe('Calendar year when the source key has one'),
    month: z.number().nullable().describe('Month 1 through 12; null for annual records'),
    hour: z.number().nullable().describe('Hour 0 through 23 for hourly observations'),
    latitude,
    longitude,
    elevation: z.number().nullable().describe('Source elevation in meters, unknown when null'),
  })
  .catchall(
    z
      .union([z.string(), z.number(), z.null()])
      .describe('Returned parameter value or cell/location identity'),
  );
export type ObservationRow = z.infer<typeof ObservationRowSchema>;
/** Missing counts retain absent-key and explicit-fill provenance. */
export const NumericSummarySchema = z.object({
  parameter: z.string().describe('Parameter code summarized independently'),
  periodKind: PeriodKindSchema,
  units: z.string().optional().describe('Exact source units for this statistic'),
  validCount: z.number().describe('Number of valid numeric values'),
  missingCount: z.number().describe('Fill count plus absent-key count'),
  fillCount: z.number().describe('Returned values matching the source fill sentinel'),
  absentKeyCount: z.number().describe('Union period keys absent from this returned series'),
  firstReturnedKey: z.string().nullable().describe('First returned union key in this period kind'),
  lastReturnedKey: z.string().nullable().describe('Last returned union key in this period kind'),
  lastValidPeriodKey: z.string().nullable().describe('Latest period key containing a valid number'),
  lastValidDate: z
    .string()
    .nullable()
    .describe('Latest valid chronological date; null for undated aggregates'),
  mean: z
    .number()
    .nullable()
    .describe('Arithmetic observation mean; null when no valid values exist'),
  min: z.number().nullable().describe('Minimum valid observation; null when none exist'),
  max: z.number().nullable().describe('Maximum valid observation; null when none exist'),
});
export type NumericSummary = z.infer<typeof NumericSummarySchema>;
const omissions = z
  .array(
    z
      .object({
        code: z.string().describe('Requested code with no returned series'),
        messages: z
          .array(z.string().describe('Applicable NASA message'))
          .describe('Source messages associated with omission'),
      })
      .describe('One requested parameter with no returned series'),
  )
  .describe('Requested parameters omitted by the source, distinct from fill values');
/** Scientific envelope before canvas presentation. */
export const PowerDatasetSchema = z.object({
  request: NormalizedPowerRequestSchema.describe('Normalized scientific request and corrections'),
  metadata: PowerMetadataSchema.describe('Original source provenance and access information'),
  parameters: z
    .array(ParameterMetadataSchema.describe('Returned scientific parameter metadata'))
    .describe('Returned parameter columns, including dynamic alias members'),
  expansions: z
    .record(
      z.string(),
      z.array(z.string().describe('Returned alias member')).describe('Returned member codes'),
    )
    .describe('Requested alias to actual returned member codes'),
  omittedParameters: omissions,
  summaries: z
    .array(NumericSummarySchema.describe('One parameter/period-kind summary'))
    .describe('Numeric observation summaries with explicit missingness'),
  rows: z
    .array(ObservationRowSchema.describe('One original returned period'))
    .describe(
      'Complete inline observations or bounded preview with a full-data handle and exact rowCount',
    ),
});
export type PowerDataset = Omit<z.infer<typeof PowerDatasetSchema>, 'request'> & {
  request: PowerRequest;
};
/** Cross-cell statistics are per parameter and original period. */
export const CellSummarySchema = z.object({
  parameter: z.string().describe('Parameter code compared across grid cells'),
  periodKey: z.string().describe('Original period key shared across cells'),
  periodKind: PeriodKindSchema,
  units: z.string().optional().describe('Exact source units'),
  validCellCount: z.number().describe('Cells with a valid numeric value at this period'),
  missingCellCount: z.number().describe('Cells lacking a valid numeric value at this period'),
  min: z.number().nullable().describe('Minimum valid cell value'),
  mean: z.number().nullable().describe('Equal-weight grid-cell mean; not area-weighted'),
  max: z.number().nullable().describe('Maximum valid cell value'),
});
export type CellSummary = z.infer<typeof CellSummarySchema>;
export const RegionalDatasetSchema = PowerDatasetSchema.omit({
  request: true,
  summaries: true,
}).extend({
  request: NormalizedRegionRequestSchema.describe(
    'Normalized regional bounds, window and parameter',
  ),
  cellCount: z.number().describe('Total features returned by NASA'),
  summaries: z
    .array(CellSummarySchema.describe('One parameter/period cross-cell statistic'))
    .describe('Cross-cell summaries kept separate for every period'),
});
export type RegionalDataset = Omit<z.infer<typeof RegionalDatasetSchema>, 'request'> & {
  request: RegionRequest;
};
/** Temporary full-table pointer returned by the presentation service. */
export const DatasetHandleSchema = z.object({
  canvas_id: z.string().describe('Explicit process-local canvas access token'),
  table: z.string().describe('Registered full-data table name'),
  rowCount: z.number().describe('Exact full staged row count'),
  expiresAt: z.string().describe('Table expiry timestamp'),
  columns: z
    .array(
      z
        .object({
          name: z.string().describe('Exact registered column name'),
          type: z.string().describe('Explicit DuckDB column type'),
          nullable: z.boolean().describe('Whether this column permits null values'),
          units: z.string().optional().describe('Exact source units for scientific columns'),
          valueKind: ParameterMetadataSchema.shape.valueKind
            .optional()
            .describe('Scientific value kind when applicable'),
        })
        .describe('One explicitly typed staged column'),
    )
    .describe('Explicit schema of every staged column'),
  describeTool: z
    .literal('nasa_power_dataframe_describe')
    .describe('Tool for inspecting this dataset'),
  queryTool: z.literal('nasa_power_dataframe_query').describe('Tool for querying this dataset'),
});
export type DatasetHandle = z.infer<typeof DatasetHandleSchema>;
/** Calendar-bucket completeness, independent of hemisphere. */
export type BucketSummary = {
  parameter: string;
  locationId: string;
  units?: string;
  bucket: 'annual' | 'DJF' | 'MAM' | 'JJA' | 'SON';
  year: number | null;
  method: 'observation_mean' | 'monthly_mean' | 'source_annual' | 'climatology_month_mean';
  includedPeriods: number;
  returnedPeriods: number;
  expectedPeriods: number;
  complete: boolean;
  windowClipped: boolean;
  mean: number | null;
};
/** Complete source dictionary with sparse, explicitly modeled fields. */
export const DictionaryEntrySchema = z
  .object({
    type: z.string().nullable().optional().describe('Source parameter family'),
    temporal: z.string().optional().describe('Source temporal resolution designation'),
    source: z
      .string()
      .nullable()
      .optional()
      .describe('Reported source dataset or calculation provider'),
    community: z.string().optional().describe('Source community designation'),
    calculated: z
      .boolean()
      .optional()
      .describe('Whether NASA reports this parameter as calculated'),
    inputs: JsonValueSchema.optional().describe(
      'Original calculation inputs, including explicit null',
    ),
    units: z.string().nullable().optional().describe('Exact parameter units for the selected pair'),
    name: z.string().nullable().optional().describe('NASA parameter name'),
    definition: z
      .string()
      .nullable()
      .optional()
      .describe('NASA parameter definition preserved verbatim'),
  })
  .catchall(JsonValueSchema);
export const ParameterDictionarySchema = z.record(CodeSchema, DictionaryEntrySchema);
export type ParameterDictionary = z.infer<typeof ParameterDictionarySchema>;
/** Configuration retains source-specific coverage fields without coercion. */
export const PowerConfigurationSchema = z
  .object({
    documentation: z
      .object({
        version: z.string().optional().describe('Reported API version'),
        library: z.string().optional().describe('Reported source library version'),
        title: z.string().optional().describe('Reported product title'),
        description: z.string().optional().describe('Source product description'),
        contact: z.string().optional().describe('Source product contact'),
      })
      .catchall(JsonValueSchema)
      .optional()
      .describe('Product documentation supplied by NASA'),
    settings: z
      .object({
        community: z
          .array(z.string().describe('Supported community code'))
          .optional()
          .describe('Communities supported by this product'),
        start: z.string().optional().describe('Configured product start timestamp'),
        end: z.string().optional().describe('Configured product end timestamp'),
        formats: JsonValueSchema.optional().describe(
          'Original advertised output formats when supplied',
        ),
      })
      .catchall(JsonValueSchema)
      .optional()
      .describe('Source product coverage and output settings'),
  })
  .catchall(JsonValueSchema);
export type PowerConfiguration = z.infer<typeof PowerConfigurationSchema>;
/** Access information is injected independently of scientific payloads. */
export type AccessMetadata = {
  endpointUrl: string;
  zonesEndpointUrl?: string;
  fetchedAt: string;
  cacheHit: boolean;
  effectiveParameters?: string[];
};
/** Four-digit year; the service checks it against the Indicators configuration. */
const designYear = z.number().int().min(1000).max(9999);
/** One point and an optional ordered year pair; there is no units mode (POWER relabels without converting). */
export const DesignConditionsRequestSchema = z.strictObject({
  latitude,
  longitude,
  startYear: optionalBlankNumber(
    designYear.optional(),
    'First calendar year of the period; supply with endYear, or omit both for the full configured coverage',
  ),
  endYear: optionalBlankNumber(
    designYear.optional(),
    'Last calendar year of the period, inclusive; supply with startYear, or omit both for the full configured coverage',
  ),
});
export type DesignConditionsRequest = z.infer<typeof DesignConditionsRequestSchema>;
/** Indicators coverage drives year defaults and refusals; a configuration without it is a shape failure. */
export const IndicatorsConfigurationSchema = PowerConfigurationSchema.extend({
  settings: z
    .object({
      start: z
        .string()
        .regex(/^\d{4}-/)
        .describe('Configured first day of coverage'),
      end: z
        .string()
        .regex(/^\d{4}-/)
        .describe('Configured last day of coverage'),
      range: z.number().int().min(1).describe('Minimum period length in years'),
    })
    .catchall(JsonValueSchema)
    .describe('Design-condition coverage and minimum period length'),
});
export type IndicatorsConfiguration = z.infer<typeof IndicatorsConfigurationSchema>;
/** POWER's month keys, January first. */
export const DESIGN_MONTH_KEYS = [
  '1',
  '2',
  '3',
  '4',
  '5',
  '6',
  '7',
  '8',
  '9',
  '10',
  '11',
  '12',
] as const;
/** Indicators point body: numeric scalars (or `""` when uncomputed) and `{"1".."12"}` month objects beside `metadata`. */
const DesignConditionValueSchema = z.union([z.number(), z.literal('')]);
export const DesignConditionsPayloadSchema = z
  .object({
    metadata: z
      .object({
        lat: z.number(),
        lon: z.number(),
        elevation: z.number().nullish(),
        timezone: z.number().nullish(),
        pressure: z.number().nullish(),
        start: z.number().int(),
        end: z.number().int(),
        units: z.record(z.string(), z.string()).optional(),
      })
      .catchall(JsonValueSchema),
  })
  .catchall(
    z.union([
      DesignConditionValueSchema,
      z.partialRecord(z.enum(DESIGN_MONTH_KEYS), DesignConditionValueSchema),
    ]),
  );
export type DesignConditionsPayload = z.infer<typeof DesignConditionsPayloadSchema>;
/** Section headings of POWER's Climatic Design Conditions report. */
export const DesignConditionSectionSchema = z
  .enum([
    'heating_humidification',
    'cooling_dehumidification_enthalpy',
    'extreme_annual',
    'monthly',
  ])
  .describe('Section of the POWER Climatic Design Conditions report');
export type DesignConditionSection = z.infer<typeof DesignConditionSectionSchema>;
const designEntry = {
  code: z.string().describe('POWER Indicators key, verbatim'),
  section: DesignConditionSectionSchema.nullable().describe(
    'Report section; null for a key this server does not catalogue',
  ),
  label: z
    .string()
    .nullable()
    .describe('Report label, ASHRAE abbreviations expanded; null for an uncatalogued key'),
  units: z
    .string()
    .nullable()
    .describe('Units of the value; null for an uncatalogued key or an unreported unit'),
};
/** Labeled design conditions with provenance; values are POWER's, fills and absent months null. */
export const DesignConditionsSchema = z.object({
  climateZone: z
    .object({
      label: z
        .string()
        .describe('ASHRAE thermal zone and applicable moisture suffix, such as 0A or 8'),
      thermalZone: z.number().int().min(0).max(8).describe('POWER T_ZONES thermal category'),
      moistureSubtype: z
        .enum(['A', 'B', 'C'])
        .nullable()
        .describe('A (humid), B (dry), C (marine), or null in zones 7 and 8'),
      code: z.number().int().describe('Original POWER TM_ZONES code'),
    })
    .nullable()
    .describe('POWER Zones API classification for the same years, null when unavailable'),
  request: z
    .object({
      latitude,
      longitude,
      startYear: z.number().int().describe('First calendar year sent to NASA'),
      endYear: z.number().int().describe('Last calendar year sent to NASA'),
    })
    .describe('Request as sent to NASA; omitted years resolve to the configured coverage'),
  metadata: z
    .object({
      endpointUrl: z.string().describe('Exact NASA endpoint URL used for retrieval'),
      zonesEndpointUrl: z
        .string()
        .describe('POWER Zones API request for the resolved design years'),
      fetchedAt: z.string().describe('Original retrieval timestamp, retained on cache hits'),
      cacheHit: z.boolean().describe('Whether this response reuses cached source data'),
      api: z
        .object({
          name: z.string().describe('Source API name'),
          version: z
            .string()
            .optional()
            .describe('Source API version from the x-app-version response header'),
        })
        .describe('Source API identity'),
      sources: z
        .array(z.string().describe('Source dataset identifier'))
        .optional()
        .describe('Source datasets from the x-data-sources response header'),
      startYear: z.number().int().describe('First year of the period NASA reports computing'),
      endYear: z.number().int().describe('Last year of the period NASA reports computing'),
      returnedCoordinates: z
        .object({
          latitude,
          longitude,
          elevation: z
            .number()
            .nullable()
            .describe('Returned elevation in meters, unknown when null'),
        })
        .describe('Returned point coordinates and source elevation'),
      timezoneOffsetInHours: z
        .number()
        .nullable()
        .describe('UTC offset NASA reports for the point, in hours; unknown when null'),
      standardPressureInKpa: z
        .number()
        .nullable()
        .describe(
          'Standard atmospheric pressure at the returned elevation, in kPa; unknown when null',
        ),
      reportedUnits: z
        .record(z.string(), z.string().describe('Unit text'))
        .describe('Temperature, wind_speed and precipitation units NASA reports, verbatim'),
    })
    .describe('Source provenance and access information'),
  indicators: z
    .array(
      z
        .object({
          ...designEntry,
          value: z.number().nullable().describe('Reported value; null for a fill value'),
        })
        .describe('One scalar design condition'),
    )
    .describe('Scalar design conditions: catalogued keys in report order, then uncatalogued keys'),
  monthly: z
    .array(
      z
        .object({
          ...designEntry,
          values: z
            .array(
              z.number().nullable().describe('Monthly value; null for a fill or an absent month'),
            )
            .length(12)
            .describe('Twelve monthly values, January first'),
        })
        .describe('One monthly design condition'),
    )
    .describe('Monthly design conditions: catalogued keys in report order, then uncatalogued keys'),
});
export type DesignConditions = z.infer<typeof DesignConditionsSchema>;
export type { Preset };
