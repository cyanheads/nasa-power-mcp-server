/** @fileoverview Linear-growth thread-CPU timing test for search normalization and alias matching. @module tests/mcp-server/tools/nasa-power-search-normalization-timing */
import { describe, expect, it } from 'vitest';
import {
  matchSearchTermAliases,
  normalizeSearchText,
  tokenizeSearchText,
} from '@/mcp-server/tools/definitions/nasa-power-search-parameters.tool.js';

const SIZES = [5_000, 10_000, 20_000, 40_000, 80_000, 160_000, 320_000] as const;

/** Measure thread CPU microseconds (user + system) for one run of `fn`. */
function threadCpuMicros(fn: () => void): number {
  const start = process.threadCpuUsage();
  fn();
  const delta = process.threadCpuUsage(start);
  return delta.user + delta.system;
}

/** Least thread CPU microseconds across `trials` repetitions (filters scheduler noise). */
function minThreadCpuMicros(fn: () => void, trials = 5): number {
  let best = Number.POSITIVE_INFINITY;
  for (let i = 0; i < trials; i++) {
    const micros = threadCpuMicros(fn);
    if (micros < best) best = micros;
  }
  return best;
}

const SHAPES: ReadonlyArray<readonly [string, (n: number) => string]> = [
  ['section_lines', (n) => `${'§1 x'.repeat(n)}\ny`],
  ['whitespace_runs', (n) => '  \r\n'.repeat(n)],
  ['decimal_dot_runs', (n) => '1.2.'.repeat(n)],
  ['apostrophe_punct_runs', (n) => "''\u2019--///...".repeat(n)],
  ['combining_marks', (n) => 'e\u0301a\u0300'.repeat(n)],
];

const ALIAS_DICTIONARY = {
  GWETTOP: { name: 'Surface Soil Wetness' },
  GWETROOT: { name: 'Root Zone Soil Wetness' },
  GWETPROF: { name: 'Profile Soil Wetness' },
  T2M_MAX: { name: 'Temperature at 2 Meters Maximum' },
  T2M_MAX_AVG: { name: 'Temperature at 2 Meters Maximum Average' },
  T2M_MIN: { name: 'Temperature at 2 Meters Minimum' },
  T2M_MIN_AVG: { name: 'Temperature at 2 Meters Minimum Average' },
  PRECTOTCORR: {
    name: 'Precipitation Corrected',
    definition:
      'The average MERRA-2 bias corrected total precipitation at the surface of the earth.',
  },
  PRECSNO: {
    name: 'Snow Precipitation',
    definition: 'The snow precipitation at the surface of the earth.',
  },
  T2MDEW: {
    name: 'Dew/Frost Point at 2 Meters',
    definition: 'The dew/frost point temperature at 2 meters above the surface of the earth.',
  },
  CLOUD_AMT: {
    name: 'Cloud Amount',
    definition: 'The average percent of cloud amount during the temporal period.',
  },
  ALLSKY_SFC_SW_DIFF: {
    name: 'All Sky Surface Shortwave Diffuse Irradiance',
    definition:
      'The diffuse (scattered from original direct path by molecules or particles) solar irradiance incident on a horizontal plane at the surface of the earth under all sky conditions.',
  },
  ALLSKY_SFC_SW_DWN: {
    name: 'All Sky Surface Shortwave Downward Irradiance',
    definition:
      'The total solar irradiance incident (direct plus diffuse) on a horizontal plane at the surface of the earth under all sky conditions. An alternative term for the total solar irradiance is the "Global Horizontal Irradiance" or GHI.',
  },
} as const;

const ALIAS_SHAPES: ReadonlyArray<readonly [string, (n: number) => string]> = [
  ['section_lines', (n) => `${'§1 x'.repeat(n)}\ny`],
  ['whitespace_runs', (n) => '  \r\n'.repeat(n)],
  ['repeated_alias_word', (n) => 'rain '.repeat(n)],
  ['repeated_alias_phrase', (n) => 'solar radiation '.repeat(n)],
  ['repeated_cooccurring_synonyms', (n) => 'rain rainfall '.repeat(n)],
  ['repeated_mixed_length_synonyms', (n) => 'solar radiation insolation '.repeat(n)],
  ['repeated_synonyms_plus_excluded', (n) => `${'solar radiation insolation '.repeat(n)}diffuse`],
  ['repeated_phrase_plus_nonmatching', (n) => `${'cloud cover '.repeat(n)}hourly`],
  ['unmatched_phrase_prefix', (n) => `${'cloud '.repeat(n)}cover`],
  ['alias_plus_matching_tokens', (n) => `rain ${'total '.repeat(n)}`],
  ['repeated_soil_layer', (n) => `${'soil moisture '.repeat(n)}1 m`],
  ['repeated_temperature_prefix', (n) => `${'high '.repeat(n)}temperature`],
];

describe('nasa_power_search_parameters normalization linear-time scaling (#54)', () => {
  it.each(SHAPES)(
    'scales linearly from 5k to 320k (64x span) on worst-case shape %s',
    (_label, build) => {
      /** Warm up JIT on both exported functions before measuring. */
      const warmup = build(SIZES[0]);
      normalizeSearchText(warmup);
      tokenizeSearchText(warmup);

      const baselineInput = build(SIZES[0]);
      let prevInput = baselineInput;
      let sink = 0;

      for (let i = 1; i < SIZES.length; i++) {
        const size = SIZES[i]!;
        const prevSize = SIZES[i - 1]!;
        const largeInput = build(size);
        /** Keep small-size measurements well above microsecond clock granularity. */
        const reps = size <= 20_000 ? 4 : 1;

        const prevMicros = minThreadCpuMicros(() => {
          for (let r = 0; r < reps; r++) {
            sink += tokenizeSearchText(prevInput).length;
          }
        });
        const largeMicros = minThreadCpuMicros(() => {
          for (let r = 0; r < reps; r++) {
            sink += tokenizeSearchText(largeInput).length;
          }
        });
        /** Time the 5k baseline right beside each larger size to cancel frequency/GC drift. */
        const baseMicros = minThreadCpuMicros(() => {
          for (let r = 0; r < reps; r++) {
            sink += tokenizeSearchText(baselineInput).length;
          }
        });

        const stepFactor = size / prevSize;
        const spanFactor = size / SIZES[0];
        const floor = 250;

        /** Doubling size must stay strictly below quadratic (4x); linear is ~2x. */
        expect(largeMicros / Math.max(prevMicros, floor), `step ${prevSize}->${size}`).toBeLessThan(
          stepFactor * 1.9,
        );
        /** Full span ratio against co-timed 5k baseline stays well below quadratic (span^2). */
        expect(largeMicros / Math.max(baseMicros, floor), `span 5k->${size}`).toBeLessThan(
          spanFactor * 3.5,
        );

        prevInput = largeInput;
      }

      expect(sink).toBeGreaterThanOrEqual(0);
    },
    0,
  );
});

describe('nasa_power_search_parameters alias matching linear-time scaling (#61)', () => {
  it.each(ALIAS_SHAPES)(
    'scales linearly from 5k to 320k (64x span) on worst-case shape %s',
    (_label, build) => {
      const run = (input: string) =>
        matchSearchTermAliases(tokenizeSearchText(input), ALIAS_DICTIONARY).length;

      /** Warm up JIT on tokenization + alias matching before measuring. */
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
          for (let r = 0; r < reps; r++) {
            sink += run(prevInput);
          }
        });
        const largeMicros = minThreadCpuMicros(() => {
          for (let r = 0; r < reps; r++) {
            sink += run(largeInput);
          }
        });
        const baseMicros = minThreadCpuMicros(() => {
          for (let r = 0; r < reps; r++) {
            sink += run(baselineInput);
          }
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

      expect(sink).toBeGreaterThanOrEqual(0);
    },
    0,
  );
});
