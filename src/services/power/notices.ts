/** @fileoverview Data-driven response notices for UTC-only codes, all-null parameters, climatology coverage and interim sources. @module services/power/notices */
import type { InterimAvailability } from './interim-availability.js';
import { presetParameters } from './presets.js';
import type { CompareRequest, ObservationRow, PowerRequest, Resolution } from './types.js';

/**
 * Curated NASA POWER parameters served only in UTC. Under the default LST time standard, POWER
 * returns all-fill series for these codes (and only daily responses note it in metadata.messages).
 * Excludes PRECTOTCORR, SRF_ALB_ADJ, ALLSKY_SRF_ALB, GWM_HEIGHT and GWM_HEIGHT_ANOMALY, which
 * return valid values under LST.
 */
export const UTC_ONLY_PARAMETERS: Readonly<Record<Resolution, ReadonlySet<string>>> = {
  daily: new Set(['IMERG_PRECTOT', 'IMERG_PRECTOT_COUNT', 'IMERG_PRECLIQUID_PROB']),
  monthly: new Set(['IMERG_PRECTOT']),
  climatology: new Set(['IMERG_PRECTOT']),
  hourly: new Set([
    'ALBEDO',
    'CLD_PRESS',
    'HCHO_QA',
    'HCHO_VCD',
    'HCHO_VCD_UNC',
    'NO2_QA',
    'NO2_TROP_VCD',
    'NO2_TROP_VCD_UNC',
    'O3_SFC',
    'O3_SFC_ERR',
    'O3_SFC_PREC',
  ]),
};

/**
 * Soil-moisture codes that return all fill values across tested sites; when any of these are
 * flagged all-null, append guidance pointing callers to the served soil-wetness codes.
 */
export const SOIL_WETNESS_HINT_PARAMETERS: ReadonlySet<string> = new Set([
  'SFMC',
  'RZMC',
  'RZMC_PRCNTL',
  'PRMC',
  'PRMC_PRCNTL',
]);

/**
 * Empirically verified climatology start years after 1981 (SRB solar 1984, IMERG 1998, CERES
 * SYN1deg solar 2001). Curated explicitly because dictionary `type`/`source` misclassify families
 * (e.g. CDD* and DISPH carry type RADIATION despite 1981 MERRA-2 coverage, while PSH carries
 * METEOROLOGY despite 2001+ coverage). Unmapped codes stay quiet.
 */
export const CLIMATOLOGY_START_YEARS: ReadonlyMap<string, number> = new Map([
  /** 1984 — SRB core solar/cloud/longwave climatology codes. */
  ['ALLSKY_SFC_SW_DWN', 1984],
  ['ALLSKY_SFC_SW_DIFF', 1984],
  ['ALLSKY_SFC_SW_UP', 1984],
  ['ALLSKY_SFC_SW_DWN_SD', 1984],
  ['ALLSKY_SFC_LW_DWN', 1984],
  ['ALLSKY_SFC_LW_UP', 1984],
  ['ALLSKY_SFC_PAR_TOT', 1984],
  ['ALLSKY_KT', 1984],
  ['CLOUD_AMT', 1984],
  ['CLRSKY_SFC_SW_DWN', 1984],
  ['CLRSKY_SFC_SW_UP', 1984],
  ['CLRSKY_SFC_LW_DWN', 1984],
  ['CLRSKY_SFC_LW_UP', 1984],
  ['CLRSKY_KT', 1984],
  ['TOA_SW_DWN', 1984],
  ['ALLSKY_SFC_LW_DWN_SD', 1984],
  ['ALLSKY_SFC_LW_UP_MAX', 1984],
  ['ALLSKY_SFC_LW_UP_MIN', 1984],
  ['ALLSKY_SFC_LW_UP_SD', 1984],
  ['ALLSKY_SFC_PAR_TOT_MAX', 1984],
  ['ALLSKY_SFC_PAR_TOT_MIN', 1984],
  ['ALLSKY_SFC_PAR_TOT_SD', 1984],
  ['ALLSKY_SFC_SW_DIFF_MAX', 1984],
  ['ALLSKY_SFC_SW_DIFF_MIN', 1984],
  ['ALLSKY_SFC_SW_DIFF_SD', 1984],
  ['ALLSKY_SFC_SW_UP_MAX', 1984],
  ['ALLSKY_SFC_SW_UP_MIN', 1984],
  ['ALLSKY_SFC_SW_UP_SD', 1984],
  ['CLRSKY_SFC_LW_DWN_SD', 1984],
  ['CLRSKY_SFC_LW_UP_MAX', 1984],
  ['CLRSKY_SFC_LW_UP_MIN', 1984],
  ['CLRSKY_SFC_LW_UP_SD', 1984],
  ['CLRSKY_SFC_SW_DWN_SD', 1984],
  ['CLRSKY_SFC_SW_UP_MAX', 1984],
  ['CLRSKY_SFC_SW_UP_MIN', 1984],
  ['CLRSKY_SFC_SW_UP_SD', 1984],
  ['TOA_SW_DWN_MAX', 1984],
  ['TOA_SW_DWN_MIN', 1984],
  ['TOA_SW_DWN_SD', 1984],
  /** 1998 — IMERG precipitation (UTC). */
  ['IMERG_PRECTOT', 1998],
  /** 2001 — CERES SYN1deg solar, aerosol, UV, cloud-OD, precipitable water, adjusted skin temperature and derived codes. */
  ['ALLSKY_SFC_SW_DNI', 2001],
  ['ALLSKY_SFC_SW_DIRH', 2001],
  ['CLRSKY_SFC_SW_DIFF', 2001],
  ['CLRSKY_SFC_SW_DNI', 2001],
  ['CLRSKY_SFC_SW_DIRH', 2001],
  ['ALLSKY_SFC_PAR_DIFF', 2001],
  ['ALLSKY_SFC_PAR_DIRH', 2001],
  ['CLRSKY_SFC_PAR_TOT', 2001],
  ['CLRSKY_SFC_PAR_DIFF', 2001],
  ['CLRSKY_SFC_PAR_DIRH', 2001],
  ['ALLSKY_SFC_UVA', 2001],
  ['ALLSKY_SFC_UVB', 2001],
  ['ALLSKY_SFC_UV_INDEX', 2001],
  ['ALLSKY_NKT', 2001],
  ['CLRSKY_NKT', 2001],
  ['ALLSKY_SRF_ALB', 2001],
  ['CLRSKY_SRF_ALB', 2001],
  ['SRF_ALB_ADJ', 2001],
  ['CLOUD_OD', 2001],
  ['CLOUD_AMT_DAY', 2001],
  ['CLOUD_AMT_NIGHT', 2001],
  ['TOA_SW_DNI', 2001],
  ['AOD_55', 2001],
  ['AOD_84', 2001],
  ['AOD_55_ADJ', 2001],
  ['MIDDAY_INSOL', 2001],
  ['PW', 2001],
  ['TS_ADJ', 2001],
  ['AIRMASS', 2001],
  ['PSH', 2001],
  ['ALLSKY_SFC_SW_DWN_MAX', 2001],
  ['ALLSKY_SFC_SW_DWN_MIN', 2001],
  ['ALLSKY_SFC_SW_DNI_MAX', 2001],
  ['ALLSKY_SFC_SW_DNI_MIN', 2001],
  ['ALLSKY_SFC_SW_DNI_SD', 2001],
  ['ALLSKY_KT_MAX', 2001],
  ['ALLSKY_KT_MIN', 2001],
  ['ALLSKY_KT_SD', 2001],
  ['ALLSKY_SFC_LW_DWN_MAX', 2001],
  ['ALLSKY_SFC_LW_DWN_MIN', 2001],
  ['ALLSKY_SFC_PAR_DIFF_MAX', 2001],
  ['ALLSKY_SFC_PAR_DIFF_MIN', 2001],
  ['ALLSKY_SFC_PAR_DIFF_SD', 2001],
  ['ALLSKY_SFC_PAR_DIRH_MAX', 2001],
  ['ALLSKY_SFC_PAR_DIRH_MIN', 2001],
  ['ALLSKY_SFC_PAR_DIRH_SD', 2001],
  ['ALLSKY_SFC_SW_DIRH_MAX', 2001],
  ['ALLSKY_SFC_SW_DIRH_MIN', 2001],
  ['ALLSKY_SFC_SW_DIRH_SD', 2001],
  ['ALLSKY_SFC_SW_DNI_MAX_RD', 2001],
  ['ALLSKY_SFC_SW_DNI_MIN_RD', 2001],
  ['ALLSKY_SFC_SW_DWN_MAX_RD', 2001],
  ['ALLSKY_SFC_SW_DWN_MIN_RD', 2001],
  ['ALLSKY_SFC_UVA_MAX', 2001],
  ['ALLSKY_SFC_UVA_MIN', 2001],
  ['ALLSKY_SFC_UVA_SD', 2001],
  ['ALLSKY_SFC_UVB_MAX', 2001],
  ['ALLSKY_SFC_UVB_MIN', 2001],
  ['ALLSKY_SFC_UVB_SD', 2001],
  ['ALLSKY_SFC_UV_INDEX_MAX', 2001],
  ['ALLSKY_SFC_UV_INDEX_MIN', 2001],
  ['ALLSKY_SFC_UV_INDEX_SD', 2001],
  ['CLRSKY_KT_MAX', 2001],
  ['CLRSKY_KT_MIN', 2001],
  ['CLRSKY_KT_SD', 2001],
  ['CLRSKY_SFC_LW_DWN_MAX', 2001],
  ['CLRSKY_SFC_LW_DWN_MIN', 2001],
  ['CLRSKY_SFC_PAR_DIFF_MAX', 2001],
  ['CLRSKY_SFC_PAR_DIFF_MIN', 2001],
  ['CLRSKY_SFC_PAR_DIFF_SD', 2001],
  ['CLRSKY_SFC_PAR_DIRH_MAX', 2001],
  ['CLRSKY_SFC_PAR_DIRH_MIN', 2001],
  ['CLRSKY_SFC_PAR_DIRH_SD', 2001],
  ['CLRSKY_SFC_PAR_TOT_MAX', 2001],
  ['CLRSKY_SFC_PAR_TOT_MIN', 2001],
  ['CLRSKY_SFC_PAR_TOT_SD', 2001],
  ['CLRSKY_SFC_SW_DIFF_MAX', 2001],
  ['CLRSKY_SFC_SW_DIFF_MIN', 2001],
  ['CLRSKY_SFC_SW_DIFF_SD', 2001],
  ['CLRSKY_SFC_SW_DIRH_MAX', 2001],
  ['CLRSKY_SFC_SW_DIRH_MIN', 2001],
  ['CLRSKY_SFC_SW_DIRH_SD', 2001],
  ['CLRSKY_SFC_SW_DNI_MAX', 2001],
  ['CLRSKY_SFC_SW_DNI_MIN', 2001],
  ['CLRSKY_SFC_SW_DNI_SD', 2001],
  ['CLRSKY_SFC_SW_DWN_MAX', 2001],
  ['CLRSKY_SFC_SW_DWN_MIN', 2001],
  ['MIDDAY_INSOL_MAX', 2001],
  ['MIDDAY_INSOL_MIN', 2001],
  ['MIDDAY_INSOL_SD', 2001],
  ['TOA_SW_DNI_MAX', 2001],
  ['TOA_SW_DNI_MIN', 2001],
  ['TOA_SW_DNI_SD', 2001],
]);

/**
 * Curated solar, radiation, solar-geometry and adjusted-skin-temperature bases whose hour-of-day
 * climatology codes (`<base>_00`–`<base>_23` and `<base>_00_{MAX,MIN}`–`<base>_23_{MAX,MIN}`)
 * start with hourly CERES SYN1deg in 2001.
 * Meteorology hour-of-day codes (such as `T2M_00`–`T2M_23`) use 1981 MERRA-2 and are excluded.
 */
const SOLAR_HOUR_OF_DAY_BASES: ReadonlySet<string> = new Set([
  'AIRMASS',
  'ALLSKY_SFC_LW_DWN',
  'ALLSKY_SFC_LW_UP',
  'ALLSKY_SFC_PAR_DIFF',
  'ALLSKY_SFC_PAR_DIRH',
  'ALLSKY_SFC_PAR_TOT',
  'ALLSKY_SFC_SW_DIFF',
  'ALLSKY_SFC_SW_DIRH',
  'ALLSKY_SFC_SW_DNI',
  'ALLSKY_SFC_SW_DWN',
  'ALLSKY_SFC_SW_UP',
  'ALLSKY_SFC_UVA',
  'ALLSKY_SFC_UVB',
  'ALLSKY_SFC_UV_INDEX',
  'ALLSKY_SRF_ALB',
  'CLOUD_AMT',
  'CLOUD_OD',
  'CLRSKY_SFC_LW_DWN',
  'CLRSKY_SFC_LW_UP',
  'CLRSKY_SFC_PAR_DIFF',
  'CLRSKY_SFC_PAR_DIRH',
  'CLRSKY_SFC_PAR_TOT',
  'CLRSKY_SFC_SW_DIFF',
  'CLRSKY_SFC_SW_DIRH',
  'CLRSKY_SFC_SW_DNI',
  'CLRSKY_SFC_SW_DWN',
  'CLRSKY_SFC_SW_UP',
  'SG_SAA',
  'SG_SZA',
  'TS_ADJ',
]);

const HOUR_SUFFIX = /^(?:[01]\d|2[0-3])$/;

function solarHourOfDayBase(code: string): string | undefined {
  const trimmed = code.endsWith('_MAX') || code.endsWith('_MIN') ? code.slice(0, -4) : code;
  if (trimmed.length < 4 || trimmed.at(-3) !== '_') return undefined;
  const hour = trimmed.slice(-2);
  if (!HOUR_SUFFIX.test(hour)) return undefined;
  return trimmed.slice(0, -3);
}

/**
 * Verified source start year after 1981 for a climatology parameter code, or undefined when the
 * code starts in 1981 or has no verified post-1981 floor.
 */
export function climatologyStartYear(code: string): number | undefined {
  const exact = CLIMATOLOGY_START_YEARS.get(code);
  if (exact !== undefined) return exact;
  if (code.startsWith('SI_TILTED_') || code.startsWith('SI_TRACKER_')) return 2001;
  /** Consecutive-day storage sizing, such as SOLAR_DEFICITS_CONSEC_07, sums daily solar data. */
  if (code.includes('_CONSEC_') || code === 'MAX_SOLAR_DEFICIT') return 1984;
  const base = solarHourOfDayBase(code);
  if (base !== undefined && SOLAR_HOUR_OF_DAY_BASES.has(base)) return 2001;
  return undefined;
}

/** Single-dataset inputs (point or regional) needed to compute data-driven notices before slicing. */
export type NoticeableDataset = {
  request: {
    temporalResolution: Resolution;
    timeStandard: 'LST' | 'UTC';
    startDate?: string | undefined;
    endDate?: string | undefined;
    parameter?: string | undefined;
    selection?: PowerRequest['selection'] | undefined;
    siteElevation?: number | undefined;
    windElevation?: number | undefined;
    startYear?: number | undefined;
    endYear?: number | undefined;
  };
  metadata: { sources?: readonly string[] | undefined; zonesEndpointUrl?: string | undefined };
  parameters: readonly { code: string }[];
  expansions: Readonly<Record<string, readonly string[]>>;
  omittedParameters: readonly { code: string }[];
  rows: readonly ObservationRow[];
};

/** Comparison inputs across successful sites needed to compute data-driven notices before slicing. */
export type NoticeableComparison = {
  request: {
    temporalResolution: Resolution;
    timeStandard: 'LST' | 'UTC';
    startDate?: string | undefined;
    endDate?: string | undefined;
    selection?: CompareRequest['selection'] | undefined;
    siteElevation?: number | undefined;
    windElevation?: number | undefined;
    startYear?: number | undefined;
    endYear?: number | undefined;
  };
  locations: readonly {
    locationId?: string | undefined;
    metadata: NoticeableDataset['metadata'];
    parameters: readonly { code: string }[];
    expansions: Readonly<Record<string, readonly string[]>>;
    omittedParameters: readonly { code: string }[];
  }[];
  rows: readonly ObservationRow[];
};

type LogicalParameter = { code: string; columns: readonly string[] };

/** Whether NASA POWER serves `code` only in UTC at `resolution`. */
export function isUtcOnlyParameter(code: string, resolution: Resolution): boolean {
  return UTC_ONLY_PARAMETERS[resolution].has(code);
}

/**
 * Notice for `nasa_power_search_parameters` inspecting ONLY the returned `entries` page after
 * pagination. Returns undefined when no returned code requires UTC.
 */
export function utcOnlySearchNotice(
  entries: readonly { code: string }[],
  resolution: Resolution,
): string | undefined {
  const unique = new Set<string>();
  for (const { code } of entries) {
    if (isUtcOnlyParameter(code, resolution)) unique.add(code);
  }
  if (!unique.size) return undefined;
  const codes = [...unique];
  return codes.length === 1
    ? `${codes[0]} is served only in UTC; set timeStandard to "UTC" when requesting it.`
    : `${codes.join(', ')} are served only in UTC; set timeStandard to "UTC" when requesting them.`;
}

const GEOSIT_NOTICE =
  "Part of this window comes from GEOSIT, NASA's near-real-time meteorology. NASA overwrites these values when MERRA-2 arrives, so the newest values can change.";
const FLASHFLUX_NOTICE =
  "Part of this window comes from FLASHFLUX, NASA's interim solar source, which is not climate quality and is replaced when CERES SYN1deg arrives.";

/**
 * Notice when response `sources` include NASA POWER's interim GEOSIT or FLASHFLUX datasets
 * (case-insensitive). Returns undefined for finalized sources such as MERRA2, SYN1DEG, SRB,
 * IMERG, TEMPO or POWER.
 */
export function interimSourcesNotice(
  sources: readonly string[] | undefined,
  request?: NoticeableDataset['request'],
  availability?: InterimAvailability,
): string | undefined {
  if (!sources?.length) return undefined;
  let hasGeosit = false;
  let hasFlashflux = false;
  for (const source of sources) {
    const normalized = source.trim().toUpperCase();
    if (normalized === 'GEOSIT') hasGeosit = true;
    else if (normalized === 'FLASHFLUX') hasFlashflux = true;
  }
  if (availability && request?.startDate && request.endDate) {
    const { startDate, endDate, timeStandard, temporalResolution } = request;
    const daily = temporalResolution === 'daily';
    const offset = timeStandard === 'UTC' ? 2 : 1;
    function boundary(last?: string, through?: string): string | undefined {
      if (!last) return undefined;
      const first = new Date(Date.parse(last) + offset * 86_400_000).toISOString().slice(0, 10);
      if (first <= last || first > endDate || (through && (through <= last || through < startDate)))
        return undefined;
      return first < startDate ? `${first}, before this window` : first;
    }
    const geosit =
      hasGeosit && (daily || temporalResolution === 'hourly')
        ? boundary(availability.merra2?.last, availability.geosit?.last)
        : undefined;
    const flashflux =
      hasFlashflux && daily && timeStandard === 'LST'
        ? boundary(availability.syn1deg?.last, availability.flashflux?.last)
        : undefined;
    if (geosit || flashflux) {
      const notices: string[] = [];
      if (hasGeosit)
        notices.push(
          geosit
            ? `GEOSIT coverage begins ${geosit} (${timeStandard}). NASA replaces this provisional near-real-time meteorology when MERRA-2 arrives, so the newest values can change.`
            : GEOSIT_NOTICE,
        );
      if (hasFlashflux)
        notices.push(
          flashflux
            ? `FLASHFLUX coverage begins ${flashflux} (LST). This interim solar source is not climate quality and is replaced when CERES SYN1deg arrives.`
            : FLASHFLUX_NOTICE,
        );
      return notices.join(' ');
    }
  }
  if (hasGeosit && hasFlashflux)
    return 'Part of this window comes from interim sources: GEOSIT (near-real-time meteorology, overwritten when MERRA-2 arrives) and FLASHFLUX (interim solar, not climate quality, replaced when CERES SYN1deg arrives), so the newest values can change.';
  if (hasGeosit) return GEOSIT_NOTICE;
  if (hasFlashflux) return FLASHFLUX_NOTICE;
  return undefined;
}

function preferredParameterOrder(request: NoticeableDataset['request']): Map<string, number> {
  const ordered: string[] = [];
  if (request.parameter !== undefined) {
    ordered.push(request.parameter);
  } else if (request.selection) {
    const base =
      request.selection.mode === 'parameters'
        ? request.selection.parameters
        : presetParameters(request.selection.preset, request.temporalResolution);
    ordered.push(...base);
    if (request.siteElevation !== undefined) ordered.push('PSC');
    if (request.windElevation !== undefined) ordered.push('WSC');
  }
  const index = new Map<string, number>();
  for (const code of ordered) {
    if (!index.has(code)) index.set(code, index.size);
  }
  return index;
}

function hasAnyValidValue(rows: readonly ObservationRow[], columns: readonly string[]): boolean {
  for (const row of rows) {
    for (const column of columns) {
      const value = row[column];
      if (value !== null && value !== undefined) return true;
    }
  }
  return false;
}

function joinClauses(clauses: readonly string[]): string {
  if (clauses.length <= 1) return clauses[0] ?? '';
  if (clauses.length === 2) return `${clauses[0]} and ${clauses[1]}`;
  return `${clauses.slice(0, -1).join(', ')}, and ${clauses.at(-1)}`;
}

function partialClimatologyCoverageNotice(
  request: NoticeableDataset['request'],
  sites: NoticeableComparison['locations'],
  rows: readonly ObservationRow[],
  order: Map<string, number>,
): string | undefined {
  if (
    request.temporalResolution !== 'climatology' ||
    request.startYear === undefined ||
    request.endYear === undefined
  ) {
    return undefined;
  }

  let rowsByLocation: Map<string, ObservationRow[]> | undefined;
  if (sites.some((site) => site.locationId !== undefined)) {
    rowsByLocation = new Map<string, ObservationRow[]>();
    for (const row of rows) {
      if (typeof row.locationId !== 'string') continue;
      let bucket = rowsByLocation.get(row.locationId);
      if (!bucket) {
        bucket = [];
        rowsByLocation.set(row.locationId, bucket);
      }
      bucket.push(row);
    }
  }

  const flagged = new Map<string, { startYear: number; locations: string[]; sortOrder: number }>();

  for (const site of sites) {
    const omitted = new Set(site.omittedParameters.map((entry) => entry.code));
    const omittedMembers = new Set<string>();
    const memberOrder = new Map<string, number>();
    for (const [group, members] of Object.entries(site.expansions)) {
      if (omitted.has(group)) {
        for (const member of members) omittedMembers.add(member);
      } else {
        const groupPos = order.get(group);
        if (groupPos !== undefined) {
          for (const member of members) {
            if (!memberOrder.has(member)) memberOrder.set(member, groupPos);
          }
        }
      }
    }

    const siteRows =
      site.locationId !== undefined ? (rowsByLocation?.get(site.locationId) ?? []) : rows;

    for (const { code } of site.parameters) {
      if (omitted.has(code) || omittedMembers.has(code)) continue;
      const startYear = climatologyStartYear(code);
      if (startYear === undefined || startYear <= request.startYear || startYear > request.endYear)
        continue;
      if (!hasAnyValidValue(siteRows, [code])) continue;

      let entry = flagged.get(code);
      if (!entry) {
        entry = {
          startYear,
          locations: [],
          sortOrder: order.get(code) ?? memberOrder.get(code) ?? Number.POSITIVE_INFINITY,
        };
        flagged.set(code, entry);
      }
      if (site.locationId !== undefined && !entry.locations.includes(site.locationId)) {
        entry.locations.push(site.locationId);
      }
    }
  }

  if (!flagged.size) return undefined;

  const sortedEntries = [...flagged.entries()].toSorted(
    ([leftCode, left], [rightCode, right]) =>
      left.startYear - right.startYear ||
      left.sortOrder - right.sortOrder ||
      leftCode.localeCompare(rightCode),
  );

  const groups = new Map<string, { startYear: number; locations: string[]; codes: string[] }>();
  for (const [code, info] of sortedEntries) {
    const key = `${info.startYear}|${info.locations.join(',')}`;
    let group = groups.get(key);
    if (!group) {
      group = { startYear: info.startYear, locations: info.locations, codes: [] };
      groups.set(key, group);
    }
    group.codes.push(code);
  }

  const clauses = [...groups.values()].map((group) => {
    const qualifier = group.locations.length
      ? `earliest year ${group.startYear} at ${group.locations.join(', ')}`
      : `earliest year ${group.startYear}`;
    return `${group.codes.join(', ')} (${qualifier})`;
  });

  return `Requested climatology window ${request.startYear}–${request.endYear} starts before source coverage for ${joinClauses(clauses)}; returned values cover fewer years than the requested window.`;
}

/** Daily codes for which LST can extend a UTC series into provisional solar coverage. */
export const INTERIM_SOLAR: ReadonlySet<string> = new Set([
  'ALLSKY_SFC_SW_DWN',
  'CLRSKY_SFC_SW_DWN',
  'TOA_SW_DWN',
  'ALLSKY_SFC_LW_DWN',
  'CLRSKY_SFC_LW_DWN',
]);

/** Region rows are grouped by cell, comparisons by site. Either can end with an earlier date. */
function solarTail(code: string, rows: readonly ObservationRow[]): string | undefined {
  let latest = '';
  let valid = '';
  for (const row of rows) {
    if (!row.date || row[code] === undefined) continue;
    if (row.date > latest) latest = row.date;
    if (row[code] !== null && row.date > valid) valid = row.date;
  }
  if (latest < '1984-01-01' || latest === valid) return undefined;
  return valid ? `${code} (last valid UTC date ${valid})` : `${code} (no valid UTC date returned)`;
}

function buildDataNotices(
  request: NoticeableDataset['request'],
  logicalParameters: readonly LogicalParameter[],
  sites: NoticeableComparison['locations'],
  rows: readonly ObservationRow[],
  sources: readonly string[] | undefined,
  availability?: InterimAvailability,
): string | undefined {
  const order = preferredParameterOrder(request);
  const sorted = logicalParameters.toSorted((left, right) => {
    const leftPos = order.get(left.code) ?? Number.POSITIVE_INFINITY;
    const rightPos = order.get(right.code) ?? Number.POSITIVE_INFINITY;
    return leftPos - rightPos || left.code.localeCompare(right.code);
  });

  const utcOnlyNull: string[] = [];
  const otherAllNull: string[] = [];
  const solarGaps: string[] = [];
  for (const param of sorted) {
    if (
      request.temporalResolution === 'daily' &&
      request.timeStandard === 'UTC' &&
      INTERIM_SOLAR.has(param.code)
    ) {
      const gap = solarTail(param.code, rows);
      if (gap) {
        solarGaps.push(gap);
        continue;
      }
    }
    if (hasAnyValidValue(rows, param.columns)) continue;
    if (
      request.timeStandard === 'LST' &&
      isUtcOnlyParameter(param.code, request.temporalResolution)
    ) {
      utcOnlyNull.push(param.code);
    } else {
      otherAllNull.push(param.code);
    }
  }

  const parts: string[] = [];
  if (utcOnlyNull.length) {
    const sourceName = request.temporalResolution === 'hourly' ? 'TEMPO' : 'IMERG';
    parts.push(
      `No valid values for ${utcOnlyNull.join(', ')} under timeStandard "LST": NASA POWER serves ${sourceName} data only in UTC. Retry with timeStandard set to "UTC".`,
    );
  }
  if (otherAllNull.length) {
    const hasSoilMoisture = otherAllNull.some((code) => SOIL_WETNESS_HINT_PARAMETERS.has(code));
    const hasUtcOnly =
      request.timeStandard === 'UTC' &&
      otherAllNull.some((code) => isUtcOnlyParameter(code, request.temporalResolution));
    const base = hasSoilMoisture
      ? `No valid values for ${otherAllNull.join(', ')} in this window: NASA returned only fill values. Try another code or window; for soil wetness, GWETTOP, GWETROOT and GWETPROF are served.`
      : `No valid values for ${otherAllNull.join(', ')} in this window: NASA returned only fill values. Try another code or window.`;
    const floorHint = hasUtcOnly
      ? request.temporalResolution === 'hourly'
        ? ' TEMPO observations begin 2023-08-02 over North America during daylight hours.'
        : ' IMERG observations begin 1998-01-01.'
      : '';
    parts.push(`${base}${floorHint}`);
  }
  if (solarGaps.length)
    parts.push(
      `Daily solar data ends in missing values for ${joinClauses(solarGaps)}. For recent dates, retry these codes separately with timeStandard set to "LST". Interim FLASHFLUX values may be available there even when missing under UTC.`,
    );
  if (sites.some((site) => site.metadata.zonesEndpointUrl))
    parts.push(
      'Thermal zones come from the POWER Zones API for these years and can differ from precomputed climatology over the same years. Compare custom windows using the same source.',
    );
  const partialCoverage = partialClimatologyCoverageNotice(request, sites, rows, order);
  if (partialCoverage) parts.push(partialCoverage);
  const interim = interimSourcesNotice(sources, request, availability);
  if (interim) parts.push(interim);
  return parts.length ? parts.join(' ') : undefined;
}

function collectNotices(
  request: NoticeableDataset['request'],
  sites: NoticeableComparison['locations'],
  rows: readonly ObservationRow[],
  availability?: InterimAvailability,
): string | undefined {
  const mergedExpansions = new Map<string, Set<string>>();
  const expandedMembers = new Set<string>();
  const returnedCodes = new Set<string>();
  const sources: string[] = [];

  for (const site of sites) {
    const omitted = new Set(site.omittedParameters.map((entry) => entry.code));
    for (const [group, members] of Object.entries(site.expansions)) {
      if (omitted.has(group) || !members.length) continue;
      let groupMembers = mergedExpansions.get(group);
      if (!groupMembers) {
        groupMembers = new Set<string>();
        mergedExpansions.set(group, groupMembers);
      }
      for (const member of members) {
        groupMembers.add(member);
        expandedMembers.add(member);
      }
    }
    for (const parameter of site.parameters) {
      if (!omitted.has(parameter.code)) returnedCodes.add(parameter.code);
    }
    if (site.metadata.sources) sources.push(...site.metadata.sources);
  }

  const logical: LogicalParameter[] = [];
  for (const [group, members] of mergedExpansions) {
    logical.push({ code: group, columns: [...members] });
  }
  for (const code of returnedCodes) {
    if (!expandedMembers.has(code)) logical.push({ code, columns: [code] });
  }

  return buildDataNotices(request, logical, sites, rows, sources, availability);
}

/**
 * Compute composed data-driven notices (UTC-only under LST, all-null parameters with soil-wetness
 * and UTC IMERG/TEMPO coverage hints, explicit climatology partial coverage, and interim
 * GEOSIT/FLASHFLUX sources) for a complete un-sliced point or regional dataset.
 */
export function datasetNotices(
  dataset: NoticeableDataset,
  availability?: InterimAvailability,
): string | undefined {
  return collectNotices(dataset.request, [dataset], dataset.rows, availability);
}

/**
 * Compute composed data-driven notices once across all successful comparison sites. A parameter is
 * flagged all-null only when it has zero valid values across every successful site, explicit
 * climatology partial coverage names each affected locationId, and interim sources are unioned
 * across all successful sites.
 */
export function comparisonNotices(
  comparison: NoticeableComparison,
  availability?: InterimAvailability,
): string | undefined {
  if (!comparison.locations.length) return undefined;
  return collectNotices(comparison.request, comparison.locations, comparison.rows, availability);
}
