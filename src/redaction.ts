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
// `password: token: <value>`). The outer key's bare value may be nothing but
// another key (`pwd:`); the outer match then swallows the inner key and the
// real value behind it is never scanned. The outer regexes are deliberately
// left untouched (so everything they redacted before is still redacted); this
// helper is consulted from the replacer loop to extend the redaction over the
// chained value. Every step consumes disjoint text, so the scan stays linear.
const DANGLING_KEY =
  /^[A-Za-z0-9_-]{0,63}(?:token|pwd|api[_-]?key|client[_-]?secret|password|passwd|secret|cookie)[A-Za-z0-9_-]{0,63}[:=]$/i;
const MAX_DANGLING_KEY_LENGTH = 140; // 63 + longest keyword (13) + 63 + separator
const isDanglingKey = (value: string): boolean =>
  value.length <= MAX_DANGLING_KEY_LENGTH && DANGLING_KEY.test(value);
const hasCredentialShape = (value: string): boolean =>
  value.length >= 8 && /[A-Za-z]/.test(value) && /\d/.test(value);

const CHAIN_BLANKS = /[ \t]*/y;
const CHAIN_QUOTED = /(['"])((?!\1)[^\r\n])+\1/y;
const CHAIN_BARE = /[^\s'",}]+/y;

interface ChainTail {
  /** Index where the regex scan should resume. */
  end: number;
  /** Replacement for text[from, end). */
  out: string;
  /** Whether a real value was redacted behind the chain. */
  redacted: boolean;
}

function scanChainTail(
  text: string,
  from: number,
  gated: boolean,
  redactLinks: boolean,
): ChainTail {
  let pos = from;
  let out = '';
  for (;;) {
    CHAIN_BLANKS.lastIndex = pos;
    const blanks = CHAIN_BLANKS.exec(text)?.[0] ?? '';
    const start = pos + blanks.length;
    CHAIN_QUOTED.lastIndex = start;
    const quoted = CHAIN_QUOTED.exec(text);
    if (quoted) {
      const q = quoted[1];
      return {
        end: start + quoted[0].length,
        out: `${out}${blanks}${q}${REDACTION_PLACEHOLDER}${q}`,
        redacted: true,
      };
    }
    CHAIN_BARE.lastIndex = start;
    const bare = CHAIN_BARE.exec(text)?.[0];
    if (bare === undefined || bare.startsWith(REDACTION_PLACEHOLDER)) {
      return { end: pos, out, redacted: false };
    }
    if (isDanglingKey(bare)) {
      out += `${blanks}${redactLinks ? REDACTION_PLACEHOLDER : bare}`;
      pos = start + bare.length;
      continue;
    }
    if (!gated || hasCredentialShape(bare)) {
      return {
        end: start + bare.length,
        out: `${out}${blanks}${REDACTION_PLACEHOLDER}`,
        redacted: true,
      };
    }
    return { end: start, out: `${out}${blanks}`, redacted: false };
  }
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
  // Like `apply`, for the two key_value_secret rules (group layout: 1 prefix,
  // 2 quote, 4 bare value). `gated` selects the bare token/pwd rule, whose
  // credential-shape gate rejects short values.
  const applyChained = (type: string, pattern: RegExp, gated: boolean): void => {
    let count = 0;
    let out = '';
    let last = 0;
    const src = text;
    pattern.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = pattern.exec(src)) !== null) {
      const [match, prefix, quote, , bare] = m;
      const matchEnd = m.index + match.length;
      if (bare === undefined) {
        const replacement = `${prefix}${quote}${REDACTION_PLACEHOLDER}${quote}`;
        out += `${src.slice(last, m.index)}${replacement}`;
        last = matchEnd;
        if (replacement !== match) count++;
        continue;
      }
      if (isDanglingKey(bare)) {
        // Main redacted the value itself whenever the gate passed; keep that.
        const valueRedacted = !gated || hasCredentialShape(bare);
        const tail = scanChainTail(src, matchEnd, gated, !gated);
        if (!tail.redacted && gated) {
          if (!valueRedacted) {
            pattern.lastIndex = tail.end;
            continue;
          }
          out += `${src.slice(last, m.index)}${prefix}${REDACTION_PLACEHOLDER}`;
          last = matchEnd;
          pattern.lastIndex = matchEnd;
          count++;
          continue;
        }
        pattern.lastIndex = tail.end;
        const head = valueRedacted ? `${prefix}${REDACTION_PLACEHOLDER}` : match;
        const replacement = `${head}${tail.out}`;
        out += `${src.slice(last, m.index)}${replacement}`;
        last = tail.end;
        if (replacement !== src.slice(m.index, tail.end)) count++;
        continue;
      }
      if (gated && !hasCredentialShape(bare)) continue;
      const replacement = `${prefix}${REDACTION_PLACEHOLDER}`;
      out += `${src.slice(last, m.index)}${replacement}`;
      last = matchEnd;
      if (replacement !== match) count++;
    }
    text = out + src.slice(last);
    if (count > 0) byType[type] = (byType[type] ?? 0) + count;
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
  applyChained(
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
    false,
  );
  applyChained(
    'key_value_secret',
    // Issue #1348 — bare `token`/`pwd` keywords, in any identifier position
    // (`token=…`, `max_tokens=…`). These two words are common prose, so the
    // bare value uses a stricter shape than the other keywords: at least 8
    // characters with a letter and a digit — `max_tokens=512`,
    // `input tokens: 1200` and `pwd: /home/x` stay unredacted while real
    // credential-shaped values are still caught. Quoted values keep the
    // permissive span (a quoted assignment is an intentional secret shape).
    /\b([A-Za-z0-9_]{0,63}(?:token|pwd)[A-Za-z0-9_]{0,63}\s*[:=]\s*)(?:(['"])((?!\2)[^\r\n])+\2|(?!\[REDACTED\])([^\s'",}]+))/gi,
    true,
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
