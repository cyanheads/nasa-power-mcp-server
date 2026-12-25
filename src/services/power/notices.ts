/** @fileoverview Data-driven response notices for UTC-only codes, all-null parameters and interim sources. @module services/power/notices */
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

/** Single-dataset inputs (point or regional) needed to compute data-driven notices before slicing. */
export type NoticeableDataset = {
  request: {
    temporalResolution: Resolution;
    timeStandard: 'LST' | 'UTC';
    parameter?: string | undefined;
    selection?: PowerRequest['selection'] | undefined;
    siteElevation?: number | undefined;
    windElevation?: number | undefined;
  };
  metadata: { sources?: readonly string[] | undefined };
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
    selection?: CompareRequest['selection'] | undefined;
    siteElevation?: number | undefined;
    windElevation?: number | undefined;
  };
  locations: readonly {
    metadata: { sources?: readonly string[] | undefined };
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

/**
 * Notice when response `sources` include NASA POWER's interim GEOSIT or FLASHFLUX datasets
 * (case-insensitive). Returns undefined for finalized sources such as MERRA2, SYN1DEG, SRB,
 * IMERG, TEMPO or POWER.
 */
export function interimSourcesNotice(sources: readonly string[] | undefined): string | undefined {
  if (!sources?.length) return undefined;
  let hasGeosit = false;
  let hasFlashflux = false;
  for (const source of sources) {
    const normalized = source.trim().toUpperCase();
    if (normalized === 'GEOSIT') hasGeosit = true;
    else if (normalized === 'FLASHFLUX') hasFlashflux = true;
  }
  if (hasGeosit && hasFlashflux)
    return 'Part of this window comes from interim sources: GEOSIT (near-real-time meteorology, overwritten when MERRA-2 arrives) and FLASHFLUX (interim solar, not climate quality, replaced when CERES SYN1deg arrives), so the newest values can change.';
  if (hasGeosit)
    return "Part of this window comes from GEOSIT, NASA's near-real-time meteorology. NASA overwrites these values when MERRA-2 arrives, so the newest values can change.";
  if (hasFlashflux)
    return "Part of this window comes from FLASHFLUX, NASA's interim solar source, which is not climate quality and is replaced when CERES SYN1deg arrives.";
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

function buildDataNotices(
  request: NoticeableDataset['request'],
  logicalParameters: readonly LogicalParameter[],
  rows: readonly ObservationRow[],
  sources: readonly string[] | undefined,
): string | undefined {
  const order = preferredParameterOrder(request);
  const sorted = logicalParameters.toSorted((left, right) => {
    const leftPos = order.get(left.code) ?? Number.POSITIVE_INFINITY;
    const rightPos = order.get(right.code) ?? Number.POSITIVE_INFINITY;
    return leftPos - rightPos || left.code.localeCompare(right.code);
  });

  const utcOnlyNull: string[] = [];
  const otherAllNull: string[] = [];
  for (const param of sorted) {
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
    parts.push(
      hasSoilMoisture
        ? `No valid values for ${otherAllNull.join(', ')} in this window: NASA returned only fill values. Try another code or window; for soil wetness, GWETTOP, GWETROOT and GWETPROF are served.`
        : `No valid values for ${otherAllNull.join(', ')} in this window: NASA returned only fill values. Try another code or window.`,
    );
  }
  const interim = interimSourcesNotice(sources);
  if (interim) parts.push(interim);
  return parts.length ? parts.join(' ') : undefined;
}

function collectNotices(
  request: NoticeableDataset['request'],
  sites: NoticeableComparison['locations'],
  rows: readonly ObservationRow[],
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

  return buildDataNotices(request, logical, rows, sources);
}

/**
 * Compute composed data-driven notices (UTC-only under LST, all-null parameters with soil-wetness
 * hint, and interim GEOSIT/FLASHFLUX sources) for a complete un-sliced point or regional dataset.
 */
export function datasetNotices(dataset: NoticeableDataset): string | undefined {
  return collectNotices(dataset.request, [dataset], dataset.rows);
}

/**
 * Compute composed data-driven notices once across all successful comparison sites. A parameter is
 * flagged all-null only when it has zero valid values across every successful site, and interim
 * sources are unioned across all successful sites.
 */
export function comparisonNotices(comparison: NoticeableComparison): string | undefined {
  if (!comparison.locations.length) return undefined;
  return collectNotices(comparison.request, comparison.locations, comparison.rows);
}
