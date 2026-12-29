/** @fileoverview Parse daily PRUVE station comparisons without retaining plot data. @module services/power/station-validation */
import { z } from '@cyanheads/mcp-ts-core';
import { powerError, shapeError } from './errors.js';
import { isDate, normalizeDate, StationRequestSchema } from './types.js';

/** Callers supply the coordinates of interest, not the coordinates PRUVE echoes. */
export type StationRequest = z.infer<typeof StationRequestSchema>;
const { latitude, longitude } = StationRequestSchema.shape;
const day = z
  .string()
  .transform((value) => value.slice(0, 10))
  .refine(isDate);
const catalogSource = z.object({
  value: z.string().min(1),
  start: day,
  end: day,
  parameters: z.record(z.string(), z.unknown()),
});
/** POWER and ground networks have separate coverage even for a shared parameter. */
export const StationCatalogSchema = z.object({ daily: z.record(z.string(), catalogSource) });
type Catalog = z.infer<typeof StationCatalogSchema>;

const site = z.object({ latitude, longitude });
const station = site.extend({
  id: z.string().min(1).describe('Station identifier within the network'),
  name: z.string().nullish().describe('Station name when supplied'),
});
const source = z.string().min(1);
const value = z.object({ value: z.number().nullable() });
const summary = z.object({ mean: value });
const measure = z.object({ units: z.string().min(1) });
/** x is the POWER cell and y is the ground station. Their coordinates need not match. */
export const StationPayloadSchema = z.object({
  status: z.literal(true),
  inputs: z.object({ temporal: z.literal('daily'), parameter: source, time_standard: source }),
  metadata: z.object({
    location: z.object({
      x: z.object({
        name: source,
        site,
        /** PRUVE repeats this on the station side, so it is never the station's own height. */
        elevation: z.object({ value: z.number().nullable(), units: z.literal('meters') }).nullish(),
      }),
      y: z.object({ name: source, site: station }),
    }),
  }),
  parameters: z.object({ x: measure, y: measure }),
  quality: z.object({
    pairs: z.int().nonnegative(),
    dropped: z.int().nonnegative(),
    units: z.literal('days'),
  }),
  statistics: z.object({
    descriptive: z.object({ x: summary, y: summary }),
    comparison: z.object({
      data_pairs: z.object({ value: z.int().nonnegative().nullable() }),
      mean_difference: value,
      root_mean_square: value,
      mean_absolute_deviation: value,
      r_squared: value,
      pearson_correlation_coefficient: value,
    }),
  }),
});

/** Statistics refer to collocated station and grid measurements even for distant requests. */
export const StationValidationSchema = z.object({
  request: StationRequestSchema.describe('Requested coordinates, parameter and inclusive dates'),
  station: station
    .extend({ network: source.describe('Ground observation network') })
    .describe('Station selected by NASA'),
  powerCell: site
    .extend({
      source: source.describe('POWER data source'),
      elevation: z
        .number()
        .nullable()
        .describe(
          'Terrain height POWER uses at the station, in meters, null when not supplied. In mountains it can differ from the height of the station itself by hundreds of meters, which shifts temperature bias. PRUVE does not publish the height of the station',
        ),
    })
    .describe('POWER cell used for the station comparison'),
  distanceKm: z
    .number()
    .nonnegative()
    .describe('Great-circle distance in kilometers from the requested point to the station'),
  comparisonScope: z.string().describe('Location to which the comparison applies'),
  stationDataEnd: z.iso
    .date()
    .describe('Last date advertised by the network, which can exceed individual station coverage'),
  timeStandard: z.string().describe('Time standard returned by PRUVE'),
  units: z
    .string()
    .describe('Reported units for both means, bias, RMSE and mean absolute deviation'),
  pairedDays: z.int().describe('Paired days in the source quality report'),
  droppedDays: z.int().describe('Dropped days in the source quality report'),
  statisticalPairs: z
    .int()
    .nullable()
    .describe('Pairs reported for the comparison statistics, which can differ from pairedDays'),
  powerMean: z.number().nullable().describe('Mean of the POWER series at the station'),
  stationMean: z.number().nullable().describe('Mean of the ground measurements'),
  bias: z.number().nullable().describe('Mean difference, POWER minus station'),
  rmse: z.number().nullable().describe('Root mean square error'),
  meanAbsoluteDeviation: z
    .number()
    .nullable()
    .describe('PRUVE mean absolute deviation, distinct from mean absolute error'),
  rSquared: z.number().nullable().describe('Coefficient of determination, null when undefined'),
  pearsonCorrelation: z
    .number()
    .nullable()
    .describe('Pearson correlation coefficient, null when undefined'),
  metadata: z
    .object({
      endpointUrl: z.string().describe('PRUVE statistics request URL'),
      fetchedAt: z.string().describe('Time the comparison was retrieved'),
      cacheHit: z.boolean().describe('Whether the comparison was served from cache'),
    })
    .describe('Comparison provenance'),
});

/** Resolve both source windows before spending a data request. */
export function stationWindow(input: StationRequest, catalog: Catalog) {
  const sources = Object.values(catalog.daily);
  const includesCode = (entry: z.infer<typeof catalogSource>) =>
    Object.hasOwn(entry.parameters, input.parameter);
  const network = sources.find((entry) => entry.value !== 'power' && includesCode(entry));
  if (!network) {
    const codes = sources
      .filter((entry) => entry.value !== 'power')
      .flatMap((entry) => Object.keys(entry.parameters));
    if (!codes.length) throw shapeError('PRUVE returned no daily station parameters.');
    throw powerError('unsupported_parameter', 'No daily station comparison for this parameter.', {
      recovery: { hint: `Choose a daily PRUVE station code from ${codes.join(', ')}.` },
    });
  }
  const grid = sources.find((entry) => entry.value === 'power' && includesCode(entry));
  if (!grid)
    throw shapeError('PRUVE returned no matching POWER coverage for the station parameter.');
  const start = network.start.localeCompare(grid.start) > 0 ? network.start : grid.start;
  const end = network.end.localeCompare(grid.end) < 0 ? network.end : grid.end;
  const startDate = normalizeDate(input.startDate);
  const endDate = normalizeDate(input.endDate);
  if (!startDate || !endDate)
    throw powerError('invalid_window', 'Supply two valid Gregorian dates.', {
      recovery: { hint: 'Use YYYY-MM-DD for startDate and endDate.' },
    });
  if (startDate < start || endDate > end || startDate > endDate)
    throw powerError(
      'invalid_window',
      `Daily PRUVE dates for ${input.parameter} must fall within ${start} to ${end}, with startDate on or before endDate.`,
    );
  return { request: { ...input, startDate, endDate }, network };
}

/** PRUVE's distance field is unreliable even when its station coordinates are correct. */
function separationKm(a: z.infer<typeof site>, b: z.infer<typeof site>) {
  const rad = Math.PI / 180;
  const h =
    Math.sin(((b.latitude - a.latitude) * rad) / 2) ** 2 +
    Math.cos(a.latitude * rad) *
      Math.cos(b.latitude * rad) *
      Math.sin(((b.longitude - a.longitude) * rad) / 2) ** 2;
  return 2 * 6371.0088 * Math.asin(Math.sqrt(Math.min(1, h)));
}

/** Use reported statistics as supplied. The means are rounded and cannot reproduce the bias. */
export function stationValidation(
  { request, network }: ReturnType<typeof stationWindow>,
  payload: z.infer<typeof StationPayloadSchema>,
  metadata: z.infer<typeof StationValidationSchema>['metadata'],
): z.infer<typeof StationValidationSchema> {
  const { x, y } = payload.metadata.location;
  const { descriptive, comparison } = payload.statistics;
  if (
    payload.inputs.parameter !== request.parameter ||
    y.name.toLowerCase() !== network.value.toLowerCase() ||
    payload.parameters.x.units !== payload.parameters.y.units
  )
    throw shapeError(
      'PRUVE returned a different parameter, station network or inconsistent comparison units.',
    );
  return {
    request,
    station: { ...y.site, network: y.name },
    powerCell: { ...x.site, source: x.name, elevation: x.elevation?.value ?? null },
    distanceKm: separationKm(request, y.site),
    comparisonScope:
      'NASA compares POWER at the station with its ground measurements. These statistics describe the station location and do not estimate the error at the requested point.',
    stationDataEnd: network.end,
    timeStandard: payload.inputs.time_standard,
    units: payload.parameters.x.units,
    pairedDays: payload.quality.pairs,
    droppedDays: payload.quality.dropped,
    statisticalPairs: comparison.data_pairs.value,
    powerMean: descriptive.x.mean.value,
    stationMean: descriptive.y.mean.value,
    bias: comparison.mean_difference.value,
    rmse: comparison.root_mean_square.value,
    meanAbsoluteDeviation: comparison.mean_absolute_deviation.value,
    rSquared: comparison.r_squared.value,
    pearsonCorrelation: comparison.pearson_correlation_coefficient.value,
    metadata,
  };
}
