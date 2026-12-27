/** @fileoverview Endpoint-specific body-size recoveries at the HTTP boundary. @module tests/mcp-server/tools/nasa-power-reference-size-recovery */
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createInMemoryStorage, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { POWER_LIMITS } from '@/config/server-config.js';
import { getDesignConditionsTool } from '@/mcp-server/tools/definitions/nasa-power-get-design-conditions.tool.js';
import { getTimeseriesTool } from '@/mcp-server/tools/definitions/nasa-power-get-timeseries.tool.js';
import { searchParametersTool } from '@/mcp-server/tools/definitions/nasa-power-search-parameters.tool.js';
import { initCanvasService } from '@/services/canvas/index.js';
import { initPowerService } from '@/services/power/index.js';

let source: ReturnType<typeof initPowerService>;
let canvas: ReturnType<typeof initCanvasService>;
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-10-19T00:00:00Z'));
  canvas = initCanvasService({
    storage: createInMemoryStorage(),
    config: { maxCanvasesPerProcess: 8, dataframeDropEnabled: false },
  });
});
afterEach(async () => {
  source.dispose();
  await canvas.shutdown();
  vi.useRealTimers();
});

it.each(['dictionary', 'configuration', 'Indicators configuration', 'observations'] as const)(
  'returns actionable recovery for oversized %s without relaxing the body cap',
  async (endpoint) => {
    const padding = 'x'.repeat(POWER_LIMITS.bodyBytes + 1);
    const fetcher = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/parameters'))
        return Response.json({
          T2M: { definition: endpoint === 'dictionary' ? padding : 'Temperature' },
        });
      /** Temporal and Indicators (`/api/application/indicators/configuration`) alike. */
      if (url.pathname.endsWith('/configuration'))
        return Response.json({
          settings: { start: '1981-01-01' },
          documentation: { description: endpoint.endsWith('configuration') ? padding : 'Coverage' },
        });
      return Response.json({
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [-122, 47] },
        properties: { parameter: { T2M: { '20240101': 3 } } },
        padding,
      });
    });
    source = initPowerService({
      fetch: fetcher,
      config: { maxCanvasesPerProcess: 8, dataframeDropEnabled: false },
    });
    const pending =
      endpoint === 'dictionary'
        ? runToolContract(searchParametersTool, { filter: 'T2M', limit: 1 })
        : endpoint === 'Indicators configuration'
          ? runToolContract(getDesignConditionsTool, { latitude: 47, longitude: -122 })
          : runToolContract(getTimeseriesTool, {
              latitude: 47,
              longitude: -122,
              startDate: '2024-01-01',
              endDate: '2024-01-01',
              selection: { mode: 'parameters', parameters: ['T2M'] },
            });
    await vi.advanceTimersByTimeAsync(6000);
    const result = await pending;
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.ValidationError,
        data: {
          reason: 'dataset_limit',
          limit: 'bodyBytes',
          unit: 'bytes',
          threshold: POWER_LIMITS.bodyBytes,
          measured: expect.any(Number),
          lowerBound: true,
          recovery: { hint: expect.any(String) },
        },
      },
    });
    const { error } = result.structuredContent as {
      error: {
        message: string;
        data: { measured: number; recovery: { hint: string } };
      };
    };
    expect(error.data.measured).toBeGreaterThan(POWER_LIMITS.bodyBytes);
    /** Re-wrapping reference body overflows must never duplicate describePowerError lines. */
    for (const key of ['limit', 'unit', 'threshold', 'measured', 'lowerBound']) {
      expect(error.message.match(new RegExp(`^${key}:`, 'gm'))).toHaveLength(1);
    }
    const hint = error.data.recovery.hint;
    const rendered = result.content
      .flatMap((block) => (block.type === 'text' ? [block.text] : []))
      .join('\n');
    expect(rendered).toContain(hint);
    expect(rendered).toContain('dataset_limit');
    expect(rendered.match(/limit: bodyBytes/g)).toHaveLength(1);
    expect(rendered.match(/lowerBound: true/g)).toHaveLength(1);
    expect(fetcher).toHaveBeenCalledTimes(endpoint === 'observations' ? 3 : 1);
    if (endpoint === 'observations') {
      expect(hint).toMatch(/narrow.*date window/i);
    } else {
      expect(hint).toMatch(/retry/i);
      expect(hint).toMatch(/report/i);
      expect(hint).toMatch(/reference|dictionary|configuration/i);
      expect(hint).not.toMatch(
        /narrow.*(?:date window|region|selected parameters|location count)|(?:reduce|shrink|narrow).*(?:filter|page|limit)/i,
      );
      if (endpoint === 'dictionary') {
        const declared = searchParametersTool.errors?.find(
          (entry) => entry.reason === 'dataset_limit',
        );
        expect(declared?.recovery).toBe(hint);
      }
    }
  },
);
