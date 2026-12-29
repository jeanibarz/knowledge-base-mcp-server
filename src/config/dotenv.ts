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

export function parseDotEnvText(text: string, source = '.env'): DotEnvParseResult {
  const env: Record<string, string> = {};
  const errors: DotEnvParseError[] = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    const rawLine = lines[i];
    const trimmed = rawLine.trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;
    const exportMatch = /^export[ \t]+/.exec(trimmed);
    const withoutExport = exportMatch ? trimmed.slice(exportMatch[0].length) : trimmed;
    const eqIndex = withoutExport.indexOf('=');
    if (eqIndex <= 0) {
      errors.push({
        name: `line ${lineNo}`,
        status: 'error',
        kind: 'unknown',
        source,
        value: null,
        message: 'expected KEY=VALUE dotenv assignment',
      });
      continue;
    }
    const key = withoutExport.slice(0, eqIndex).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      const isSafeKeyLabel =
        /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/.test(key) &&
        !/^(?:sk-|gh[opusr]_|github_pat_|A3T[A-Z0-9]|AKIA|ASIA|AGPA|AIDA|AROA|AIPA|ANPA|AIza|xox[abprs]-|eyJ)/i.test(key);
      errors.push({
        name: `line ${lineNo}`,
        status: 'error',
        kind: 'unknown',
        source,
        value: null,
        message: isSafeKeyLabel ? `invalid dotenv key ${JSON.stringify(key)}` : 'invalid dotenv key',
      });
      continue;
    }
    env[key] = parseDotEnvValue(withoutExport.slice(eqIndex + 1));
  }
  return { env, errors };
}

function parseDotEnvValue(rawValue: string): string {
  const trimmed = rawValue.trimStart();
  if (trimmed.startsWith('"')) {
    return parseQuotedValue(trimmed, '"');
  }
  if (trimmed.startsWith("'")) {
    return parseQuotedValue(trimmed, "'");
  }
  return stripInlineComment(trimmed).trimEnd();
}

function parseQuotedValue(value: string, quote: '"' | "'"): string {
  let out = '';
  for (let i = 1; i < value.length; i++) {
    const char = value[i];
    if (char === quote) return out;
    if (quote === '"' && char === '\\' && i + 1 < value.length) {
      i += 1;
      const escaped = value[i];
      if (escaped === 'n') out += '\n';
      else if (escaped === 'r') out += '\r';
      else if (escaped === 't') out += '\t';
      else out += escaped;
      continue;
    }
    out += char;
  }
  return out;
}

function stripInlineComment(value: string): string {
  for (let i = 0; i < value.length; i++) {
    if (value[i] === '#' && (i === 0 || /\s/.test(value[i - 1]))) {
      return value.slice(0, i);
    }
  }
  return value;
}
