/** @fileoverview Dictionary codes NASA POWER lists with resolution or period caveats. @module services/power/unserved-parameters */
import type { Resolution } from './types.js';

/** Start year of POWER's precomputed climatology product (end year comes from /configuration). */
export const DEFAULT_CLIMATOLOGY_START_YEAR = 2001;

/** Notice emitted whenever hourly or daily PRECTOT is rewritten to PRECTOTCORR. */
const PRECTOT_ALIAS_NOTICE =
  'NASA POWER answers PRECTOT with PRECTOTCORR at hourly and daily resolutions; returned PRECTOTCORR.';

/** Family recoveries; daily GDD values are per-day totals, so their sum is the period total. */
const RECOVERIES = {
  growing_degree_days:
    'Growing degree day codes (GDD4_4, GDD7_2, GDD10, GDD13_3, GDD15_6) are served only at daily resolution: request the window at daily (for a climatology, its start and end years) and sum the daily values for each month, season or year, averaging those sums across years for a climatological value.',
  hour_extremes:
    'Hour-of-day maximum and minimum groups (codes such as ALLSKY_SFC_SW_DWN_HR_MAX and ALLSKY_SFC_SW_DWN_HR_MIN) are served only as climatology: request them at climatology resolution, or request the matching hour group (such as ALLSKY_SFC_SW_DWN_HR) at monthly resolution for hour-of-day monthly values.',
} as const;
type Family = keyof typeof RECOVERIES;

const GDD = ['GDD4_4', 'GDD7_2', 'GDD10', 'GDD13_3', 'GDD15_6'];
const HOUR_EXTREMES = [
  'ALLSKY_SFC_SW_DIFF_HR_MAX',
  'ALLSKY_SFC_SW_DIFF_HR_MIN',
  'ALLSKY_SFC_SW_DNI_HR_MAX',
  'ALLSKY_SFC_SW_DNI_HR_MIN',
  'ALLSKY_SFC_SW_DWN_HR_MAX',
  'ALLSKY_SFC_SW_DWN_HR_MIN',
];
const family = (codes: string[], name: Family) => codes.map((code) => [code, name] as const);

/**
 * Every community's dictionary lists these codes at the resolution, yet POWER's data endpoints
 * answer HTTP 500 for them (regional monthly `GDD*` returns only fill values). Found by requesting
 * every monthly and climatology dictionary code in AG, RE and SB on 2026-10-28, then confirmed at a
 * second location and window. No dictionary field separates them from served codes, so they are
 * curated here; re-sweep when POWER changes its products.
 */
const UNSERVED: Partial<Record<Resolution, ReadonlyMap<string, Family>>> = {
  monthly: new Map([
    ...family(GDD, 'growing_degree_days'),
    ...family(HOUR_EXTREMES, 'hour_extremes'),
  ]),
  climatology: new Map(family(GDD, 'growing_degree_days')),
};

/**
 * Climatology codes served only for the precomputed default period (2001 through configured end
 * year); any custom year range answers HTTP 500.
 */
const CLIMATE_ZONES = new Set(['T_ZONES', 'TM_ZONES', 'H_ZONES']);
const RETURN_PERIOD_EXTREMES = new Set(
  (['DB', 'WB'] as const).flatMap((kind) =>
    (['MAX', 'MIN'] as const).flatMap((stat) =>
      (['05', '10', '20', '50'] as const).map((period) => `CD_${kind}_EXTREME_${stat}_${period}`),
    ),
  ),
);

/**
 * Codes POWER aliases on hourly and daily endpoints: requesting `PRECTOT` returns `PRECTOTCORR`,
 * and requesting both returns HTTP 422 duplicate parameter. `IMERG_PRECTOT` is distinct and left
 * untouched.
 */
const ALIASED: Partial<Record<Resolution, ReadonlyMap<string, string>>> = {
  hourly: new Map([['PRECTOT', 'PRECTOTCORR']]),
  daily: new Map([['PRECTOT', 'PRECTOTCORR']]),
};

/**
 * The requested codes POWER does not serve at this resolution, with the recoveries of the
 * families present, or undefined when every code is served.
 */
export function unservedParameters(
  codes: readonly string[],
  resolution: Resolution,
): { parameters: string[]; recovery: string } | undefined {
  const table = UNSERVED[resolution];
  if (!table) return undefined;
  const parameters = codes.filter((code) => table.has(code));
  if (!parameters.length) return undefined;
  const families = new Set(parameters.flatMap((code) => table.get(code) ?? []));
  return {
    parameters,
    recovery: [...families].map((name) => RECOVERIES[name]).join(' '),
  };
}

/**
 * Climatology codes served only for the precomputed default period (2001 through configured end
 * year), with recovery guidance, or undefined when none of `codes` are restricted.
 */
export function customYearUnsupportedParameters(
  codes: readonly string[],
  defaultEndYear?: number,
): { parameters: string[]; recovery: string } | undefined {
  const parameters = codes.filter(
    (code) => CLIMATE_ZONES.has(code) || RETURN_PERIOD_EXTREMES.has(code),
  );
  if (!parameters.length) return undefined;
  const hasReturnPeriod = parameters.some((code) => RETURN_PERIOD_EXTREMES.has(code));
  const hasZone = parameters.some((code) => CLIMATE_ZONES.has(code));
  const period =
    defaultEndYear !== undefined
      ? `${DEFAULT_CLIMATOLOGY_START_YEAR}–${defaultEndYear}`
      : 'the precomputed source period';
  const recovery = hasReturnPeriod
    ? hasZone
      ? `Omit startYear and endYear to retrieve the precomputed climatology period (${period}), or use nasa_power_get_design_conditions for custom-year extreme return-period temperatures (climate-zone codes are precomputed-period only).`
      : `Omit startYear and endYear to retrieve the precomputed climatology period (${period}), or use nasa_power_get_design_conditions for custom-year extreme return-period temperatures.`
    : `Omit startYear and endYear to retrieve the precomputed climatology period (${period}) for climate-zone codes.`;
  return { parameters, recovery };
}

/**
 * Rewrite resolution-aliased codes (e.g. `PRECTOT` → `PRECTOTCORR` at hourly and daily) and
 * deduplicate in first-seen order. Leaves distinct codes such as `IMERG_PRECTOT` untouched.
 */
export function rewriteAliasedParameters(
  codes: readonly string[],
  resolution: Resolution,
): { codes: string[]; notice?: string } {
  const table = ALIASED[resolution];
  let aliased = false;
  const result = new Set<string>();
  for (const code of codes) {
    const mapped = table?.get(code);
    if (mapped !== undefined) aliased = true;
    result.add(mapped ?? code);
  }
  return aliased ? { codes: [...result], notice: PRECTOT_ALIAS_NOTICE } : { codes: [...result] };
}

/** Rewrite a single parameter code when aliased at `resolution` (such as comparison `sort.parameter`). */
export function resolveAliasedParameter(code: string, resolution: Resolution): string {
  return ALIASED[resolution]?.get(code) ?? code;
}

/**
 * Matched dictionary codes POWER aliases at `resolution`, with an exclusion notice naming the
 * canonical replacement, or undefined when none match.
 */
export function aliasedParameters(
  codes: readonly string[],
  resolution: Resolution,
): { parameters: string[]; notice: string } | undefined {
  const table = ALIASED[resolution];
  if (!table) return undefined;
  const parameters = codes.filter((code) => table.has(code));
  if (!parameters.length) return undefined;
  const replacements = [...new Set(parameters.flatMap((code) => table.get(code) ?? []))];
  return {
    parameters,
    notice: `Excluded ${parameters.join(', ')}: NASA POWER answers ${parameters.join(', ')} with ${replacements.join(', ')} at ${resolution} resolution. Use ${replacements.join(', ')} instead.`,
  };
}
