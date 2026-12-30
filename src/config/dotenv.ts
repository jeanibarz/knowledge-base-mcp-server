// Zero-dependency dotenv parser kept out of schema.ts so CLI/server entrypoints
// can populate process.env before config/provider.ts evaluates module-level constants.

export interface DotEnvParseError {
  name: string;
  status: 'error';
  kind: 'unknown';
  source: string;
  value: string | null;
  message: string;
}

export interface DotEnvParseResult {
  env: Record<string, string>;
  errors: DotEnvParseError[];
}

const FORBIDDEN_DOTENV_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function parseDotEnvText(text: string, source = '.env'): DotEnvParseResult {
  const env: Record<string, string> = Object.create(null) as Record<string, string>;
  const errors: DotEnvParseError[] = [];
  let pos = 0;
  let lineNo = 1;
  while (pos < text.length) {
    const startLine = lineNo;
    let lineEnd = text.indexOf('\n', pos);
    if (lineEnd === -1) lineEnd = text.length;
    const rawLine = lineEnd > pos && text[lineEnd - 1] === '\r'
      ? text.slice(pos, lineEnd - 1)
      : text.slice(pos, lineEnd);
    const nextPos = lineEnd < text.length ? lineEnd + 1 : text.length;
    const trimmed = rawLine.trim();
    if (trimmed === '' || trimmed.startsWith('#')) {
      pos = nextPos;
      lineNo += 1;
      continue;
    }
    const exportMatch = /^export[ \t]+/.exec(trimmed);
    const withoutExport = exportMatch ? trimmed.slice(exportMatch[0].length) : trimmed;
    const eqIndex = withoutExport.indexOf('=');
    if (eqIndex <= 0) {
      errors.push({
        name: `line ${startLine}`,
        status: 'error',
        kind: 'unknown',
        source,
        value: null,
        message: 'expected KEY=VALUE dotenv assignment',
      });
      pos = nextPos;
      lineNo += 1;
      continue;
    }
    const key = withoutExport.slice(0, eqIndex).trim();
    if (FORBIDDEN_DOTENV_KEYS.has(key)) {
      errors.push({
        name: `line ${startLine}`,
        status: 'error',
        kind: 'unknown',
        source,
        value: null,
        message: `forbidden dotenv key ${JSON.stringify(key)}`,
      });
      pos = nextPos;
      lineNo += 1;
      continue;
    }
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      const isSafeKeyLabel =
        /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/.test(key) &&
        !/^(?:sk-|gh[opusr]_|github_pat_|A3T[A-Z0-9]|AKIA|ASIA|AGPA|AIDA|AROA|AIPA|ANPA|AIza|xox[abprs]-|eyJ)/i.test(key);
      errors.push({
        name: `line ${startLine}`,
        status: 'error',
        kind: 'unknown',
        source,
        value: null,
        message: isSafeKeyLabel ? `invalid dotenv key ${JSON.stringify(key)}` : 'invalid dotenv key',
      });
      pos = nextPos;
      lineNo += 1;
      continue;
    }

    // Locate the exact start of the value in `text` so quoted values can span
    // multiple lines without prematurely splitting on embedded newlines (#1609).
    // Measure from leading whitespace only so trailing whitespace on the line
    // cannot shift the `=` search past the key or into the value.
    const leadingWs = rawLine.length - rawLine.trimStart().length;
    const rawEqOffset = rawLine.indexOf(
      '=',
      leadingWs + (exportMatch ? exportMatch[0].length : 0),
    );
    let valPos = pos + rawEqOffset + 1;
    while (valPos < lineEnd && (text[valPos] === ' ' || text[valPos] === '\t')) {
      valPos += 1;
    }
    const firstChar = valPos < lineEnd ? text[valPos] : '';
    if (firstChar === '"' || firstChar === "'") {
      const parsed = parseQuotedValueMultiline(text, valPos, firstChar, lineNo);
      if (parsed.error !== null) {
        errors.push({
          name: `line ${parsed.errorLine}`,
          status: 'error',
          kind: 'unknown',
          source,
          value: null,
          message: parsed.error,
        });
      } else {
        env[key] = parsed.value;
      }
      pos = parsed.nextPos;
      lineNo = parsed.nextLine;
      continue;
    }

    env[key] = stripInlineComment(withoutExport.slice(eqIndex + 1).trimStart()).trimEnd();
    pos = nextPos;
    lineNo += 1;
  }
  return { env, errors };
}

function parseQuotedValueMultiline(
  text: string,
  start: number,
  quote: '"' | "'",
  startLine: number,
): { value: string; error: string | null; errorLine: number; nextPos: number; nextLine: number } {
  let out = '';
  let lineNo = startLine;
  let i = start + 1;
  while (i < text.length) {
    const char = text[i];
    if (char === quote) {
      let endLine = text.indexOf('\n', i + 1);
      if (endLine === -1) endLine = text.length;
      const trailingRaw = endLine > i + 1 && text[endLine - 1] === '\r'
        ? text.slice(i + 1, endLine - 1)
        : text.slice(i + 1, endLine);
      const nextPos = endLine < text.length ? endLine + 1 : text.length;
      const nextLine = lineNo + 1;
      if (!/^[ \t]*(?:#.*)?$/.test(trailingRaw)) {
        return {
          value: '',
          error: 'unexpected trailing characters after quoted dotenv value',
          errorLine: lineNo,
          nextPos,
          nextLine,
        };
      }
      return { value: out, error: null, errorLine: lineNo, nextPos, nextLine };
    }
    if (char === '\n') {
      lineNo += 1;
      out += char;
      i += 1;
      continue;
    }
    if (quote === '"' && char === '\\' && i + 1 < text.length) {
      i += 1;
      const escaped = text[i];
      if (escaped === 'n') out += '\n';
      else if (escaped === 'r') out += '\r';
      else if (escaped === 't') out += '\t';
      else {
        if (escaped === '\n') lineNo += 1;
        out += escaped;
      }
      i += 1;
      continue;
    }
    out += char;
    i += 1;
  }
  return {
    value: '',
    error: 'unterminated quoted dotenv value',
    errorLine: startLine,
    nextPos: text.length,
    nextLine: lineNo + 1,
  };
}

function stripInlineComment(value: string): string {
  for (let i = 0; i < value.length; i++) {
    if (value[i] === '#' && (i === 0 || /\s/.test(value[i - 1]))) {
      return value.slice(0, i);
    }
  }
  return value;
}
