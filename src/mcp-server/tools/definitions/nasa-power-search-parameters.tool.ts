/** @fileoverview Filter a complete pair-specific POWER dictionary. @module mcp-server/tools/definitions/nasa-power-search-parameters.tool */
import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { formatFaithfully } from '@/services/canvas/format.js';
import { composeNotices } from '@/services/canvas/index.js';
import {
  CommunitySchema,
  DictionaryEntrySchema,
  getPowerService,
  optionalBlank,
  optionalBlankNumber,
  REFERENCE_LIMIT_RECOVERY,
  ResolutionSchema,
  utcOnlySearchNotice,
} from '@/services/power/index.js';
import { aliasedParameters, unservedParameters } from '@/services/power/unserved-parameters.js';

/**
 * Normalize filter and dictionary text identically: NFD-strip combining marks, lowercase, delete
 * straight and curly apostrophes, and replace other punctuation with spaces while preserving
 * underscores and digit-flanked decimal points.
 */
export function normalizeSearchText(value: string): string {
  return value
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .replace(/['\u2019]/g, '')
    .replace(/((?<=\d)\.(?=\d))|[^\p{L}\p{N}_]/gu, (_match, dec: string | undefined) => dec ?? ' ');
}

/** Split normalized search text into non-empty substring tokens. */
export function tokenizeSearchText(value: string): string[] {
  return normalizeSearchText(value).split(/\s+/).filter(Boolean);
}

const SearchEntrySchema = DictionaryEntrySchema.extend({
  code: z.string().describe('Exact source parameter code'),
});

/** Resolve exact source codes before requesting observations. */
export const searchParametersTool = tool('nasa_power_search_parameters', {
  title: 'Search NASA POWER parameters',
  description:
    'Find parameter codes supported by a community and temporalResolution. Every token in filter must match code, name or definition, ignoring case, accents, and punctuation (preserving underscores and decimal numbers). Filtering covers the complete dictionary before sorted pagination. Codes NASA lists but does not serve at that resolution are left out, and a notice names any the filter matched. Blank filter browses all codes; pass returned codes to a producing tool.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  input: z.strictObject({
    community: optionalBlank(
      CommunitySchema.default('RE'),
      'NASA community controlling parameter units',
    ),
    temporalResolution: optionalBlank(
      ResolutionSchema.default('daily'),
      'Source temporal resolution',
    ),
    filter: z
      .string()
      .max(256)
      .default('')
      .describe(
        'Local case-, accent-, and punctuation-normalized code/name/definition token filter',
      ),
    offset: optionalBlankNumber(
      z.number().int().min(0).default(0),
      'Zero-based offset within all filtered matches',
    ),
    limit: optionalBlankNumber(
      z.number().int().min(1).default(20),
      'Positive maximum entry count; values above 100 use an effective cap of 100',
    ),
  }),
  output: z.object({
    community: CommunitySchema,
    temporalResolution: ResolutionSchema,
    filter: z.string().describe('Effective local token filter'),
    offset: z.number().describe('Requested filtered offset'),
    limit: z.number().describe('Effective maximum entry count, capped at 100'),
    total: z
      .number()
      .describe(
        'Total matches across the complete dictionary, excluding codes NASA does not serve',
      ),
    hasMore: z.boolean().describe('Whether another filtered page follows'),
    truncated: z.boolean().describe('Whether matching entries remain after this page'),
    entries: z
      .array(SearchEntrySchema.describe('One complete source dictionary entry'))
      .describe('Matching complete source entries'),
  }),
  enrichment: {
    notice: z
      .string()
      .optional()
      .describe(
        'Effective output cap, matched codes left out because NASA does not serve them at this resolution, UTC-only timeStandard requirements for returned entries, or guidance when the complete filter has no matches',
      ),
  },
  errors: [
    {
      reason: 'upstream_rate_limited',
      code: JsonRpcErrorCode.RateLimited,
      when: 'NASA rate limits dictionary retrieval',
      recovery:
        'Wait for the reported retry delay before repeating this request; reuse an existing result when possible.',
      retryable: true,
      thrownBy: 'service',
    },
    {
      reason: 'request_queue_full',
      code: JsonRpcErrorCode.RateLimited,
      when: 'Source scheduling capacity is exhausted',
      recovery: 'Wait for pending requests to finish, then retry a smaller request.',
      retryable: true,
      thrownBy: 'service',
    },
    {
      reason: 'dataset_limit',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Dictionary response exceeds the bounded source body limit',
      recovery: REFERENCE_LIMIT_RECOVERY,
      thrownBy: 'service',
    },
    {
      reason: 'upstream_rejected',
      code: JsonRpcErrorCode.ValidationError,
      when: 'NASA rejects dictionary retrieval',
      recovery:
        'Inspect the returned NASA messages, then use nasa_power_list_reference topic coverage or nasa_power_search_parameters to revise the request.',
      thrownBy: 'service',
    },
  ],
  async handler(input, ctx) {
    const limit = Math.min(input.limit, 100);
    const dictionary = await getPowerService().dictionary(
      input.community,
      input.temporalResolution,
      ctx,
    );
    const isBlankFilter = input.filter.trim().length === 0;
    const tokens = isBlankFilter ? [] : tokenizeSearchText(input.filter);
    const filtered =
      !isBlankFilter && tokens.length === 0
        ? []
        : Object.entries(dictionary)
            .filter(([code, entry]) => {
              if (isBlankFilter) return true;
              const text = normalizeSearchText(
                [code, entry.name, entry.definition]
                  .filter((value): value is string => typeof value === 'string')
                  .join(' '),
              );
              return tokens.every((token) => text.includes(token));
            })
            .sort(([left], [right]) => left.localeCompare(right));
    const filteredCodes = filtered.map(([code]) => code);
    const unserved = unservedParameters(filteredCodes, input.temporalResolution);
    const aliased = aliasedParameters(filteredCodes, input.temporalResolution);
    const excluded = new Set([...(unserved?.parameters ?? []), ...(aliased?.parameters ?? [])]);
    const matches = excluded.size ? filtered.filter(([code]) => !excluded.has(code)) : filtered;
    ctx.signal.throwIfAborted();
    const pageEntries = matches
      .slice(input.offset, input.offset + limit)
      .map(([code, entry]) => SearchEntrySchema.parse({ ...entry, code }));
    const notice = composeNotices(
      input.limit > limit
        ? 'The effective entry limit is 100; larger requested limits are capped.'
        : undefined,
      unserved
        ? `Excluded ${unserved.parameters.join(', ')}: NASA lists ${unserved.parameters.length === 1 ? 'this code' : 'these codes'} for ${input.temporalResolution} but does not serve ${unserved.parameters.length === 1 ? 'it' : 'them'} at that resolution. ${unserved.recovery}`
        : undefined,
      aliased?.notice,
      !unserved && !aliased && matches.length === 0
        ? 'No parameters matched this filter for the selected community and temporal resolution. Broaden filter or use nasa_power_list_reference topic presets.'
        : undefined,
      utcOnlySearchNotice(pageEntries, input.temporalResolution),
    );
    if (notice) ctx.enrich.notice(notice);
    return {
      ...input,
      limit,
      total: matches.length,
      hasMore: input.offset + limit < matches.length,
      truncated: input.offset + limit < matches.length,
      entries: pageEntries,
    };
  },
  format: formatFaithfully,
});
