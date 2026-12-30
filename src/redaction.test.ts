import { describe, expect, it } from '@jest/globals';
import {
  REDACTION_PLACEHOLDER,
  combineRedactionSummaries,
  emptyRedactionSummary,
  maybeRedact,
  redactSecrets,
} from './redaction.js';
import { redactSecretsMain } from './test-support/redaction-main-frozen.js';
import { detectSecretsInText, type SecretFindingCategory } from './secret-scanner.js';
import {
  REDACTION_NEGATIVE_CORPUS,
  REDACTION_POSITIVE_CORPUS,
} from './test-support/redaction-corpus.js';

describe('redactSecrets', () => {
  it('redacts common support-bundle secret shapes', () => {
    const input = [
      'OPENAI_API_KEY=sk-proj-abcdefghijklmnopqrstuvwxyz', // pragma: allowlist secret
      'Authorization: Bearer abcdefghijklmnop',
      '{"github_token":"ghp_abcdefghijklmnopqrstuvwxyz"}', // pragma: allowlist secret
      'https://user:password@example.com/path',
    ].join('\n');

    const result = redactSecrets(input);

    expect(result.text).toContain('OPENAI_API_KEY=[REDACTED]');
    expect(result.text).toContain('Authorization: Bearer [REDACTED]');
    expect(result.text).toContain('"github_token":"[REDACTED]"');
    expect(result.text).toContain('https://[REDACTED]@example.com/path');
    expect(result.summary.total).toBeGreaterThanOrEqual(4);
    expect(result.summary.enabled).toBe(true);
  });

  it.each(REDACTION_POSITIVE_CORPUS.map((entry) => [entry.name, entry] as const))(
    'redacts positive corpus entry: %s',
    (_name, entry) => {
      const result = redactSecrets(entry.payload);
      expect(result.text).toContain(entry.expectedSnippet);
      expect(result.text).not.toContain(entry.secretNeedle);
      expect(result.summary.by_type[entry.expectedType]).toBeGreaterThanOrEqual(1);
      expect(result.summary.total).toBeGreaterThanOrEqual(1);
    },
  );

  it.each(REDACTION_NEGATIVE_CORPUS.map((entry) => [entry.name, entry] as const))(
    'leaves negative corpus entry unchanged: %s',
    (_name, entry) => {
      const result = redactSecrets(entry.payload);
      expect(result.text).toBe(entry.payload);
      expect(result.summary.total).toBe(0);
      expect(result.summary.by_type).toEqual({});
    },
  );

  it('leaves clean text untouched and records no zero-count types', () => {
    const result = redactSecrets('hello world');
    expect(result.text).toBe('hello world');
    expect(result.summary).toEqual({ enabled: true, total: 0, by_type: {} });
  });

  it('preserves the URL scheme capture group and drops userinfo', () => {
    const result = redactSecrets('mirror ftp://alice:s3cretpass@files.example.com/pkg');
    expect(result.text).toBe('mirror ftp://[REDACTED]@files.example.com/pkg');
    expect(result.summary.by_type).toEqual({ credential_url: 1 });
  });

  it('redacts HTTP(S) userinfo case-insensitively', () => {
    const result = redactSecrets('HTTP://Alice:Pass@Example.com');
    expect(result.text).toBe('HTTP://[REDACTED]@Example.com');
    expect(result.summary.by_type).toEqual({ credential_url: 1 });
  });

  it('does not treat a user-only URL as credential userinfo', () => {
    expect(redactSecrets('https://alice@example.com/repo').text).toBe('https://alice@example.com/repo');
  });

  it('redacts Authorization Bearer and Basic, but not Digest', () => {
    expect(redactSecrets('Authorization: Bearer abcdefghijklmnop').text).toBe(
      'Authorization: Bearer [REDACTED]',
    );
    expect(redactSecrets('authorization: basic dXNlcjpwYXNzd29yZA').text).toBe(
      'authorization: basic [REDACTED]',
    );
    expect(redactSecrets('Authorization: Digest abcdefghijklmnop').text).toBe(
      'Authorization: Digest abcdefghijklmnop',
    );
  });

  it('redacts Cookie and Set-Cookie only at line start, including leading tabs', () => {
    const multiline = ['notes', '\tSet-Cookie: session=abc; Path=/', 'Cookie: extra=1'].join('\n');
    const result = redactSecrets(multiline);
    expect(result.text).toBe(['notes', '\tSet-Cookie: [REDACTED]', 'Cookie: [REDACTED]'].join('\n'));
    expect(result.summary.by_type.cookie_header).toBe(2);

    // Mid-line `Cookie:` is not a header (the header pattern is line-anchored).
    // `key_value_secret` may still scrub it; the header type must not fire.
    expect(redactSecrets('see Cookie: session=abc').summary.by_type.cookie_header).toBeUndefined();
  });

  it('redacts JSON secret keys including prefix/suffix forms and spaced colons', () => {
    expect(redactSecrets('{"prod_api_key_v2" : "visible-value"}').text).toBe(
      '{"prod_api_key_v2" : "[REDACTED]"}',
    );
    expect(redactSecrets('{"client_secret":"visible-value"}').text).toBe(
      '{"client_secret":"[REDACTED]"}',
    );
    expect(redactSecrets('{"session-token":"visible-value"}').text).toBe(
      '{"session-token":"[REDACTED]"}',
    );
    expect(redactSecrets('{"username":"alice"}').text).toBe('{"username":"alice"}');
  });

  it('preserves dotenv quote capture groups and export/whitespace prefixes', () => {
    expect(redactSecrets('  export FOO_SECRET="quoted-value"').text).toBe(
      '  export FOO_SECRET="[REDACTED]"',
    );
    expect(redactSecrets("FOO_PASSWORD='quoted-value'").text).toBe("FOO_PASSWORD='[REDACTED]'");
    expect(redactSecrets('FOO_ACCESS_TOKEN=unquoted').text).toBe('FOO_ACCESS_TOKEN=[REDACTED]');
    expect(redactSecrets('notes\nCLIENT_SECRET=visible-value').text).toBe(
      'notes\nCLIENT_SECRET=[REDACTED]',
    );
  });

  it('skips already-redacted key-value secrets via the negative lookahead', () => {
    const result = redactSecrets('see password=[REDACTED] trailing');
    expect(result.text).toBe('see password=[REDACTED] trailing');
    expect(result.summary.by_type.key_value_secret ?? 0).toBe(0);
  });

  it('redacts key-value secrets with colon or equals mid-line', () => {
    expect(redactSecrets('config api_key: visible-value').text).toBe('config api_key: [REDACTED]');
    expect(redactSecrets('config passwd="visible-value"').text).toBe('config passwd="[REDACTED]"');
  });

  it('enforces the Bearer token 12-character floor case-insensitively', () => {
    expect(redactSecrets('use Bearer 12345678901 here').text).toBe('use Bearer 12345678901 here');
    expect(redactSecrets('use Bearer 123456789012 here').text).toBe('use Bearer [REDACTED] here');
    expect(redactSecrets('use bearer abcdefghijklmno here').text).toBe(
      'use bearer [REDACTED] here',
    );
  });

  it('enforces provider-token length floors and each alternative', () => {
    expect(redactSecrets('sk-abcdefghijklmnopqrst').text).toBe('[REDACTED]'); // pragma: allowlist secret
    expect(redactSecrets('sk-abcdefghijklmnopqrs').text).toBe('sk-abcdefghijklmnopqrs'); // pragma: allowlist secret
    expect(redactSecrets('sk-proj-abcdefghijklmnopqrst').text).toBe('[REDACTED]'); // pragma: allowlist secret
    expect(redactSecrets('gho_abcdefghijklmnopqrst').text).toBe('[REDACTED]'); // pragma: allowlist secret
    expect(redactSecrets('ghu_abcdefghijklmnopqrst').text).toBe('[REDACTED]'); // pragma: allowlist secret
    expect(redactSecrets('ghs_abcdefghijklmnopqrst').text).toBe('[REDACTED]'); // pragma: allowlist secret
    expect(redactSecrets('ghr_abcdefghijklmnopqrst').text).toBe('[REDACTED]'); // pragma: allowlist secret
    expect(redactSecrets('AKIA0123456789ABCDEF').text).toBe('[REDACTED]'); // pragma: allowlist secret
    expect(redactSecrets('AKIA0123456789ABCDE').text).toBe('AKIA0123456789ABCDE'); // pragma: allowlist secret
    expect(redactSecrets('xoxa-1234567890').text).toBe('[REDACTED]'); // pragma: allowlist secret
    expect(redactSecrets('xoxp-1234567890').text).toBe('[REDACTED]'); // pragma: allowlist secret
    expect(redactSecrets('xoxr-1234567890').text).toBe('[REDACTED]'); // pragma: allowlist secret
    expect(redactSecrets('xoxs-1234567890').text).toBe('[REDACTED]'); // pragma: allowlist secret
    expect(redactSecrets('ASIAIOSFODNN7EXAMPLE').text).toBe('[REDACTED]'); // pragma: allowlist secret
    expect(redactSecrets('AGPAIOSFODNN7EXAMPLE').text).toBe('[REDACTED]'); // pragma: allowlist secret
    expect(redactSecrets('AIDA' + 'IOSFODNN7EXAMPLE').text).toBe('[REDACTED]'); // pragma: allowlist secret
    expect(redactSecrets('AROA' + 'IOSFODNN7EXAMPLE').text).toBe('[REDACTED]'); // pragma: allowlist secret
    expect(redactSecrets('AIPA' + 'IOSFODNN7EXAMPLE').text).toBe('[REDACTED]'); // pragma: allowlist secret
    expect(redactSecrets('ANPA' + 'IOSFODNN7EXAMPLE').text).toBe('[REDACTED]'); // pragma: allowlist secret
    expect(redactSecrets('A3TA' + 'IOSFODNN7EXAMPLE').text).toBe('[REDACTED]'); // pragma: allowlist secret
    expect(redactSecrets('AIzaSyD-1234567890abcdefghijklmnopqrstu').text).toBe('[REDACTED]'); // pragma: allowlist secret
    expect(redactSecrets(`AIzaSy${'B'.repeat(32)}`).text).toContain(`AIzaSy${'B'.repeat(32)}`); // pragma: allowlist secret
    expect(redactSecrets('AccountKey=abcdefghijklmnopqrstuvwxyz012345').text).toContain( // pragma: allowlist secret
      'abcdefghijklmnopqrstuvwxyz012345',
    );
  });

  it('redacts JWT triples, Azure account keys, and PEM private-key blocks', () => {
    const jwt =
      'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.vJ8eQhVZl2w5uXqO78Fpm_4ZcYc8-Ma5zJ5PpQ'; // pragma: allowlist secret
    expect(redactSecrets(`token ${jwt}`).text).toBe('token [REDACTED]');
    expect(redactSecrets('AccountKey=abcDEF1234567890abcDEF1234567890abcDEF1234567890==').text).toBe( // pragma: allowlist secret
      'AccountKey=[REDACTED]', // pragma: allowlist secret
    );
    const pem = [
      '-----BEGIN RSA PRIVATE KEY-----', // pragma: allowlist secret
      'abcdefghijklmnopqrstuvwxyzABCDEF',
      '-----END RSA PRIVATE KEY-----',
    ].join('\n');
    expect(redactSecrets(pem).text).toBe('[REDACTED]');
    const truncated = '-----BEGIN PRIVATE KEY-----\nabcdefghijklmnopqrstuvwxyzABCDEF'; // pragma: allowlist secret
    expect(redactSecrets(truncated).text).toBe('[REDACTED]');
  });

  it('replaces every match when a pattern is global', () => {
    const result = redactSecrets('sk-abcdefghijklmnopqrst sk-abcdefghijklmnopqrst'); // pragma: allowlist secret
    expect(result.text).toBe('[REDACTED] [REDACTED]');
    expect(result.summary.by_type).toEqual({ provider_token: 2 });
    expect(result.summary.total).toBe(2);
  });

  it('is text-idempotent even when a later pass can rematch a placeholder', () => {
    const once = redactSecrets('Authorization: Bearer abcdefghijklmnop');
    const twice = redactSecrets(once.text);
    expect(twice.text).toBe(once.text);
    expect(twice.text).toBe('Authorization: Bearer [REDACTED]');
  });
});

describe('maybeRedact', () => {
  const secret = 'OPENAI_API_KEY=not-a-provider-shape-value';

  it('returns the original text and a disabled empty summary when off', () => {
    expect(maybeRedact(secret, false)).toEqual({
      text: secret,
      summary: { enabled: false, total: 0, by_type: {} },
    });
  });

  it('redacts when enabled', () => {
    const result = maybeRedact(secret, true);
    expect(result.text).toBe('OPENAI_API_KEY=[REDACTED]');
    expect(result.summary.enabled).toBe(true);
    expect(result.summary.total).toBeGreaterThanOrEqual(1);
  });
});

describe('emptyRedactionSummary', () => {
  it('records the enabled flag and never invents counts', () => {
    expect(emptyRedactionSummary(true)).toEqual({ enabled: true, total: 0, by_type: {} });
    expect(emptyRedactionSummary(false)).toEqual({ enabled: false, total: 0, by_type: {} });
  });
});

describe('combineRedactionSummaries', () => {
  it('returns a disabled empty summary when redaction is off', () => {
    expect(
      combineRedactionSummaries(false, {
        enabled: true,
        total: 4,
        by_type: { provider_token: 4 },
      }),
    ).toEqual({ enabled: false, total: 0, by_type: {} });
  });

  it('sums overlapping type counts and ignores empty input', () => {
    expect(combineRedactionSummaries(true)).toEqual({ enabled: true, total: 0, by_type: {} });
    expect(
      combineRedactionSummaries(
        true,
        { enabled: true, total: 2, by_type: { a: 1, b: 1 } },
        { enabled: true, total: 3, by_type: { b: 2, c: 1 } },
      ),
    ).toEqual({ enabled: true, total: 5, by_type: { a: 1, b: 3, c: 1 } });
  });
});

describe('redactSecrets — #952 egress categories retained', () => {
  it('scrubs GCP, JWT, PEM, Azure, and AWS-session secrets', () => {
    const gcpKey = `AIzaSy${'B'.repeat(33)}`; // pragma: allowlist secret
    const jwt =
      'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U'; // pragma: allowlist secret
    const pemKey = [
      '-----BEGIN OPENSSH PRIVATE KEY-----', // pragma: allowlist secret
      'b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtz',
      'c2gtZWQyNTUxOQAAACD7uJ0j9mFq3Lr8sVtWuZ1aBcDeFgHiJkLmNoPqRsTuA==',
      '-----END OPENSSH PRIVATE KEY-----',
    ].join('\n');
    const azureKey = 'AccountKey=Xj7Kq2Wm9Rt4Yv6Bn1Zc3Pl5Sd8Fg0Hk2Lw4Qa6Ne8Ui0Op2=='; // pragma: allowlist secret
    const awsSessionKey = 'ASIAIOSFODNN7EXAMPLE'; // pragma: allowlist secret

    const result = redactSecrets(
      [`key: ${gcpKey}`, `token: ${jwt}`, pemKey, `conn: ${azureKey}`, `aws: ${awsSessionKey}`].join('\n'),
    );

    expect(result.text).not.toContain(gcpKey);
    expect(result.text).not.toContain(jwt);
    expect(result.text).not.toContain('c2gtZWQyNTUxOQ');
    expect(result.text).not.toContain('Xj7Kq2Wm9Rt4Yv6Bn1Zc3Pl5Sd8Fg0Hk2Lw4Qa6Ne8Ui0Op2');
    expect(result.text).not.toContain(awsSessionKey);
    expect(result.text).toContain(`AccountKey=${REDACTION_PLACEHOLDER}`); // pragma: allowlist secret
    expect(result.summary.total).toBeGreaterThanOrEqual(5);
  });

  it('redacts PKCS#8, encrypted, and truncated private-key blocks', () => {
    const pkcs8Body = 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQ7uJ0j9mFq3Lr8s';
    const encryptedBody = 'MIIFDjBABgkqhkiG9w0BBQ0wMzAbBgkqhkiG9w0BBQwwDgQItruncatedAESkey00';
    const truncatedBody = 'b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQMoreKeyBodyBytes123456';

    expect(redactSecrets(`-----BEGIN PRIVATE KEY-----\n${pkcs8Body}\n-----END PRIVATE KEY-----`).text) // pragma: allowlist secret
      .not.toContain(pkcs8Body);
    expect(redactSecrets(
      `-----BEGIN ENCRYPTED PRIVATE KEY-----\n${encryptedBody}\n-----END ENCRYPTED PRIVATE KEY-----`, // pragma: allowlist secret
    ).text).not.toContain(encryptedBody);
    expect(redactSecrets(`-----BEGIN OPENSSH PRIVATE KEY-----\n${truncatedBody}`).text) // pragma: allowlist secret
      .not.toContain(truncatedBody);
  });

  it('keeps a lone eyJ header (not a three-segment JWT)', () => {
    const notAJwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9'; // pragma: allowlist secret
    expect(redactSecrets(`value: ${notAJwt}`).text).toContain(notAJwt);
  });

  it('does not over-redact a bare high-entropy token with no keyword or shape', () => {
    const bareToken = 'aB3xY9zK1mNpQ2rS4tU6vW8dE0fGhIjK';
    expect(redactSecrets(`The build id is ${bareToken} for reference.`).text).toContain(bareToken);
  });
});

/**
 * Compile-time ingest↔egress parity gate (#952).
 *
 * `Record<SecretFindingCategory, …>` fails typecheck if the scanner grows a
 * category that has no redaction decision. `mirrored: false` documents the
 * intentional high-entropy non-mirror.
 */
type ParityCase =
  | { mirrored: true; sample: string; secret: string }
  | { mirrored: false; reason: string };

const CATEGORY_PARITY: Record<SecretFindingCategory, ParityCase> = {
  aws_access_key: {
    mirrored: true,
    sample: 'ASIAIOSFODNN7EXAMPLE', // pragma: allowlist secret
    secret: 'ASIAIOSFODNN7EXAMPLE', // pragma: allowlist secret
  },
  gcp_api_key: {
    mirrored: true,
    sample: `AIzaSy${'B'.repeat(33)}`, // pragma: allowlist secret
    secret: `AIzaSy${'B'.repeat(33)}`, // pragma: allowlist secret
  },
  github_token: {
    mirrored: true,
    sample: `ghp_${'a'.repeat(36)}`, // pragma: allowlist secret
    secret: `ghp_${'a'.repeat(36)}`, // pragma: allowlist secret
  },
  provider_token: {
    mirrored: true,
    sample: `sk-proj-${'a'.repeat(24)}`, // pragma: allowlist secret
    secret: `sk-proj-${'a'.repeat(24)}`, // pragma: allowlist secret
  },
  jwt: {
    mirrored: true,
    sample:
      'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U', // pragma: allowlist secret
    secret:
      'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U', // pragma: allowlist secret
  },
  ssh_private_key: {
    mirrored: true,
    sample: [
      '-----BEGIN RSA PRIVATE KEY-----', // pragma: allowlist secret
      'MIIEpAIBAAKCAQEA7uJ0j9mFq3Lr8sVtWuZ1aBcDeFgHiJkLmNoPqRsTuVwXyZ012',
      '-----END RSA PRIVATE KEY-----',
    ].join('\n'),
    secret: 'MIIEpAIBAAKCAQEA7uJ0j9mFq3Lr8sVtWuZ1aBcDeFgHiJkLmNoPqRsTuVwXyZ012',
  },
  bearer_token: {
    mirrored: true,
    sample: 'Bearer aB3xY9zK1mNpQ2rS4tU6vW8dE0fG',
    secret: 'aB3xY9zK1mNpQ2rS4tU6vW8dE0fG',
  },
  authorization_header: {
    mirrored: true,
    sample: `Authorization: Basic ${Buffer.from('user:password').toString('base64').replace(/=+$/, '')}`,
    secret: Buffer.from('user:password').toString('base64').replace(/=+$/, ''),
  },
  cookie_header: {
    mirrored: true,
    sample: 'Cookie: sessionid=abc123def456',
    secret: 'sessionid=abc123def456',
  },
  credential_url: {
    mirrored: true,
    sample: `https://${['alice', 's3cretpass'].join(':')}@example.com/repo.git`,
    secret: ['alice', 's3cretpass'].join(':'),
  },
  azure_storage_key: {
    mirrored: true,
    sample: 'AccountKey=Xj7Kq2Wm9Rt4Yv6Bn1Zc3Pl5Sd8Fg0Hk2Lw4Qa6Ne8Ui0Op2==', // pragma: allowlist secret
    secret: 'Xj7Kq2Wm9Rt4Yv6Bn1Zc3Pl5Sd8Fg0Hk2Lw4Qa6Ne8Ui0Op2',
  },
  key_value_secret: {
    mirrored: true,
    sample: 'password=Xq7-Rt2_Vn9.Kw4Zp',
    secret: 'Xq7-Rt2_Vn9.Kw4Zp',
  },
  high_entropy: {
    mirrored: false,
    reason:
      'Generic high-entropy heuristic: no fixed shape to mirror, and redacting arbitrary base64 would corrupt legitimate LLM-prompt content.',
  },
};

describe('redactSecrets / secret-scanner parity', () => {
  const mirrored = Object.entries(CATEGORY_PARITY).filter(
    (entry): entry is [SecretFindingCategory, Extract<ParityCase, { mirrored: true }>] =>
      entry[1].mirrored,
  );

  it.each(mirrored)(
    'ingest scanner detects %s and redactSecrets scrubs it',
    (category, parity) => {
      const detected = detectSecretsInText(parity.sample).map((finding) => finding.category);
      expect(detected).toContain(category);

      const { text } = redactSecrets(parity.sample);
      expect(text).not.toContain(parity.secret);
      expect(text).toContain(REDACTION_PLACEHOLDER);
    },
  );
});

describe('redactSecrets — bounded patterns stay near-linear (issue #1348)', () => {
  // credential_url's unbounded scheme/userinfo quantifiers degenerated to
  // O(N^2) on near-match runs ("a-" x25000 took ~3.8s). The bounded versions
  // finish in microseconds; 2s is a generous ceiling for a loaded CI node.
  const PERF_BUDGET_MS = 2_000;

  it.each<[string, string]>([
    ['scheme-ish runs without ://', 'a-'.repeat(25_000)],
    ['scheme-ish runs with dots', 'a.'.repeat(25_000)],
    ['userinfo runs without @', 'https://a:'.repeat(15_000)],
    ['repeated token= non-credentials', 'token='.repeat(40_000)],
    ['repeated pwd: non-credentials', 'pwd:'.repeat(40_000)],
    ['repeated prefixed token non-credentials', '-token=a'.repeat(40_000)],
    ['chained secret keys (#1383)', 'token: pwd: '.repeat(20_000)],
    ['chained secret keys with =', 'token=pwd='.repeat(20_000)],
    ['chained mixed generic/bare keys', 'password: token: '.repeat(20_000)],
    ['long keyword-ish identifier runs', 'tokenpwd'.repeat(20_000) + '='],
    ['sentinel-prefix collision run without chains (#1456)', '\u0000kb-chain-value-' + 'x'.repeat(200_000)],
    [
      'sentinel-prefix collision run with chains (#1456)',
      'token: pwd: secretVal123 ' + '\u0000kb-chain-value-' + 'x'.repeat(200_000),
    ],
    [
      'repeated unclosed PEM BEGIN headers (#1500)',
      '-----BEGIN PRIVATE KEY-----\n'.repeat(16_000), // pragma: allowlist secret gitleaks:allow
    ],
  ])('completes within budget on %s', (_label, input) => {
    const startedAt = Date.now();
    redactSecrets(input);
    expect(Date.now() - startedAt).toBeLessThan(PERF_BUDGET_MS);
  });
});

describe('redactSecrets — bare token/pwd and quoted passphrases (issue #1348)', () => {
  it('redacts bare token= and pwd= assignments', () => {
    // Mid-line placement keeps these out of dotenv_secret's line-anchored
    // reach so key_value_secret is the one that scrubs them.
    const { text, summary } = redactSecrets(
      'flags token=aB3xY9kL2mN5pQ8rS1tU pwd=aB3xY9kL2mN5pQ8rS1tU', // pragma: allowlist secret gitleaks:allow
    );
    expect(text).not.toContain('aB3xY9kL2mN5pQ8rS1tU');
    expect(text).toContain('token=[REDACTED]');
    expect(text).toContain('pwd=[REDACTED]');
    expect(summary.by_type.key_value_secret).toBeGreaterThanOrEqual(2);
  });

  it('redacts bare dotenv keywords and quoted multi-word passphrases', () => {
    const { text, summary } = redactSecrets(
      [
        'PASSWORD="correct horse battery staple"',
        'export SECRET="my secret passphrase"',
        'TOKEN=Ab3xY9kL2mN5pQ8rS1tU', // pragma: allowlist secret gitleaks:allow
        'PWD=Ab3xY9kL2mN5pQ8rS1tU', // pragma: allowlist secret gitleaks:allow
      ].join('\n'),
    );
    expect(text).not.toContain('correct horse battery staple');
    expect(text).not.toContain('my secret passphrase');
    expect(text).not.toContain('Ab3xY9kL2mN5pQ8rS1tU');
    expect(text).toContain('PASSWORD="[REDACTED]"');
    expect(text).toContain('export SECRET="[REDACTED]"');
    // Bare ALL_CAPS dotenv keywords (PASSWORD, SECRET, TOKEN, PWD, etc.) are
    // scrubbed by dotenv_secret (#1563, #1572).
    expect(summary.by_type.dotenv_secret).toBeGreaterThanOrEqual(4);
  });

  it('redacts an unquoted multi-word dotenv value to end of line', () => {
    // Review on #1379 — the line-anchored dotenv rule must cover the whole
    // assignment: stopping a bare value at whitespace leaked the tail.
    const { text } = redactSecrets('DB_PASSWORD=correct horse battery staple'); // pragma: allowlist secret gitleaks:allow
    expect(text).toBe('DB_PASSWORD=[REDACTED]');
    expect(text).not.toContain('horse battery staple');
  });

  it('redacts a bare JSON token key', () => {
    const { text } = redactSecrets('{"token":"aB3xY9kL2mN5pQ8rS1tU"}'); // pragma: allowlist secret gitleaks:allow
    expect(text).not.toContain('aB3xY9kL2mN5pQ8rS1tU');
    expect(text).toContain('"token":"[REDACTED]"');
  });

  it('still redacts prefixed and credential_url secrets after bounding', () => {
    const { text } = redactSecrets(
      [
        'db_password=Th3-L0ng_Passw0rd!', // pragma: allowlist secret gitleaks:allow
        'https://user:password@example.com/path',
        'session_token=aB3xY9kL2mN5pQ8rS1tU', // pragma: allowlist secret gitleaks:allow
      ].join('\n'),
    );
    expect(text).toContain('db_password=[REDACTED]');
    expect(text).toContain('https://[REDACTED]@example.com/path');
    expect(text).toContain('session_token=[REDACTED]');
  });

  it('redacts credential_url passwords longer than 255 chars', () => {
    // Review on #1379, round 2 — bounding the password/userinfo classes to
    // {1,255}/{1,64} regressed coverage: a 300-char password redacted on main
    // but slipped through. Only the scheme needs a bound; userinfo/password
    // stay unbounded because the mandatory `@` plus the `/`-excluding classes
    // keep adversarial runs linear.
    const password = `P${'a'.repeat(299)}9`; // pragma: allowlist secret gitleaks:allow
    const { text } = redactSecrets(`https://oauth2accesstoken:${password}@host.example/path`);
    expect(text).toBe('https://[REDACTED]@host.example/path');
    expect(text).not.toContain(password);
  });

  it('leaves token/pwd prose alone unless the value is credential-shaped', () => {
    // Review on #1379, round 2 — bare `token`/`pwd` are common prose; the
    // value must look like a credential (≥8 chars, letter + digit).
    const { text } = redactSecrets(
      [
        'note: max_tokens=512 and input tokens: 1200 are numbers',
        'pwd: /home/x is a path, not a password',
        'real token=aB3xY9kL2mN5pQ8rS1tU still scrubs', // pragma: allowlist secret gitleaks:allow
      ].join('\n'),
    );
    expect(text).toContain('max_tokens=512');
    expect(text).toContain('tokens: 1200');
    expect(text).toContain('pwd: /home/x');
    expect(text).toContain('token=[REDACTED]');
    expect(text).not.toContain('aB3xY9kL2mN5pQ8rS1tU');
  });

  it('counts only actual token/pwd replacements', () => {
    const { text, summary } = redactSecrets(
      'note: max_tokens=512 and input tokens: 1200 and token=aa11bb22',
    );
    expect(text).toBe('note: max_tokens=512 and input tokens: 1200 and token=[REDACTED]');
    expect(summary.by_type).toEqual({ key_value_secret: 1 });
    expect(summary.total).toBe(1);
  });

  it('does not count matches that were already redacted', () => {
    for (const input of [
      'Authorization: Bearer [REDACTED]',
      '{"token":"[REDACTED]"}',
      'DB_PASSWORD=[REDACTED]',
      'token="[REDACTED]"',
    ]) {
      const { text, summary } = redactSecrets(input);
      expect(text).toBe(input);
      expect(summary.total).toBe(0);
      expect(summary.by_type).toEqual({});
    }
  });

  it('applies the same value gate to line-anchored TOKEN=/PWD= dotenv entries', () => {
    const { text } = redactSecrets(
      [
        'MAX_TOKENS=512',
        'PWD=/home/x',
        'GITHUB_TOKEN=aB3xY9kL2mN5pQ8rS1tU', // pragma: allowlist secret gitleaks:allow
        'TOKEN=aB3xY9kL2mN5pQ8rS1tU', // pragma: allowlist secret gitleaks:allow
      ].join('\n'),
    );
    expect(text).toContain('MAX_TOKENS=512');
    expect(text).toContain('PWD=/home/x');
    expect(text).toContain('GITHUB_TOKEN=[REDACTED]');
    expect(text).toContain('TOKEN=[REDACTED]');
  });
});

describe('redactSecrets — chained secret keys (issue #1383)', () => {
  it('redacts the real value behind `token: pwd:`', () => {
    const { text, summary } = redactSecrets('token: pwd: abc12345xyz'); // pragma: allowlist secret gitleaks:allow
    expect(text).not.toContain('abc12345xyz');
    expect(text).not.toContain('abc12345xyz');
    expect(summary.by_type.key_value_secret).toBe(1);
  });

  it('redacts a quoted value behind `token=pwd=`', () => {
    const { text } = redactSecrets('token=pwd="correct horse battery"'); // pragma: allowlist secret gitleaks:allow
    expect(text).not.toContain('correct horse battery');
  });

  it('redacts the real value behind `password: token:`', () => {
    const { text } = redactSecrets('password: token: s3cr3tPassw0rd'); // pragma: allowlist secret gitleaks:allow
    expect(text).not.toContain('s3cr3tPassw0rd');
  });

  it('follows longer chains and leaves a chain with no value alone', () => {
    expect(redactSecrets('token: pwd: token: pwd: abc12345xyz').text).not.toContain('abc12345xyz'); // pragma: allowlist secret gitleaks:allow
    expect(redactSecrets('token: pwd:').text).toBe('token: pwd:');
    expect(redactSecrets('token: pwd: /home/x').text).toBe('token: pwd: /home/x');
  });

  it('does not blank wordlike chain values elsewhere in the text', () => {
    for (const word of ['true', 'null', 'main', 'that', 'admin', 'http']) {
      const input = `password: secret: ${word}\nfeature_enabled: ${word}\nbranch is ${word}`;
      expect(redactSecrets(input).text).toBe(redactSecretsMain(input).text);
    }
    const quotedShort = 'password: secret: "ab"\nname: "ab"';
    expect(redactSecrets(quotedShort).text).toBe(redactSecretsMain(quotedShort).text);
  });

  it('still redacts credential-shaped and long quoted chain values everywhere', () => {
    expect(redactSecrets('password: secret: "correct horse battery"').text).not.toContain('correct horse battery'); // pragma: allowlist secret gitleaks:allow
    const out = redactSecrets('password: token: s3cr3tPassw0rd\nagain s3cr3tPassw0rd').text; // pragma: allowlist secret gitleaks:allow
    expect(out).not.toContain('s3cr3tPassw0rd');
  });

  it('keeps redacting ordinary values that contain : or =', () => {
    expect(redactSecrets('token=https://host.example/p?a=b&c=d1234').text).toBe('token=[REDACTED]'); // pragma: allowlist secret gitleaks:allow
    expect(redactSecrets('token: dGVzdFRva2VuMTIzNDU2Nzg5MA==').text).toBe('token: [REDACTED]'); // pragma: allowlist secret gitleaks:allow
    expect(redactSecrets('password=a:b').text).toBe('password=[REDACTED]');
    expect(redactSecrets('secret=key=a:b').text).toBe('secret=[REDACTED]');
    expect(redactSecrets('token=ab:cd12345678').text).toBe('token=[REDACTED]'); // pragma: allowlist secret gitleaks:allow
  });

  // Review on #1390 — values that merely CONTAIN a keyword before `:`/`=` were
  // fully redacted before the chain fix and must never regress to leaking.
  it.each<[string, string]>([
    ['api_key=AbCdPwD1234567890xyz==', 'AbCdPwD1234567890xyz'], // pragma: allowlist secret gitleaks:allow
    ['password=Xy7pwdQ9aB3k==', 'Xy7pwdQ9aB3k'], // pragma: allowlist secret gitleaks:allow
    ['api_key=aaTokenbbb9=', 'aaTokenbbb9'], // pragma: allowlist secret gitleaks:allow
    ['password=mytoken=short', 'mytoken'], // pragma: allowlist secret gitleaks:allow
    ['secret=pwd=abc', 'pwd=abc'], // pragma: allowlist secret gitleaks:allow
    ['https://u:p@host/x?password=pwd=abc', 'pwd=abc'], // pragma: allowlist secret gitleaks:allow
    ['password=MyPassword1: rejected', 'MyPassword1'], // pragma: allowlist secret gitleaks:allow
    ['Set password=Secret2024: done', 'Secret2024'], // pragma: allowlist secret gitleaks:allow
    ['password=SuperSecret1 = old value', 'SuperSecret1'], // pragma: allowlist secret gitleaks:allow
    ['cookie=session_token=abc', 'session_token=abc'], // pragma: allowlist secret gitleaks:allow
    ['access_token=refresh_token=abc', 'refresh_token=abc'], // pragma: allowlist secret gitleaks:allow
    ['password=mypassword=abc123XYZ', 'abc123XYZ'], // pragma: allowlist secret gitleaks:allow
    ['api-key=apikey=12345678abc', '12345678abc'], // pragma: allowlist secret gitleaks:allow
    ['x token=abcTokenXyz9=', 'abcTokenXyz9'], // pragma: allowlist secret gitleaks:allow
    ['x token=abcTokenXyz9= foo', 'abcTokenXyz9'], // pragma: allowlist secret gitleaks:allow
    ['x pwd=Pwd12345abc:', 'Pwd12345abc'], // pragma: allowlist secret gitleaks:allow
    ['{ token: Ab1pwdCDEFG= }', 'Ab1pwdCDEFG'], // pragma: allowlist secret gitleaks:allow
    ['x token=abcTokenXyz9= secret1234ab', 'abcTokenXyz9'], // pragma: allowlist secret gitleaks:allow
    ['x token: pwd: token:\n  abc12345xyz', 'abc12345xyz'], // pragma: allowlist secret gitleaks:allow
    ['password: pwd: secret:\nhunter2024x', 'hunter2024x'], // pragma: allowlist secret gitleaks:allow
    ['api_key: secret: password:\n  s3cr3tValue9', 's3cr3tValue9'], // pragma: allowlist secret gitleaks:allow
    ['x token=pwd: mytoken:\nabc12345x', 'abc12345x'], // pragma: allowlist secret gitleaks:allow
    ['api_key: token: abc12345xyz', 'abc12345xyz'], // pragma: allowlist secret gitleaks:allow
    ['password: secret: Bearer abcdefghijkl123456', 'abcdefghijkl123456'], // pragma: allowlist secret gitleaks:allow
    ['secret: password: Authorization: Basic dXNlcjpwYXNz', 'dXNlcjpwYXNz'], // pragma: allowlist secret gitleaks:allow
    ['api_key: password: Authorization: Bearer abc123XYZ', 'abc123XYZ'], // pragma: allowlist secret gitleaks:allow
    ['password: secret: -----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\n-----END PRIVATE KEY-----', 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASC'], // pragma: allowlist secret gitleaks:allow
    ['api_key: secret:\n-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAu1SU1LfVLPHCozMx\n-----END RSA PRIVATE KEY-----', 'MIIEowIBAAKCAQEAu1SU1LfVLPHCozMx'], // pragma: allowlist secret gitleaks:allow
    ['api_key=\nsecret=\nBearer abcdef123456789xyz', 'abcdef123456789xyz'], // pragma: allowlist secret gitleaks:allow
    ['token=mytoken:SECRET123abc', 'SECRET123abc'], // pragma: allowlist secret gitleaks:allow
    ['password: token: s3cr3tPassw0rd', 's3cr3tPassw0rd'], // pragma: allowlist secret gitleaks:allow
    ['password: secret: key=-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\n-----END PRIVATE KEY-----', 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASC'], // pragma: allowlist secret gitleaks:allow
    ['password: secret: (Bearer abcdefghijkl123456)', 'abcdefghijkl123456'], // pragma: allowlist secret gitleaks:allow
    ['password: secret: header=Bearer abcdefghijkl123456', 'abcdefghijkl123456'], // pragma: allowlist secret gitleaks:allow
    ['GITHUB_TOKEN=prefix api_key: secret: abc12345x', 'abc12345x'], // pragma: allowlist secret gitleaks:allow
    ['PWD=hunter secret: pwd: abc12345xyz', 'abc12345xyz'], // pragma: allowlist secret gitleaks:allow
    ['TOKEN=x token: pwd: abc12345x', 'abc12345x'], // pragma: allowlist secret gitleaks:allow
    ['DB_PASSWORD=x token: password:\nx = secret=\n  "hunter two"', 'hunter two'], // pragma: allowlist secret gitleaks:allow
    ['PWD=pwd=abc123xyz', 'abc123xyz'], // pragma: allowlist secret gitleaks:allow
  ])('does not leak any part of the value in %s', (input, secret) => {
    expect(redactSecrets(input).text).not.toContain(secret);
  });

  it('reveals nothing that the whole original redactSecrets hid (seeded differential fuzz)', () => {
    // Reference: a frozen copy of main's WHOLE redactSecrets (every rule, in
    // main's order). The new one may redact more, never less: any alphanumeric
    // run that main's output no longer shows must not reappear in ours.
    // mulberry32: every bit varies (an LCG's low bits barely do).
    let state = 0x1383;
    const random = (): number => {
      state = (state + 0x6d2b79f5) | 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const below = (n: number): number => Math.floor(random() * n);
    const pick = <T>(items: T[]): T => items[below(items.length)];
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    const word = (length: number): string => {
      let out = '';
      for (let i = 0; i < length; i++) out += alphabet[below(alphabet.length)];
      return out;
    };
    const keys = ['api_key', 'password', 'secret', 'client_secret', 'cookie', 'token', 'pwd', 'session_token', 'mytoken', 'PWD', 'TOKEN'];
    // Strict zero-diff parity with the frozen pre-#1579 snapshot for all non-`=\n` separators.
    const seps = [': ', '=', ':', ':\n  ', ': \n'];
    const fragments = ['Token', 'pwd', 'secret', 'password', '=', ':', '=', ':'];
    const pem = (): string =>
      ['-----BEGIN ' + pick(['', 'RSA ', 'EC ']) + 'PRIVATE KEY-----', word(40), word(40), '-----END PRIVATE KEY-----'].join('\n'); // gitleaks:allow
    const values: Array<() => string> = [
      () => word(8 + below(16)),
      () => `${word(10)}${pick(['=', '==', ':', ''])}`,
      () => `Bearer ${word(14 + below(10))}`,
      () => `Authorization: Bearer ${word(14 + below(10))}`,
      () => `Authorization: Basic ${word(16 + below(10))}`,
      () => pem(),
      () => `${pick(['key=', 'header=', '(', 'x:'])}${pem()}`,
      () => `${pick(['(', 'header=', 'x:'])}Bearer ${word(14 + below(10))}${pick(['', ')'])}`,
      () => `eyJ${word(12)}.${word(14)}.${word(14)}`,
      () => `https://user:${word(10)}@host.example/p`,
      () => `ghp_${word(30)}`,
      () => `sk-${word(30)}`,
      () => `${word(6)}${pick(fragments)}${word(5)}${pick(fragments)}${word(4)}`,
      () => `"${word(5)} ${word(6)}"`,
    ];
    let checked = 0;
    for (let i = 0; i < 5000; i++) {
      let chain = '';
      const chainLength = below(5);
      for (let k = 0; k < chainLength; k++) chain += `${pick(keys)}${pick(seps)}`;
      const input = `${pick(['', 'x ', '{ ', 'a\n', '  ', 'GITHUB_TOKEN=pre ', 'PWD=hunter ', 'DB_PASSWORD=x ', 'TOKEN=x ', 'API_KEY=a\nb: '])}${chain}${pick(values)()}${pick(['', ' foo', '\nnext: line', ' }'])}`;
      const mainOut = redactSecretsMain(input).text;
      const out = redactSecrets(input).text;
      for (const run of new Set(input.match(/[A-Za-z0-9+/_.-]{6,}/g) ?? [])) {
        if (mainOut.includes(run)) continue;
        checked++;
        if (out.includes(run)) {
          throw new Error(`${JSON.stringify(run)} revealed: ${JSON.stringify({ input, out, mainOut })}`);
        }
      }
    }
    expect(checked).toBeGreaterThan(2000);

    // Issue #1579 — verify non-assignment secret values after both unindented
    // `=\n` and indented `=\n  ` remain redacted (never rely on a whole-input
    // allowlist).
    for (const key of ['PASSWORD', 'TOKEN', 'PWD', 'api_key', 'client_secret', 'secret']) {
      for (const sep of ['=\n', '=\n  ']) {
        for (const secret of [
          'SGVsbG8gd29ybGQ=',
          'sk_live_abc123=',
          'app_secret12345=',
          'SGVsbG_d29ybGQ=',
          'FOO_BAR_BAZ_12345=',
          'Bearer abcdefghijklmnop',
        ]) {
          const out = redactSecrets(`${key}${sep}${secret}`).text;
          const needle = secret.startsWith('Bearer ') ? 'abcdefghijklmnop' : secret;
          expect(out).not.toContain(needle);
        }
      }
    }
  });

  it('redacts the value behind seeded random chains of 2-4 keys', () => {
    let state = 0x1382;
    const random = (): number => {
      state = (state + 0x6d2b79f5) | 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const keys = ['token', 'pwd', 'password', 'secret', 'api_key', 'cookie', 'client_secret'];
    // Only the separator before the value may contain a newline: a key that
    // starts a line is an env line, whose own rule redacts to end of line.
    const seps = [': ', '=', ':'];
    const lastSeps = [': ', '=', ':', ':\n  ', '=\n'];
    for (let i = 0; i < 1000; i++) {
      const length = 2 + Math.floor(random() * 3);
      let chain = '';
      for (let k = 0; k < length; k++) {
        const sepList = k === length - 1 ? lastSeps : seps;
        chain += `${keys[Math.floor(random() * keys.length)]}${sepList[Math.floor(random() * sepList.length)]}`;
      }
      const value = `Zq${Math.floor(random() * 1e9)}x`; // credential-shaped: letters + digits, >= 8 chars
      const out = redactSecrets(`x ${chain}${value}`).text;
      expect({ chain, out }).toEqual({ chain, out: expect.not.stringContaining(value) });
    }
  });

  it('redacts chained secrets even inside JSON strings, quotes, or between apostrophes', () => {
    const bareCases = [
      '{"note": "password: token: supersecret123"}',
      'say "password: token: supersecret123" please',
      "user's note: password: token: supersecret123 (that's leaked)",
    ];
    for (const input of bareCases) {
      const { text, summary } = redactSecrets(input);
      expect(text).not.toContain('supersecret123');
      expect(summary.by_type.key_value_secret).toBeGreaterThanOrEqual(2);
    }

    const quotedCases = [
      `user's note: password: token: "correct horse battery staple" (that's leaked)`,
      `say "password: token: 'correct horse battery staple'" please`,
      `user's note: password: token: 'correct horse battery staple' (that's leaked)`,
      `don't log password: token: 'correct horse battery staple'`,
      `12" pipe: password: token: "correct horse battery staple"`,
      `say "oops password: token: "correct horse battery staple""`,
    ];
    for (const input of quotedCases) {
      const { text } = redactSecrets(input);
      expect(text).not.toContain('correct horse battery staple');
    }

    const nestedKeyValue = 'x password: token: "alpha password=secret123 omega"'; // pragma: allowlist secret gitleaks:allow
    const nestedResult = redactSecrets(nestedKeyValue);
    expect(nestedResult.text).not.toContain('alpha');
    expect(nestedResult.text).not.toContain('secret123');
    expect(nestedResult.text).not.toContain('omega');

    const alreadyRedacted = redactSecrets('password: token: "[REDACTED]"');
    expect(alreadyRedacted.text).toBe('password: [REDACTED] "[REDACTED]"');
    expect(alreadyRedacted.summary.total).toBe(1);

    const prefixedSecret = redactSecrets('password: token: "[REDACTED]myrealpass123"');
    expect(prefixedSecret.text).toBe('password: [REDACTED] "[REDACTED]"');
    expect(prefixedSecret.text).not.toContain('myrealpass123');
    expect(prefixedSecret.summary.by_type.key_value_secret).toBeGreaterThanOrEqual(2);
  });

  it('still redacts PEM blocks when pre-rule chain masking hits the header or body (#1435)', () => {
    const headerChained = [
      'password: token: "-----BEGIN PRIVATE KEY-----"', // pragma: allowlist secret gitleaks:allow
      'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQ7uJ0j9mFq3Lr8s',
      '-----END PRIVATE KEY-----',
    ].join('\n');
    const headerRes = redactSecrets(headerChained);
    expect(headerRes.text).not.toContain('MIIEvQIBADAN');
    expect(headerRes.text).not.toContain('BEGIN PRIVATE KEY');
    expect(headerRes.text).not.toContain('END PRIVATE KEY');
    expect(headerRes.summary.by_type.ssh_private_key).toBe(1);

    const prefixedHeaderChained = [
      'password: token: "prefix1234-----BEGIN PRIVATE KEY-----"', // pragma: allowlist secret gitleaks:allow
      'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQ7uJ0j9mFq3Lr8s',
      '-----END PRIVATE KEY-----',
    ].join('\n');
    const prefixRes = redactSecrets(prefixedHeaderChained);
    expect(prefixRes.text).not.toContain('prefix1234');
    expect(prefixRes.text).not.toContain('MIIEvQIBADAN');
    expect(prefixRes.text).not.toContain('END PRIVATE KEY');

    const bodyLine = 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQ7uJ0j9mFq3Lr8s';
    const nextBodyLine = 'c2gtZWQyNTUxOQAAACD7uJ0j9mFq3Lr8sVtWuZ1aBcDeFgHiJkLmNoPqRsTuA==';
    const truncatedChained = [
      `password: token: ${bodyLine}`,
      '-----BEGIN OPENSSH PRIVATE KEY-----', // pragma: allowlist secret gitleaks:allow
      bodyLine,
      nextBodyLine,
    ].join('\n');
    const truncatedRes = redactSecrets(truncatedChained);
    expect(truncatedRes.text).not.toContain(bodyLine);
    expect(truncatedRes.text).not.toContain(nextBodyLine);
    expect(truncatedRes.text).not.toContain('BEGIN OPENSSH PRIVATE KEY');
    expect(truncatedRes.summary.by_type.ssh_private_key).toBe(1);

    // Other chain orderings and env-style chains must also keep their PEM match
    // intact instead of having an earlier single-line rule clobber the sentinel.
    for (const prefix of [
      'token: password: "-----BEGIN PRIVATE KEY-----"', // pragma: allowlist secret gitleaks:allow
      'password: secret: token: "-----BEGIN PRIVATE KEY-----"', // pragma: allowlist secret gitleaks:allow
      'MY_TOKEN=MY_PASSWORD="-----BEGIN PRIVATE KEY-----"', // pragma: allowlist secret gitleaks:allow
    ]) {
      const res = redactSecrets(`${prefix}\n${bodyLine}\n-----END PRIVATE KEY-----`);
      expect(res.text).not.toContain(bodyLine);
      expect(res.text).not.toContain('END PRIVATE KEY');
      expect(res.summary.by_type.ssh_private_key).toBe(1);
    }

    // A literal sentinel-like string inside a PEM body must never collide with
    // the mask sentinel and terminate the non-greedy PEM match early.
    const collisionInput = [
      'password: token: "-----END PRIVATE KEY-----"', // pragma: allowlist secret gitleaks:allow
      '-----BEGIN PRIVATE KEY-----', // pragma: allowlist secret gitleaks:allow
      bodyLine,
      '\u0000kb-chain-value-0\u0000',
      'SECRETBODYLINE_MUST_NOT_LEAK_12345678901234567890',
      '-----END PRIVATE KEY-----',
    ].join('\n');
    const collisionRes = redactSecrets(collisionInput);
    expect(collisionRes.text).not.toContain(bodyLine);
    expect(collisionRes.text).not.toContain('SECRETBODYLINE_MUST_NOT_LEAK');
    expect(collisionRes.text).not.toContain('END PRIVATE KEY');

    // Non-chained single-line secrets containing a PEM header must keep BOTH
    // their prefix secret / closing quote AND redact subsequent PEM body lines (#1456).
    const singleLinePrefixCases = [
      {
        input: `{"api_key": "REAL_KEY_999 -----BEGIN PRIVATE KEY-----"}\n${bodyLine}\n-----END PRIVATE KEY-----`, // pragma: allowlist secret gitleaks:allow
        leaked: 'REAL_KEY_999',
        expectedLine0: '{"api_key": "[REDACTED]"}',
      },
      {
        input: `API_KEY="SECRET_PREFIX_123 -----BEGIN PRIVATE KEY-----"\n${bodyLine}\n-----END PRIVATE KEY-----`, // pragma: allowlist secret gitleaks:allow
        leaked: 'SECRET_PREFIX_123',
        expectedLine0: 'API_KEY="[REDACTED]"',
      },
      {
        input: `password: "correct SECRET_HORSE -----BEGIN PRIVATE KEY-----"\n${bodyLine}\n-----END PRIVATE KEY-----`, // pragma: allowlist secret gitleaks:allow
        leaked: 'SECRET_HORSE',
        expectedLine0: 'password: "[REDACTED]"',
      },
      {
        input: `Cookie: session=COOKIE_SECRET_42 -----BEGIN PRIVATE KEY-----\n${bodyLine}\n-----END PRIVATE KEY-----`, // pragma: allowlist secret gitleaks:allow
        leaked: 'COOKIE_SECRET_42',
        expectedLine0: 'Cookie: [REDACTED]',
      },
    ];
    for (const c of singleLinePrefixCases) {
      const res = redactSecrets(c.input);
      expect(res.text).not.toContain(c.leaked);
      expect(res.text).not.toContain(bodyLine);
      expect(res.text).not.toContain('END PRIVATE KEY');
      expect(res.text.split('\n')[0]).toBe(c.expectedLine0);
      expect(res.summary.by_type.ssh_private_key).toBe(1);
    }

    // Truncated PEM body (no END line) after a single-line secret must also redact.
    const truncatedSingleLine = redactSecrets(
      `Cookie: session=abc -----BEGIN OPENSSH PRIVATE KEY-----\n${bodyLine}\n${nextBodyLine}\nkeep trailing line`, // pragma: allowlist secret gitleaks:allow
    );
    expect(truncatedSingleLine.text).not.toContain(bodyLine);
    expect(truncatedSingleLine.text).not.toContain(nextBodyLine);
    expect(truncatedSingleLine.text).toContain('keep trailing line');

    // A single-line rule consuming a PEM header with no body following must not
    // inject a bogus [REDACTED] line or increment ssh_private_key.
    const headerOnlySingleLine = redactSecrets(
      '{"api_key": "REAL_KEY_999 -----BEGIN PRIVATE KEY-----"}\nordinary prose line', // pragma: allowlist secret gitleaks:allow
    );
    expect(headerOnlySingleLine.text).toBe(
      '{"api_key": "[REDACTED]"}\nordinary prose line',
    );
    expect(headerOnlySingleLine.summary.by_type.ssh_private_key).toBeUndefined();

    // `END` followed by an unclosed `BEGIN` on the same line still redacts the
    // following PEM body.
    const endBeforeBegin = redactSecrets(
      `password: "-----END PRIVATE KEY----- -----BEGIN PRIVATE KEY-----"\n${bodyLine}\n-----END PRIVATE KEY-----`, // pragma: allowlist secret gitleaks:allow
    );
    expect(endBeforeBegin.text).not.toContain(bodyLine);
    expect(endBeforeBegin.summary.by_type.ssh_private_key).toBe(1);

    // If a collected chain value itself equals `-----END PRIVATE KEY-----` inside
    // a real PEM block, expanding it preserves origin/main's non-greedy first-END
    // matching semantics while still redacting the quoted chain value itself (#1456).
    const innerEndInput = [
      'password: token: "-----END PRIVATE KEY-----"', // pragma: allowlist secret gitleaks:allow
      '-----BEGIN PRIVATE KEY-----', // pragma: allowlist secret gitleaks:allow
      bodyLine,
      '"-----END PRIVATE KEY-----"', // pragma: allowlist secret gitleaks:allow
      'TRAILING_AFTER_INNER_END_1234567890',
      '-----END PRIVATE KEY-----',
    ].join('\n');
    const innerEndRes = redactSecrets(innerEndInput);
    const innerEndMain = redactSecretsMain(innerEndInput);
    expect(innerEndRes.text).not.toContain(bodyLine);
    expect(innerEndRes.text).not.toContain('"-----END PRIVATE KEY-----"');
    expect(innerEndRes.text.includes('TRAILING_AFTER_INNER_END_1234567890')).toBe(
      innerEndMain.text.includes('TRAILING_AFTER_INNER_END_1234567890'),
    );
  });

  it('redacts escaped quotes, nested JSON secrets, multiline/YAML scalars, dotenv quotes, and encrypted/indented truncated PEMs (#1501)', () => {
    // 1. Escaped quotes in json_secret, key_value_secret, and chained values.
    const jsonEscaped = '{"api_key":"abc\\"FAKE_JSON_TAIL_12345"}';
    expect(redactSecrets(jsonEscaped).text).toBe('{"api_key":"[REDACTED]"}');

    const chainedEscaped = 'token: pwd: "abc\\"FAKE_CHAIN_TAIL_12345"';
    expect(redactSecrets(chainedEscaped).text).not.toContain('FAKE_CHAIN_TAIL_12345');

    const singleEscaped = "password: 'abc\\'FAKE_SINGLE_TAIL_12345'";
    expect(redactSecrets(singleEscaped).text).toBe("password: '[REDACTED]'");

    // 2. Nested JSON-escaped payloads (depth 1 and depth 2).
    const nested1 = JSON.stringify({ payload: JSON.stringify({ api_key: 'NESTED_SECRET_12345' }) });
    expect(redactSecrets(nested1).text).not.toContain('NESTED_SECRET_12345');
    expect(redactSecrets(nested1).text).toContain('[REDACTED]');

    const nestedWithEscapedQuote = JSON.stringify({
      payload: JSON.stringify({ api_key: 'abc"NESTED_QUOTE_TAIL_67890' }),
    });
    expect(redactSecrets(nestedWithEscapedQuote).text).not.toContain('NESTED_QUOTE_TAIL_67890');

    const nested2 = JSON.stringify({
      outer: JSON.stringify({ inner: JSON.stringify({ api_key: 'DEEP_NESTED_SECRET_99' }) }),
    });
    expect(redactSecrets(nested2).text).not.toContain('DEEP_NESTED_SECRET_99');

    // 3. Unclosed/multiline quoted key_value_secret.
    const multilineUnclosed = 'password: "line1\nMULTILINE_SECRET_BODY"';
    expect(redactSecrets(multilineUnclosed).text).not.toContain('MULTILINE_SECRET_BODY');
    const multilineTrulyUnclosed = 'password: "line1\nUNCLOSED_SECRET_BODY\n\nkeep paragraph';
    const multilineRes = redactSecrets(multilineTrulyUnclosed).text;
    expect(multilineRes).not.toContain('UNCLOSED_SECRET_BODY');
    expect(multilineRes).toContain('keep paragraph');

    // 4. YAML literal and folded block scalars.
    const yamlLiteral = 'password: |\n  YAML_LINE_ONE\n  YAML_LINE_TWO\nother: safe';
    const yamlLiteralRes = redactSecrets(yamlLiteral).text;
    expect(yamlLiteralRes).not.toContain('YAML_LINE_ONE');
    expect(yamlLiteralRes).not.toContain('YAML_LINE_TWO');
    expect(yamlLiteralRes).toContain('other: safe');

    const yamlFolded = 'secret: >-\n  FOLDED_ONE\n\n  FOLDED_TWO\n\nnext: ok';
    const yamlFoldedRes = redactSecrets(yamlFolded).text;
    expect(yamlFoldedRes).not.toContain('FOLDED_ONE');
    expect(yamlFoldedRes).not.toContain('FOLDED_TWO');
    expect(yamlFoldedRes).toContain('next: ok');

    // 5. Dotenv escaped quotes and unquoted values with quote chars.
    expect(redactSecrets('FOO_SECRET="abc\\"DOTENV_TAIL_123"').text).toBe('FOO_SECRET="[REDACTED]"');
    expect(redactSecrets('FOO_SECRET=abc"DOTENV_UNQUOTED_123').text).toBe('FOO_SECRET=[REDACTED]');
    expect(redactSecrets('FOO_SECRET=""DOTENV_EMPTY_PREFIX_123').text).toBe('FOO_SECRET=[REDACTED]');
    expect(redactSecrets('TOKEN=abc"12345678').text).toBe('TOKEN=[REDACTED]');

    // 6. Encrypted and indented/blockquoted truncated PEM blocks.
    const encPem = [
      '-----BEGIN RSA PRIVATE KEY-----', // pragma: allowlist secret gitleaks:allow
      'Proc-Type: 4,ENCRYPTED',
      'DEK-Info: AES-128-CBC,0123456789ABCDEF0123456789ABCDEF',
      '',
      'MIIEpAIBAAKCAQEA7uJ0j9mFq3Lr8sVt',
    ].join('\n');
    const encRes = redactSecrets(encPem).text;
    expect(encRes).not.toContain('DEK-Info');
    expect(encRes).not.toContain('MIIEpAIBAAKCAQEA');

    const indentedPem = [
      'key: |',
      '  -----BEGIN RSA PRIVATE KEY-----', // pragma: allowlist secret gitleaks:allow
      '  MIIEpAIBAAKCAQEA7uJ0j9mFq3Lr8sVt',
      '  c2gtZWQyNTUxOQAAACD7uJ0j9mFq3Lr8',
    ].join('\n');
    const indentedRes = redactSecrets(indentedPem).text;
    expect(indentedRes).not.toContain('MIIEpAIBAAKCAQEA');
    expect(indentedRes).not.toContain('c2gtZWQyNTUxOQ');

    const quotedPem = [
      '> -----BEGIN RSA PRIVATE KEY-----', // pragma: allowlist secret gitleaks:allow
      '> Proc-Type: 4,ENCRYPTED',
      '> DEK-Info: AES-256-CBC,AABBCCDD',
      '>',
      '> MIIEpAIBAAKCAQEA7uJ0j9mFq3Lr8sVt',
    ].join('\n');
    const quotedRes = redactSecrets(quotedPem).text;
    expect(quotedRes).not.toContain('DEK-Info');
    expect(quotedRes).not.toContain('MIIEpAIBAAKCAQEA');
  });

  it('redacts private_key, private-key, bare PRIVATE_KEY=, YAML blocks, and multiline values (#1563)', () => {
    expect(redactSecrets('PRIVATE_KEY=supersecretvalue123').text).toBe('PRIVATE_KEY=[REDACTED]');
    expect(redactSecrets('export PRIVATE_KEY="multi word secret"').text).toBe('export PRIVATE_KEY="[REDACTED]"');
    expect(redactSecrets('PRIVATE_KEY=multi word secret tail').text).toBe('PRIVATE_KEY=[REDACTED]');
    expect(redactSecrets('"private_key": "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcw"').text).toBe( // pragma: allowlist secret gitleaks:allow
      '"private_key": "[REDACTED]"',
    );
    expect(redactSecrets('private_key: "secret-val"').text).toBe('private_key: "[REDACTED]"');
    expect(redactSecrets('private-key: "secret-val"').text).toBe('private-key: "[REDACTED]"');
    expect(redactSecrets('private-key: unquoted-secret').text).toBe('private-key: [REDACTED]');
    const nested = JSON.stringify({ payload: JSON.stringify({ private_key: 'NESTED_PRIV_KEY_SECRET' }) });
    expect(redactSecrets(nested).text).not.toContain('NESTED_PRIV_KEY_SECRET');
    const yamlBlock = 'private_key: |\n  supersecretline1\n  supersecretline2\nnext: ok';
    const yamlRes = redactSecrets(yamlBlock).text;
    expect(yamlRes).not.toContain('supersecretline1');
    expect(yamlRes).not.toContain('supersecretline2');
    expect(yamlRes).toContain('next: ok');
    const multiline = 'private_key: "line1\nMULTILINE_PRIV_KEY"';
    expect(redactSecrets(multiline).text).not.toContain('MULTILINE_PRIV_KEY');
    expect(redactSecrets('token: private_key: chainedPrivKey123').text).not.toContain('chainedPrivKey123'); // pragma: allowlist secret gitleaks:allow
    // Scanner parity on key_value_secret shapes.
    expect(detectSecretsInText('PRIVATE_KEY=supersecretvalue123').map((f) => f.category)).toContain('key_value_secret');
  });

  it('redacts unquoted [REDACTED]-prefixed secrets while leaving standalone [REDACTED] untouched (#1564)', () => {
    expect(redactSecrets('password: [REDACTED]myRealPass123').text).toBe('password: [REDACTED]');
    expect(redactSecrets('SECRET=[REDACTED]realSecretValue123').text).toBe('SECRET=[REDACTED]');
    expect(redactSecrets('token=[REDACTED]realToken12345').text).toBe('token=[REDACTED]');
    expect(redactSecrets('pwd=[REDACTED]realPass12345').text).toBe('pwd=[REDACTED]');
    expect(redactSecrets('password: [REDACTED]').text).toBe('password: [REDACTED]');
    expect(redactSecrets('password: [REDACTED] trailing').text).toBe('password: [REDACTED] trailing');
    expect(redactSecrets('{"password": [REDACTED]}').text).toBe('{"password": [REDACTED]}');
    expect(redactSecrets('password: [REDACTED], next: ok').text).toBe('password: [REDACTED], next: ok');
    expect(redactSecrets('token=[REDACTED]').summary.by_type.key_value_secret ?? 0).toBe(0);
  });

  it('redacts quoted Cookie headers, bare PASSWORD=, Bearer with =, and Authorization: Token (#1572)', () => {
    expect(redactSecrets('curl -H "Cookie: a=1; session=realSessionToken999"').text).toBe(
      'curl -H "Cookie: [REDACTED]"',
    );
    expect(redactSecrets("curl -H 'Cookie: a=1; session=realSessionToken999'").text).toBe(
      "curl -H 'Cookie: [REDACTED]'",
    );
    expect(redactSecrets('curl -H "Cookie: [REDACTED]"').text).toBe('curl -H "Cookie: [REDACTED]"');
    expect(redactSecrets('curl -H "Cookie: [REDACTED]session=realSessionToken999"').text).toBe(
      'curl -H "Cookie: [REDACTED]"',
    );
    expect(redactSecrets('PASSWORD=correct horse battery staple').text).toBe('PASSWORD=[REDACTED]');
    expect(redactSecrets('Bearer ab=cdefghijklmnop').text).toBe('Bearer [REDACTED]');
    expect(redactSecrets('Authorization: Token myopaqueapitoken12345').text).toBe(
      'Authorization: Token [REDACTED]',
    );
    expect(redactSecrets('Bearer abcdefghijk=').text).toBe('Bearer [REDACTED]');
  });

  it('preserves subsequent lines after empty dotenv secret assignments (#1579)', () => {
    expect(redactSecrets('FOO_SECRET=\nDEBUG=1').text).toBe('FOO_SECRET=\nDEBUG=1');
    expect(redactSecrets('PASSWORD=\nDEBUG=1').text).toBe('PASSWORD=\nDEBUG=1');
    expect(redactSecrets('FOO_SECRET=   \nDEBUG=1').text).toBe('FOO_SECRET=   \nDEBUG=1');
    expect(redactSecrets('PASSWORD=\t\r\nDEBUG=1').text).toBe('PASSWORD=\t\r\nDEBUG=1');
    expect(redactSecrets('TOKEN=\nDATABASE_URL=postgres12345').text).toBe(
      'TOKEN=\nDATABASE_URL=postgres12345',
    );
    expect(redactSecrets('PWD=\nDATABASE_URL=postgres12345').text).toBe(
      'PWD=\nDATABASE_URL=postgres12345',
    );
    expect(redactSecrets('FOO_SECRET=\nexport DEBUG=1').text).toBe('FOO_SECRET=\nexport DEBUG=1');
    expect(redactSecrets('FOO_SECRET=\n\nDEBUG=1').text).toBe('FOO_SECRET=\n\nDEBUG=1');
    // Non-ASCII / vertical horizontal whitespace after `=` still redacts (review round 2 on #1585).
    for (const input of [
      'PASSWORD=\u00a0mysecret123',
      'TOKEN=\u00a0mysecret1234',
      'FOO_SECRET=\u00a0mysecret123',
      'PASSWORD=\fmysecret123',
      'PASSWORD=\vmysecret123',
      'see password=\u00a0mysecret123',
    ]) {
      expect(redactSecrets(input).text).not.toContain('mysecret');
    }
    // Consecutive empty `FOO_SECRET=\nBAR_SECRET=` still preserves `DEBUG=1`;
    // `BAR_SECRET=` stays tracked in #1586 to avoid leaking uppercase `=`-padded secrets.
    expect(redactSecrets('FOO_SECRET=\nBAR_SECRET=\nDEBUG=1').text).toContain('\nDEBUG=1');
    // Bearer tokens, indented continuations, and single-`=`-padded tokens after
    // empty `=` remain redacted (review on #1585).
    expect(redactSecrets('session_token=\nBearer abcdefghijklmnop').text).not.toContain(
      'abcdefghijklmnop',
    );
    expect(redactSecrets('cookie=\n  (Bearer abcdefghijklmnop)').text).not.toContain(
      'abcdefghijklmnop',
    );
    expect(redactSecrets('PASSWORD=\n  SGVsbG8gd29ybGQ=').text).not.toContain('SGVsbG8gd29ybGQ=');
    expect(redactSecrets('client_secret=\n  dG9rZW4xMjM0NTY=').text).not.toContain(
      'dG9rZW4xMjM0NTY=',
    );
    expect(redactSecrets('TOKEN=\n  dG9rZW4xMjM0NTY=').text).not.toContain('dG9rZW4xMjM0NTY=');
    expect(redactSecrets('PWD=\n  dG9rZW4xMjM0NTY=').text).not.toContain('dG9rZW4xMjM0NTY=');
    expect(redactSecrets('api_key=\nwP9m5N0ZuZ=').text).not.toContain('wP9m5N0ZuZ=');
    expect(redactSecrets('secret=\n  dzRWUx4UGL=\nnext: line').text).not.toContain('dzRWUx4UGL=');
    expect(redactSecrets('PASSWORD=\nsk_live_abc123=').text).not.toContain('sk_live_abc123=');
    expect(redactSecrets('TOKEN=\napp_secret12345=').text).not.toContain('app_secret12345=');
    expect(redactSecrets('api_key=\nSGVsbG_d29ybGQ=').text).not.toContain('SGVsbG_d29ybGQ=');
    expect(redactSecrets('PASSWORD=\nSGVsbG_d29ybGQ=').text).not.toContain('SGVsbG_d29ybGQ=');
    expect(redactSecrets('TOKEN=\nabc_def123456=').text).not.toContain('abc_def123456=');
    expect(redactSecrets('api_key=\nfoo_bar123=').text).not.toContain('foo_bar123=');
    expect(redactSecrets('secret=\nmy_token123=\nnext: line').text).not.toContain('my_token123=');
    expect(redactSecrets('PASSWORD=\nFOO_BAR_BAZ_12345=').text).not.toContain(
      'FOO_BAR_BAZ_12345=',
    );
    // Guard against O(N^2) backtracking on trailing whitespace after empty `=` (review on #1585).
    for (const prefix of ['FOO_SECRET=', 'TOKEN=', 'PASSWORD=']) {
      for (const ch of [' ', '\u00a0']) {
        const startedAt = Date.now();
        const input = `${prefix}${ch.repeat(40_000)}\nDEBUG=1`;
        expect(redactSecrets(input).text).toBe(input);
        expect(Date.now() - startedAt).toBeLessThan(1_000);
      }
    }
  });

  it('redacts hyphen-suffixed and quoted-key/mixed-quote key_value_secret assignments (#1590)', () => {
    const sample = ['xK9m', 'P2qR', '7tW4', 'vZ8n', 'L3bC'].join('');
    const cases: Array<[string, string]> = [
      [`api-key-prod: ${sample}`, 'api-key-prod: [REDACTED]'],
      [`password-backup: ${sample}`, 'password-backup: [REDACTED]'],
      [`private_key-b64: ${sample}`, 'private_key-b64: [REDACTED]'],
      [`token-value: ${sample}`, 'token-value: [REDACTED]'],
      [`{'api_key': '${sample}'}`, "{'api_key': '[REDACTED]'}"],
      [`{"password": '${sample}'}`, '{"password": \'[REDACTED]\'}'],
    ];
    for (const [input, expected] of cases) {
      expect(detectSecretsInText(input).map((f) => f.category)).toContain('key_value_secret');
      expect(redactSecrets(input).text).toBe(expected);
    }
    expect(redactSecrets('password-policy: require-mixed-case-16chars').text).toBe(
      'password-policy: require-mixed-case-16chars',
    );
    expect(redactSecrets('secret-name: database-credentials-prod').text).toBe(
      'secret-name: database-credentials-prod',
    );
  });

  it('redacts lowercase and mixed-case bearer tokens without scrubbing prose (#1591)', () => {
    expect(redactSecrets('bearer xK9mP2qR7tW4vZ8nL3bC99').text).toBe('bearer [REDACTED]');
    expect(redactSecrets('BeArEr xK9mP2qR7tW4vZ8nL3bC99').text).toBe('BeArEr [REDACTED]');
    expect(redactSecrets('the bearer of good news').text).toBe('the bearer of good news');
  });

  it('redacts and detects password-only credential URLs with empty username (#1592)', () => {
    const redisUri = 'redis://:s3cr3tP4ssw0rd@redis.internal:6379/0';
    expect(detectSecretsInText(redisUri).map((f) => f.category)).toContain('credential_url');
    expect(redactSecrets(redisUri).text).toBe('redis://[REDACTED]@redis.internal:6379/0');
    const gitUri = 'https://:tok_abc123def456@github.com/org/repo.git';
    expect(detectSecretsInText(gitUri).map((f) => f.category)).toContain('credential_url');
    expect(redactSecrets(gitUri).text).toBe('https://[REDACTED]@github.com/org/repo.git');
  });

  it('redacts quoted Authorization headers and bare-CR truncated PEM blocks (#1606)', () => {
    expect(redactSecrets('Authorization: Bearer "xK9mP2qR7tW4vZ8nL3bC"').text).toBe(
      'Authorization: Bearer "[REDACTED]"',
    );
    expect(redactSecrets('Authorization: Basic "dXNlcjpwYXNzMTIz"').text).toBe(
      'Authorization: Basic "[REDACTED]"',
    );
    expect(redactSecrets("Authorization: Token 'xK9mP2qR7tW4vZ8nL3bC'").text).toBe(
      "Authorization: Token '[REDACTED]'",
    );
    expect(
      redactSecrets('-----BEGIN RSA PRIVATE KEY-----\rMIIEpAIBAAKCAQEA1234567890').text, // pragma: allowlist secret gitleaks:allow
    ).toBe('[REDACTED]');
    expect(
      redactSecrets('-----BEGIN RSA PRIVATE KEY-----\rProc-Type: 4,ENCRYPTED\rMIIEpAIBAAKCAQEA1234567890').text, // pragma: allowlist secret gitleaks:allow
    ).toBe('[REDACTED]');
  });
});
