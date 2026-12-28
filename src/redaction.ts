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
  String.raw`\b[A-Za-z0-9_]{0,63}(?:token|pwd|api[_-]?key|client[_-]?secret|password|passwd|secret|cookie)[A-Za-z0-9_]{0,63}\s*[:=]\s*`;
const CHAIN_KEY_FIND = new RegExp(CHAIN_KEY_SOURCE, 'gi');
const CHAIN_KEY_NEXT = new RegExp(CHAIN_KEY_SOURCE, 'iy');
const CHAIN_QUOTED_VALUE = /(['"])((?!\1)[^\r\n])+\1/y;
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
    const close = input.indexOf(quote, open + 1);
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
const PEM_TRUNCATED_BODY_RE = /(?:\r?\n[A-Za-z0-9+/=]{16,})+/y;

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
    /\b([a-z][a-z0-9+.-]{0,30}:\/\/)([^/\s:@]+):([^/\s@]+)@/gi,
    (_match, scheme) => `${scheme}${REDACTION_PLACEHOLDER}@`,
  );
  apply(
    'authorization_header',
    /\b(Authorization\s*:\s*(?:Bearer|Basic)\s+)([^\s"'`,;]+)/gi,
    (_match, prefix) => `${prefix}${REDACTION_PLACEHOLDER}`,
  );
  apply(
    'cookie_header',
    /^([ \t]*(?:Cookie|Set-Cookie)\s*:\s*)[^\r\n]+/gim,
    (_match, prefix) => `${prefix}${REDACTION_PLACEHOLDER}`,
  );
  apply(
    'json_secret',
    /("[A-Za-z0-9_-]{0,63}(?:(?:api|access|refresh|auth|session)[_-]?token|api[_-]?key|client[_-]?secret|password|passwd|secret|cookie|token|pwd|authorization)[A-Za-z0-9_-]{0,63}"\s*:\s*")([^"]+)(")/gi,
    (_match, prefix, _value, suffix) => `${prefix}${REDACTION_PLACEHOLDER}${suffix}`,
  );
  apply(
    'dotenv_secret',
    // The identifier prefix stays mandatory so `api_key=…`-style bare names
    // keep the narrower key_value_secret whitespace-stop rather than eating
    // a whole line. The value keeps the original quote-aware, line-anchored
    // semantics: an optional quote, then a run to end-of-line (or the
    // matching quote), so an unquoted multi-word value like `correct horse
    // battery staple` is fully covered — stopping at whitespace here would
    // leak the tail.
    /^([ \t]*(?:export\s+)?[A-Za-z_][A-Za-z0-9_]{0,63}(?:API_KEY|ACCESS_TOKEN|AUTH_TOKEN|REFRESH_TOKEN|SESSION_TOKEN|PRIVATE_KEY|CLIENT_SECRET|SECRET|PASSWORD|PASSWD|COOKIE)[A-Za-z0-9_]{0,63}\s*=\s*)(['"]?)([^\r\n'"]+)(\2)/gim,
    (_match, prefix, quote, _value, suffix) => `${prefix}${quote}${REDACTION_PLACEHOLDER}${suffix}`,
  );
  apply(
    'dotenv_secret',
    // Issue #1348 — `token`/`pwd` join the keyword list with an *optional*
    // identifier prefix so bare `TOKEN=…`/`PWD=…` lines are scrubbed too.
    // Because both words are common prose (`MAX_TOKENS=512`, `PWD=/home/x`),
    // the value is gated on a credential shape — ≥8 chars with a letter and
    // a digit — before the same line-anchored EOL span applies.
    /^([ \t]*(?:export\s+)?(?:[A-Za-z_][A-Za-z0-9_]{0,63})?(?:TOKEN|PWD)[A-Za-z0-9_]{0,63}\s*=\s*)(['"]?)(?=[^\r\n'"]{8,})(?=[^\r\n'"]*[A-Za-z])(?=[^\r\n'"]*[0-9])([^\r\n'"]+)(\2)/gim,
    (_match, prefix, quote, _value, suffix) => `${prefix}${quote}${REDACTION_PLACEHOLDER}${suffix}`,
  );
  apply(
    'key_value_secret',
    // The identifier prefix before the keyword is optional so that bare fields
    // (`password=…`, `secret: …`), not just prefixed ones (`db_password=…`),
    // are scrubbed — matching the shapes the ingest scanner flags. The
    // leading `\b` still anchors the match to a word boundary.
    // Issue #1348 — the value alternation first tries a quote-delimited run so
    // `password="correct horse battery staple"` redacts the whole phrase, not
    // just the first word; group 2 is the quote so the inner class can use
    // the backreference to stop at the matching delimiter.
    /\b([A-Za-z0-9_]{0,63}(?:(?:api|access|refresh|auth|session)[_-]?token|api[_-]?key|client[_-]?secret|password|passwd|secret|cookie)[A-Za-z0-9_]{0,63}\s*[:=]\s*)(?:(['"])((?!\2)[^\r\n])+\2|(?!\[REDACTED\])([^\s'",}]+))/gi,
    (_match, prefix, quote) => `${prefix}${quote ?? ''}${REDACTION_PLACEHOLDER}${quote ?? ''}`,
  );
  apply(
    'key_value_secret',
    // Issue #1348 — bare `token`/`pwd` keywords, in any identifier position
    // (`token=…`, `max_tokens=…`). These two words are common prose, so the
    // bare value uses a stricter shape than the other keywords: at least 8
    // characters with a letter and a digit — `max_tokens=512`,
    // `input tokens: 1200` and `pwd: /home/x` stay unredacted while real
    // credential-shaped values are still caught. Quoted values keep the
    // permissive span (a quoted assignment is an intentional secret shape).
    /\b([A-Za-z0-9_]{0,63}(?:token|pwd)[A-Za-z0-9_]{0,63}\s*[:=]\s*)(?:(['"])((?!\2)[^\r\n])+\2|(?!\[REDACTED\])([^\s'",}]+))/gi,
    (match, prefix, quote, _quotedValue, bare) => {
      if (
        bare !== undefined &&
        !(bare.length >= 8 && /[A-Za-z]/.test(bare) && /\d/.test(bare))
      ) {
        return match;
      }
      return `${prefix}${quote ?? ''}${REDACTION_PLACEHOLDER}${quote ?? ''}`;
    },
  );
  apply(
    'bearer_token',
    /\b(Bearer\s+)([A-Za-z0-9._~+/-]{12,})\b/g,
    (_match, prefix) => `${prefix}${REDACTION_PLACEHOLDER}`,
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
