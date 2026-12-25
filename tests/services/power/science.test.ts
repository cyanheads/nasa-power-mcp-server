/** @fileoverview Scientific normalization and request contract behavior. @module tests/services/power/science */
import { readFile } from 'node:fs/promises';
import { z } from '@cyanheads/mcp-ts-core';
import { describe, expect, it } from 'vitest';
import {
  assertDatasetBounds,
  normalizePoint,
  normalizeRegion,
  PointPayloadSchema,
  parsePeriod,
  RegionPayloadSchema,
} from '@/services/power/normalize.js';
import { presetParameters } from '@/services/power/presets.js';
import { summarizeBuckets } from '@/services/power/summarize.js';
import {
  CompareRequestSchema,
  isDate,
  normalizeDate,
  ParameterDictionarySchema,
  PowerConfigurationSchema,
  PowerDatasetSchema,
  PowerRequestSchema,
  RegionRequestSchema,
} from '@/services/power/types.js';

const access = {
  endpointUrl: 'https://power.larc.nasa.gov/example',
  fetchedAt: '2026-10-19T00:00:00Z',
  cacheHit: false,
};
const request = (extra = {}) =>
  PowerRequestSchema.parse(
    Object.fromEntries(
      Object.entries({
        temporalResolution: 'daily',
        latitude: 47,
        longitude: -122,
        startDate: '1982-01-01',
        endDate: '1982-01-03',
        selection: { mode: 'parameters', parameters: ['T2M', 'ALLSKY_SFC_SW_DWN'] },
        ...extra,
      }).filter(([, value]) => value !== undefined),
    ),
  );
const payload = (parameter: Record<string, Record<string, number | string>>) =>
  PointPayloadSchema.parse({
    type: 'Feature',
    geometry: { type: 'Point', coordinates: [-122, 47] },
    properties: { parameter },
    header: { fill_value: -999 },
    parameters: { T2M: { units: 'C', custom: { nested: [null, 1] } } },
  });

describe('scientific contracts', () => {
  it('advertises YYYY-MM-DD, YYYY-M-D and YYYYMMDD date shapes without accepting impossible dates', () => {
    const schema = z.toJSONSchema(PowerRequestSchema.options[1], { io: 'input' });
    expect(schema.properties?.startDate).toMatchObject({
      pattern: '^(?:\\d{4}-\\d{1,2}-\\d{1,2}|\\d{8})$',
    });
    expect(normalizeDate('2025-6-1')).toBe('2025-06-01');
    expect(normalizeDate('2025-06-01')).toBe('2025-06-01');
    expect(normalizeDate('20250601')).toBe('2025-06-01');
    expect(normalizeDate('2024-2-29')).toBe('2024-02-29');
    expect(normalizeDate('20240229')).toBe('2024-02-29');
    expect(isDate('2025-06-01')).toBe(true);
    expect(isDate('2025-6-1')).toBe(false);
    for (const valid of [
      '2025-06-01',
      '2025-6-1',
      '2025-6-01',
      '2025-06-1',
      '20250601',
      '2024-2-29',
      '20240229',
    ]) {
      expect(request({ startDate: valid, endDate: valid })).toMatchObject({ startDate: valid });
    }
    for (const invalid of [
      '2024-02-30',
      '2025-2-30',
      '2025-2-29',
      '20250229',
      '2025-13-1',
      '2025-6-001',
      '25-6-1',
      '2025/6/1',
      '20250001',
    ]) {
      const parsed = PowerRequestSchema.safeParse({
        temporalResolution: 'daily',
        latitude: 47,
        longitude: -122,
        startDate: invalid,
        endDate: '2025-06-02',
        selection: { mode: 'parameters', parameters: ['T2M'] },
      });
      expect(parsed.success, invalid).toBe(false);
      if (!parsed.success) {
        const messages = parsed.error.issues.map((issue) => issue.message);
        expect(messages, invalid).toHaveLength(1);
        expect(messages[0], invalid).toContain('YYYY-MM-DD');
        expect(messages[0], invalid).toContain('YYYY-M-D');
        expect(messages[0], invalid).toContain('YYYYMMDD');
        expect(messages[0], invalid).not.toContain('\\d');
      }
    }
  });
  it.each(['T_ZONES', 'TM_ZONES', 'H_ZONES'])(
    'retains numeric %s categories and excludes every arithmetic path',
    (code) => {
      const source = payload({
        [code]: { JAN: 22, FEB: 61, MAR: -999, ANN: 34 },
        T2M: { JAN: 1, FEB: 3, ANN: 8 },
      });
      source.parameters = { [code]: { units: 'zones' }, T2M: { units: 'C' } };
      const data = normalizePoint(
        source,
        request({
          temporalResolution: 'climatology',
          startDate: undefined,
          endDate: undefined,
          selection: { mode: 'parameters', parameters: [code, 'T2M'] },
        }),
        access,
      );
      expect(data.rows.map((row) => row[code])).toEqual([22, 61, null, 34]);
      expect(data.parameters.find((p) => p.code === code)).toMatchObject({
        valueKind: 'categorical',
        units: 'zones',
      });
      expect(data.summaries.every((summary) => summary.parameter === 'T2M')).toBe(true);
      expect(summarizeBuckets(data, 'one').every((summary) => summary.parameter === 'T2M')).toBe(
        true,
      );
    },
  );
  it('keeps normalized output requests compact and explicitly typed', () => {
    const schema = z.toJSONSchema(PowerDatasetSchema.shape.request, { io: 'output' });
    expect(schema).toMatchObject({
      type: 'object',
      properties: { latitude: { type: 'number' }, selection: { type: 'object' } },
    });
    expect(JSON.stringify(schema).length).toBeLessThan(5000);
  });
  it('preserves every normalized request field through dataset output parsing', () => {
    for (const window of [
      { temporalResolution: 'hourly', startDate: '2024-01-01', endDate: '2024-01-02' },
      { temporalResolution: 'daily', startDate: '2024-01-01', endDate: '2024-01-02' },
      { temporalResolution: 'monthly', startYear: 2024, endYear: 2024 },
      { temporalResolution: 'climatology', startYear: 2001, endYear: 2020 },
    ]) {
      const normalized = request({
        startDate: undefined,
        endDate: undefined,
        ...window,
        community: 'AG',
        timeStandard: 'UTC',
        units: 'imperial',
        siteElevation: 0,
        windElevation: 100,
        windSurface: 'airportice',
      });
      const data = normalizePoint(payload({}), normalized, access);
      expect(PowerDatasetSchema.parse(data)).toEqual(data);
    }
  });
  it('defaults point and region to daily and comparison to climatology', () => {
    expect(request({ temporalResolution: undefined }).temporalResolution).toBe('daily');
    expect(
      RegionRequestSchema.parse({
        latitudeMin: 0,
        latitudeMax: 2,
        longitudeMin: 0,
        longitudeMax: 2,
        parameter: 'T2M',
        startDate: '2024-01-01',
        endDate: '2024-01-01',
      }).temporalResolution,
    ).toBe('daily');
    expect(
      CompareRequestSchema.parse({
        locations: [
          { label: 'one', latitude: 0, longitude: 0 },
          { label: 'two', latitude: 1, longitude: 1 },
        ],
      }).temporalResolution,
    ).toBe('climatology');
  });
  it('requires canonical enum spellings and normalizes parameter codes', () => {
    expect(
      request({
        temporalResolution: 'daily',
        community: 'RE',
        timeStandard: 'UTC',
        units: 'metric',
        selection: { mode: 'parameters', parameters: [' t2m '] },
      }),
    ).toMatchObject({
      temporalResolution: 'daily',
      community: 'RE',
      timeStandard: 'UTC',
      units: 'metric',
      selection: { mode: 'parameters', parameters: ['T2M'] },
    });
    for (const extra of [
      { temporalResolution: 'DAILY' },
      { community: 're' },
      { timeStandard: 'utc' },
      { units: 'METRIC' },
    ])
      expect(() => request(extra)).toThrow();
  });
  it('retains sparse dictionary null inputs and configurations without formats', () => {
    expect(ParameterDictionarySchema.parse({ T2M: { inputs: null }, RH2M: {} })).toEqual({
      T2M: { inputs: null },
      RH2M: {},
    });
    expect(PowerConfigurationSchema.parse({ settings: { start: '1981-01-01' } })).toEqual({
      settings: { start: '1981-01-01' },
    });
  });
  it('rejects impossible dates, mixed windows, infinite coordinates and region corrections', () => {
    for (const extra of [{ startDate: '2024-02-30' }, { startYear: 2024 }, { latitude: Infinity }])
      expect(() => request(extra)).toThrow();
    expect(() =>
      RegionRequestSchema.parse({
        temporalResolution: 'daily',
        latitudeMin: 0,
        latitudeMax: 2,
        longitudeMin: 0,
        longitudeMax: 2,
        parameter: 'T2M',
        startDate: '2024-01-01',
        endDate: '2024-01-01',
        siteElevation: 0,
      }),
    ).toThrow();
  });
  it('preserves zero, fill and absent-key counts while disclosing omitted solar', () => {
    const data = normalizePoint(
      payload({ T2M: { '19820101': 0, '19820102': -999 }, RH2M: { '19820103': 3 } }),
      request(),
      access,
    );
    expect(PowerDatasetSchema.safeParse(data).success).toBe(true);
    expect(data.rows.map((row) => row.T2M)).toEqual([0, null, null]);
    expect(data.summaries.find((summary) => summary.parameter === 'T2M')).toMatchObject({
      validCount: 1,
      missingCount: 2,
      fillCount: 1,
      absentKeyCount: 1,
      mean: 0,
      min: 0,
      max: 0,
      lastValidDate: '1982-01-01',
    });
    expect(data.omittedParameters).toEqual([{ code: 'ALLSKY_SFC_SW_DWN', messages: [] }]);
    expect(data.parameters.find((parameter) => parameter.code === 'RH2M')).not.toHaveProperty(
      'units',
    );
    expect(data.metadata.returnedCoordinates?.elevation).toBeNull();
  });
  it('keeps all-fill series unknown without inventing calendar rows', () => {
    const data = normalizePoint(payload({ T2M: { '19820102': -999 } }), request(), access);
    expect(data.rows).toHaveLength(1);
    expect(data.summaries[0]).toMatchObject({
      validCount: 0,
      missingCount: 1,
      lastValidDate: null,
      mean: null,
      min: null,
      max: null,
    });
  });
  it('refuses excess scientific columns and rows without truncation', () => {
    const columns = Object.fromEntries(
      Array.from({ length: 65 }, (_, index) => [`P${index}`, { '19820101': 1 }]),
    );
    expect(() => normalizePoint(payload(columns), request(), access)).toThrow(
      expect.objectContaining({ data: expect.objectContaining({ reason: 'dataset_limit' }) }),
    );
    const row = normalizePoint(payload({ T2M: { '19820101': 1 } }), request(), access).rows[0]!;
    expect(() => assertDatasetBounds(Array(250001).fill(row))).toThrow(
      expect.objectContaining({ data: expect.objectContaining({ reason: 'dataset_limit' }) }),
    );
  });
  it('expands dynamic tilted members and excludes orientation from numeric summaries', () => {
    const data = normalizePoint(
      payload({ SI_TILTED_NEW: { JAN: 0, ANN: 2 }, SI_TILTED_NEW_ORT: { JAN: 'S', ANN: 'N' } }),
      request({
        temporalResolution: 'climatology',
        startDate: undefined,
        endDate: undefined,
        selection: { mode: 'parameters', parameters: ['SI_EF_TILTED_SURFACE'] },
      }),
      access,
    );
    expect(data.expansions).toEqual({
      SI_EF_TILTED_SURFACE: ['SI_TILTED_NEW', 'SI_TILTED_NEW_ORT'],
    });
    expect(data.omittedParameters).toEqual([]);
    expect(data.rows[0]?.SI_TILTED_NEW_ORT).toBe('S');
    expect(data.summaries.every((summary) => summary.parameter === 'SI_TILTED_NEW')).toBe(true);
  });
  it.each(['SI_TILTED_AVG', 'SI_TILTED_MIN', 'SI_TILTED_MAX', 'combined'])(
    'maps captured %s members without crossing group namespaces',
    async (group) => {
      const source = PointPayloadSchema.parse(
        JSON.parse(
          await readFile(new URL('../../fixtures/tilted-groups.json', import.meta.url), 'utf8'),
        ),
      );
      const groups =
        group === 'combined' ? ['SI_TILTED_AVG', 'SI_TILTED_MIN', 'SI_TILTED_MAX'] : [group];
      source.properties.parameter = Object.fromEntries(
        Object.entries(source.properties.parameter).filter(([code]) =>
          groups.some((alias) => code.startsWith(`${alias}_`)),
        ),
      );
      const selected = request({
        temporalResolution: 'climatology',
        startDate: undefined,
        endDate: undefined,
        selection: { mode: 'parameters', parameters: groups },
      });
      const data = normalizePoint(source, selected, access);
      for (const alias of groups)
        expect(data.expansions[alias]).toEqual(
          [
            'HORIZONTAL',
            'LATITUDE',
            'LAT_MINUS15',
            'LAT_PLUS15',
            'OPTIMAL',
            'OPTIMAL_ANG',
            'OPTIMAL_ANG_ORT',
            'VERTICAL',
          ].map((suffix) => `${alias}_${suffix}`),
        );
      expect(Object.keys(data.expansions)).toEqual(groups);
      expect(data.omittedParameters).toEqual([]);
      expect(data.parameters).toHaveLength(groups.length * 8);
      expect(data.rows).toHaveLength(13);
      for (const alias of groups) expect(data.rows[0]?.[`${alias}_OPTIMAL_ANG_ORT`]).toBe('S');
      expect(data.metadata.messages).toEqual(source.messages ?? []);
    },
  );
  it('maps only actually returned partial alias members and preserves missing groups and source messages', () => {
    const source = payload({
      SI_TILTED_AVG_HORIZONTAL: { JAN: 0, ANN: 2 },
      SI_TILTED_AVG_OPTIMAL_ANG_ORT: { JAN: 'S', ANN: 'N' },
    });
    source.messages = ['Source omitted requested series'];
    const selected = request({
      temporalResolution: 'climatology',
      startDate: undefined,
      endDate: undefined,
      selection: {
        mode: 'parameters',
        parameters: [
          'SI_EF_TILTED_SURFACE',
          'SI_TILTED_AVG',
          'SI_TILTED_MIN',
          'SI_TILTED_MAX',
          'T2M',
        ],
      },
    });
    const data = normalizePoint(source, selected, access);
    expect(data.expansions).toEqual({
      SI_EF_TILTED_SURFACE: ['SI_TILTED_AVG_HORIZONTAL', 'SI_TILTED_AVG_OPTIMAL_ANG_ORT'],
      SI_TILTED_AVG: ['SI_TILTED_AVG_HORIZONTAL', 'SI_TILTED_AVG_OPTIMAL_ANG_ORT'],
    });
    expect(data.omittedParameters).toEqual(
      ['SI_TILTED_MIN', 'SI_TILTED_MAX', 'T2M'].map((code) => ({
        code,
        messages: ['Source omitted requested series'],
      })),
    );
    const empty = normalizePoint(payload({}), selected, access);
    expect(empty.expansions).toEqual({});
    expect(empty.omittedParameters.map((item) => item.code)).toEqual([
      'SI_EF_TILTED_SURFACE',
      'SI_TILTED_AVG',
      'SI_TILTED_MIN',
      'SI_TILTED_MAX',
      'T2M',
    ]);
  });
  describe('hour-of-day and tracker group aliases', () => {
    const fixture = async (name: string): Promise<unknown> =>
      JSON.parse(await readFile(new URL(`../../fixtures/${name}`, import.meta.url), 'utf8'));
    const hours = Array.from({ length: 24 }, (_, hour) => String(hour).padStart(2, '0'));
    /** Member columns captured from POWER responses for each requested alias. */
    const members: Record<string, string[]> = {
      ALLSKY_SFC_SW_DWN_HR: hours.map((hour) => `ALLSKY_SFC_SW_DWN_${hour}`),
      ALLSKY_SFC_SW_DWN_HR_MAX: hours.map((hour) => `ALLSKY_SFC_SW_DWN_${hour}_MAX`),
      ALLSKY_SFC_SW_DWN_HR_MIN: hours.map((hour) => `ALLSKY_SFC_SW_DWN_${hour}_MIN`),
      SI_TRACKER_AVG: ['DUAL', 'HSATEW', 'HSATNS', 'PSAT', 'VSAT'].map(
        (mode) => `SI_TRACKER_AVG_${mode}`,
      ),
    };
    const climatology = (parameters: string[]) =>
      request({
        temporalResolution: 'climatology',
        startDate: undefined,
        endDate: undefined,
        selection: { mode: 'parameters', parameters },
      });
    it.each([
      [['ALLSKY_SFC_SW_DWN_HR']],
      [['ALLSKY_SFC_SW_DWN_HR_MAX']],
      [['ALLSKY_SFC_SW_DWN_HR_MIN']],
      [['SI_TRACKER_AVG']],
      [['ALLSKY_SFC_SW_DWN_HR', 'ALLSKY_SFC_SW_DWN_HR_MAX', 'SI_TRACKER_AVG']],
    ])('maps captured climatology members of %j without crossing namespaces', async (groups) => {
      const source = PointPayloadSchema.parse(await fixture('hour-tracker-climatology.json'));
      const expected = groups.flatMap((alias) => members[alias] ?? []);
      source.properties.parameter = Object.fromEntries(
        Object.entries(source.properties.parameter).filter(([code]) => expected.includes(code)),
      );
      const data = normalizePoint(source, climatology(groups), access);
      expect(data.expansions).toEqual(
        Object.fromEntries(groups.map((alias) => [alias, members[alias]])),
      );
      expect(data.omittedParameters).toEqual([]);
      expect(data.parameters).toHaveLength(expected.length);
      expect(data.rows).toHaveLength(13);
      expect(data.metadata.messages).toEqual(source.messages);
    });
    it('maps a captured monthly hour group beside an ordinary code', async () => {
      const data = normalizePoint(
        PointPayloadSchema.parse(await fixture('hour-group-monthly.json')),
        request({
          temporalResolution: 'monthly',
          startDate: undefined,
          endDate: undefined,
          startYear: 2023,
          endYear: 2023,
          selection: { mode: 'parameters', parameters: ['ALLSKY_SFC_SW_DWN_HR', 'T2M'] },
        }),
        access,
      );
      expect(data.expansions).toEqual({ ALLSKY_SFC_SW_DWN_HR: members.ALLSKY_SFC_SW_DWN_HR });
      expect(data.omittedParameters).toEqual([]);
      expect(data.rows).toHaveLength(13);
      expect(data.rows.at(-1)).toMatchObject({ periodKind: 'annual', T2M: expect.any(Number) });
    });
    it('maps a captured regional hour-extreme group across every cell', async () => {
      const data = normalizeRegion(
        RegionPayloadSchema.parse(await fixture('hour-extremes-regional.json')),
        RegionRequestSchema.parse({
          temporalResolution: 'climatology',
          latitudeMin: 40,
          latitudeMax: 42,
          longitudeMin: -95,
          longitudeMax: -93,
          parameter: 'ALLSKY_SFC_SW_DWN_HR_MAX',
        }),
        access,
      );
      expect(data.expansions).toEqual({
        ALLSKY_SFC_SW_DWN_HR_MAX: members.ALLSKY_SFC_SW_DWN_HR_MAX,
      });
      expect(data.omittedParameters).toEqual([]);
      expect(data.cellCount).toBe(4);
      expect(data.rows).toHaveLength(52);
    });
    it('omits a group when only look-alike columns return', () => {
      const source = payload({
        T2M: { JAN: 1, ANN: 2 },
        TS_ADJ_00: { JAN: 1, ANN: 2 },
        T2MDEW_05: { JAN: 1, ANN: 2 },
        ALLSKY_SFC_SW_DWN_05: { JAN: 1, ANN: 2 },
        SI_TRACKER_MINIMUM: { JAN: 1, ANN: 2 },
      });
      source.messages = ['Source omitted requested series'];
      const data = normalizePoint(
        source,
        climatology(['T2M', 'TS_HR', 'T2M_HR', 'ALLSKY_SFC_SW_DWN_HR_MAX', 'SI_TRACKER_MIN']),
        access,
      );
      expect(data.expansions).toEqual({});
      expect(data.omittedParameters).toEqual(
        ['TS_HR', 'T2M_HR', 'ALLSKY_SFC_SW_DWN_HR_MAX', 'SI_TRACKER_MIN'].map((code) => ({
          code,
          messages: ['Source omitted requested series'],
        })),
      );
    });
  });
  it('distinguishes annual keys and UTC from LST without manufacturing dates', () => {
    expect(parsePeriod('202413', 'monthly')).toMatchObject({
      periodKind: 'annual',
      month: null,
      date: null,
    });
    expect(parsePeriod('ANN', 'climatology')).toMatchObject({
      periodKind: 'climatology_annual',
      year: null,
    });
    expect(parsePeriod('2024022903', 'hourly', 'UTC').date).toBe('2024-02-29T03:00:00Z');
    expect(parsePeriod('2024022903', 'hourly', 'LST').date).toBe('2024-02-29T03:00:00');
    for (const key of ['2024023000', '2024022924'])
      expect(() => parsePeriod(key, 'hourly')).toThrow();
  });
  it('counts missing cells even when a cell has no returned period', () => {
    const one = payload({ T2M: { '19820101': 0 } });
    const empty = payload({ T2M: {} });
    const data = normalizeRegion(
      RegionPayloadSchema.parse({ type: 'FeatureCollection', features: [one, empty] }),
      RegionRequestSchema.parse({
        temporalResolution: 'daily',
        latitudeMin: 0,
        latitudeMax: 2,
        longitudeMin: 0,
        longitudeMax: 2,
        parameter: 'T2M',
        startDate: '1982-01-01',
        endDate: '1982-01-01',
      }),
      access,
    );
    expect(data.cellCount).toBe(2);
    expect(data.summaries[0]).toMatchObject({ validCellCount: 1, missingCellCount: 1, mean: 0 });
  });
  it('uses leap-year expectations and clipped DJF windows', () => {
    const data = normalizePoint(
      payload({ T2M: { '20240229': 10 } }),
      request({ startDate: '2024-01-01', endDate: '2024-12-31' }),
      access,
    );
    const summaries = summarizeBuckets(data, 'location_1');
    expect(summaries.find((summary) => summary.bucket === 'annual')).toMatchObject({
      expectedPeriods: 366,
      includedPeriods: 1,
      complete: false,
      windowClipped: false,
    });
    expect(
      summaries.find((summary) => summary.bucket === 'DJF' && summary.year === 2024),
    ).toMatchObject({ expectedPeriods: 91, windowClipped: true });
  });
  it('keeps source annual distinct from monthly means', () => {
    const data = normalizePoint(
      payload({ T2M: { '202401': 1, '202402': 2, '202403': 3, '202413': 100 } }),
      request({
        temporalResolution: 'monthly',
        startDate: undefined,
        endDate: undefined,
        startYear: 2024,
        endYear: 2024,
      }),
      access,
    );
    expect(data.summaries.find((summary) => summary.periodKind === 'month')?.mean).toBe(2);
    expect(
      summarizeBuckets(data, 'one').find((summary) => summary.bucket === 'annual'),
    ).toMatchObject({ mean: 100, method: 'source_annual', complete: true });
  });
  it.each([
    [
      'monthly',
      { startYear: 2024, endYear: 2024 },
      { '202401': 10, '202413': 30 },
      'month',
      'annual',
    ],
    ['climatology', {}, { JAN: 10, ANN: 30 }, 'climatology_month', 'climatology_annual'],
  ] as const)(
    'retains %s source temperature extrema and annual period semantics',
    (temporalResolution, window, values, monthKind, annualKind) => {
      const source = payload({
        T2M_MAX: values,
        T2M_MIN: Object.fromEntries(Object.entries(values).map(([key, value]) => [key, -value])),
      });
      source.parameters = { T2M_MAX: { units: 'C' }, T2M_MIN: { units: 'C' } };
      const data = normalizePoint(
        source,
        request({
          temporalResolution,
          startDate: undefined,
          endDate: undefined,
          ...window,
          selection: { mode: 'preset', preset: 'agroclimatology' },
        }),
        access,
      );
      expect(data.parameters).toEqual([
        expect.objectContaining({ code: 'T2M_MAX', units: 'C' }),
        expect.objectContaining({ code: 'T2M_MIN', units: 'C' }),
      ]);
      expect(data.summaries).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            parameter: 'T2M_MAX',
            units: 'C',
            periodKind: monthKind,
            mean: 10,
          }),
          expect.objectContaining({
            parameter: 'T2M_MAX',
            units: 'C',
            periodKind: annualKind,
            mean: 30,
          }),
          expect.objectContaining({
            parameter: 'T2M_MIN',
            units: 'C',
            periodKind: annualKind,
            mean: -30,
          }),
        ]),
      );
      expect(data.rows).toHaveLength(2);
    },
  );
  it('characterizes daily extremes without statistic metadata and regional tracker numeric columns', () => {
    const dailyData = normalizePoint(
      payload({ T2M: { '19820101': 5 }, T2M_MAX: { '19820101': 10 } }),
      request({ selection: { mode: 'parameters', parameters: ['T2M', 'T2M_MAX'] } }),
      access,
    );
    expect(dailyData.parameters.find((p) => p.code === 'T2M_MAX')).not.toHaveProperty('statistic');

    const tracker = normalizeRegion(
      RegionPayloadSchema.parse({
        type: 'FeatureCollection',
        features: [payload({ SI_TRACKER_AVG_DUAL: { JAN: 4.5, ANN: 5.2 } })],
        parameters: { SI_TRACKER_AVG_DUAL: { units: 'kW-hr/m^2/day' } },
      }),
      RegionRequestSchema.parse({
        temporalResolution: 'climatology',
        latitudeMin: 40,
        latitudeMax: 42,
        longitudeMin: -95,
        longitudeMax: -93,
        parameter: 'SI_TRACKER_AVG',
      }),
      access,
    );
    expect(tracker.parameters).toEqual([
      expect.objectContaining({ code: 'SI_TRACKER_AVG_DUAL', valueKind: 'number' }),
    ]);
    expect(tracker.summaries).toHaveLength(2);
  });
  it('maps regional numeric orientation 1/0 to S/N, preserves fill as null, and rejects invalid numbers', () => {
    const regional = normalizeRegion(
      RegionPayloadSchema.parse({
        type: 'FeatureCollection',
        features: [
          {
            type: 'Feature',
            geometry: { type: 'Point', coordinates: [36.5, -0.5, 2338.05] },
            properties: {
              parameter: {
                SI_TILTED_AVG_OPTIMAL_ANG: { JAN: -23.0, APR: 11.0, MAY: -999, ANN: -0.5 },
                SI_TILTED_AVG_OPTIMAL_ANG_ORT: { JAN: 1.0, APR: 0.0, MAY: -999, ANN: 1.0 },
              },
            },
          },
        ],
        header: { fill_value: -999 },
        parameters: {
          SI_TILTED_AVG_OPTIMAL_ANG: { units: 'Degrees' },
          SI_TILTED_AVG_OPTIMAL_ANG_ORT: { units: 'N/S Orientation' },
        },
      }),
      RegionRequestSchema.parse({
        temporalResolution: 'climatology',
        latitudeMin: -1,
        latitudeMax: 1,
        longitudeMin: 36,
        longitudeMax: 38,
        parameter: 'SI_EF_TILTED_SURFACE',
      }),
      access,
    );
    expect(regional.rows.map((row) => row.SI_TILTED_AVG_OPTIMAL_ANG_ORT)).toEqual([
      'S',
      'N',
      null,
      'S',
    ]);
    expect(regional.rows.map((row) => row.SI_TILTED_AVG_OPTIMAL_ANG)).toEqual([
      -23,
      11,
      null,
      -0.5,
    ]);
    expect(regional.summaries.every((s) => s.parameter === 'SI_TILTED_AVG_OPTIMAL_ANG')).toBe(true);
    expect(regional.omittedParameters).toEqual([]);

    for (const invalid of [2, -1, 0.5]) {
      expect(() =>
        normalizeRegion(
          RegionPayloadSchema.parse({
            type: 'FeatureCollection',
            features: [
              {
                type: 'Feature',
                geometry: { type: 'Point', coordinates: [-94.5, 41.5] },
                properties: { parameter: { SI_TILTED_AVG_OPTIMAL_ANG_ORT: { JAN: invalid } } },
              },
            ],
            header: { fill_value: -999 },
            parameters: { SI_TILTED_AVG_OPTIMAL_ANG_ORT: { units: 'N/S Orientation' } },
          }),
          RegionRequestSchema.parse({
            temporalResolution: 'climatology',
            latitudeMin: 41,
            latitudeMax: 43,
            longitudeMin: -95,
            longitudeMax: -93,
            parameter: 'SI_EF_TILTED_SURFACE',
          }),
          access,
        ),
      ).toThrow('Unexpected orientation value');
    }
    expect(() =>
      normalizeRegion(
        {
          type: 'FeatureCollection',
          features: [
            {
              type: 'Feature',
              geometry: { type: 'Point', coordinates: [-94.5, 41.5] },
              properties: { parameter: { SI_TILTED_AVG_OPTIMAL_ANG_ORT: { JAN: Number.NaN } } },
            },
          ],
          header: { fill_value: -999 },
          parameters: { SI_TILTED_AVG_OPTIMAL_ANG_ORT: { units: 'N/S Orientation' } },
        },
        RegionRequestSchema.parse({
          temporalResolution: 'climatology',
          latitudeMin: 41,
          latitudeMax: 43,
          longitudeMin: -95,
          longitudeMax: -93,
          parameter: 'SI_EF_TILTED_SURFACE',
        }),
        access,
      ),
    ).toThrow('Unexpected orientation value');
  });
  it('classifies any parameter with units zones as categorical', () => {
    const source = payload({ CUSTOM_ZONE: { ANN: 4 } });
    source.parameters = { CUSTOM_ZONE: { units: 'zones' } };
    const data = normalizePoint(
      source,
      request({
        temporalResolution: 'climatology',
        startDate: undefined,
        endDate: undefined,
        selection: { mode: 'parameters', parameters: ['CUSTOM_ZONE'] },
      }),
      access,
    );
    expect(data.parameters).toEqual([
      expect.objectContaining({ code: 'CUSTOM_ZONE', valueKind: 'categorical', units: 'zones' }),
    ]);
    expect(data.summaries).toEqual([]);
  });
  it('expands monthly agroclimatology to 9 codes while keeping hourly 5, daily 7 and climatology 7', () => {
    expect(presetParameters('agroclimatology', 'hourly')).toEqual([
      'T2M',
      'PRECTOTCORR',
      'GWETROOT',
      'GWETPROF',
      'ALLSKY_SFC_SW_DWN',
    ]);
    expect(presetParameters('agroclimatology', 'daily')).toEqual([
      'T2M',
      'PRECTOTCORR',
      'GWETROOT',
      'GWETPROF',
      'ALLSKY_SFC_SW_DWN',
      'T2M_MAX',
      'T2M_MIN',
    ]);
    expect(presetParameters('agroclimatology', 'monthly')).toEqual([
      'T2M',
      'PRECTOTCORR',
      'GWETROOT',
      'GWETPROF',
      'ALLSKY_SFC_SW_DWN',
      'T2M_MAX',
      'T2M_MIN',
      'T2M_MAX_AVG',
      'T2M_MIN_AVG',
    ]);
    expect(presetParameters('agroclimatology', 'climatology')).toEqual([
      'T2M',
      'PRECTOTCORR',
      'GWETROOT',
      'GWETPROF',
      'ALLSKY_SFC_SW_DWN',
      'T2M_MAX',
      'T2M_MIN',
    ]);
  });

  it('characterizes output request schemas as strictly typed and JSON-Schema serializable on io: output', () => {
    const outputSchemas = [
      PowerDatasetSchema.shape.request,
      z.object({ community: PowerDatasetSchema.shape.request.shape.community }),
    ];
    for (const schema of outputSchemas) {
      expect(() => z.toJSONSchema(schema, { io: 'output' })).not.toThrow();
    }
    expect(PowerDatasetSchema.shape.request.shape.community.safeParse('').success).toBe(false);
    expect(PowerDatasetSchema.shape.request.shape.temporalResolution.safeParse('').success).toBe(
      false,
    );
  });

  it('normalizes blank temporalResolution to the branch default on PowerRequestSchema, RegionRequestSchema, and CompareRequestSchema (#56)', () => {
    expect(
      PowerRequestSchema.parse({
        temporalResolution: '',
        latitude: 42,
        longitude: -93,
        startDate: '2024-01-01',
        endDate: '2024-01-02',
        community: '',
        units: '',
        timeStandard: '',
        siteElevation: '',
        windElevation: '',
        windSurface: '',
      }),
    ).toMatchObject({
      temporalResolution: 'daily',
      community: 'RE',
      units: 'metric',
      timeStandard: 'LST',
    });
    expect(
      RegionRequestSchema.parse({
        temporalResolution: '',
        latitudeMin: 40,
        latitudeMax: 42,
        longitudeMin: -95,
        longitudeMax: -93,
        parameter: 'T2M',
        startDate: '2024-01-01',
        endDate: '2024-01-02',
        community: '',
        units: '',
        timeStandard: '',
      }),
    ).toMatchObject({
      temporalResolution: 'daily',
      community: 'RE',
      units: 'metric',
      timeStandard: 'LST',
    });
    expect(
      CompareRequestSchema.parse({
        temporalResolution: '',
        locations: [
          { latitude: 40, longitude: -95, label: 'A' },
          { latitude: 41, longitude: -94, label: 'B' },
        ],
        sort: { parameter: '', direction: '' },
        startYear: '',
        endYear: '',
      }),
    ).toMatchObject({
      temporalResolution: 'climatology',
      community: 'RE',
    });
  });
});
