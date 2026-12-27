/** @fileoverview Error-data rendering shared by every POWER and canvas failure message. @module tests/services/power/errors */
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { describe, expect, it } from 'vitest';
import {
  datasetLimitError,
  datasetLimitRecovery,
  describePowerError,
  REFERENCE_LIMIT_RECOVERY,
  upstreamSizeRejectionRecovery,
} from '@/services/power/errors.js';
import { markdownText } from '../../markdown-text.js';

const nasa422 =
  'Please provide at least on meteorology parameter for times prior to 1984-1-1; radiation parameters are not available until 1984-1-1. The request would return no data.';
/** Upstream text holding markup, a fence, a backslash and a line break. */
const hostile = 'source\n**literal** | ``` \\ value https://example.com/source';
const perLocation = 'NASA POWER rejected the request.\nstatus: 422\nmessages[0]: bad\nsource 422';

describe('describePowerError', () => {
  it.each<[string, string, Record<string, unknown>, string]>([
    [
      'a NASA rejection',
      'NASA POWER rejected the request.',
      { status: 422, messages: [nasa422] },
      `NASA POWER rejected the request.\nstatus: 422\nmessages[0]: ${nasa422}`,
    ],
    [
      'upstream markup and line breaks as written',
      'NASA POWER rejected the request.',
      { status: 422, messages: [hostile, ''] },
      `NASA POWER rejected the request.\nstatus: 422\nmessages[0]: ${hostile}\nmessages[1]: `,
    ],
    [
      'the retry delay beside the terms line',
      'NASA POWER rate limited this request.',
      { status: 429, messages: ['slow down'], retryAfter: '60' },
      'NASA POWER rate limited this request.\nstatus: 429\nmessages[0]: slow down\nretryAfter: 60',
    ],
    [
      'numbers, nulls and empty containers',
      'Refused.',
      { count: 21, limit: 20, missing: null, none: [], empty: {} },
      'Refused.\ncount: 21\nlimit: 20\nmissing: null\nnone: []\nempty: {}',
    ],
    [
      'nested failures whose messages keep their own lines',
      'Every requested NASA POWER location failed.',
      {
        failed: [
          {
            locationId: 'location_1',
            label: 'site\n**literal**',
            latitude: 40,
            reason: 'upstream_rejected',
            message: perLocation,
          },
        ],
      },
      `Every requested NASA POWER location failed.\nfailed[0].locationId: location_1\nfailed[0].label: site\n**literal**\nfailed[0].latitude: 40\nfailed[0].reason: upstream_rejected\nfailed[0].message: ${perLocation}`,
    ],
    [
      'only the message when every field is an envelope field',
      'Refused.',
      { reason: 'x', retryable: false, recovery: { hint: 'y' }, requestId: 'z', gone: undefined },
      'Refused.',
    ],
  ])('renders %s as one plain path: value line per fact', (_label, message, data, expected) => {
    const described = describePowerError(message, data);
    expect(described).toBe(expected);
    /** The framework escapes the message for content[]; CommonMark reads it back exactly. */
    expect(markdownText(`Error: ${escapeMarkdownInline(described)}`).replace(/\n$/, '')).toBe(
      `Error: ${described}`,
    );
  });
});

describe('datasetLimitError and datasetLimitRecovery (#62)', () => {
  it('populates structured fields and mirrors them into message with exact vs lowerBound flags', () => {
    const partial = datasetLimitError({
      message: 'NASA POWER decoded response exceeds the byte budget.',
      limit: 'bodyBytes',
      unit: 'bytes',
      threshold: 16_777_216,
      measured: 16_777_217,
      lowerBound: true,
      surface: 'point',
    });
    expect(partial.data).toEqual({
      reason: 'dataset_limit',
      retryable: false,
      recovery: { hint: datasetLimitRecovery('bodyBytes', 'point') },
      limit: 'bodyBytes',
      unit: 'bytes',
      threshold: 16_777_216,
      measured: 16_777_217,
      lowerBound: true,
    });
    expect(partial.message).toBe(
      'NASA POWER decoded response exceeds the byte budget.\nlimit: bodyBytes\nunit: bytes\nthreshold: 16777216\nmeasured: 16777217\nlowerBound: true',
    );

    const exact = datasetLimitError({
      message: 'NASA returned too many scientific parameter columns.',
      limit: 'columns',
      unit: 'columns',
      threshold: 64,
      measured: 65,
      surface: 'climatology',
    });
    expect(exact.data).toEqual({
      reason: 'dataset_limit',
      retryable: false,
      recovery: { hint: datasetLimitRecovery('columns', 'climatology') },
      limit: 'columns',
      unit: 'columns',
      threshold: 64,
      measured: 65,
    });
    expect(exact.message).toBe(
      'NASA returned too many scientific parameter columns.\nlimit: columns\nunit: columns\nthreshold: 64\nmeasured: 65',
    );
  });

  it('tailors recoveries by surface and preserves REFERENCE_LIMIT_RECOVERY for reference bodies', () => {
    expect(datasetLimitRecovery('bodyBytes', 'reference')).toBe(REFERENCE_LIMIT_RECOVERY);
    const designRecovery = datasetLimitRecovery('bodyBytes', 'design_conditions');
    expect(designRecovery).toBe(
      'Retry later; if the design-conditions response still exceeds the size limit, report it to the server maintainer. Year range changes do not reduce the fixed Indicators summary response.',
    );
    expect(designRecovery).not.toMatch(
      /narrow.*(?:startYear|endYear|year|range)|fewer parameters/i,
    );
    expect(
      datasetLimitError({
        message: 'NASA POWER decoded response exceeds the byte budget.',
        limit: 'bodyBytes',
        unit: 'bytes',
        threshold: 16_777_216,
        measured: 16_777_217,
        lowerBound: true,
        surface: 'design_conditions',
      }).data,
    ).toMatchObject({
      reason: 'dataset_limit',
      recovery: { hint: designRecovery },
    });
    expect(datasetLimitRecovery('columns', 'point')).toMatch(/fewer parameters/i);
    expect(datasetLimitRecovery('columns', 'region')).toMatch(/single concrete parameter/i);
    expect(datasetLimitRecovery('rows', 'region')).toMatch(/bounding box/i);
    expect(datasetLimitRecovery('rows', 'region')).not.toMatch(/location/i);
    expect(datasetLimitRecovery('rows', 'point')).toMatch(/date window.*fewer parameters/i);
    expect(datasetLimitRecovery('rows', 'point')).not.toMatch(/region|location/i);
    expect(datasetLimitRecovery('rowBytes', 'climatology')).toMatch(/fewer parameters/i);
    expect(datasetLimitRecovery('rowBytes', 'climatology')).not.toMatch(/date window/i);
    expect(datasetLimitRecovery('comparisonBodyBytes', 'comparison')).toMatch(/fewer locations/i);
    expect(datasetLimitRecovery('inlineCharacters', 'comparison')).toMatch(
      /40,000-character.*fewer locations|fewer locations.*40,000-character/i,
    );
  });
});

describe('upstreamSizeRejectionRecovery (#62)', () => {
  it('matches hourly JSON extent and daily regional 366-day 422s and ignores unrelated errors', () => {
    const hourlyHint = upstreamSizeRejectionRecovery(
      { kind: 'point', temporalResolution: 'hourly', effectiveParameterCount: 5 },
      422,
      ['The please shorten your requested time extent for a JSON formatted data request.'],
    );
    expect(hourlyHint).toContain('300,000');
    expect(hourlyHint).toContain('~2,500 days');
    expect(hourlyHint).toContain('5 effective parameters');
    expect(hourlyHint).toContain('not guaranteed to fit');
    expect(hourlyHint).toContain('nasa_power_list_reference topic coverage');

    const regionHint = upstreamSizeRejectionRecovery(
      { kind: 'region', temporalResolution: 'daily', effectiveParameterCount: 1 },
      422,
      ['Please do not request a time period greater than 366 days.'],
    );
    expect(regionHint).toContain('366 days');
    expect(regionHint).toContain('nasa_power_list_reference topic coverage');

    /** Unrelated statuses, wrong endpoints, and unrelated 422 messages stay undefined. */
    expect(
      upstreamSizeRejectionRecovery(
        { kind: 'point', temporalResolution: 'hourly', effectiveParameterCount: 5 },
        400,
        ['The please shorten your requested time extent for a JSON formatted data request.'],
      ),
    ).toBeUndefined();
    expect(
      upstreamSizeRejectionRecovery(
        { kind: 'point', temporalResolution: 'daily', effectiveParameterCount: 5 },
        422,
        ['The please shorten your requested time extent for a JSON formatted data request.'],
      ),
    ).toBeUndefined();
    expect(
      upstreamSizeRejectionRecovery(
        { kind: 'region', temporalResolution: 'monthly', effectiveParameterCount: 1 },
        422,
        ['Please do not request a time period greater than 366 days.'],
      ),
    ).toBeUndefined();
    expect(
      upstreamSizeRejectionRecovery(
        { kind: 'point', temporalResolution: 'hourly', effectiveParameterCount: 5 },
        422,
        ['The parameter FOO is not valid for the JSON format.'],
      ),
    ).toBeUndefined();
  });

  const SIZES = [5_000, 10_000, 20_000, 40_000, 80_000, 160_000, 320_000] as const;
  const threadCpuMicros = (fn: () => void): number => {
    const start = process.threadCpuUsage();
    fn();
    const delta = process.threadCpuUsage(start);
    return delta.user + delta.system;
  };
  const minThreadCpuMicros = (fn: () => void, trials = 5): number => {
    let best = Number.POSITIVE_INFINITY;
    for (let i = 0; i < trials; i++) {
      const micros = threadCpuMicros(fn);
      if (micros < best) best = micros;
    }
    return best;
  };
  const SHAPES: ReadonlyArray<readonly [string, (n: number) => string]> = [
    ['section_lines', (n) => `${'§1 x'.repeat(n)}\ny`],
    ['whitespace_runs', (n) => '  \r\n'.repeat(n)],
    ['repeated_hourly_opener', (n) => `${'shorten your requested time '.repeat(n)}json`],
    ['repeated_hourly_alt_the', (n) => `${'shorten the requested '.repeat(n)}json`],
    ['unclosed_opener_spaces', (n) => `shorten${' '.repeat(n)}json`],
    ['repeated_366_opener', (n) => 'time period greater than 366 '.repeat(n)],
    ['repeated_json_word', (n) => 'json '.repeat(n)],
  ];

  it.each(SHAPES)(
    'scales linearly from 5k to 320k (64x span) on worst-case shape %s',
    (_label, build) => {
      const run = (text: string) => {
        const a = upstreamSizeRejectionRecovery(
          { kind: 'point', temporalResolution: 'hourly', effectiveParameterCount: 5 },
          422,
          [text],
        );
        const b = upstreamSizeRejectionRecovery(
          { kind: 'region', temporalResolution: 'daily', effectiveParameterCount: 1 },
          422,
          [text],
        );
        return (a?.length ?? 0) + (b?.length ?? 0);
      };

      run(build(SIZES[0]));
      const baselineInput = build(SIZES[0]);
      let prevInput = baselineInput;
      let sink = 0;

      for (let i = 1; i < SIZES.length; i++) {
        const size = SIZES[i]!;
        const prevSize = SIZES[i - 1]!;
        const largeInput = build(size);
        const reps = size <= 20_000 ? 4 : 1;

        const prevMicros = minThreadCpuMicros(() => {
          for (let r = 0; r < reps; r++) sink += run(prevInput);
        });
        const largeMicros = minThreadCpuMicros(() => {
          for (let r = 0; r < reps; r++) sink += run(largeInput);
        });
        const baseMicros = minThreadCpuMicros(() => {
          for (let r = 0; r < reps; r++) sink += run(baselineInput);
        });

        const stepFactor = size / prevSize;
        const spanFactor = size / SIZES[0];
        const floor = 250;

        expect(largeMicros / Math.max(prevMicros, floor), `step ${prevSize}->${size}`).toBeLessThan(
          stepFactor * 1.9,
        );
        expect(largeMicros / Math.max(baseMicros, floor), `span 5k->${size}`).toBeLessThan(
          Math.min(256, spanFactor * 3.5),
        );

        prevInput = largeInput;
      }

      expect(sink).toBe(0);
    },
    0,
  );
});
