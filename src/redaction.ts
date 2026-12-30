export interface RedactionSummary {
  enabled: boolean;
  total: number;
  by_type: Record<string, number>;
}

export const REDACTION_PLACEHOLDER = '[REDACTED]';

export function maybeRedact(text: string, enabled: boolean): { text: string; summary: RedactionSummary } {
  if (!enabled) {
    return { text, summary: emptyRedactionSummary(false) };
  }
  return redactSecrets(text);
}

// Issue #1383 — chained secret keys (`token: pwd: <value>`,
// `password: token: <value>`): the outer key's bare value run swallows the
// inner key, so the real value behind it is never scanned.
//
// Design, order-independent by construction. `redactSecrets` runs main's rules
// unchanged and in main's order. Around them:
//   1. BEFORE the rules, `collectChainValues` scans the ORIGINAL text for chains
//      of two or more secret-keyword keys and collects the value behind each.
//   2. `maskCollectedValues` replaces those exact values with collision-free
//      inert sentinels (chosen not to appear anywhere in `input`) so a rule
//      cannot partially rewrite the inside of a collected secret and make the
//      later exact match miss it.
//   3. During the rules, single-line rules keep any single chain sentinel
//      they replace alive (swapping the inserted `[REDACTED]` back to that
//      sentinel) so no earlier rule can clobber a sentinel before the
//      multi-token `ssh_private_key` rule runs in its original position.
//      `ssh_private_key` matches over a view where only those inserted
//      sentinels are temporarily expanded back to their original text (#1435),
//      so a masked header or body line cannot break a spanning PEM match; any
//      sentinel touched by a match is redacted whole.
//   4. AFTER the rules, remaining sentinels become `[REDACTED]`;
//      `redactCollectedValues` then makes one fallback pass for any token or
//      quoted phrase equal to a collected value.
// Invariant: collision-free masking preserves single-line rule parity with
// `origin/main` (including closing quotes on `json_secret` / `dotenv_secret` /
// `key_value_secret`), `ssh_private_key` still sees unmasked multi-token blocks
// in its original position, and the final pass only ever replaces text with
// `[REDACTED]`. Thus the output cannot reveal anything the original rules
// redacted, whatever the surrounding text (headers, env lines, Bearer/PEM
// blocks, glued prefixes) does to the chain.
//
// The scan and replacement passes are linear: one scan consuming each key
// element once with a sticky regex (identifier repetitions are bounded by
// `{0,63}`, #1348), then tokenizing passes with Set lookups.
const CHAIN_KEY_SOURCE =
  String.raw`\b[A-Za-z0-9_]{0,63}(?:token|pwd|api[_-]?key|client[_-]?secret|private[_-]?key|password|passwd|secret|cookie)[A-Za-z0-9_]{0,63}\s*[:=]\s*`;
const CHAIN_KEY_FIND = new RegExp(CHAIN_KEY_SOURCE, 'gi');
const CHAIN_KEY_NEXT = new RegExp(CHAIN_KEY_SOURCE, 'iy');
const CHAIN_QUOTED_VALUE = /(["'])(?:\\.|(?!\1)[^\\\r\n])+\1/y;
const CHAIN_BARE_VALUE = /[^\s'",}]+/y;
// A collected value is redacted wherever it recurs, so it must look like a
// credential: >= 8 characters with a letter and a digit (bare), or >= 8 inner
// characters (quoted). Short or wordlike values (`true`, `null`, `main`) fail
// this and are left exactly as the original rules leave them.
const MIN_CHAIN_VALUE_LENGTH = 8;
const hasCredentialShape = (value: string): boolean =>
  value.length >= MIN_CHAIN_VALUE_LENGTH && /[A-Za-z]/.test(value) && /\d/.test(value);

interface CollectedChainValues {
  doubleQuoted: Set<string>;
  singleQuoted: Set<string>;
  bare: Set<string>;
}

function collectChainValues(input: string): CollectedChainValues {
  const values: CollectedChainValues = {
    doubleQuoted: new Set<string>(),
    singleQuoted: new Set<string>(),
    bare: new Set<string>(),
  };
  let pos = 0;
  while (pos <= input.length) {
    CHAIN_KEY_FIND.lastIndex = pos;
    const first = CHAIN_KEY_FIND.exec(input);
    if (!first) break;
    let end = first.index + first[0].length;
    let keys = 1;
    for (;;) {
      CHAIN_KEY_NEXT.lastIndex = end;
      const next = CHAIN_KEY_NEXT.exec(input);
      if (!next) break;
      keys++;
      end += next[0].length;
    }
    pos = end;
    if (keys < 2) continue;

    CHAIN_QUOTED_VALUE.lastIndex = end;
    const quoted = CHAIN_QUOTED_VALUE.exec(input);
    if (quoted) {
      // Quoted values qualify on their inner text alone; skip the bare placeholder.
      const inner = quoted[0].slice(1, -1);
      if (inner.length >= MIN_CHAIN_VALUE_LENGTH && inner !== REDACTION_PLACEHOLDER) {
        if (quoted[1] === '"') values.doubleQuoted.add(quoted[0]);
        else values.singleQuoted.add(quoted[0]);
      }
      pos = end + quoted[0].length;
      continue;
    }
    CHAIN_BARE_VALUE.lastIndex = end;
    const bare = CHAIN_BARE_VALUE.exec(input)?.[0];
    if (bare === undefined || bare === REDACTION_PLACEHOLDER) continue;
    if (!hasCredentialShape(bare)) continue;
    values.bare.add(bare);
    pos = end + bare.length;
  }
  return values;
}

const BARE_VALUE_TOKEN = /[^\s'",}]+/g;

function findUnescapedQuote(input: string, quote: '"' | "'", start: number): number {
  let pos = start;
  while (pos < input.length) {
    const idx = input.indexOf(quote, pos);
    if (idx === -1) return -1;
    let backslashes = 0;
    for (let i = idx - 1; i >= start && input.charCodeAt(i) === 92; i--) {
      backslashes++;
    }
    if (backslashes % 2 === 0) return idx;
    pos = idx + 1;
  }
  return -1;
}

function replaceQuotedChainValues(
  input: string,
  quote: '"' | "'",
  values: ReadonlySet<string>,
  replacementFor: (candidate: string) => string = () => REDACTION_PLACEHOLDER,
): { text: string; count: number } {
  if (values.size === 0) return { text: input, count: 0 };
  let out = '';
  let count = 0;
  let lastCopied = 0;
  let pos = 0;
  while (pos < input.length) {
    const open = input.indexOf(quote, pos);
    if (open === -1) break;
    const close = findUnescapedQuote(input, quote, open + 1);
    if (close === -1) break;
    const candidate = input.slice(open, close + 1);
    if (!candidate.includes('\n') && !candidate.includes('\r') && values.has(candidate)) {
      out += input.slice(lastCopied, open);
      out += `${quote}${replacementFor(candidate)}${quote}`;
      count++;
      lastCopied = close + 1;
      pos = close + 1;
    } else {
      // Retry `close` as the next opening delimiter so an unpaired same-delimiter
      // quote or apostrophe (`user's ... 'secret'`, `12" ... "secret"`) cannot
      // swallow a quoted secret. Every delimiter is visited at most twice -> O(N).
      pos = close;
    }
  }
  if (count === 0) return { text: input, count: 0 };
  return { text: out + input.slice(lastCopied), count };
}

function replaceBareChainValues(
  input: string,
  values: ReadonlySet<string>,
  replacementFor: (token: string) => string = () => REDACTION_PLACEHOLDER,
): { text: string; count: number } {
  if (values.size === 0) return { text: input, count: 0 };
  let count = 0;
  const text = input.replace(BARE_VALUE_TOKEN, (token: string) => {
    if (!values.has(token)) return token;
    count++;
    return replacementFor(token);
  });
  return { text, count };
}

function transformCollectedValues(
  input: string,
  values: CollectedChainValues,
  replacementFor: (token: string) => string,
): { text: string; count: number } {
  let text = input;
  let count = 0;
  // Separate passes by delimiter so a surrounding quoted string (JSON value,
  // prose in quotes, or unpaired same/opposite-delimiter quotes/apostrophes)
  // cannot swallow and hide an inner chain secret.
  const dq = replaceQuotedChainValues(text, '"', values.doubleQuoted, replacementFor);
  text = dq.text;
  count += dq.count;
  const sq = replaceQuotedChainValues(text, "'", values.singleQuoted, replacementFor);
  text = sq.text;
  count += sq.count;
  const bare = replaceBareChainValues(text, values.bare, replacementFor);
  text = bare.text;
  count += bare.count;
  return { text, count };
}

function redactCollectedValues(
  output: string,
  values: CollectedChainValues,
): { text: string; count: number } {
  return transformCollectedValues(output, values, () => REDACTION_PLACEHOLDER);
}

const PEM_BEGIN_SOURCE = '-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----';
const PEM_END_SOURCE = '-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----';
const PEM_BEGIN_RE = new RegExp(PEM_BEGIN_SOURCE);
const PEM_TOKEN_RE = new RegExp(`(${PEM_BEGIN_SOURCE})|(${PEM_END_SOURCE})`, 'g');
// Support encrypted PEM headers (`Proc-Type:` / `DEK-Info:`) plus optional
// indentation and markdown blockquote prefixes on truncated PEM bodies (#1501).
const PEM_LINE_PREFIX = String.raw`[ \t]*(?:>[ \t]?)*`;
const PEM_HEADER_LINE = String.raw`(?:\r\n|\r|\n)${PEM_LINE_PREFIX}(?:Proc-Type|DEK-Info)[ \t]*:[^\r\n]*`;
const PEM_BASE64_LINE = String.raw`(?:\r\n|\r|\n)${PEM_LINE_PREFIX}[A-Za-z0-9+/=]{16,}`;
const PEM_TRUNCATED_BODY_RE = new RegExp(
  `[ \t]*(?:(?:${PEM_HEADER_LINE})+(?:(?:\\r\\n|\\r|\\n)${PEM_LINE_PREFIX}(?=[\\r\\n]|$))*(?:${PEM_BASE64_LINE})*|(?:${PEM_BASE64_LINE})+)`,
  'y',
);

const SECRET_KEY_CORE =
  String.raw`(?:(?:api|access|refresh|auth|session)[_-]?token|api[_-]?key|client[_-]?secret|private[_-]?key|password|passwd|secret|cookie|token|pwd|authorization)`;
// Bounded hyphen-delimited suffix whitelist matching secret-scanner.ts so
// hyphenated secret keys (e.g. api-key-prod, password-backup) redact without
// broadening to non-secret identifiers (#1590).
const KV_HYPHEN_SUFFIX =
  String.raw`(?:(?:access|signing|encryption|master|session|auth|api)[_-]?key|key[_-]?(?:base|val(?:ue)?)|val(?:ue)?|key|secret|token|raw|b64|base64|hex|pem|prod|dev|staging|stage|test|live|local|primary|secondary|old|new|current|next|backup|v?\d+)`;
const NESTED_JSON_SECRET_PREFIX_RE = new RegExp(
  String.raw`((\\{7}|\\{3}|\\)"[A-Za-z0-9_-]{0,63}${SECRET_KEY_CORE}[A-Za-z0-9_-]{0,63}\2"\s*:\s*\2")`,
  'gi',
);
const YAML_BLOCK_HEADER_RE = new RegExp(
  String.raw`^([ \t]*(?:-[ \t]+)?)[A-Za-z0-9_.-]{0,63}${SECRET_KEY_CORE}[A-Za-z0-9_.-]{0,63}[ \t]*:[ \t]*([|>](?:[+-][1-9]?|[1-9][+-]?)?)[ \t]*(?:#[^\r\n]*)?$`,
  'i',
);
const YAML_INDICATOR_RE = /^[|>](?:[+-][1-9]?|[1-9][+-]?)?$/;
const MULTILINE_QUOTED_KV_RE = new RegExp(
  String.raw`\b([A-Za-z0-9_]{0,63}(?:(?:api|access|refresh|auth|session)[_-]?token|api[_-]?key|client[_-]?secret|private[_-]?key|password|passwd|secret|cookie|token|pwd)[A-Za-z0-9_]{0,63}\s*[:=]\s*)(["'])`,
  'gi',
);

// Scan JSON-escaped secret payloads (`{\"api_key\":\"...\"}`) linearly at
// escaping depths 1, 2, and 3 (backslash runs of length 1, 3, or 7).
function redactNestedJsonSecrets(
  input: string,
  preserveSentinel: (match: string, replacement: string) => string,
): { text: string; count: number } {
  NESTED_JSON_SECRET_PREFIX_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  let out = '';
  let lastCopied = 0;
  let count = 0;
  while ((match = NESTED_JSON_SECRET_PREFIX_RE.exec(input)) !== null) {
    const prefix = match[1];
    const bs = match[2].length;
    const valStart = match.index + prefix.length;
    let idx = valStart;
    let closeQuoteStart = -1;
    let closeQuoteEnd = -1;
    while (idx < input.length) {
      const ch = input.charCodeAt(idx);
      if (ch === 10 || ch === 13) break;
      if (ch === 34 /* '"' */) {
        let backslashes = 0;
        for (let b = idx - 1; b >= valStart && input.charCodeAt(b) === 92; b--) {
          backslashes++;
        }
        if (backslashes < bs) break;
        if ((backslashes - bs) % (2 * (bs + 1)) === 0) {
          closeQuoteStart = idx - bs;
          closeQuoteEnd = idx + 1;
          break;
        }
      }
      idx++;
    }
    if (closeQuoteStart <= valStart) continue;
    const value = input.slice(valStart, closeQuoteStart);
    if (value === REDACTION_PLACEHOLDER) {
      NESTED_JSON_SECRET_PREFIX_RE.lastIndex = closeQuoteEnd;
      continue;
    }
    const closeQuote = input.slice(closeQuoteStart, closeQuoteEnd);
    const fullMatch = input.slice(match.index, closeQuoteEnd);
    const rawReplacement = `${prefix}${REDACTION_PLACEHOLDER}${closeQuote}`;
    out += input.slice(lastCopied, match.index);
    out += preserveSentinel(fullMatch, rawReplacement);
    lastCopied = closeQuoteEnd;
    count++;
    NESTED_JSON_SECRET_PREFIX_RE.lastIndex = closeQuoteEnd;
  }
  if (count === 0) return { text: input, count: 0 };
  return { text: out + input.slice(lastCopied), count };
}

function lineIndentLength(line: string): number {
  let i = 0;
  while (i < line.length) {
    const ch = line.charCodeAt(i);
    if (ch !== 32 && ch !== 9) break;
    i++;
  }
  return i;
}

function isYamlBlockScalarHeader(fullText: string, valueOffset: number, bareValue: string): boolean {
  if (!YAML_INDICATOR_RE.test(bareValue)) return false;
  const lineStart = fullText.lastIndexOf('\n', Math.max(0, valueOffset - 1)) + 1;
  const lineEndRaw = fullText.indexOf('\n', valueOffset);
  if (lineEndRaw === -1) return false;
  const lineEnd = lineEndRaw > lineStart && fullText.charCodeAt(lineEndRaw - 1) === 13
    ? lineEndRaw - 1
    : lineEndRaw;
  const headerLine = fullText.slice(lineStart, lineEnd);
  if (!YAML_BLOCK_HEADER_RE.test(headerLine)) return false;
  const baseIndent = lineIndentLength(headerLine);
  let pos = lineEndRaw + 1;
  while (pos < fullText.length) {
    const nextEndRaw = fullText.indexOf('\n', pos);
    const nextEnd = nextEndRaw === -1 ? fullText.length : nextEndRaw;
    const contentEnd = nextEnd > pos && fullText.charCodeAt(nextEnd - 1) === 13 ? nextEnd - 1 : nextEnd;
    const line = fullText.slice(pos, contentEnd);
    if (line.trim() !== '') {
      return lineIndentLength(line) > baseIndent;
    }
    if (nextEndRaw === -1) break;
    pos = nextEndRaw + 1;
  }
  return false;
}

// Collapse YAML literal/folded block scalars (`password: |` / `password: >`)
// and their indented continuation lines into `[REDACTED]` (#1501). Runs after
// PEM_BLOCK_RE so single-line rules keep line counts intact for #1456.
function redactYamlBlockScalars(input: string): { text: string; count: number } {
  if (!input.includes('|') && !input.includes('>')) return { text: input, count: 0 };
  const rawLines = input.split('\n');
  const out: string[] = [];
  let count = 0;
  let i = 0;
  while (i < rawLines.length) {
    const rawLine = rawLines[i];
    const hasCr = rawLine.endsWith('\r');
    const line = hasCr ? rawLine.slice(0, -1) : rawLine;
    const headerMatch = YAML_BLOCK_HEADER_RE.exec(line);
    if (headerMatch === null) {
      out.push(rawLine);
      i++;
      continue;
    }
    const baseIndent = lineIndentLength(line);
    let lastContentIdx = -1;
    let j = i + 1;
    while (j < rawLines.length) {
      const nextRaw = rawLines[j];
      const nextLine = nextRaw.endsWith('\r') ? nextRaw.slice(0, -1) : nextRaw;
      if (nextLine.trim() === '') {
        j++;
        continue;
      }
      if (lineIndentLength(nextLine) > baseIndent) {
        lastContentIdx = j;
        j++;
        continue;
      }
      break;
    }
    if (lastContentIdx === -1) {
      out.push(rawLine);
      i++;
      continue;
    }
    const indicatorIdx = line.indexOf(headerMatch[2], line.indexOf(':'));
    const prefix = line.slice(0, indicatorIdx);
    const tailCr = rawLines[lastContentIdx].endsWith('\r') ? '\r' : '';
    out.push(`${prefix}${REDACTION_PLACEHOLDER}${tailCr}`);
    count++;
    i = lastContentIdx + 1;
  }
  if (count === 0) return { text: input, count: 0 };
  return { text: out.join('\n'), count };
}

// Redact unclosed or multiline quoted `key_value_secret` assignments
// (e.g. `password: "line1\nSECRET"`), stopping at an unescaped closing quote,
// a blank line, or EOF (#1501). Runs after single-line rules and PEM_BLOCK_RE.
function redactMultilineQuotedKeyValues(input: string): { text: string; count: number } {
  MULTILINE_QUOTED_KV_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  let out = '';
  let lastCopied = 0;
  let count = 0;
  while ((match = MULTILINE_QUOTED_KV_RE.exec(input)) !== null) {
    const prefix = match[1];
    const quote = match[2];
    const valStart = match.index + match[0].length;
    if (valStart >= input.length || input[valStart] === quote) continue;
    let idx = valStart;
    let sawNewline = false;
    let valEnd = input.length;
    let closingQuote = '';
    while (idx < input.length) {
      const ch = input[idx];
      if (ch === '\\') {
        idx += idx + 1 < input.length ? 2 : 1;
        continue;
      }
      if (ch === quote) {
        valEnd = idx;
        closingQuote = quote;
        break;
      }
      if (ch === '\n' || ch === '\r') {
        const afterEol = ch === '\r' && input[idx + 1] === '\n' ? idx + 2 : idx + 1;
        let probe = afterEol;
        while (probe < input.length && (input[probe] === ' ' || input[probe] === '\t')) probe++;
        if (probe < input.length && (input[probe] === '\n' || input[probe] === '\r')) {
          valEnd = idx;
          break;
        }
        sawNewline = true;
        idx = afterEol;
        continue;
      }
      idx++;
    }
    const value = input.slice(valStart, valEnd);
    const isUnclosedSingleLine = closingQuote === '' && !sawNewline && value.length > 0;
    if (!sawNewline && !isUnclosedSingleLine) continue;
    if (value === '' || value === REDACTION_PLACEHOLDER) {
      MULTILINE_QUOTED_KV_RE.lastIndex = valEnd + closingQuote.length;
      continue;
    }
    out += input.slice(lastCopied, match.index);
    out += `${prefix}${quote}${REDACTION_PLACEHOLDER}${closingQuote}`;
    lastCopied = valEnd + closingQuote.length;
    count++;
    MULTILINE_QUOTED_KV_RE.lastIndex = lastCopied;
  }
  if (count === 0) return { text: input, count: 0 };
  return { text: out + input.slice(lastCopied), count };
}

// Linear-time PEM block scanner (#1500). Replaces the backtracking
// `BEGIN(?:[\s\S]*?END|(?:\r?\n[A-Za-z0-9+/=]{16,})+)` regex, which degenerated
// to O(N^2) on repeated unclosed BEGIN headers with no END marker.
function findPemBlockRanges(text: string): Array<{ start: number; end: number }> {
  const tokens: Array<{ kind: 'begin' | 'end'; start: number; end: number }> = [];
  PEM_TOKEN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = PEM_TOKEN_RE.exec(text)) !== null) {
    tokens.push({
      kind: match[1] !== undefined ? 'begin' : 'end',
      start: match.index,
      end: match.index + match[0].length,
    });
  }
  if (tokens.length === 0) return [];

  const ranges: Array<{ start: number; end: number }> = [];
  let endCursor = 0;
  let tokenIdx = 0;
  while (tokenIdx < tokens.length) {
    const token = tokens[tokenIdx];
    tokenIdx++;
    if (token.kind !== 'begin') continue;

    while (endCursor < tokens.length && (tokens[endCursor].kind !== 'end' || tokens[endCursor].start < token.end)) {
      endCursor++;
    }
    if (endCursor < tokens.length) {
      const endToken = tokens[endCursor];
      ranges.push({ start: token.start, end: endToken.end });
      while (tokenIdx < tokens.length && tokens[tokenIdx].start < endToken.end) {
        tokenIdx++;
      }
      endCursor++;
      continue;
    }

    PEM_TRUNCATED_BODY_RE.lastIndex = token.end;
    const bodyMatch = PEM_TRUNCATED_BODY_RE.exec(text);
    if (bodyMatch !== null) {
      const matchEnd = token.end + bodyMatch[0].length;
      ranges.push({ start: token.start, end: matchEnd });
      while (tokenIdx < tokens.length && tokens[tokenIdx].start < matchEnd) {
        tokenIdx++;
      }
    }
  }
  return ranges;
}

function chooseCollisionFreeSentinelPrefix(input: string): string {
  const base = '\u0000kb-chain-value-';
  const first = input.indexOf(base);
  if (first === -1) return base;
  // Single O(n) pass collecting numeric tags that immediately follow `base` as
  // `<digits>-`. Capping tag length keeps memory and prefix size bounded even
  // on adversarial input containing `base` followed by millions of characters.
  const seenTags = new Set<string>();
  let pos = first;
  while (pos !== -1) {
    let end = pos + base.length;
    const tagStart = end;
    while (end < input.length && end - tagStart <= 10) {
      const code = input.charCodeAt(end);
      if (code < 48 || code > 57) break;
      end++;
    }
    if (end > tagStart && end - tagStart <= 10 && input.charCodeAt(end) === 45 /* '-' */) {
      seenTags.add(input.slice(tagStart, end));
    }
    pos = input.indexOf(base, pos + base.length);
  }
  let tag = 0;
  while (seenTags.has(String(tag))) tag++;
  return `${base}${tag}-`;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function findTrailingUnclosedPemBegin(line: string): string | null {
  let lastBegin: { header: string; index: number } | null = null;
  let lastEndIndex = -1;
  PEM_TOKEN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = PEM_TOKEN_RE.exec(line)) !== null) {
    if (match[1] !== undefined) {
      lastBegin = { header: match[1], index: match.index };
    } else {
      lastEndIndex = match.index;
    }
  }
  if (lastBegin !== null && lastBegin.index > lastEndIndex) {
    return lastBegin.header;
  }
  return null;
}

function attachConsumedPemContinuations(
  originalText: string,
  currentText: string,
  chainOriginals: ReadonlyMap<string, string>,
  chainSentinelPrefix: string,
): {
  text: string;
  continuations: ReadonlyMap<string, string>;
  continuationPrefix: string;
} {
  const emptyContinuations = new Map<string, string>();
  if (!PEM_BEGIN_RE.test(originalText)) {
    return { text: currentText, continuations: emptyContinuations, continuationPrefix: '' };
  }
  const origLines = originalText.split('\n');
  const currLines = currentText.split('\n');
  if (origLines.length !== currLines.length) {
    return { text: currentText, continuations: emptyContinuations, continuationPrefix: '' };
  }

  const sentinelPattern =
    chainOriginals.size > 0
      ? new RegExp(`${escapeRegExp(chainSentinelPrefix)}\\d+\\u0000`, 'g')
      : null;
  const hasPreservedPemSentinel = (line: string): boolean => {
    if (sentinelPattern === null) return false;
    sentinelPattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = sentinelPattern.exec(line)) !== null) {
      const orig = chainOriginals.get(match[0]);
      if (orig !== undefined && PEM_BEGIN_RE.test(orig)) return true;
    }
    return false;
  };

  const continuations = new Map<string, string>();
  let continuationPrefix = '';
  let changed = false;
  for (let i = 0; i < origLines.length - 1; i++) {
    const header = findTrailingUnclosedPemBegin(origLines[i]);
    if (header === null) continue;
    const currLine = currLines[i];
    if (findTrailingUnclosedPemBegin(currLine) !== null) continue;
    if (hasPreservedPemSentinel(currLine)) continue;
    if (continuationPrefix === '') {
      continuationPrefix = chooseCollisionFreeSentinelPrefix(`${originalText}\n${currentText}`);
    }
    // Distinct suffix (`p<N>`) keeps continuation sentinels disjoint from
    // chain sentinels (`<N>`). Unconsumed markers are stripped back to `''`.
    const marker = `${continuationPrefix}p${continuations.size}\u0000`;
    continuations.set(marker, `${header}\n`);
    currLines[i + 1] = `${marker}${currLines[i + 1]}`;
    changed = true;
  }

  if (!changed) {
    return { text: currentText, continuations: emptyContinuations, continuationPrefix: '' };
  }
  return { text: currLines.join('\n'), continuations, continuationPrefix };
}

function maskCollectedValues(
  input: string,
  values: CollectedChainValues,
): {
  text: string;
  count: number;
  masks: ReadonlyMap<string, string>;
  originals: ReadonlyMap<string, string>;
  sentinelPrefix: string;
} {
  const masks = new Map<string, string>();
  const originals = new Map<string, string>();
  if (
    values.doubleQuoted.size === 0 &&
    values.singleQuoted.size === 0 &&
    values.bare.size === 0
  ) {
    return { text: input, count: 0, masks, originals, sentinelPrefix: '' };
  }
  const sentinelPrefix = chooseCollisionFreeSentinelPrefix(input);
  const maskByValue = new Map<string, string>();
  const replacementFor = (value: string): string => {
    let mask = maskByValue.get(value);
    if (mask === undefined) {
      mask = `${sentinelPrefix}${maskByValue.size}\u0000`;
      maskByValue.set(value, mask);
      masks.set(mask, REDACTION_PLACEHOLDER);
      const original =
        (value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))
          ? value.slice(1, -1)
          : value;
      originals.set(mask, original);
    }
    return mask;
  };
  const transformed = transformCollectedValues(input, values, replacementFor);
  return { ...transformed, masks, originals, sentinelPrefix };
}

function redactSpanRuleWithOriginals(
  input: string,
  findRanges: (text: string) => Array<{ start: number; end: number }>,
  originals: ReadonlyMap<string, string>,
  sentinelPattern: RegExp | null,
): { text: string; count: number } {
  if (originals.size === 0 || sentinelPattern === null) {
    const directRanges = findRanges(input);
    if (directRanges.length === 0) return { text: input, count: 0 };
    let out = '';
    let cursor = 0;
    for (const range of directRanges) {
      out += input.slice(cursor, range.start);
      out += REDACTION_PLACEHOLDER;
      cursor = range.end;
    }
    out += input.slice(cursor);
    return { text: out, count: directRanges.length };
  }

  // Expand only this call's collision-free sentinels back to their original
  // text for matching, tracking how each expanded offset maps back.
  // Note (#1456): if a collected chain value itself equals
  // `-----END PRIVATE KEY-----` inside a real PEM block, expanding it back
  // lets the first-END scan stop at that inner marker. That is intentional
  // parity with `origin/main` (which sees the unmasked text and stops at the
  // same position); chain masking must not widen or narrow `ssh_private_key`
  // relative to `origin/main`.
  interface SpanMap {
    expStart: number;
    expEnd: number;
    origStart: number;
    origEnd: number;
    isSentinel: boolean;
  }
  sentinelPattern.lastIndex = 0;
  const spans: SpanMap[] = [];
  let expanded = '';
  let inputPos = 0;
  let sentinel: RegExpExecArray | null;
  while ((sentinel = sentinelPattern.exec(input)) !== null) {
    const orig = originals.get(sentinel[0]);
    if (orig === undefined) continue;
    if (sentinel.index > inputPos) {
      const literal = input.slice(inputPos, sentinel.index);
      spans.push({
        expStart: expanded.length,
        expEnd: expanded.length + literal.length,
        origStart: inputPos,
        origEnd: sentinel.index,
        isSentinel: false,
      });
      expanded += literal;
    }
    spans.push({
      expStart: expanded.length,
      expEnd: expanded.length + orig.length,
      origStart: sentinel.index,
      origEnd: sentinel.index + sentinel[0].length,
      isSentinel: true,
    });
    expanded += orig;
    inputPos = sentinel.index + sentinel[0].length;
  }
  if (inputPos < input.length) {
    const tail = input.slice(inputPos);
    spans.push({
      expStart: expanded.length,
      expEnd: expanded.length + tail.length,
      origStart: inputPos,
      origEnd: input.length,
      isSentinel: false,
    });
    expanded += tail;
  }

  // Monotonic cursor keeps offset mapping strictly linear across all matches.
  let spanCursor = 0;
  const mapOffset = (expOffset: number, side: 'start' | 'end'): number => {
    while (spanCursor < spans.length) {
      const span = spans[spanCursor];
      if (side === 'start') {
        if (expOffset < span.expEnd) {
          return span.isSentinel ? span.origStart : span.origStart + (expOffset - span.expStart);
        }
      } else if (expOffset <= span.expEnd) {
        return span.isSentinel ? span.origEnd : span.origStart + (expOffset - span.expStart);
      }
      spanCursor++;
    }
    return input.length;
  };

  const expandedRanges = findRanges(expanded);
  const ranges: Array<{ start: number; end: number }> = [];
  for (const rawRange of expandedRanges) {
    const start = mapOffset(rawRange.start, 'start');
    const end = mapOffset(rawRange.end, 'end');
    const last = ranges[ranges.length - 1];
    if (last !== undefined && start <= last.end) {
      if (end > last.end) last.end = end;
    } else {
      ranges.push({ start, end });
    }
  }
  if (ranges.length === 0) return { text: input, count: 0 };

  let out = '';
  let cursor = 0;
  for (const range of ranges) {
    out += input.slice(cursor, range.start);
    out += REDACTION_PLACEHOLDER;
    cursor = range.end;
  }
  out += input.slice(cursor);
  return { text: out, count: expandedRanges.length };
}

function restoreMaskedChainValues(output: string, masks: ReadonlyMap<string, string>): string {
  let text = output;
  for (const [mask, replacement] of masks) {
    text = text.split(mask).join(replacement);
  }
  return text;
}

export function redactSecrets(input: string): { text: string; summary: RedactionSummary } {
  const chainValues = collectChainValues(input);
  const masked = maskCollectedValues(input, chainValues);
  let text = masked.text;
  const byType: Record<string, number> = {};

  const sentinelPattern =
    masked.originals.size > 0
      ? new RegExp(`${escapeRegExp(masked.sentinelPrefix)}\\d+\\u0000`, 'g')
      : null;

  const preserveSentinel = (match: string, replacement: string): string => {
    if (sentinelPattern === null || match === replacement) return replacement;
    if (match.includes(REDACTION_PLACEHOLDER) || !replacement.includes(REDACTION_PLACEHOLDER)) {
      return replacement;
    }
    const found = match.match(sentinelPattern);
    if (found === null) return replacement;
    const dropped = [...new Set(found)].filter(
      (tok) => masked.originals.has(tok) && !replacement.includes(tok),
    );
    if (dropped.length !== 1) return replacement;
    // Keep the sentinel alive so `ssh_private_key` can still expand it; if no
    // PEM rule consumes it, `restoreMaskedChainValues` turns it into [REDACTED].
    return replacement.replace(REDACTION_PLACEHOLDER, dropped[0]);
  };

  const apply = (
    type: string,
    pattern: RegExp,
    replacer: (...args: string[]) => string,
  ): void => {
    let count = 0;
    text = text.replace(pattern, (...args: string[]) => {
      const replacement = replacer(...args);
      if (replacement !== args[0]) count++;
      return preserveSentinel(args[0], replacement);
    });
    if (count > 0) byType[type] = (byType[type] ?? 0) + count;
  };

  // Issue #1348 — every ambiguous `*`/`+` identifier segment below is bounded
  // (`{0,30}`/`{0,63}`/`{1,64}`/`{1,255}`). Unbounded versions degenerated to
  // O(N²) on near-match runs ("a-" x25000 stalled ~3.8s); bounded, each start
  // position costs O(1) and redaction stays linear.
  apply(
    'credential_url',
    // Issue #1348 — only the scheme is bounded: `a-`×N stalls came from
    // unbounded scheme backtracking before a missing `://`. Userinfo and
    // password stay unbounded because `@` is mandatory and both classes
    // exclude `/`, so adversarial runs still terminate quickly — and a
    // long password (300+ chars) must keep redacting as on main.
    // Issue #1592 — allow empty username per RFC 3986 (`redis://:pass@host`).
    /\b([a-z][a-z0-9+.-]{0,30}:\/\/)([^/\s:@]*):([^/\s@]+)@/gi,
    (_match, scheme) => `${scheme}${REDACTION_PLACEHOLDER}@`,
  );
  apply(
    'authorization_header',
    // Preserve outer quotes when tokens are quoted (e.g. Authorization: Bearer "..."),
    // matching secret-scanner.ts (#1606).
    /\b(Authorization\s*:\s*(?:Bearer|Basic|Token)\s+)(?:(["'])((?:\\.|(?!\2)[^\\\r\n])+)\2|([^\s"'`,;]+))/gi,
    (_match, prefix, quote) =>
      quote
        ? `${prefix}${quote}${REDACTION_PLACEHOLDER}${quote}`
        : `${prefix}${REDACTION_PLACEHOLDER}`,
  );
  apply(
    'cookie_header',
    /^([ \t]*(?:Cookie|Set-Cookie)\s*:\s*)[^\r\n]+/gim,
    (_match, prefix) => `${prefix}${REDACTION_PLACEHOLDER}`,
  );
  apply(
    'cookie_header',
    // Quoted inline Cookie/Set-Cookie headers (e.g. `curl -H "Cookie: a=1; session=..."`).
    // Unquoted mid-line prose (`see Cookie: session=abc`) stays outside `cookie_header`.
    /((?<delim>\\"|["'])(?:Cookie|Set-Cookie)[ \t]*:[ \t]*)(?![ \t]*\[REDACTED\][ \t]*\k<delim>)((?:(?!\k<delim>)(?:\\.|[^\\\r\n]))+)(?=\k<delim>)/gi,
    (_match, prefix) => `${prefix}${REDACTION_PLACEHOLDER}`,
  );
  apply(
    'json_secret',
    /("[A-Za-z0-9_-]{0,63}(?:(?:api|access|refresh|auth|session)[_-]?token|api[_-]?key|client[_-]?secret|private[_-]?key|password|passwd|secret|cookie|token|pwd|authorization)[A-Za-z0-9_-]{0,63}"\s*:\s*")((?:\\.|[^"\\\r\n])+)(")/gi,
    (_match, prefix, _value, suffix) => `${prefix}${REDACTION_PLACEHOLDER}${suffix}`,
  );
  const nestedJson = redactNestedJsonSecrets(text, preserveSentinel);
  text = nestedJson.text;
  if (nestedJson.count > 0) byType.json_secret = (byType.json_secret ?? 0) + nestedJson.count;
  apply(
    'dotenv_secret',
    // The identifier prefix stays mandatory so `api_key=…`-style bare names
    // keep the narrower key_value_secret whitespace-stop rather than eating
    // a whole line. The value keeps the original quote-aware, line-anchored
    // semantics while handling escaped quotes and unquoted values that
    // contain quote characters (#1501).
    /^([ \t]*(?:export\s+)?[A-Za-z_][A-Za-z0-9_]{0,63}(?:API_KEY|ACCESS_TOKEN|AUTH_TOKEN|REFRESH_TOKEN|SESSION_TOKEN|PRIVATE_KEY|CLIENT_SECRET|SECRET|PASSWORD|PASSWD|COOKIE)[A-Za-z0-9_]{0,63}[^\S\r\n]*=[^\S\r\n]*)(?:(['"])((?:\\.|(?!\2)[^\\\r\n])+)\2(?=[^\S\r\n]*(?:\r?$))|(?=\S)(?!(?:['"]{2}[^\S\r\n]*(?:\r?$)|\[REDACTED\][^\S\r\n]*(?:\r?$)))([^\r\n]+))/gim,
    (_match, prefix, quote) =>
      quote ? `${prefix}${quote}${REDACTION_PLACEHOLDER}${quote}` : `${prefix}${REDACTION_PLACEHOLDER}`,
  );
  apply(
    'dotenv_secret',
    // Issue #1348/#1501 — `token`/`pwd` join the keyword list with an *optional*
    // identifier prefix so bare `TOKEN=…`/`PWD=…` lines are scrubbed too.
    // Because both words are common prose (`MAX_TOKENS=512`, `PWD=/home/x`),
    // the credential-shape gate (≥8 chars with a letter and a digit) MUST stay
    // in the regex so a non-credential line like `token=\n  token=` fails
    // without consuming the next line's `token=` assignment.
    /^([ \t]*(?:export\s+)?(?:[A-Za-z_][A-Za-z0-9_]{0,63})?(?:TOKEN|PWD)[A-Za-z0-9_]{0,63}[^\S\r\n]*=[^\S\r\n]*)(?:(['"])(?=(?:\\.|(?!\2)[^\\\r\n]){8,})(?=(?:\\.|(?!\2)[^\\\r\n])*[A-Za-z])(?=(?:\\.|(?!\2)[^\\\r\n])*[0-9])((?:\\.|(?!\2)[^\\\r\n])+)\2(?=[^\S\r\n]*(?:\r?$))|(?=\S)(?!(?:['"]{2}[^\S\r\n]*(?:\r?$)|\[REDACTED\][^\S\r\n]*(?:\r?$)))(?=[^\r\n]{8,})(?=[^\r\n]*[A-Za-z])(?=[^\r\n]*[0-9])([^\r\n]+))/gim,
    (_match, prefix, quote) =>
      quote
        ? `${prefix}${quote}${REDACTION_PLACEHOLDER}${quote}`
        : `${prefix}${REDACTION_PLACEHOLDER}`,
  );
  apply(
    'dotenv_secret',
    // Case-sensitive bare ALL_CAPS dotenv secret assignments (#1563, #1572).
    // Keeping this separate from the case-insensitive prefixed rule avoids
    // swallowing trailing prose on lowercase `password=...` / `api_key=...` lines.
    /^([ \t]*(?:export\s+)?(?:API_KEY|ACCESS_TOKEN|AUTH_TOKEN|REFRESH_TOKEN|SESSION_TOKEN|PRIVATE_KEY|CLIENT_SECRET|SECRET|PASSWORD|PASSWD|COOKIE)[A-Za-z0-9_]{0,63}[^\S\r\n]*=[^\S\r\n]*)(?:(['"])((?:\\.|(?!\2)[^\\\r\n])+)\2(?=[^\S\r\n]*(?:\r?$))|(?=\S)(?!(?:['"]{2}[^\S\r\n]*(?:\r?$)|\[REDACTED\][^\S\r\n]*(?:\r?$)))([^\r\n]+))/gm,
    (_match, prefix, quote) =>
      quote ? `${prefix}${quote}${REDACTION_PLACEHOLDER}${quote}` : `${prefix}${REDACTION_PLACEHOLDER}`,
  );
  apply(
    'bearer_token',
    /\b(Bearer\s+)([A-Za-z0-9._~+/=-]{12,})(?![A-Za-z0-9._~+/=-])/gi,
    (_match, prefix) => `${prefix}${REDACTION_PLACEHOLDER}`,
  );
  apply(
    'key_value_secret',
    // The identifier prefix before the keyword is optional so that bare fields
    // (`password=…`, `secret: …`), not just prefixed ones (`db_password=…`),
    // are scrubbed — matching the shapes the ingest scanner flags. The
    // leading `\b` still anchors the match to a word boundary.
    // Issue #1348/#1501 — the quoted branch is escape-aware so `\"` / `\'`
    // inside a value does not cut off redaction; YAML block scalar indicators
    // with indented continuations are left intact for `redactYamlBlockScalars`
    // after `PEM_BLOCK_RE` runs.
    // Issue #1579 — after `=`, only skip crossing a single newline into an
    // unindented valued env-style assignment (e.g. `DEBUG=1`, `export DEBUG=1`),
    // so indented continuations, single-`=`-padded tokens (including `_`-bearing
    // ones like `PASSWORD=\nsk_live_abc123=`), and YAML `:` mappings stay redacted.
    // Issue #1590 — allow secret-scanner's bounded hyphen suffix whitelist and
    // an optional closing quote between key and `:`/`=`.
    new RegExp(
      String.raw`\b([A-Za-z0-9_]{0,63}(?:(?:api|access|refresh|auth|session)[_-]?token|api[_-]?key|client[_-]?secret|private[_-]?key|password|passwd|secret|cookie)[A-Za-z0-9_]{0,63}(?:-${KV_HYPHEN_SUFFIX})?['"]?[^\S\r\n]*(?::\s*|=(?:[^\S\r\n]*\r?\n(?!(?:export[^\S\r\n]+[A-Za-z_][A-Za-z0-9_]*=|[A-Za-z_][A-Za-z0-9_]*=[^\s=]))[^\S\r\n]*|[^\S\r\n]*)))(?:(['"])((?:\\.|(?!\2)[^\\\r\n])+)\2|(?!\[REDACTED\](?:[\s'",}]|$))([^\s'",}]+))`,
      'gi',
    ),
    (match, prefix, quote, _quotedValue, bare, offsetStr) => {
      const offset = Number(offsetStr);
      if (
        bare !== undefined &&
        isYamlBlockScalarHeader(text, offset + prefix.length, bare)
      ) {
        return match;
      }
      return `${prefix}${quote ?? ''}${REDACTION_PLACEHOLDER}${quote ?? ''}`;
    },
  );
  apply(
    'key_value_secret',
    // Issue #1348/#1501 — bare `token`/`pwd` keywords, in any identifier position
    // (`token=…`, `max_tokens=…`). These two words are common prose, so the
    // bare value uses a stricter shape than the other keywords: at least 8
    // characters with a letter and a digit. Quoted values are escape-aware.
    // Issue #1590 — allow secret-scanner's bounded hyphen suffix whitelist and
    // an optional closing quote between key and `:`/`=`.
    new RegExp(
      String.raw`\b([A-Za-z0-9_]{0,63}(?:token|pwd)[A-Za-z0-9_]{0,63}(?:-${KV_HYPHEN_SUFFIX})?['"]?[^\S\r\n]*(?::\s*|=(?:[^\S\r\n]*\r?\n(?!(?:export[^\S\r\n]+[A-Za-z_][A-Za-z0-9_]*=|[A-Za-z_][A-Za-z0-9_]*=[^\s=]))[^\S\r\n]*|[^\S\r\n]*)))(?:(['"])((?:\\.|(?!\2)[^\\\r\n])+)\2|(?!\[REDACTED\](?:[\s'",}]|$))([^\s'",}]+))`,
      'gi',
    ),
    (match, prefix, quote, _quotedValue, bare) => {
      if (bare !== undefined && !hasCredentialShape(bare)) {
        return match;
      }
      return `${prefix}${quote ?? ''}${REDACTION_PLACEHOLDER}${quote ?? ''}`;
    },
  );
  // Multi-line private-key blocks (PEM / OpenSSH / PKCS#8). Redact the whole
  // block in its original position (after single-line rules have kept closing
  // quotes intact) while temporarily expanding preserved chain sentinels and
  // any PEM headers consumed by single-line rules on earlier lines (#1456).
  const pemCont = attachConsumedPemContinuations(
    masked.text,
    text,
    masked.originals,
    masked.sentinelPrefix,
  );
  text = pemCont.text;
  const pemSentinelParts: string[] = [];
  if (masked.originals.size > 0) {
    pemSentinelParts.push(`${escapeRegExp(masked.sentinelPrefix)}\\d+\\u0000`);
  }
  if (pemCont.continuations.size > 0) {
    pemSentinelParts.push(`${escapeRegExp(pemCont.continuationPrefix)}p\\d+\\u0000`);
  }
  const pemOriginals =
    pemCont.continuations.size > 0
      ? new Map<string, string>([...masked.originals, ...pemCont.continuations])
      : masked.originals;
  const pemSentinelPattern =
    pemSentinelParts.length > 0 ? new RegExp(pemSentinelParts.join('|'), 'g') : null;
  const pem = redactSpanRuleWithOriginals(
    text,
    findPemBlockRanges,
    pemOriginals,
    pemSentinelPattern,
  );
  text = pem.text;
  if (pem.count > 0) byType.ssh_private_key = (byType.ssh_private_key ?? 0) + pem.count;
  for (const marker of pemCont.continuations.keys()) {
    text = text.split(marker).join('');
  }

  // Collapse YAML block scalars and unclosed/multiline quoted key-value
  // secrets after PEM_BLOCK_RE so #1456 line-count alignment stays intact.
  const yamlBlocks = redactYamlBlockScalars(text);
  text = yamlBlocks.text;
  if (yamlBlocks.count > 0) byType.key_value_secret = (byType.key_value_secret ?? 0) + yamlBlocks.count;

  const multilineKv = redactMultilineQuotedKeyValues(text);
  text = multilineKv.text;
  if (multilineKv.count > 0) byType.key_value_secret = (byType.key_value_secret ?? 0) + multilineKv.count;

  // JSON Web Tokens: match the full three-segment header.payload.signature shape
  // (not just the `eyJ` header) to avoid over-redacting arbitrary base64 text.
  apply(
    'jwt',
    /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
    () => REDACTION_PLACEHOLDER,
  );
  // Azure Storage connection-string secret. Keep the `AccountKey=` label and
  // scrub only the base64 key value, mirroring the field-preserving style of the
  // other secret-field patterns above.
  apply(
    'azure_storage_key',
    /\b(AccountKey=)([A-Za-z0-9+/=]{40,})/gi,
    (_match, prefix) => `${prefix}${REDACTION_PLACEHOLDER}`,
  );
  // Provider API tokens and cloud access-key IDs. The AWS branch mirrors the
  // ingest scanner's full prefix set (including the ASIA/AGPA/AIDA/AROA session
  // and role prefixes) and the GCP branch covers `AIza…` API keys.
  apply(
    'provider_token',
    /\b(?:sk-(?:proj-)?[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|(?:A3T[A-Z0-9]|AKIA|ASIA|AGPA|AIDA|AROA|AIPA|ANPA)[A-Z0-9]{16}|AIza[0-9A-Za-z_-]{35}|xox[abprs]-[A-Za-z0-9-]{10,})\b/g,
    () => REDACTION_PLACEHOLDER,
  );

  text = restoreMaskedChainValues(text, masked.masks);
  const chained = redactCollectedValues(text, chainValues);
  text = chained.text;
  const chainCount = masked.count + chained.count;
  if (chainCount > 0) byType.key_value_secret = (byType.key_value_secret ?? 0) + chainCount;

  return {
    text,
    summary: {
      enabled: true,
      total: Object.values(byType).reduce((sum, count) => sum + count, 0),
      by_type: byType,
    },
  };
}

export function emptyRedactionSummary(enabled: boolean): RedactionSummary {
  return {
    enabled,
    total: 0,
    by_type: {},
  };
}

export function combineRedactionSummaries(
  enabled: boolean,
  ...summaries: RedactionSummary[]
): RedactionSummary {
  if (!enabled) return emptyRedactionSummary(false);

  const byType: Record<string, number> = {};
  for (const summary of summaries) {
    for (const [type, count] of Object.entries(summary.by_type)) {
      byType[type] = (byType[type] ?? 0) + count;
    }
  }

  return {
    enabled: true,
    total: Object.values(byType).reduce((sum, count) => sum + count, 0),
    by_type: byType,
  };
}
