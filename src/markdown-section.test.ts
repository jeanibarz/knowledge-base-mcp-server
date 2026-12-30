import { describe, expect, it } from '@jest/globals';
import {
  appendSectionInDocument,
  listHeadings,
  locateSection,
  parseHeadingSpec,
  spliceAppend,
} from './markdown-section.js';

describe('markdown-section (#1518)', () => {
  it('recursively renders deeply nested emphasis and inline nodes in headings', () => {
    const body = '## ***Bold Italic***\n\nBody text.\n\n## [***Linked Bold***](https://example.com)\n';
    expect(listHeadings(body)).toEqual([
      { level: 2, text: 'Bold Italic', line: 1 },
      { level: 2, text: 'Linked Bold', line: 5 },
    ]);
    const located = locateSection(body, parseHeadingSpec('## Bold Italic'));
    expect(located.headingLine).toBe(1);
    expect(located.splitLineIndex).toBe(4);
  });

  it('preserves CRLF line endings when splicing new content into CRLF documents', () => {
    const doc = '---\r\ntitle: test\r\n---\r\n## Notes\r\n\r\nFirst line.\r\n\r\n## Next\r\n\r\nTail.\r\n';
    const result = appendSectionInDocument(doc, { level: 2, text: 'Notes' }, 'Line A\nLine B');
    expect(result.content).toBe(
      '---\r\ntitle: test\r\n---\r\n## Notes\r\n\r\nFirst line.\r\n\r\nLine A\r\nLine B\r\n\r\n## Next\r\n\r\nTail.\r\n',
    );
    expect(result.content.replace(/\r\n/g, '')).not.toContain('\n');
  });

  it('keeps LF line endings for LF documents even when appended text uses CRLF', () => {
    const body = '## Notes\n\nFirst line.\n';
    const spliced = spliceAppend(body, 3, 'Line A\r\nLine B');
    expect(spliced).toBe('## Notes\n\nFirst line.\n\nLine A\nLine B\n');
    expect(spliced).not.toContain('\r');
  });

  it('preserves bare-CR line endings and inserts before the next heading (#1606)', () => {
    const doc = '## One\rline\r## Two\rbody\r';
    const result = appendSectionInDocument(doc, { level: 2, text: 'One' }, 'INSERTED');
    expect(result.content).toBe('## One\rline\r\rINSERTED\r\r## Two\rbody\r');
  });
});
