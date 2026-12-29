/** @fileoverview POWER dashboard source coverage, independent of per-parameter gaps. @module services/power/interim-availability */
import { z } from '@cyanheads/mcp-ts-core';

const source = z.object({
  last: z
    .string()
    .length(10)
    .transform((date) => date.replaceAll('/', '-'))
    .pipe(z.iso.date()),
});

/** The dashboard also publishes unrelated products and moving latency estimates. */
export const InterimAvailabilitySchema = z.object({
  merra2: source.optional(),
  syn1deg: source.optional(),
  geosit: source.optional(),
  flashflux: source.optional(),
});

/** Latest available dates by product, normalized to calendar dates. */
export type InterimAvailability = z.infer<typeof InterimAvailabilitySchema>;
