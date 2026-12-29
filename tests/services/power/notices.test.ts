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

describe('daily solar tails and explicit climatology variants', () => {
  const code = 'ALLSKY_SFC_SW_DWN';
  const request = { temporalResolution: 'daily', timeStandard: 'UTC' } as const;
  const parameters = [{ code }];
  const start = row({ [code]: 0 });
  const end = row({ date: '2024-01-02', periodKey: '20240102', [code]: null });

  it('keeps interior, LST and non-interim gaps quiet, even when cells arrive out of order', () => {
    for (const dataset of [
      makeDataset({ request, parameters, rows: [end, start, { ...end, [code]: 4 }] }),
      makeDataset({ parameters, rows: [start, end] }),
      makeDataset({
        request,
        parameters: [{ code: 'ALLSKY_SFC_SW_DNI' }],
        rows: [row({ ALLSKY_SFC_SW_DNI: 1 }), row({ ALLSKY_SFC_SW_DNI: null, date: '2024-01-02' })],
      }),
    ])
      expect(datasetNotices(dataset)).toBeUndefined();
  });

  it('reports the last valid UTC solar date, even if the last cell has no values (#69)', () => {
    const notice = datasetNotices(makeDataset({ request, parameters, rows: [end, start, end] }));
    expect(notice).toContain('2024-01-01');
    expect(notice).toContain('LST');
  });

  it.each([
    'ALLSKY_SFC_SW_DWN',
    'CLRSKY_SFC_SW_DWN',
    'TOA_SW_DWN',
    'ALLSKY_SFC_LW_DWN',
    'CLRSKY_SFC_LW_DWN',
  ])('directs only %s to LST without inventing a last valid date (#69)', (solar) => {
    const parameters = [{ code: solar }, { code: 'SFMC' }];
    const data = makeDataset({
      request,
      parameters,
      rows: [row({ [solar]: null, SFMC: null })],
    });
    const notice = datasetNotices(data);
    expect(notice).toContain(`${solar} (no valid UTC date returned)`);
    expect(notice).toContain('No valid values for SFMC in this window');
    expect(notice).toContain('GWETROOT');
    for (const control of [
      { ...data, omittedParameters: [{ code: solar }] },
      { ...data, rows: [row({ date: '1983-12-31', [solar]: null })] },
      { ...data, request: { ...request, temporalResolution: 'hourly' as const } },
      { ...data, request: { ...request, temporalResolution: 'monthly' as const } },
    ])
      expect(datasetNotices(control)).not.toContain('LST');
  });

  it('limits source dates to supported products and preserves independent caveats (#77)', () => {
    const window = { ...request, startDate: '2024-03-02', endDate: '2024-03-05' };
    const feed = { merra2: { last: '2024-02-28' }, syn1deg: { last: '2024-01-31' } };
    for (const temporalResolution of ['daily', 'hourly'] as const) {
      const notice = interimSourcesNotice(
        ['GEOSIT', 'FLASHFLUX'],
        { ...window, temporalResolution },
        feed,
      );
      expect(notice).toContain('GEOSIT coverage begins 2024-03-01, before this window');
      expect(notice).toContain('Part of this window comes from FLASHFLUX');
      expect(notice).not.toContain('FLASHFLUX coverage');
    }
    expect(interimSourcesNotice(['GEOSIT'], { ...window, timeStandard: 'LST' }, feed)).toContain(
      '2024-02-29',
    );
    expect(
      interimSourcesNotice(['GEOSIT'], window, { ...feed, geosit: { last: '2024-02-27' } }),
    ).toContain('Part of this window');
    expect(
      interimSourcesNotice(['GEOSIT'], { ...window, temporalResolution: 'monthly' }, feed),
    ).toContain('Part of this window');
  });

  it('separates climatology floors for solar statistics (#68)', () => {
    const values = { ALLSKY_KT_SD: 1, MIDDAY_INSOL_MAX: 2, CLRSKY_SFC_SW_DWN_SD: 3 };
    const notice = datasetNotices(
      makeDataset({
        request: {
          temporalResolution: 'climatology',
          timeStandard: 'UTC',
          startYear: 1981,
          endYear: 2001,
        },
        parameters: Object.keys(values).map((key) => ({ code: key })),
        rows: [row(values)],
      }),
    );
    expect(notice).toContain('CLRSKY_SFC_SW_DWN_SD (earliest year 1984)');
    expect(notice).toContain('ALLSKY_KT_SD, MIDDAY_INSOL_MAX (earliest year 2001)');
  });
});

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
    ['daily', 'IMERG_PRECTOT', 'IMERG', 'IMERG observations begin 1998-01-01.'],
    ['monthly', 'IMERG_PRECTOT', 'IMERG', 'IMERG observations begin 1998-01-01.'],
    ['climatology', 'IMERG_PRECTOT', 'IMERG', 'IMERG observations begin 1998-01-01.'],
    [
      'hourly',
      'NO2_TROP_VCD',
      'TEMPO',
      'TEMPO observations begin 2023-08-02 over North America during daylight hours.',
    ],
  ] as const)(
    'switches %s %s between UTC-only notice under LST and coverage-floor notice under UTC',
    (resolution: Resolution, code, sourceName, floorHint) => {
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
        `No valid values for ${code} in this window: NASA returned only fill values. Try another code or window. ${floorHint}`,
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

  it('appends UTC coverage floors for every IMERG and TEMPO code and composes cleanly with soil-wetness hints (#63)', () => {
    for (const code of UTC_ONLY_PARAMETERS.daily) {
      expect(
        datasetNotices(
          makeDataset({
            request: { temporalResolution: 'daily', timeStandard: 'UTC' },
            parameters: [{ code }],
            rows: [row({ [code]: null })],
          }),
        ),
      ).toBe(
        `No valid values for ${code} in this window: NASA returned only fill values. Try another code or window. IMERG observations begin 1998-01-01.`,
      );
    }

    for (const code of UTC_ONLY_PARAMETERS.hourly) {
      expect(
        datasetNotices(
          makeDataset({
            request: { temporalResolution: 'hourly', timeStandard: 'UTC' },
            parameters: [{ code }],
            rows: [row({ [code]: null })],
          }),
        ),
      ).toBe(
        `No valid values for ${code} in this window: NASA returned only fill values. Try another code or window. TEMPO observations begin 2023-08-02 over North America during daylight hours.`,
      );
    }

    /** Multiple IMERG codes emit the coverage floor once. */
    expect(
      datasetNotices(
        makeDataset({
          request: {
            temporalResolution: 'daily',
            timeStandard: 'UTC',
            selection: {
              mode: 'parameters',
              parameters: ['IMERG_PRECTOT', 'IMERG_PRECTOT_COUNT', 'IMERG_PRECLIQUID_PROB'],
            },
          },
          parameters: [
            { code: 'IMERG_PRECTOT' },
            { code: 'IMERG_PRECTOT_COUNT' },
            { code: 'IMERG_PRECLIQUID_PROB' },
          ],
          rows: [
            row({ IMERG_PRECTOT: null, IMERG_PRECTOT_COUNT: null, IMERG_PRECLIQUID_PROB: null }),
          ],
        }),
      ),
    ).toBe(
      'No valid values for IMERG_PRECTOT, IMERG_PRECTOT_COUNT, IMERG_PRECLIQUID_PROB in this window: NASA returned only fill values. Try another code or window. IMERG observations begin 1998-01-01.',
    );

    /** Soil-moisture + IMERG all-null under UTC compose both hints. */
    expect(
      datasetNotices(
        makeDataset({
          request: {
            temporalResolution: 'daily',
            timeStandard: 'UTC',
            selection: { mode: 'parameters', parameters: ['IMERG_PRECTOT', 'SFMC'] },
          },
          parameters: [{ code: 'IMERG_PRECTOT' }, { code: 'SFMC' }],
          rows: [row({ IMERG_PRECTOT: null, SFMC: null })],
        }),
      ),
    ).toBe(
      'No valid values for IMERG_PRECTOT, SFMC in this window: NASA returned only fill values. Try another code or window; for soil wetness, GWETTOP, GWETROOT and GWETPROF are served. IMERG observations begin 1998-01-01.',
    );

    /** Soil-moisture + TEMPO all-null under UTC compose both hints. */
    expect(
      datasetNotices(
        makeDataset({
          request: {
            temporalResolution: 'hourly',
            timeStandard: 'UTC',
            selection: { mode: 'parameters', parameters: ['NO2_TROP_VCD', 'SFMC'] },
          },
          parameters: [{ code: 'NO2_TROP_VCD' }, { code: 'SFMC' }],
          rows: [row({ NO2_TROP_VCD: null, SFMC: null })],
        }),
      ),
    ).toBe(
      'No valid values for NO2_TROP_VCD, SFMC in this window: NASA returned only fill values. Try another code or window; for soil wetness, GWETTOP, GWETROOT and GWETPROF are served. TEMPO observations begin 2023-08-02 over North America during daylight hours.',
    );

    /** Non-IMERG/TEMPO and out-of-resolution codes under UTC stay generic. */
    for (const [resolution, code] of [
      ['daily', 'PRECTOTCORR'],
      ['hourly', 'ALLSKY_SRF_ALB'],
      ['hourly', 'IMERG_PRECTOT'],
      ['daily', 'ALBEDO'],
      ['daily', 'GWM_HEIGHT'],
    ] as const) {
      expect(
        datasetNotices(
          makeDataset({
            request: { temporalResolution: resolution, timeStandard: 'UTC' },
            parameters: [{ code }],
            rows: [row({ [code]: null })],
          }),
        ),
      ).toBe(
        `No valid values for ${code} in this window: NASA returned only fill values. Try another code or window.`,
      );
    }
  });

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

  it('appends UTC IMERG/TEMPO coverage floors in comparisons only when all sites are null (#63)', () => {
    const allNullTempo = comparisonNotices(
      makeComparison({
        request: { temporalResolution: 'hourly', timeStandard: 'UTC' },
        locations: [
          {
            locationId: 'location_1',
            metadata: { sources: ['MERRA2'] },
            parameters: [{ code: 'NO2_TROP_VCD' }],
            expansions: {},
            omittedParameters: [],
          },
          {
            locationId: 'location_2',
            metadata: { sources: ['MERRA2'] },
            parameters: [{ code: 'NO2_TROP_VCD' }],
            expansions: {},
            omittedParameters: [],
          },
        ],
        rows: [
          row({ locationId: 'location_1', NO2_TROP_VCD: null }),
          row({ locationId: 'location_2', NO2_TROP_VCD: null }),
        ],
      }),
    );
    expect(allNullTempo).toBe(
      'No valid values for NO2_TROP_VCD in this window: NASA returned only fill values. Try another code or window. TEMPO observations begin 2023-08-02 over North America during daylight hours.',
    );

    const oneValidImerg = comparisonNotices(
      makeComparison({
        request: { temporalResolution: 'daily', timeStandard: 'UTC' },
        locations: [
          {
            locationId: 'location_1',
            metadata: { sources: ['IMERG'] },
            parameters: [{ code: 'IMERG_PRECTOT' }],
            expansions: {},
            omittedParameters: [],
          },
          {
            locationId: 'location_2',
            metadata: { sources: ['IMERG'] },
            parameters: [{ code: 'IMERG_PRECTOT' }],
            expansions: {},
            omittedParameters: [],
          },
        ],
        rows: [
          row({ locationId: 'location_1', IMERG_PRECTOT: null }),
          row({ locationId: 'location_2', IMERG_PRECTOT: 0.14 }),
        ],
      }),
    );
    expect(oneValidImerg).toBeUndefined();
  });
});

describe('climatology partial-coverage notices (#59)', () => {
  function climRow(
    overrides: Partial<ObservationRow> & Record<string, string | number | null>,
  ): ObservationRow {
    return row({
      periodKey: 'ANN',
      periodKind: 'climatology_annual',
      date: null,
      year: null,
      month: null,
      ...overrides,
    });
  }

  it('characterization: stays quiet for default climatologies, non-climatology resolutions, and 1981 or unverified codes', () => {
    const quietCodes = [
      'T2M',
      'CDD0',
      'CDD10',
      'CDD18_3',
      'DISPH',
      'DAY_HOURS',
      'CLRSKY_DAYS',
      'T2M_00',
      'T2M_23',
      'PRECTOTCORR_12',
      'WS10M_00',
      'CD_DB_EXTREME_MAX_05',
      'ALLSKY_SFC_SW_DWN_24',
      'UNKNOWN_CODE',
    ];
    expect(
      datasetNotices(
        makeDataset({
          request: {
            temporalResolution: 'climatology',
            timeStandard: 'UTC',
            startYear: 1981,
            endYear: 2020,
          },
          parameters: quietCodes.map((code) => ({ code })),
          rows: [climRow(Object.fromEntries(quietCodes.map((code) => [code, 1.5])))],
        }),
      ),
    ).toBeUndefined();

    /** Default climatology (no startYear/endYear) stays quiet even for 2001 codes. */
    expect(
      datasetNotices(
        makeDataset({
          request: { temporalResolution: 'climatology', timeStandard: 'UTC' },
          parameters: [{ code: 'ALLSKY_SFC_SW_DNI' }, { code: 'IMERG_PRECTOT' }],
          rows: [climRow({ ALLSKY_SFC_SW_DNI: 5.26, IMERG_PRECTOT: 1.71 })],
        }),
      ),
    ).toBeUndefined();

    /** Non-climatology resolutions with startYear/endYear (e.g. monthly) stay quiet. */
    expect(
      datasetNotices(
        makeDataset({
          request: {
            temporalResolution: 'monthly',
            timeStandard: 'UTC',
            startYear: 1991,
            endYear: 2020,
          },
          parameters: [{ code: 'ALLSKY_SFC_SW_DNI' }, { code: 'IMERG_PRECTOT' }],
          rows: [
            row({
              periodKey: '202001',
              periodKind: 'month',
              ALLSKY_SFC_SW_DNI: 5.2,
              IMERG_PRECTOT: 1.1,
            }),
          ],
        }),
      ),
    ).toBeUndefined();
  });

  const CODES_1984 = [
    'ALLSKY_SFC_SW_DWN',
    'ALLSKY_SFC_SW_DIFF',
    'ALLSKY_SFC_SW_UP',
    'ALLSKY_SFC_SW_DWN_SD',
    'ALLSKY_SFC_LW_DWN',
    'ALLSKY_SFC_LW_UP',
    'ALLSKY_SFC_PAR_TOT',
    'ALLSKY_KT',
    'CLOUD_AMT',
    'CLRSKY_SFC_SW_DWN',
    'CLRSKY_SFC_SW_UP',
    'CLRSKY_SFC_LW_DWN',
    'CLRSKY_SFC_LW_UP',
    'CLRSKY_KT',
    'TOA_SW_DWN',
    'EQUIV_NO_SUN_CONSEC_01',
    'INSOL_CONSEC_MONTH_MIN',
    'SOLAR_DEFICITS_CONSEC_21',
    'MAX_SOLAR_DEFICIT',
  ] as const;

  const CODES_2001 = [
    'ALLSKY_SFC_SW_DNI',
    'ALLSKY_SFC_SW_DIRH',
    'CLRSKY_SFC_SW_DIFF',
    'CLRSKY_SFC_SW_DNI',
    'CLRSKY_SFC_SW_DIRH',
    'ALLSKY_SFC_PAR_DIFF',
    'ALLSKY_SFC_PAR_DIRH',
    'CLRSKY_SFC_PAR_TOT',
    'CLRSKY_SFC_PAR_DIFF',
    'CLRSKY_SFC_PAR_DIRH',
    'ALLSKY_SFC_UVA',
    'ALLSKY_SFC_UVB',
    'ALLSKY_SFC_UV_INDEX',
    'ALLSKY_NKT',
    'CLRSKY_NKT',
    'ALLSKY_SRF_ALB',
    'CLRSKY_SRF_ALB',
    'SRF_ALB_ADJ',
    'CLOUD_OD',
    'CLOUD_AMT_DAY',
    'CLOUD_AMT_NIGHT',
    'TOA_SW_DNI',
    'AOD_55',
    'AOD_84',
    'AOD_55_ADJ',
    'MIDDAY_INSOL',
    'PW',
    'TS_ADJ',
    'AIRMASS',
    'PSH',
    'ALLSKY_SFC_SW_DWN_MAX',
    'ALLSKY_SFC_SW_DWN_MIN',
    'ALLSKY_SFC_SW_DNI_MAX',
    'ALLSKY_SFC_SW_DNI_MIN',
    'ALLSKY_SFC_SW_DNI_SD',
    'SI_TILTED_AVG_HORIZONTAL',
    'SI_TILTED_AVG_OPTIMAL_ANG_ORT',
    'SI_TRACKER_AVG_DUAL',
    'ALLSKY_SFC_SW_DWN_00',
    'ALLSKY_SFC_SW_DWN_23',
    'ALLSKY_SFC_SW_DWN_12_MAX',
    'ALLSKY_SFC_SW_DNI_00_MIN',
    'AIRMASS_12',
    'CLOUD_AMT_06',
    'CLRSKY_SFC_SW_DWN_12',
    'TS_ADJ_12',
    'SG_SAA_00',
    'SG_SZA_23',
  ] as const;

  it('flags every curated 1984, 1998, and 2001 code when its start year falls in (startYear, endYear]', () => {
    for (const code of CODES_1984) {
      const hit = datasetNotices(
        makeDataset({
          request: {
            temporalResolution: 'climatology',
            timeStandard: 'UTC',
            startYear: 1981,
            endYear: 2020,
          },
          parameters: [{ code }],
          rows: [climRow({ [code]: 4.2 })],
        }),
      );
      expect(hit, `${code} in 1981-2020`).toContain(code);
      expect(hit, `${code} earliest 1984`).toContain('1984');
      expect(
        datasetNotices(
          makeDataset({
            request: {
              temporalResolution: 'climatology',
              timeStandard: 'UTC',
              startYear: 1984,
              endYear: 2020,
            },
            parameters: [{ code }],
            rows: [climRow({ [code]: 4.2 })],
          }),
        ),
        `${code} in 1984-2020`,
      ).toBeUndefined();
    }

    const imergHit = datasetNotices(
      makeDataset({
        request: {
          temporalResolution: 'climatology',
          timeStandard: 'UTC',
          startYear: 1991,
          endYear: 2020,
        },
        parameters: [{ code: 'IMERG_PRECTOT' }],
        rows: [climRow({ IMERG_PRECTOT: 1.71 })],
      }),
    );
    expect(imergHit).toContain('IMERG_PRECTOT');
    expect(imergHit).toContain('1998');

    for (const code of CODES_2001) {
      const value = code.endsWith('_ORT') ? 'S' : 5.2;
      const hit = datasetNotices(
        makeDataset({
          request: {
            temporalResolution: 'climatology',
            timeStandard: 'UTC',
            startYear: 1991,
            endYear: 2020,
          },
          parameters: [{ code }],
          rows: [climRow({ [code]: value })],
        }),
      );
      expect(hit, `${code} in 1991-2020`).toContain(code);
      expect(hit, `${code} earliest 2001`).toContain('2001');
      expect(hit, `${code} must not claim averages (#50)`).not.toMatch(/\baverage[ds]?\b/i);
      expect(
        datasetNotices(
          makeDataset({
            request: {
              temporalResolution: 'climatology',
              timeStandard: 'UTC',
              startYear: 2001,
              endYear: 2020,
            },
            parameters: [{ code }],
            rows: [climRow({ [code]: value })],
          }),
        ),
        `${code} in 2001-2020`,
      ).toBeUndefined();
    }
  });

  it('enforces (startYear, endYear] boundaries and skips omitted or all-null parameters', () => {
    /** 1991-2020 with mixed 1981, 1984, 1998, 2001 flags only 1998 and 2001. */
    const mixed = datasetNotices(
      makeDataset({
        request: {
          temporalResolution: 'climatology',
          timeStandard: 'UTC',
          startYear: 1991,
          endYear: 2020,
          selection: {
            mode: 'parameters',
            parameters: [
              'ALLSKY_SFC_SW_DNI',
              'ALLSKY_SFC_SW_DWN',
              'ALLSKY_SFC_SW_DIFF',
              'T2M',
              'IMERG_PRECTOT',
            ],
          },
        },
        parameters: [
          { code: 'ALLSKY_SFC_SW_DIFF' },
          { code: 'ALLSKY_SFC_SW_DNI' },
          { code: 'ALLSKY_SFC_SW_DWN' },
          { code: 'IMERG_PRECTOT' },
          { code: 'T2M' },
        ],
        rows: [
          climRow({
            ALLSKY_SFC_SW_DNI: 5.2635,
            ALLSKY_SFC_SW_DWN: 4.4768,
            ALLSKY_SFC_SW_DIFF: 1.7648,
            T2M: 12.0,
            IMERG_PRECTOT: 1.71,
          }),
        ],
      }),
    );
    expect(mixed).toContain('ALLSKY_SFC_SW_DNI');
    expect(mixed).toContain('2001');
    expect(mixed).toContain('IMERG_PRECTOT');
    expect(mixed).toContain('1998');
    expect(mixed).not.toContain('ALLSKY_SFC_SW_DWN');
    expect(mixed).not.toContain('ALLSKY_SFC_SW_DIFF');
    expect(mixed).not.toContain('T2M');

    /** Out-of-window starts: 1981-1990 flags 1984 only, skips 1998 and 2001; 1981-1983 skips 1984. */
    const w81_90 = datasetNotices(
      makeDataset({
        request: {
          temporalResolution: 'climatology',
          timeStandard: 'UTC',
          startYear: 1981,
          endYear: 1990,
        },
        parameters: [
          { code: 'ALLSKY_SFC_SW_DWN' },
          { code: 'IMERG_PRECTOT' },
          { code: 'ALLSKY_SFC_SW_DNI' },
        ],
        rows: [climRow({ ALLSKY_SFC_SW_DWN: 4.4, IMERG_PRECTOT: 1.0, ALLSKY_SFC_SW_DNI: 5.0 })],
      }),
    );
    expect(w81_90).toContain('ALLSKY_SFC_SW_DWN');
    expect(w81_90).toContain('1984');
    expect(w81_90).not.toContain('IMERG_PRECTOT');
    expect(w81_90).not.toContain('ALLSKY_SFC_SW_DNI');

    expect(
      datasetNotices(
        makeDataset({
          request: {
            temporalResolution: 'climatology',
            timeStandard: 'UTC',
            startYear: 1981,
            endYear: 1983,
          },
          parameters: [{ code: 'ALLSKY_SFC_SW_DWN' }],
          rows: [climRow({ ALLSKY_SFC_SW_DWN: 4.4 })],
        }),
      ),
    ).toBeUndefined();

    /** Inclusive right endpoint: 1991-2001 includes 2001. */
    const w91_01 = datasetNotices(
      makeDataset({
        request: {
          temporalResolution: 'climatology',
          timeStandard: 'UTC',
          startYear: 1991,
          endYear: 2001,
        },
        parameters: [{ code: 'ALLSKY_SFC_SW_DNI' }],
        rows: [climRow({ ALLSKY_SFC_SW_DNI: 5.1 })],
      }),
    );
    expect(w91_01).toContain('ALLSKY_SFC_SW_DNI');
    expect(w91_01).toContain('2001');

    /** 1984+ SRB diffuse extreme/SD twins stay quiet on 1991-2020 (not 2001+ SYN1deg). */
    expect(
      datasetNotices(
        makeDataset({
          request: {
            temporalResolution: 'climatology',
            timeStandard: 'UTC',
            startYear: 1991,
            endYear: 2020,
          },
          parameters: [{ code: 'ALLSKY_SFC_SW_DIFF_MAX' }, { code: 'ALLSKY_SFC_SW_DIFF_SD' }],
          rows: [climRow({ ALLSKY_SFC_SW_DIFF_MAX: 3.2844, ALLSKY_SFC_SW_DIFF_SD: 0.0133 })],
        }),
      ),
    ).toBeUndefined();

    /** Omitted parameter and all-null parameter never trigger partial coverage. */
    const allNullAndOmitted = datasetNotices(
      makeDataset({
        request: {
          temporalResolution: 'climatology',
          timeStandard: 'UTC',
          startYear: 1991,
          endYear: 2020,
        },
        parameters: [{ code: 'ALLSKY_SFC_SW_DNI' }, { code: 'IMERG_PRECTOT' }],
        omittedParameters: [{ code: 'ALLSKY_SFC_SW_DNI' }],
        rows: [climRow({ ALLSKY_SFC_SW_DNI: 5.2, IMERG_PRECTOT: null })],
      }),
    );
    expect(allNullAndOmitted).toBe(
      'No valid values for IMERG_PRECTOT in this window: NASA returned only fill values. Try another code or window. IMERG observations begin 1998-01-01.',
    );
  });

  it('checks returned expansion members individually and composes with all-null and interim notices', () => {
    /** Partial tilted expansion: populated member flagged, all-null member skipped, group not all-null. */
    const tilted = datasetNotices(
      makeDataset({
        request: {
          temporalResolution: 'climatology',
          timeStandard: 'UTC',
          startYear: 1991,
          endYear: 2020,
          selection: { mode: 'parameters', parameters: ['SI_EF_TILTED_SURFACE', 'IMERG_PRECTOT'] },
        },
        metadata: { sources: ['SYN1DEG', 'GEOSIT'] },
        parameters: [
          { code: 'SI_TILTED_AVG_HORIZONTAL' },
          { code: 'SI_TILTED_AVG_OPTIMAL' },
          { code: 'IMERG_PRECTOT' },
        ],
        expansions: {
          SI_EF_TILTED_SURFACE: ['SI_TILTED_AVG_HORIZONTAL', 'SI_TILTED_AVG_OPTIMAL'],
        },
        rows: [
          climRow({
            SI_TILTED_AVG_HORIZONTAL: 4.543,
            SI_TILTED_AVG_OPTIMAL: null,
            IMERG_PRECTOT: null,
          }),
        ],
      }),
    );
    expect(tilted).toContain('SI_TILTED_AVG_HORIZONTAL');
    expect(tilted).not.toContain('SI_TILTED_AVG_OPTIMAL');
    expect(tilted).toContain('2001');
    expect(tilted).toContain('IMERG observations begin 1998-01-01.');
    expect(tilted).toContain('GEOSIT');
  });

  it('names affected locationIds in explicit climatology comparisons and skips sites where a parameter is null', () => {
    const partialLocations = comparisonNotices({
      request: {
        temporalResolution: 'climatology',
        timeStandard: 'UTC',
        startYear: 1991,
        endYear: 2020,
        selection: {
          mode: 'parameters',
          parameters: ['ALLSKY_SFC_SW_DNI', 'IMERG_PRECTOT', 'T2M'],
        },
      },
      locations: [
        {
          locationId: 'location_1',
          metadata: { sources: ['MERRA2', 'SYN1DEG'] },
          parameters: [{ code: 'ALLSKY_SFC_SW_DNI' }, { code: 'IMERG_PRECTOT' }, { code: 'T2M' }],
          expansions: {},
          omittedParameters: [],
        },
        {
          locationId: 'location_2',
          metadata: { sources: ['MERRA2', 'SYN1DEG', 'IMERG'] },
          parameters: [{ code: 'ALLSKY_SFC_SW_DNI' }, { code: 'IMERG_PRECTOT' }, { code: 'T2M' }],
          expansions: {},
          omittedParameters: [],
        },
      ],
      rows: [
        climRow({
          locationId: 'location_1',
          ALLSKY_SFC_SW_DNI: 5.26,
          IMERG_PRECTOT: null,
          T2M: 12.0,
        }),
        climRow({
          locationId: 'location_2',
          ALLSKY_SFC_SW_DNI: 4.81,
          IMERG_PRECTOT: 1.71,
          T2M: 14.5,
        }),
      ],
    });
    expect(partialLocations).toContain('ALLSKY_SFC_SW_DNI');
    expect(partialLocations).toContain('2001');
    expect(partialLocations).toContain('location_1, location_2');
    expect(partialLocations).toContain('IMERG_PRECTOT');
    expect(partialLocations).toContain('1998');
    expect(partialLocations).toMatch(/IMERG_PRECTOT[^;]*location_2/);
    expect(partialLocations).not.toMatch(/IMERG_PRECTOT[^)]*location_1/);
    expect(partialLocations).not.toContain('T2M');
    expect(partialLocations).not.toContain('No valid values');
  });
});
