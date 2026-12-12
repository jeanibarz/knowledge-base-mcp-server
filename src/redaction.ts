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
// `password: token: <value>`).
//
// Design invariant: the two `key_value_secret` rules below are main's, byte for
// byte. This extra pre-pass is purely ADDITIVE: it only ever replaces the value
// token behind a chain of two or more secret-keyword keys with `[REDACTED]`.
// It never edits a key, a separator or any other text, so it cannot reveal
// anything the original rules would have redacted: it only removes the value
// that the original rules' match swallowed the inner key in front of.
// It runs after the URL/header/JSON rules and before the env-line and
// `key_value_secret` rules. Earlier would hide text the header rules key on; later
// is too late for `password: token: <value>` (the generic rule replaces the inner
// `token:` key and erases the chain) and for env lines like `api_key=\nsecret=`
// whose `\s*` swallows the next line.
//
// The scan is linear: each key element is consumed once by a sticky regex, and
// every repetition is bounded by the `{0,63}` identifier limits (#1348).
const CHAIN_KEY_SOURCE =
  String.raw`\b[A-Za-z0-9_]{0,63}(?:token|pwd|api[_-]?key|client[_-]?secret|password|passwd|secret|cookie)[A-Za-z0-9_]{0,63}\s*[:=]\s*`;
const CHAIN_KEY_FIND = new RegExp(CHAIN_KEY_SOURCE, 'gi');
const CHAIN_KEY_NEXT = new RegExp(CHAIN_KEY_SOURCE, 'iy');
// Keywords the generic rule owns; a chain governed by anything else
// (bare `token`/`pwd`) uses the credential-shape gate, like main.
const UNGATED_KEYWORD =
  /(?:(?:api|access|refresh|auth|session)[_-]?token|api[_-]?key|client[_-]?secret|password|passwd|secret|cookie)/i;
const CHAIN_KEY_PROBE = new RegExp(CHAIN_KEY_SOURCE, 'i');
// Values that start a multi-token secret redacted by a rule that runs AFTER
// key_value_secret (`Bearer <token>`, PEM blocks). Replacing only their first
// word here would hide the start the later rule keys on and leave the rest.
const LATER_RULE_VALUE = /^(?:Bearer|-----BEGIN)/i;
const CHAIN_QUOTED_VALUE = /(['"])((?!\1)[^\r\n])+\1/y;
const CHAIN_BARE_VALUE = /[^\s'",}]+/y;

const containsChainKey = (value: string): boolean => {
  return CHAIN_KEY_PROBE.test(value);
};

// True when `index` is the first non-blank character of its line, i.e. where the
// line-anchored env-line rules could start matching.
function startsLine(input: string, index: number): boolean {
  let j = index - 1;
  while (j >= 0 && (input[j] === ' ' || input[j] === '\t')) j--;
  return j < 0 || input[j] === '\n' || input[j] === '\r';
}

// `deferLineStart` is set for the call that runs before the env-line rules: it
// leaves chains with a line-anchored key to the call after them.
function redactChainedKeyValues(
  input: string,
  deferLineStart: boolean,
): { text: string; count: number } {
  let out = '';
  let last = 0;
  let count = 0;
  let pos = 0;
  while (pos <= input.length) {
    CHAIN_KEY_FIND.lastIndex = pos;
    const first = CHAIN_KEY_FIND.exec(input);
    if (!first) break;
    let end = first.index + first[0].length;
    // Everything after the first key's separator (the inner keys and the value)
    // is redacted together, as main does when the first key's value run is
    // `pwd:value` — hiding inner key text main would also have hidden.
    const innerStart = end;
    let lineAnchored = startsLine(input, first.index);
    let keys = 1;
    let lastKey = first[0];
    for (;;) {
      CHAIN_KEY_NEXT.lastIndex = end;
      const next = CHAIN_KEY_NEXT.exec(input);
      if (!next) break;
      keys++;
      lineAnchored ||= startsLine(input, end);
      lastKey = next[0];
      end += next[0].length;
    }
    pos = end;
    if (keys < 2) continue;
    // A line-anchored chain is left for the call after the env-line rules,
    // which redact such a line to its end (and need its text intact to do so).
    if (deferLineStart && lineAnchored) continue;

    CHAIN_QUOTED_VALUE.lastIndex = end;
    const quoted = CHAIN_QUOTED_VALUE.exec(input);
    // A value that itself contains a key (`mY-q0Mpassword=`) is left to the
    // original rules: they find that inner key on their own, and replacing the
    // token here would erase the key (and its value) they would have redacted.
    if (quoted && !containsChainKey(quoted[0])) {
      out += `${input.slice(last, innerStart)}${REDACTION_PLACEHOLDER}`;
      last = end + quoted[0].length;
      pos = last;
      count++;
      continue;
    }
    CHAIN_BARE_VALUE.lastIndex = end;
    const bare = CHAIN_BARE_VALUE.exec(input)?.[0];
    if (
      bare === undefined ||
      bare.startsWith(REDACTION_PLACEHOLDER) ||
      LATER_RULE_VALUE.test(bare) ||
      containsChainKey(bare)
    ) {
      continue;
    }
    const gated = !UNGATED_KEYWORD.test(lastKey);
    if (gated && !(bare.length >= 8 && /[A-Za-z]/.test(bare) && /\d/.test(bare))) continue;
    out += `${input.slice(last, innerStart)}${REDACTION_PLACEHOLDER}`;
    last = end + bare.length;
    pos = last;
    count++;
  }
  return { text: out + input.slice(last), count };
}

export function redactSecrets(input: string): { text: string; summary: RedactionSummary } {
  let text = input;
  const byType: Record<string, number> = {};

  const apply = (
    type: string,
    pattern: RegExp,
    replacer: (...args: string[]) => string,
  ): void => {
    let count = 0;
    text = text.replace(pattern, (...args: string[]) => {
      const replacement = replacer(...args);
      if (replacement !== args[0]) count++;
      return replacement;
    });
    if (count > 0) byType[type] = (byType[type] ?? 0) + count;
  };

  // Issue #1348 — every ambiguous `*`/`+` identifier segment below is bounded
  // (`{0,30}`/`{0,63}`/`{1,64}`/`{1,255}`). Unbounded versions degenerated to
  // O(N²) on near-match runs ("a-" x25000 stalled ~3.8s); bounded, each start
  // position costs O(1) and redaction stays linear.
  const applyChain = (deferLineStart: boolean): void => {
    const chained = redactChainedKeyValues(text, deferLineStart);
    text = chained.text;
    if (chained.count > 0) byType.key_value_secret = (byType.key_value_secret ?? 0) + chained.count;
  };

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
  applyChain(true);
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
  applyChain(false);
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
  // block rather than just the header line the ingest scanner keys on, so no key
  // material survives. The algorithm-name prefix (`RSA `, `EC `, `OPENSSH `,
  // `ENCRYPTED `, …) is optional, so bare PKCS#8 headers with no algorithm name
  // are covered too. When the trailing `END` footer line is missing (a
  // truncated key in a log or support bundle), fall back to redacting the header
  // plus its trailing base64 body lines instead of letting them egress.
  apply(
    'ssh_private_key',
    /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----(?:[\s\S]*?-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----|(?:\r?\n[A-Za-z0-9+/=]{16,})+)/g,
    () => REDACTION_PLACEHOLDER,
  );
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
