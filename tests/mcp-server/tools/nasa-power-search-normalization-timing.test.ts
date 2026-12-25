/** @fileoverview Linear-growth thread-CPU timing test for search normalization regexes. @module tests/mcp-server/tools/nasa-power-search-normalization-timing */
import { describe, expect, it } from 'vitest';
import {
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
