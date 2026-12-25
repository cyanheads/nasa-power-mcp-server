/** @fileoverview Table-driven unit tests for UTC-only, all-null and interim-source notices. @module tests/services/power/notices */
import { describe, expect, it } from 'vitest';
import {
  comparisonNotices,
  datasetNotices,
  interimSourcesNotice,
  isUtcOnlyParameter,
  type NoticeableComparison,
  type NoticeableDataset,
  SOIL_WETNESS_HINT_PARAMETERS,
  UTC_ONLY_PARAMETERS,
  utcOnlySearchNotice,
} from '@/services/power/notices.js';
import type { ObservationRow, Resolution } from '@/services/power/types.js';

function row(
  overrides: Partial<ObservationRow> & Record<string, string | number | null>,
): ObservationRow {
  return {
    periodKey: '20240101',
    periodKind: 'day',
    date: '2024-01-01',
    year: 2024,
    month: 1,
    hour: null,
    latitude: 42.02,
    longitude: -93.62,
    elevation: 310,
    ...overrides,
  };
}

function makeDataset(overrides: Partial<NoticeableDataset> = {}): NoticeableDataset {
  return {
    request: {
      temporalResolution: 'daily',
      timeStandard: 'LST',
    },
    metadata: { sources: ['MERRA2'] },
    parameters: [],
    expansions: {},
    omittedParameters: [],
    rows: [],
    ...overrides,
  };
}

describe('UTC-only parameter catalog (#49)', () => {
  it.each([
    ['daily', ['IMERG_PRECTOT', 'IMERG_PRECTOT_COUNT', 'IMERG_PRECLIQUID_PROB']],
    ['monthly', ['IMERG_PRECTOT']],
    ['climatology', ['IMERG_PRECTOT']],
    [
      'hourly',
      [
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
      ],
    ],
  ] as const)('matches exact %s UTC-only parameter set', (resolution, expected) => {
    expect([...UTC_ONLY_PARAMETERS[resolution]].toSorted()).toEqual(expected.toSorted());
    for (const code of expected) expect(isUtcOnlyParameter(code, resolution)).toBe(true);
  });

  it.each([
    'PRECTOTCORR',
    'SRF_ALB_ADJ',
    'ALLSKY_SRF_ALB',
    'GWM_HEIGHT',
    'GWM_HEIGHT_ANOMALY',
    'T2M',
  ])('never classifies %s as UTC-only at any resolution', (code) => {
    for (const resolution of ['hourly', 'daily', 'monthly', 'climatology'] as const)
      expect(isUtcOnlyParameter(code, resolution)).toBe(false);
  });

  it('keeps resolution boundaries strict across IMERG and TEMPO codes', () => {
    expect(isUtcOnlyParameter('IMERG_PRECTOT', 'hourly')).toBe(false);
    expect(isUtcOnlyParameter('IMERG_PRECTOT_COUNT', 'monthly')).toBe(false);
    expect(isUtcOnlyParameter('IMERG_PRECLIQUID_PROB', 'climatology')).toBe(false);
    expect(isUtcOnlyParameter('NO2_TROP_VCD', 'daily')).toBe(false);
    expect(isUtcOnlyParameter('ALBEDO', 'daily')).toBe(false);
  });
});

describe('utcOnlySearchNotice (#49)', () => {
  it.each([
    [
      'daily',
      [{ code: 'IMERG_PRECTOT' }],
      'IMERG_PRECTOT is served only in UTC; set timeStandard to "UTC" when requesting it.',
    ],
    [
      'daily',
      [{ code: 'T2M' }, { code: 'IMERG_PRECTOT' }, { code: 'IMERG_PRECTOT_COUNT' }],
      'IMERG_PRECTOT, IMERG_PRECTOT_COUNT are served only in UTC; set timeStandard to "UTC" when requesting them.',
    ],
    [
      'hourly',
      [{ code: 'NO2_TROP_VCD' }, { code: 'T2M' }],
      'NO2_TROP_VCD is served only in UTC; set timeStandard to "UTC" when requesting it.',
    ],
    [
      'monthly',
      [{ code: 'IMERG_PRECTOT' }, { code: 'IMERG_PRECTOT' }],
      'IMERG_PRECTOT is served only in UTC; set timeStandard to "UTC" when requesting it.',
    ],
  ] as const)('formats %s search page notice', (resolution, entries, expected) => {
    expect(utcOnlySearchNotice(entries, resolution)).toBe(expected);
  });

  it.each([
    ['daily', []],
    ['daily', [{ code: 'T2M' }, { code: 'PRECTOTCORR' }, { code: 'GWM_HEIGHT' }]],
    ['monthly', [{ code: 'IMERG_PRECTOT_COUNT' }, { code: 'T2M' }]],
    ['hourly', [{ code: 'IMERG_PRECTOT' }, { code: 'ALLSKY_SRF_ALB' }]],
  ] as const)(
    'returns undefined when no returned %s entry is UTC-only (%#)',
    (resolution, entries) => {
      expect(utcOnlySearchNotice(entries, resolution)).toBeUndefined();
    },
  );
});

describe('interimSourcesNotice (#53)', () => {
  it.each([
    [
      ['GEOSIT'],
      "Part of this window comes from GEOSIT, NASA's near-real-time meteorology. NASA overwrites these values when MERRA-2 arrives, so the newest values can change.",
    ],
    [
      ['geosit', 'MERRA2'],
      "Part of this window comes from GEOSIT, NASA's near-real-time meteorology. NASA overwrites these values when MERRA-2 arrives, so the newest values can change.",
    ],
    [
      ['FLASHFLUX'],
      "Part of this window comes from FLASHFLUX, NASA's interim solar source, which is not climate quality and is replaced when CERES SYN1deg arrives.",
    ],
    [
      ['FlashFlux', 'SYN1DEG'],
      "Part of this window comes from FLASHFLUX, NASA's interim solar source, which is not climate quality and is replaced when CERES SYN1deg arrives.",
    ],
    [
      ['GEOSIT', 'FLASHFLUX'],
      'Part of this window comes from interim sources: GEOSIT (near-real-time meteorology, overwritten when MERRA-2 arrives) and FLASHFLUX (interim solar, not climate quality, replaced when CERES SYN1deg arrives), so the newest values can change.',
    ],
    [
      [' flashflux ', 'GeosIt'],
      'Part of this window comes from interim sources: GEOSIT (near-real-time meteorology, overwritten when MERRA-2 arrives) and FLASHFLUX (interim solar, not climate quality, replaced when CERES SYN1deg arrives), so the newest values can change.',
    ],
  ])('emits expected interim notice for %j', (sources, expected) => {
    expect(interimSourcesNotice(sources)).toBe(expected);
  });

  it.each([
    undefined,
    [],
    ['MERRA2'],
    ['SYN1DEG'],
    ['SRB'],
    ['IMERG'],
    ['TEMPO'],
    ['POWER'],
    ['MERRA2', 'SYN1DEG', 'SRB', 'IMERG', 'TEMPO', 'POWER'],
  ])('emits undefined for finalized or absent sources %j', (sources) => {
    expect(interimSourcesNotice(sources)).toBeUndefined();
  });
});

describe('datasetNotices (#49, #52, #53)', () => {
  it('stays quiet for empty results and omitted-only datasets', () => {
    expect(datasetNotices(makeDataset())).toBeUndefined();
    expect(
      datasetNotices(
        makeDataset({
          omittedParameters: [{ code: 'SFMC' }, { code: 'IMERG_PRECTOT' }],
        }),
      ),
    ).toBeUndefined();
  });

  it.each([
    ['daily', 'IMERG_PRECTOT', 'IMERG'],
    ['monthly', 'IMERG_PRECTOT', 'IMERG'],
    ['climatology', 'IMERG_PRECTOT', 'IMERG'],
    ['hourly', 'NO2_TROP_VCD', 'TEMPO'],
  ] as const)(
    'switches %s %s between UTC-only notice under LST and generic notice under UTC',
    (resolution: Resolution, code, sourceName) => {
      const lst = datasetNotices(
        makeDataset({
          request: { temporalResolution: resolution, timeStandard: 'LST' },
          parameters: [{ code }],
          rows: [row({ [code]: null })],
        }),
      );
      expect(lst).toBe(
        `No valid values for ${code} under timeStandard "LST": NASA POWER serves ${sourceName} data only in UTC. Retry with timeStandard set to "UTC".`,
      );

      const utc = datasetNotices(
        makeDataset({
          request: { temporalResolution: resolution, timeStandard: 'UTC' },
          parameters: [{ code }],
          rows: [row({ [code]: null })],
        }),
      );
      expect(utc).toBe(
        `No valid values for ${code} in this window: NASA returned only fill values. Try another code or window.`,
      );

      /** Valid 0 or non-zero value under LST stays completely quiet. */
      expect(
        datasetNotices(
          makeDataset({
            request: { temporalResolution: resolution, timeStandard: 'LST' },
            parameters: [{ code }],
            rows: [row({ [code]: 0 })],
          }),
        ),
      ).toBeUndefined();
    },
  );

  it('appends the soil-wetness hint once for SFMC/RZMC*/PRMC* and never for other all-null codes', () => {
    expect([...SOIL_WETNESS_HINT_PARAMETERS].toSorted()).toEqual([
      'PRMC',
      'PRMC_PRCNTL',
      'RZMC',
      'RZMC_PRCNTL',
      'SFMC',
    ]);
    for (const code of SOIL_WETNESS_HINT_PARAMETERS) {
      const notice = datasetNotices(
        makeDataset({
          parameters: [{ code }],
          rows: [row({ [code]: null })],
        }),
      );
      expect(notice).toBe(
        `No valid values for ${code} in this window: NASA returned only fill values. Try another code or window; for soil wetness, GWETTOP, GWETROOT and GWETPROF are served.`,
      );
    }

    /** Multiple soil-moisture codes append the soil-wetness suffix only once. */
    const multiSoil = datasetNotices(
      makeDataset({
        request: {
          temporalResolution: 'daily',
          timeStandard: 'LST',
          selection: { mode: 'parameters', parameters: ['SFMC', 'RZMC', 'GWETROOT'] },
        },
        parameters: [{ code: 'GWETROOT' }, { code: 'RZMC' }, { code: 'SFMC' }],
        rows: [row({ SFMC: null, RZMC: null, GWETROOT: 0.42 })],
      }),
    );
    expect(multiSoil).toBe(
      'No valid values for SFMC, RZMC in this window: NASA returned only fill values. Try another code or window; for soil wetness, GWETTOP, GWETROOT and GWETPROF are served.',
    );

    /** Non-soil all-null codes (including GWM_HEIGHT under LST) omit soil-wetness and UTC-only hints. */
    const nonSoil = datasetNotices(
      makeDataset({
        request: {
          temporalResolution: 'daily',
          timeStandard: 'LST',
          selection: { mode: 'parameters', parameters: ['LWLAND', 'GWM_HEIGHT'] },
        },
        parameters: [{ code: 'GWM_HEIGHT' }, { code: 'LWLAND' }],
        rows: [row({ LWLAND: null, GWM_HEIGHT: null })],
      }),
    );
    expect(nonSoil).toBe(
      'No valid values for LWLAND, GWM_HEIGHT in this window: NASA returned only fill values. Try another code or window.',
    );
  });

  it('stays quiet for trailing nulls, null YYYY13 beside valid months, zero measurements, and valid categorical/orientation columns', () => {
    /** Trailing nulls + zero value. */
    expect(
      datasetNotices(
        makeDataset({
          parameters: [{ code: 'T2M' }],
          rows: [row({ periodKey: '20240101', T2M: 0 }), row({ periodKey: '20240102', T2M: null })],
        }),
      ),
    ).toBeUndefined();

    /** Unfinished year: valid monthly rows beside null annual YYYY13 row. */
    expect(
      datasetNotices(
        makeDataset({
          request: { temporalResolution: 'monthly', timeStandard: 'LST' },
          parameters: [{ code: 'T2M' }],
          rows: [
            row({ periodKey: '202601', periodKind: 'month', month: 1, T2M: -3.2 }),
            row({ periodKey: '202613', periodKind: 'annual', month: null, T2M: null }),
          ],
        }),
      ),
    ).toBeUndefined();

    /** Valid categorical zones and orientation strings never false-positive. */
    expect(
      datasetNotices(
        makeDataset({
          request: { temporalResolution: 'climatology', timeStandard: 'LST' },
          parameters: [
            { code: 'T_ZONES' },
            { code: 'TM_ZONES' },
            { code: 'H_ZONES' },
            { code: 'SI_TILTED_AVG_OPTIMAL_ANG_ORT' },
          ],
          rows: [
            row({
              periodKey: 'JAN',
              periodKind: 'climatology_month',
              T_ZONES: null,
              TM_ZONES: null,
              H_ZONES: null,
              SI_TILTED_AVG_OPTIMAL_ANG_ORT: null,
            }),
            row({
              periodKey: 'ANN',
              periodKind: 'climatology_annual',
              T_ZONES: 22,
              TM_ZONES: 34,
              H_ZONES: 12,
              SI_TILTED_AVG_OPTIMAL_ANG_ORT: 'S',
            }),
          ],
        }),
      ),
    ).toBeUndefined();

    /** All-null categorical/orientation columns do trigger. */
    expect(
      datasetNotices(
        makeDataset({
          request: { temporalResolution: 'climatology', timeStandard: 'LST' },
          parameters: [{ code: 'H_ZONES' }],
          rows: [row({ periodKey: 'ANN', periodKind: 'climatology_annual', H_ZONES: null })],
        }),
      ),
    ).toBe(
      'No valid values for H_ZONES in this window: NASA returned only fill values. Try another code or window.',
    );
  });

  it('treats expanded groups as one logical parameter across all member columns', () => {
    /** Partial-null hour group (nighttime null, noon valid) -> quiet. */
    expect(
      datasetNotices(
        makeDataset({
          request: { temporalResolution: 'monthly', timeStandard: 'LST' },
          parameters: [{ code: 'ALLSKY_SRF_ALB_00' }, { code: 'ALLSKY_SRF_ALB_12' }],
          expansions: { ALLSKY_SRF_ALB_HR: ['ALLSKY_SRF_ALB_00', 'ALLSKY_SRF_ALB_12'] },
          rows: [
            row({
              periodKey: '202201',
              periodKind: 'month',
              ALLSKY_SRF_ALB_00: null,
              ALLSKY_SRF_ALB_12: 0.41,
            }),
          ],
        }),
      ),
    ).toBeUndefined();

    /** All-null hour group -> flags the group code once, never individual member codes. */
    expect(
      datasetNotices(
        makeDataset({
          request: { temporalResolution: 'monthly', timeStandard: 'LST' },
          parameters: [{ code: 'ALLSKY_SRF_ALB_00' }, { code: 'ALLSKY_SRF_ALB_12' }],
          expansions: { ALLSKY_SRF_ALB_HR: ['ALLSKY_SRF_ALB_00', 'ALLSKY_SRF_ALB_12'] },
          rows: [
            row({
              periodKey: '202201',
              periodKind: 'month',
              ALLSKY_SRF_ALB_00: null,
              ALLSKY_SRF_ALB_12: null,
            }),
          ],
        }),
      ),
    ).toBe(
      'No valid values for ALLSKY_SRF_ALB_HR in this window: NASA returned only fill values. Try another code or window.',
    );

    /** Tilted group where only orientation member has a value -> quiet. */
    expect(
      datasetNotices(
        makeDataset({
          request: { temporalResolution: 'climatology', timeStandard: 'LST' },
          parameters: [
            { code: 'SI_TILTED_AVG_OPTIMAL' },
            { code: 'SI_TILTED_AVG_OPTIMAL_ANG_ORT' },
          ],
          expansions: {
            SI_EF_TILTED_SURFACE: ['SI_TILTED_AVG_OPTIMAL', 'SI_TILTED_AVG_OPTIMAL_ANG_ORT'],
          },
          rows: [
            row({
              periodKey: 'ANN',
              periodKind: 'climatology_annual',
              SI_TILTED_AVG_OPTIMAL: null,
              SI_TILTED_AVG_OPTIMAL_ANG_ORT: 'S',
            }),
          ],
        }),
      ),
    ).toBeUndefined();

    /** All-null tracker group -> flags SI_TRACKER_AVG. */
    expect(
      datasetNotices(
        makeDataset({
          request: { temporalResolution: 'climatology', timeStandard: 'LST' },
          parameters: [{ code: 'SI_TRACKER_AVG_DUAL' }, { code: 'SI_TRACKER_AVG_VSAT' }],
          expansions: { SI_TRACKER_AVG: ['SI_TRACKER_AVG_DUAL', 'SI_TRACKER_AVG_VSAT'] },
          rows: [
            row({
              periodKey: 'ANN',
              periodKind: 'climatology_annual',
              SI_TRACKER_AVG_DUAL: null,
              SI_TRACKER_AVG_VSAT: null,
            }),
          ],
        }),
      ),
    ).toBe(
      'No valid values for SI_TRACKER_AVG in this window: NASA returned only fill values. Try another code or window.',
    );
  });

  it('composes UTC-only, all-null soil-wetness, and interim notices in one string', () => {
    const notice = datasetNotices(
      makeDataset({
        request: {
          temporalResolution: 'daily',
          timeStandard: 'LST',
          selection: { mode: 'parameters', parameters: ['IMERG_PRECTOT', 'SFMC', 'T2M'] },
        },
        metadata: { sources: ['GEOSIT', 'FLASHFLUX'] },
        parameters: [{ code: 'IMERG_PRECTOT' }, { code: 'SFMC' }, { code: 'T2M' }],
        rows: [row({ IMERG_PRECTOT: null, SFMC: null, T2M: 12.3 })],
      }),
    );
    expect(notice).toBe(
      'No valid values for IMERG_PRECTOT under timeStandard "LST": NASA POWER serves IMERG data only in UTC. Retry with timeStandard set to "UTC". No valid values for SFMC in this window: NASA returned only fill values. Try another code or window; for soil wetness, GWETTOP, GWETROOT and GWETPROF are served. Part of this window comes from interim sources: GEOSIT (near-real-time meteorology, overwritten when MERRA-2 arrives) and FLASHFLUX (interim solar, not climate quality, replaced when CERES SYN1deg arrives), so the newest values can change.',
    );
  });
});

describe('comparisonNotices (#49, #52, #53)', () => {
  function makeComparison(overrides: Partial<NoticeableComparison> = {}): NoticeableComparison {
    return {
      request: { temporalResolution: 'daily', timeStandard: 'LST' },
      locations: [],
      rows: [],
      ...overrides,
    };
  }

  it('returns undefined when no locations succeeded', () => {
    expect(comparisonNotices(makeComparison())).toBeUndefined();
  });

  it('flags a parameter only when null across every successful site and unions interim sources once', () => {
    const oneValid = comparisonNotices(
      makeComparison({
        locations: [
          {
            metadata: { sources: ['MERRA2'] },
            parameters: [{ code: 'SFMC' }],
            expansions: {},
            omittedParameters: [],
          },
          {
            metadata: { sources: ['MERRA2'] },
            parameters: [{ code: 'SFMC' }],
            expansions: {},
            omittedParameters: [],
          },
        ],
        rows: [
          row({ locationId: 'location_1', SFMC: null }),
          row({ locationId: 'location_2', SFMC: 0.25 }),
        ],
      }),
    );
    expect(oneValid).toBeUndefined();

    const bothNull = comparisonNotices(
      makeComparison({
        locations: [
          {
            metadata: { sources: ['GEOSIT'] },
            parameters: [{ code: 'SFMC' }],
            expansions: {},
            omittedParameters: [],
          },
          {
            metadata: { sources: ['GEOSIT', 'FLASHFLUX'] },
            parameters: [{ code: 'SFMC' }],
            expansions: {},
            omittedParameters: [],
          },
        ],
        rows: [
          row({ locationId: 'location_1', SFMC: null }),
          row({ locationId: 'location_2', SFMC: null }),
        ],
      }),
    );
    expect(bothNull).toBe(
      'No valid values for SFMC in this window: NASA returned only fill values. Try another code or window; for soil wetness, GWETTOP, GWETROOT and GWETPROF are served. Part of this window comes from interim sources: GEOSIT (near-real-time meteorology, overwritten when MERRA-2 arrives) and FLASHFLUX (interim solar, not climate quality, replaced when CERES SYN1deg arrives), so the newest values can change.',
    );
  });

  it('skips parameters omitted at every site and treats expanded groups as one across sites', () => {
    expect(
      comparisonNotices(
        makeComparison({
          locations: [
            {
              metadata: { sources: ['SYN1DEG'] },
              parameters: [{ code: 'SI_TRACKER_AVG_DUAL' }, { code: 'SI_TRACKER_AVG_VSAT' }],
              expansions: { SI_TRACKER_AVG: ['SI_TRACKER_AVG_DUAL', 'SI_TRACKER_AVG_VSAT'] },
              omittedParameters: [{ code: 'RH2M' }],
            },
            {
              metadata: { sources: ['SYN1DEG'] },
              parameters: [{ code: 'SI_TRACKER_AVG_DUAL' }, { code: 'SI_TRACKER_AVG_VSAT' }],
              expansions: { SI_TRACKER_AVG: ['SI_TRACKER_AVG_DUAL', 'SI_TRACKER_AVG_VSAT'] },
              omittedParameters: [{ code: 'RH2M' }],
            },
          ],
          rows: [
            row({ locationId: 'location_1', SI_TRACKER_AVG_DUAL: null, SI_TRACKER_AVG_VSAT: null }),
            row({ locationId: 'location_2', SI_TRACKER_AVG_DUAL: 4.5, SI_TRACKER_AVG_VSAT: null }),
          ],
        }),
      ),
    ).toBeUndefined();

    expect(
      comparisonNotices(
        makeComparison({
          locations: [
            {
              metadata: { sources: ['SYN1DEG'] },
              parameters: [{ code: 'SI_TRACKER_AVG_DUAL' }],
              expansions: { SI_TRACKER_AVG: ['SI_TRACKER_AVG_DUAL'] },
              omittedParameters: [{ code: 'RH2M' }],
            },
            {
              metadata: { sources: ['SYN1DEG'] },
              parameters: [{ code: 'SI_TRACKER_AVG_VSAT' }],
              expansions: { SI_TRACKER_AVG: ['SI_TRACKER_AVG_VSAT'] },
              omittedParameters: [{ code: 'RH2M' }],
            },
          ],
          rows: [
            row({ locationId: 'location_1', SI_TRACKER_AVG_DUAL: null }),
            row({ locationId: 'location_2', SI_TRACKER_AVG_VSAT: null }),
          ],
        }),
      ),
    ).toBe(
      'No valid values for SI_TRACKER_AVG in this window: NASA returned only fill values. Try another code or window.',
    );
  });
});
