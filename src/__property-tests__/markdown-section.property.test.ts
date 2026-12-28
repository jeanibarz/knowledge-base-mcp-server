// Property tests for `markdown-section` heading helpers (issues #219, #1355).
//
// `markdown-section.ts` imports `mdast-util-from-markdown` (pure ESM), which
// is transformed by the babel-jest allowlist in `jest.config.js`.
//
// Invariants covered:
//   * `parseHeadingSpec` round-trip on `"#{n} <text>"`.
//   * `listHeadings` never returns headings inside fenced code blocks.
//   * `locateSection` finds a unique heading and produces an in-range
//     `splitLineIndex`.
//   * `appendSectionInDocument` preserves the frontmatter prefix
//     byte-identical.
//   * `spliceAppend` keeps the original heading and inserts the new content.

import { describe, it, expect } from '@jest/globals';
import * as fc from 'fast-check';
import {
  appendSectionInDocument,
  listHeadings,
  locateSection,
  parseHeadingSpec,
  spliceAppend,
} from '../markdown-section.js';

const NUM_RUNS = process.env.KB_PROPERTY_DEEP === '1' ? 1000 : 50;

const headingTextArb = fc.stringMatching(/^[A-Za-z0-9][A-Za-z0-9 ]{0,28}[A-Za-z0-9]$/);
const headingLevelArb = fc.integer({ min: 1, max: 6 });

describe('markdown-section — property tests (issue #219)', () => {
  it('parseHeadingSpec round-trips `"#{n} <text>"` for n in 1..6', async () => {
    await fc.assert(
      fc.property(headingLevelArb, headingTextArb, (level, text) => {
        const spec = `${'#'.repeat(level)} ${text}`;
        const parsed = parseHeadingSpec(spec);
        expect(parsed.level).toBe(level);
        expect(parsed.text).toBe(text.trim());
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('listHeadings ignores headings inside fenced code blocks', async () => {
    await fc.assert(
      fc.property(headingLevelArb, headingTextArb, (level, text) => {
        const codeFenced = '```\n' + `${'#'.repeat(level)} ${text}\n` + '```\n';
        expect(listHeadings(codeFenced)).toEqual([]);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('appendSectionInDocument preserves the frontmatter prefix byte-identical', async () => {
    const fmKeyArb = fc.stringMatching(/^[A-Za-z][A-Za-z0-9_]{0,8}$/);
    const fmValArb = fc.stringMatching(/^[A-Za-z0-9][A-Za-z0-9 ]{0,18}[A-Za-z0-9]$/);
    const fmPairArb = fc.uniqueArray(fc.tuple(fmKeyArb, fmValArb), {
      minLength: 1,
      maxLength: 4,
      selector: ([k]) => k,
    });
    await fc.assert(
      fc.property(
        fmPairArb,
        headingLevelArb,
        headingTextArb,
        fc.stringMatching(/^[A-Za-z0-9][A-Za-z0-9 ]{0,38}[A-Za-z0-9]$/),
        (pairs, level, text, newContent) => {
          const fmBlock = pairs.map(([k, v]) => `${k}: ${v}`).join('\n');
          const heading = `${'#'.repeat(level)} ${text}`;
          const body = `${heading}\n\nexisting section body.\n`;
          const doc = `---\n${fmBlock}\n---\n${body}`;
          const result = appendSectionInDocument(doc, { level, text }, newContent);
          const prefixLen = doc.length - body.length;
          expect(result.content.slice(0, prefixLen)).toBe(doc.slice(0, prefixLen));
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it('locateSection + spliceAppend keep heading and append new content', async () => {
    await fc.assert(
      fc.property(
        headingLevelArb,
        headingTextArb,
        fc.stringMatching(/^[A-Za-z0-9][A-Za-z0-9 ]{0,38}[A-Za-z0-9]$/),
        (level, text, newContent) => {
          const heading = `${'#'.repeat(level)} ${text}`;
          const body = `${heading}\n\nexisting body.\n`;
          const located = locateSection(body, { level, text });
          const spliced = spliceAppend(body, located.splitLineIndex, newContent);
          expect(spliced.includes(heading)).toBe(true);
          expect(spliced.includes(newContent.trim())).toBe(true);
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });
});
