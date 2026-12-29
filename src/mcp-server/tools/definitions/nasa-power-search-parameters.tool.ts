/** @fileoverview Filter a complete pair-specific POWER dictionary. @module mcp-server/tools/definitions/nasa-power-search-parameters.tool */
import { type Context, tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { formatFaithfully } from '@/services/canvas/format.js';
import { composeNotices } from '@/services/canvas/index.js';
import {
  type Community,
  CommunitySchema,
  DictionaryEntrySchema,
  getPowerService,
  optionalBlank,
  optionalBlankNumber,
  type ParameterDictionary,
  type PowerCallBudget,
  REFERENCE_LIMIT_RECOVERY,
  type Resolution,
  ResolutionSchema,
  utcOnlySearchNotice,
} from '@/services/power/index.js';
import { aliasedParameters, unservedParameters } from '@/services/power/unserved-parameters.js';
import { ZONE_ENCODINGS } from '@/services/power/zones.js';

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

type SearchableEntry = {
  name?: string | null | undefined;
  definition?: string | null | undefined;
};

type SearchTermAlias = {
  term: string;
  phrase: readonly string[];
  code: string;
  note?: string;
  excludeRemaining?: ReadonlySet<string>;
  qualifiers?: ReadonlySet<string>;
};

/** Matched everyday-term alias and its resolved NASA POWER parameter code. */
export type SearchTermAliasMatch = {
  term: string;
  code: string;
  note?: string;
};

const PRECTOTCORR_SNOW_NOTE = 'PRECTOTCORR measures total precipitation and can include snow';

/**
 * Remaining tokens excluded per target code because they appear incidentally in NASA's definition
 * text (parentheticals or substrings) while naming a different component or product.
 */
const CLOUD_AMT_EXCLUDE_REMAINING: ReadonlySet<string> = new Set(['od']);
const SW_DIFF_EXCLUDE_REMAINING: ReadonlySet<string> = new Set([
  'direct',
  'dir',
  'par',
  'original',
]);
const SW_DWN_EXCLUDE_REMAINING: ReadonlySet<string> = new Set(['diffuse', 'diff', 'direct', 'dir']);

/** Curated everyday meteorological and solar terms mapped to exact NASA POWER codes. */
const SEARCH_TERM_ALIASES: readonly SearchTermAlias[] = [
  { term: 'rain', code: 'PRECTOTCORR', note: PRECTOTCORR_SNOW_NOTE },
  { term: 'rainfall', code: 'PRECTOTCORR', note: PRECTOTCORR_SNOW_NOTE },
  { term: 'snowfall', code: 'PRECSNO' },
  { term: 'dewpoint', code: 'T2MDEW' },
  ...['cloud cover', 'clouds', 'cloudiness'].map((term) => ({
    term,
    code: 'CLOUD_AMT',
    excludeRemaining: CLOUD_AMT_EXCLUDE_REMAINING,
  })),
  { term: 'DHI', code: 'ALLSKY_SFC_SW_DIFF', excludeRemaining: SW_DIFF_EXCLUDE_REMAINING },
  ...['solar radiation', 'insolation', 'irradiation', 'sunlight'].map((term) => ({
    term,
    code: 'ALLSKY_SFC_SW_DWN',
    excludeRemaining: SW_DWN_EXCLUDE_REMAINING,
  })),
  ...['high temperature', 'highest temperature'].flatMap((term) => [
    { term, code: 'T2M_MAX' },
    { term, code: 'T2M_MAX_AVG' },
  ]),
  ...['low temperature', 'lowest temperature'].flatMap((term) => [
    { term, code: 'T2M_MIN' },
    { term, code: 'T2M_MIN_AVG' },
  ]),
  ...[
    { code: 'GWETTOP', layer: 'surface top upper 5 cm 5cm' },
    { code: 'GWETROOT', layer: 'root zone upper 1 m 1m' },
    { code: 'GWETPROF', layer: 'profile bedrock' },
  ].map(({ code, layer }) => ({
    term: 'soil moisture',
    code,
    qualifiers: new Set([code.toLowerCase(), 'soil', 'wetness', ...layer.split(' ')]),
    note: 'GWET codes measure soil wetness from 0 (dry) to 1 (saturated), distinct from volumetric moisture',
  })),
].map((alias) => ({ ...alias, phrase: tokenizeSearchText(alias.term) }));

/** Precomputed sibling alias phrases per target code, longest first for greedy non-overlapping consumption. */
const SIBLING_PHRASES_BY_CODE: ReadonlyMap<string, readonly (readonly string[])[]> = (() => {
  const byCode = new Map<string, (readonly string[])[]>();
  for (const alias of SEARCH_TERM_ALIASES) {
    let phrases = byCode.get(alias.code);
    if (!phrases) {
      phrases = [];
      byCode.set(alias.code, phrases);
    }
    phrases.push(alias.phrase);
  }
  for (const phrases of byCode.values()) {
    phrases.sort((left, right) => right.length - left.length);
  }
  return byCode;
})();

function entrySearchText(code: string, entry: SearchableEntry): string {
  return normalizeSearchText(
    [code, entry.name, entry.definition]
      .filter((value): value is string => typeof value === 'string')
      .join(' '),
  );
}

function matchesPhraseAt(
  tokens: readonly string[],
  index: number,
  phrase: readonly string[],
): boolean {
  if (index + phrase.length > tokens.length) return false;
  for (let j = 0; j < phrase.length; j++) {
    if (tokens[index + j] !== phrase[j]) return false;
  }
  return true;
}

function findPhraseIndex(tokens: readonly string[], phrase: readonly string[]): number {
  const first = phrase[0];
  if (first === undefined) return -1;
  if (phrase.length === 1) return tokens.indexOf(first);
  const last = tokens.length - phrase.length;
  for (let i = 0; i <= last; i++) {
    if (matchesPhraseAt(tokens, i, phrase)) return i;
  }
  return -1;
}

/**
 * Match whole-word or contiguous-phrase everyday-term aliases against already-tokenized `filter`
 * tokens in linear time. Consumes every non-overlapping occurrence of the alias phrase and any
 * sibling alias phrases targeting the same code, then adds the target code only when it exists in
 * `dictionary` and every remaining token is not excluded and matches that entry's normalized code,
 * name or definition.
 */
export function matchSearchTermAliases(
  tokens: readonly string[],
  dictionary: Readonly<Record<string, SearchableEntry>>,
): SearchTermAliasMatch[] {
  if (!tokens.length) return [];
  const matches: SearchTermAliasMatch[] = [];
  const seenCodes = new Set<string>();
  for (const alias of SEARCH_TERM_ALIASES) {
    if (seenCodes.has(alias.code) || !Object.hasOwn(dictionary, alias.code)) continue;
    const matchIndex = findPhraseIndex(tokens, alias.phrase);
    if (matchIndex < 0) continue;
    const entry = dictionary[alias.code];
    if (!entry) continue;
    const siblingPhrases = SIBLING_PHRASES_BY_CODE.get(alias.code) ?? [alias.phrase];
    /** Definitions mention other layers and the 0–1 scale. Only use layer-specific
     * qualifiers for wetness so e.g. "1 m" cannot match every code on that scale. */
    const text = alias.qualifiers ?? entrySearchText(alias.code, entry);
    const checked = new Set<string>();
    let allRemainingMatch = true;
    for (let i = 0; i < tokens.length; ) {
      let consumedLength = 0;
      for (const phrase of siblingPhrases) {
        if (matchesPhraseAt(tokens, i, phrase)) {
          consumedLength = phrase.length;
          break;
        }
      }
      if (consumedLength > 0) {
        i += consumedLength;
        continue;
      }
      const token = tokens[i];
      i += 1;
      if (token === undefined || checked.has(token)) continue;
      if (
        alias.excludeRemaining?.has(token) ||
        !(typeof text === 'string' ? text.includes(token) : text.has(token))
      ) {
        allRemainingMatch = false;
        break;
      }
      checked.add(token);
    }
    if (allRemainingMatch) {
      seenCodes.add(alias.code);
      matches.push({
        term: alias.term,
        code: alias.code,
        ...(alias.note !== undefined ? { note: alias.note } : {}),
      });
    }
  }
  return matches;
}

function everydayAliasNotice(hits: readonly SearchTermAliasMatch[]): string | undefined {
  const [first] = hits;
  if (!first) return undefined;
  if (hits.length === 1) {
    return `Matched everyday term "${first.term}" to ${first.code}${first.note ? ` (${first.note})` : ''}.`;
  }
  const mappings = hits.map((hit) => `"${hit.term}" to ${hit.code}`).join(', ');
  const notes = [...new Set(hits.flatMap((hit) => (hit.note ? [hit.note] : [])))];
  return `Matched everyday terms ${mappings}${notes.length ? ` (${notes.join('; ')})` : ''}.`;
}

/** Time box for the other resolutions' dictionaries: three paced lookups, never the call deadline. */
const ALTERNATES_LOOKUP_MS = 12_000;

/** Primary results and suggestions use exactly the same served-code set, before paging. */
function searchDictionary(
  dictionary: ParameterDictionary,
  resolution: Resolution,
  tokens: readonly string[],
  isBlankFilter: boolean,
) {
  const filtered =
    !isBlankFilter && tokens.length === 0
      ? []
      : Object.entries(dictionary).filter(([code, entry]) => {
          if (isBlankFilter) return true;
          const text = entrySearchText(code, entry);
          return tokens.every((token) => text.includes(token));
        });
  const addedAliases: SearchTermAliasMatch[] = [];
  if (tokens.length > 0) {
    const matchedCodes = new Set(filtered.map(([code]) => code));
    for (const hit of matchSearchTermAliases(tokens, dictionary)) {
      if (matchedCodes.has(hit.code)) continue;
      const entry = dictionary[hit.code];
      if (!entry) continue;
      addedAliases.push(hit);
      filtered.push([hit.code, entry]);
    }
  }
  filtered.sort(([left], [right]) => left.localeCompare(right));
  const filteredCodes = filtered.map(([code]) => code);
  const unserved = unservedParameters(filteredCodes, resolution);
  const aliased = aliasedParameters(filteredCodes, resolution);
  const excluded = new Set([...(unserved?.parameters ?? []), ...(aliased?.parameters ?? [])]);
  const matches = excluded.size ? filtered.filter(([code]) => !excluded.has(code)) : filtered;
  const servedAliases = excluded.size
    ? addedAliases.filter((hit) => !excluded.has(hit.code))
    : addedAliases;
  return { matches, unserved, aliased, servedAliases };
}

async function resolutionNotice(
  community: Community,
  resolution: Resolution,
  tokens: readonly string[],
  ctx: Context,
  budget: PowerCallBudget,
): Promise<string | undefined> {
  const checked: Resolution[] = [resolution];
  const hits: string[] = [];
  for (const other of ResolutionSchema.options) {
    if (other === resolution) continue;
    ctx.signal.throwIfAborted();
    if (getPowerService().outOfTime(budget)) break;
    let dictionary: ParameterDictionary;
    try {
      dictionary = await getPowerService().dictionary(community, other, ctx, budget);
    } catch (error) {
      ctx.signal.throwIfAborted();
      if (getPowerService().outOfTime(budget)) break;
      if (!(error instanceof McpError) || error.code === JsonRpcErrorCode.RequestCancelled)
        throw error;
      if (error.code === JsonRpcErrorCode.RateLimited) break;
      continue;
    }
    checked.push(other);
    const count = searchDictionary(dictionary, other, tokens, false).matches.length;
    if (count) hits.push(`${other} (${count})`);
  }
  return composeNotices(
    hits.length
      ? `Matching codes by temporalResolution: ${hits.join(', ')}. Search again with one of these resolutions.`
      : undefined,
    checked.length < ResolutionSchema.options.length
      ? `Checked ${checked.join(', ')}. Other resolutions could not be checked.`
      : undefined,
  );
}

const SearchEntrySchema = DictionaryEntrySchema.extend({
  code: z.string().describe('Exact source parameter code'),
  encoding: z.string().optional().describe('How to decode the numeric POWER zone category'),
});

/** Resolve exact source codes before requesting observations. */
export const searchParametersTool = tool('nasa_power_search_parameters', {
  title: 'Search NASA POWER parameters',
  description:
    'Find parameter codes supported by a community and temporalResolution. Every token in filter must match code, name or definition, ignoring case, accents, and punctuation (preserving underscores and decimal numbers); common everyday terms (such as rain, snowfall, dewpoint, cloud cover, DHI, solar radiation, insolation, soil moisture, high or low temperature, clouds, and sunlight) also resolve to their NASA parameter codes when any remaining tokens match. Filtering covers the complete dictionary before sorted pagination. Codes NASA lists but does not serve at that resolution are left out, and a notice names any the filter matched. A miss suggests other resolutions with matching codes. Blank filter browses all codes; pass returned codes to a producing tool.',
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
        'Local case-, accent-, and punctuation-normalized code/name/definition token filter, including common everyday aliases such as rain, dewpoint, cloud cover, DHI, solar radiation, soil moisture, high or low temperature, clouds, and sunlight',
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
        'Effective output cap, everyday-term aliases resolved to NASA codes, matched codes left out because NASA does not serve them at this resolution, UTC-only timeStandard requirements for returned entries, or guidance when the complete filter has no matches',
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
    const power = getPowerService();
    const budget = power.createCallBudget(ctx);
    const { community, temporalResolution, filter } = input;
    const dictionary = await power.dictionary(community, temporalResolution, ctx, budget);
    const blank = filter.trim().length === 0;
    const tokens = blank ? [] : tokenizeSearchText(filter);
    const { matches, unserved, aliased, servedAliases } = searchDictionary(
      dictionary,
      temporalResolution,
      tokens,
      blank,
    );
    let alternatives: string | undefined;
    if (!matches.length && tokens.length) {
      /** "hourly wind speed" at hourly misses only on the word for the resolution already selected. */
      const unqualified = tokens.filter((token) => token !== temporalResolution);
      const here =
        unqualified.length < tokens.length
          ? searchDictionary(dictionary, temporalResolution, unqualified, false).matches.length
          : 0;
      alternatives = here
        ? `Remove "${temporalResolution}" from filter: it is the selected temporalResolution, and the remaining words match ${here} ${here === 1 ? 'code' : 'codes'} there.`
        : await resolutionNotice(
            community,
            temporalResolution,
            tokens,
            ctx,
            power.boxBudget(budget, ALTERNATES_LOOKUP_MS),
          );
    }
    ctx.signal.throwIfAborted();
    const pageEntries = matches.slice(input.offset, input.offset + limit).map(([code, entry]) => {
      const encoding = ZONE_ENCODINGS.get(code);
      return SearchEntrySchema.parse({ ...entry, code, ...(encoding && { encoding }) });
    });
    const notice = composeNotices(
      input.limit > limit
        ? 'The effective entry limit is 100; larger requested limits are capped.'
        : undefined,
      unserved
        ? `Excluded ${unserved.parameters.join(', ')}: NASA lists ${unserved.parameters.length === 1 ? 'this code' : 'these codes'} for ${input.temporalResolution} but does not serve ${unserved.parameters.length === 1 ? 'it' : 'them'} at that resolution. ${unserved.recovery}`
        : undefined,
      aliased?.notice,
      everydayAliasNotice(servedAliases),
      !unserved && !aliased && matches.length === 0
        ? alternatives
          ? 'No parameters matched this filter for the selected community and temporal resolution.'
          : 'No parameters matched this filter for the selected community and temporal resolution. Try NASA terms such as precipitation, irradiance, dew point, cloud, or wind, broaden filter, or use nasa_power_list_reference topic presets.'
        : undefined,
      alternatives,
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
