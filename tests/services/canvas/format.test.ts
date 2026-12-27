/** @fileoverview Faithful analytical text rendering. @module tests/services/canvas/format */
import { describe, expect, it } from 'vitest';
import { formatFaithfully } from '@/services/canvas/format.js';

describe('analytical rendering', () => {
  it.each(['', ' ', '   ', ' a ', '`', 'a|b'])(
    'round-trips literal whitespace and punctuation %j',
    (value) => {
      const text = formatFaithfully({ label: value })[0]!.text;
      const fenced = [...text.matchAll(/^(`{3,})[^\n]*\n([\s\S]*?)^\1[ \t]*$/gm)];
      if (fenced.length) {
        expect(fenced.at(-1)![2]!.replace(/\n$/, '')).toBe(value);
        return;
      }
      const spans = [...text.matchAll(/(?<!`)(`+)(?!`)([\s\S]*?)(?<!`)\1(?!`)/g)];
      expect(spans.length).toBeGreaterThan(0);
      const raw = spans.at(-1)![2]!.replace(/\r\n?|\n/g, ' ');
      /** CommonMark strips one outer space only when the code span is not entirely spaces. */
      const rendered =
        raw.startsWith(' ') && raw.endsWith(' ') && /[^ ]/.test(raw) ? raw.slice(1, -1) : raw;
      expect(rendered).toBe(value);
    },
  );
  it('renders real multiline values, Markdown punctuation and clickable URLs', () => {
    const value = {
      rows: [
        { label: 'first line\nsecond | line ``` literal', url: 'https://example.org/a?b=1&c=2' },
      ],
    };
    const text = formatFaithfully(value)
      .map((block) => block.text)
      .join('\n');
    expect(text).toContain('first line\nsecond');
    expect(text).toContain('|');
    expect(text).toContain('``` literal');
    expect(text).toMatch(/\]\(<?https:\/\/example\.org\/a\?b=1&c=2>?\)/);
  });

  it('omits undefined own properties consistently in object and array-of-objects branches', () => {
    const uniform = formatFaithfully({
      items: [
        { a: 1, b: undefined },
        { a: 2, b: undefined },
      ],
    })[0]!.text;
    expect(uniform).not.toContain('` b `');
    expect(uniform).not.toContain('undefined');
    expect(uniform).toContain('[1],\n[2]');

    const mixed = formatFaithfully({
      items: [
        { a: 1, b: undefined },
        { a: 2, b: 3 },
      ],
    })[0]!.text;
    expect(mixed).not.toContain('[1, ]');
    expect(mixed).not.toContain('undefined');
    expect(mixed).toContain('` a `: 1');
    expect(mixed).toContain('` b `: 3');

    const emptyProps = formatFaithfully({ items: [{ a: undefined }] })[0]!.text;
    expect(emptyProps).toContain('[{}]');
    expect(emptyProps).not.toContain('undefined');
  });

  it('characterizes byte-identical table vs record fallback across key orders, shapes, and null-prototype objects', () => {
    const nullProtoA = Object.assign(Object.create(null) as Record<string, unknown>, {
      a: 1,
      b: undefined,
      c: 'x',
    });
    const nullProtoB = Object.assign(Object.create(null) as Record<string, unknown>, {
      a: 2,
      c: 'y',
    });
    expect(formatFaithfully({ rows: [nullProtoA, nullProtoB] })[0]!.text).toBe(
      '{\n` rows `: Records with ordered columns [` a `, ` c `]\n\n[\n[1, ` x `],\n[2, ` y `]\n]\n}',
    );

    const reordered = formatFaithfully({
      rows: [
        { a: 1, b: 2 },
        { b: 2, a: 1 },
      ],
    })[0]!.text;
    expect(reordered).toBe(
      '{\n` rows `: [{\n` a `: 1\n\n` b `: 2\n}, {\n` b `: 2\n\n` a `: 1\n}]\n}',
    );

    const extraKey = formatFaithfully({
      rows: [
        { a: 1, b: 2 },
        { a: 1, b: 2, c: 3 },
      ],
    })[0]!.text;
    expect(extraKey).toBe(
      '{\n` rows `: [{\n` a `: 1\n\n` b `: 2\n}, {\n` a `: 1\n\n` b `: 2\n\n` c `: 3\n}]\n}',
    );

    const missingKey = formatFaithfully({
      rows: [{ a: 1, b: 2 }, { a: 1 }],
    })[0]!.text;
    expect(missingKey).toBe('{\n` rows `: [{\n` a `: 1\n\n` b `: 2\n}, {\n` a `: 1\n}]\n}');

    const mixedTypes = formatFaithfully({
      rows: [{ a: 1 }, null, [1], 'str'],
    })[0]!.text;
    expect(mixedTypes).toBe('{\n` rows `: [{\n` a `: 1\n}, null, [1], ` str `]\n}');
  });
});
