/** @fileoverview Climate zone decoding in the discovery tools. @module tests/mcp-server/tools/nasa-power-zone-reference */
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { expect, it } from 'vitest';
import { listReferenceTool } from '@/mcp-server/tools/definitions/nasa-power-list-reference.tool.js';
import { searchParametersTool } from '@/mcp-server/tools/definitions/nasa-power-search-parameters.tool.js';
import { initPowerService } from '@/services/power/power-service.js';
import { markdownText } from '../../markdown-text.js';

it('shows the same climate zone key in climatology search and missing data guidance', async () => {
  const power = initPowerService({
    fetch: async () => Response.json({ T_ZONES: {}, H_ZONES: {}, TM_ZONES: {}, T2M: {} }),
  });
  try {
    const search = await runToolContract(searchParametersTool, {
      temporalResolution: 'climatology',
    });
    const reference = await runToolContract(listReferenceTool, { topic: 'missing_data' });
    for (const [code, example] of [
      ['T_ZONES', '0–8'],
      ['H_ZONES', '9 → 5b'],
      ['TM_ZONES', '1 → 0A'],
    ] as const) {
      expect(search.structuredContent).toMatchObject({
        entries: expect.arrayContaining([
          expect.objectContaining({ code, encoding: expect.stringContaining(example) }),
        ]),
      });
      expect(reference.structuredContent).toMatchObject({
        entries: expect.arrayContaining([
          expect.objectContaining({ code, description: expect.stringContaining(example) }),
        ]),
      });
      for (const result of [search, reference])
        expect(
          markdownText(
            result.content.map((block) => (block.type === 'text' ? block.text : '')).join('\n'),
          ),
        ).toContain(example);
    }
    expect(search.structuredContent).toMatchObject({
      entries: expect.arrayContaining([{ code: 'T2M' }]),
    });
  } finally {
    power.dispose();
  }
});

it('tells daily UTC callers which interim solar series to retry under LST', async () => {
  const result = await runToolContract(listReferenceTool, { topic: 'coverage' });
  for (const code of [
    'ALLSKY_SFC_SW_DWN',
    'CLRSKY_SFC_SW_DWN',
    'TOA_SW_DWN',
    'ALLSKY_SFC_LW_DWN',
    'CLRSKY_SFC_LW_DWN',
  ]) {
    expect(result.structuredContent).toMatchObject({
      guidance: expect.arrayContaining([expect.stringContaining(code)]),
    });
    expect(
      markdownText(
        result.content.map((block) => (block.type === 'text' ? block.text : '')).join('\n'),
      ),
    ).toContain(code);
  }
});
