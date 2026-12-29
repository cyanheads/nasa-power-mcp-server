/** @fileoverview Daily PRUVE comparisons through both MCP surfaces. @module tests/mcp-server/tools/nasa-power-get-station-validation */
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getStationValidationTool } from '@/mcp-server/tools/definitions/nasa-power-get-station-validation.tool.js';
import { initPowerService, type PowerService } from '@/services/power/power-service.js';
import { StationValidationSchema } from '@/services/power/station-validation.js';
import { markdownText } from '../../markdown-text.js';

const request = {
  latitude: 33.45,
  longitude: -112.07,
  parameter: 'ALLSKY_SFC_SW_DWN',
  startDate: '2020-01-01',
  endDate: '2020-12-31',
};
const catalogPath = '/api/pruve/utilities/parameters';
const dataPath = '/api/pruve/statistics/validation';
const solar = { ALLSKY_SFC_SW_DWN: { units: 'W m-2' } };
const coverage = { start: '1981-01-01T00:00:00', end: '2025-03-31T23:00:00' };
const catalog = {
  daily: {
    bsrn: { ...coverage, value: 'bsrn', parameters: solar },
    syn1deg: {
      ...coverage,
      start: '2001-01-01T00:00:00',
      value: 'power',
      parameters: { ...solar, ALLSKY_SFC_SW_DIRH: {} },
    },
    'noaa-gsod': { ...coverage, value: 'noaa', parameters: { T2M: {} } },
    merra2: { ...coverage, value: 'power', parameters: { T2M: {} } },
  },
};
/** Phoenix request, Desert Rock station. PRUVE's inputs repeat the station coordinates. */
const station = {
  id: 'DRA',
  name: 'Desert Rock, Nevada, SURFRAD, USA',
  latitude: 36.65,
  longitude: -116.0167,
};
const units = 'kW-hr/m^2/day';
/** PRUVE repeats POWER's terrain height at the station on both sides. It is not the station's own. */
const elevation = { value: 994.22, units: 'meters' };
const sample = {
  status: true,
  inputs: { ...station, temporal: 'daily', parameter: request.parameter, time_standard: 'utc' },
  metadata: {
    location: {
      x: { name: 'SYN1DEG', elevation, site: { latitude: 36.5, longitude: -116.5 } },
      y: {
        name: 'BSRN',
        elevation,
        site: station,
        distance: { value: 120000000, units: 'meters' },
      },
    },
  },
  parameters: { x: { units }, y: { units } },
  quality: { pairs: 364, dropped: 2, units: 'days' },
  statistics: {
    descriptive: { x: { mean: { value: 5.75 } }, y: { mean: { value: 5.85 } } },
    comparison: {
      data_pairs: { value: 362 },
      mean_difference: { value: -0.1 },
      mean_absolute_deviation: { value: 0.18 },
      root_mean_square: { value: 0.37 },
      r_squared: { value: 0.98 },
      pearson_correlation_coefficient: { value: 0.99 },
    },
  },
  plots: { comparison: 'irrelevant-plot' },
};
let power: PowerService;
let urls: URL[];
function serve(answer = () => Response.json(sample)) {
  urls = [];
  power = initPowerService({
    fetch: async (input) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      urls.push(url);
      return url.pathname === catalogPath ? Response.json(catalog) : answer();
    },
    config: { maxCanvasesPerProcess: 8, dataframeDropEnabled: false },
  });
}
async function call(input = request) {
  const pending = runToolContract(getStationValidationTool, input);
  await vi.advanceTimersByTimeAsync(12_000);
  const result = await pending;
  const content = result.content
    .map((block) => (block.type === 'text' ? block.text : ''))
    .join('\n');
  return { result, data: result.structuredContent, text: markdownText(content), content };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  power.dispose();
  vi.useRealTimers();
});

describe('nasa_power_get_station_validation', () => {
  it('distinguishes site, station and cell, the two pair counts and actual result units', async () => {
    serve();
    const { result, data, text, content } = await call({
      ...request,
      parameter: ' allsky_sfc_sw_dwn ',
      startDate: '2020-1-1',
      endDate: '20201231',
    });
    expect(result.isError).not.toBe(true);
    expect(urls.map((u) => u.pathname)).toEqual([catalogPath, dataPath]);
    expect(Object.fromEntries(urls[1]!.searchParams)).toMatchObject({
      temporal: 'daily',
      parameter: 'ALLSKY_SFC_SW_DWN',
      latitude: '33.45',
      longitude: '-112.07',
      start: '2020-01-01',
      end: '2020-12-31',
    });
    expect(data).toMatchObject({
      request,
      station: { ...station, network: 'BSRN' },
      powerCell: { source: 'SYN1DEG', latitude: 36.5, longitude: -116.5, elevation: 994.22 },
      stationDataEnd: '2025-03-31',
      units,
      pairedDays: 364,
      droppedDays: 2,
      statisticalPairs: 362,
      powerMean: 5.75,
      stationMean: 5.85,
      bias: -0.1,
      rmse: 0.37,
      meanAbsoluteDeviation: 0.18,
      rSquared: 0.98,
      pearsonCorrelation: 0.99,
    });
    const { distanceKm } = StationValidationSchema.parse(data);
    expect(distanceKm).toBeCloseTo(505.55, 1);
    expect(data).not.toHaveProperty('station.elevation');
    for (const fact of [
      station.name,
      'DRA',
      'BSRN',
      '36.5',
      '-116.5',
      'SYN1DEG',
      '994.22',
      '33.45',
      '2025-03-31',
      '364',
      '362',
      units,
      '5.75',
      '5.85',
      '-0.1',
      '0.37',
      '0.18',
      '0.98',
      '0.99',
      String(distanceKm),
      'at the station',
    ])
      expect(text).toContain(fact);
    expect(content).toContain('](<https://power.larc.nasa.gov/api/pruve/statistics/validation?');
    expect(JSON.stringify(result)).not.toContain('irrelevant-plot');
    await call();
    expect(urls).toHaveLength(2);
  });

  it('reports an unknown cell elevation as null and still compares', async () => {
    const { x, y } = sample.metadata.location;
    serve(() =>
      Response.json({
        ...sample,
        metadata: { location: { x: { name: x.name, site: x.site }, y } },
      }),
    );
    const { data, text } = await call();
    expect(data).toMatchObject({ powerCell: { elevation: null }, bias: -0.1 });
    expect(text).toContain('elevation: null');
  });

  it('keeps null correlation and zero bias distinct from a missing value', async () => {
    serve(() =>
      Response.json({
        ...sample,
        statistics: {
          ...sample.statistics,
          comparison: {
            ...sample.statistics.comparison,
            mean_difference: { value: 0 },
            pearson_correlation_coefficient: { value: null },
            r_squared: { value: null },
          },
        },
      }),
    );
    const { data, text } = await call();
    expect(data).toMatchObject({ bias: 0, rSquared: null, pearsonCorrelation: null });
    expect(text).toContain('pearsonCorrelation: null');
    expect(text).toContain('bias: 0');
  });

  it.each([
    [{ parameter: 'ALLSKY_SFC_SW_DIRH' }, 'unsupported_parameter', 'ALLSKY_SFC_SW_DWN'],
    [{ startDate: '1999-01-01' }, 'invalid_window', '2001-01-01'],
    [{ endDate: '2025-04-01' }, 'invalid_window', '2025-03-31'],
    [{ endDate: '2019-01-01' }, 'invalid_window', 'startDate'],
  ] as const)('rejects %j before calling statistics', async (change, reason, hit) => {
    serve();
    const { data, text } = await call({ ...request, ...change });
    expect(data).toMatchObject({
      error: { data: { reason, recovery: { hint: expect.any(String) } } },
    });
    expect(text).toContain(reason);
    expect(text).toContain(hit);
    expect(urls.every((u) => u.pathname === catalogPath)).toBe(true);
  });

  it.each([{ startDate: '2021-2-29' }, { latitude: 91 }, { longitude: -181 }, { parameter: '' }])(
    'rejects malformed input %j locally',
    async (change) => {
      serve();
      const { data } = await call({ ...request, ...change });
      expect(data).toMatchObject({ error: { code: JsonRpcErrorCode.InvalidParams } });
      expect(urls).toEqual([]);
    },
  );

  it.each([429, 422])('preserves the upstream refusal and recovery for %s', async (status) => {
    serve(() => Response.json({ messages: ['Station unavailable'] }, { status }));
    const { data, text } = await call();
    const reason = status === 429 ? 'upstream_rate_limited' : 'upstream_rejected';
    expect(data).toMatchObject({
      error: {
        data: { reason, retryable: status === 429, recovery: { hint: expect.any(String) } },
      },
    });
    expect(text).toContain(reason);
    expect(text).toContain('Station unavailable');
    if (status === 422) {
      expect(text).toContain('station comparison window');
      expect(text).not.toContain('nasa_power_search_parameters');
    }
    expect(urls).toHaveLength(2);
  });

  it('refuses oversized statistics with date guidance and no retry', async () => {
    serve(() => new Response('x'.repeat(16 * 1024 * 1024 + 1)));
    const { data, text } = await call();
    expect(data).toMatchObject({
      error: { data: { reason: 'dataset_limit', limit: 'bodyBytes' } },
    });
    expect(text).toContain('Shorten the daily station comparison window');
    expect(urls).toHaveLength(2);
  });

  it('cancels before statistics while waiting for the shared pacer', async () => {
    serve();
    const caller = new AbortController();
    const pending = runToolContract(getStationValidationTool, request, {
      context: { signal: caller.signal },
    });
    await vi.advanceTimersByTimeAsync(50);
    caller.abort();
    await vi.advanceTimersByTimeAsync(4000);
    expect((await pending).structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.RequestCancelled },
    });
    expect(urls.map((url) => url.pathname)).toEqual([catalogPath]);
  });

  it('rejects an answer for another parameter rather than relabeling its statistics', async () => {
    serve(() => Response.json({ ...sample, inputs: { ...sample.inputs, parameter: 'T2M' } }));
    const { data } = await call();
    expect(data).toMatchObject({ error: { code: JsonRpcErrorCode.SerializationError } });
  });
});
