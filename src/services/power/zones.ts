/** @fileoverview POWER climate-zone routing and decoding. @module services/power/zones */
import type { ZonesPayload } from './normalize.js';
import type { CompareRequest, DesignConditions, PowerRequest } from './types.js';

/** Decode the original POWER index, never a rounded temperature proxy. */
export const ZONE_ENCODINGS: ReadonlyMap<string, string> = new Map([
  [
    'H_ZONES',
    'USDA half-zone index 0–25. Zone = floor(v / 2) + 1, even a and odd b (0 → 1a, 9 → 5b, 25 → 13b).',
  ],
  ['T_ZONES', 'ASHRAE thermal zone 0–8 as supplied.'],
  [
    'TM_ZONES',
    'ASHRAE thermal zone = floor(v / 10). Remainder 1 = A, 2 = B, 3 = C, 0 = no subtype (1 → 0A, 43 → 4C, 70 → 7, 80 → 8).',
  ],
]);

/** Only these two codes have a custom-year product. */
export function isThermalZone(code: string): code is 'T_ZONES' | 'TM_ZONES' {
  return code === 'T_ZONES' || code === 'TM_ZONES';
}

/** Before configuration resolves the default period, reserve both responses for explicit years. */
export function isMixedZoneRequest(request: PowerRequest | CompareRequest): boolean {
  if (
    request.temporalResolution !== 'climatology' ||
    request.startYear === undefined ||
    request.selection.mode !== 'parameters'
  )
    return false;
  const codes = request.selection.parameters;
  return (
    codes.some(isThermalZone) &&
    (codes.some((code) => !isThermalZone(code)) ||
      request.siteElevation !== undefined ||
      request.windElevation !== undefined)
  );
}

/** A design label requires two consistent, non-fill codes. Keep raw data for climatology. */
export function designZone(payload: ZonesPayload): DesignConditions['climateZone'] {
  const { T_ZONES: thermalZone, TM_ZONES: code } = payload.properties.parameter;
  const fill = payload.header?.fill_value;
  if (
    thermalZone === fill ||
    code === fill ||
    thermalZone < 0 ||
    thermalZone > 8 ||
    Math.floor(code / 10) !== thermalZone
  )
    return null;
  const digit = code % 10;
  const moistureSubtype = ([null, 'A', 'B', 'C'] as const)[digit];
  if (moistureSubtype === undefined || thermalZone >= 7 !== (moistureSubtype === null)) return null;
  return { label: `${thermalZone}${moistureSubtype ?? ''}`, thermalZone, moistureSubtype, code };
}
