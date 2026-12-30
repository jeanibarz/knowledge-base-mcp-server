import {
  IngestSecretDetectedError,
  assertNoIngestSecrets,
  detectSecretsInText,
} from './secret-scanner.js';
import {
  HIGH_ENTROPY_STANDALONE,
  MID_ENTROPY_KEY_VALUE,
  MID_ENTROPY_STANDALONE,
  SECRET_SCANNER_NEGATIVE_CORPUS,
  SECRET_SCANNER_POSITIVE_CORPUS,
} from './test-support/secret-scanner-corpus.js';

describe('ingest secret scanner', () => {
  it('detects curated credential shapes without returning matched payloads', () => {
    const cases = [
      ['aws_access_key', 'export AWS_ACCESS_KEY_ID=AKIAIOSFODNN7EXAMPLE'], // pragma: allowlist secret
      ['gcp_api_key', 'AIzaSyD-1234567890abcdefghijklmnopqrstu'], // pragma: allowlist secret
      ['github_token', 'ghp_1234567890abcdefghijklmnopqrstuvwxyzABCD'], // pragma: allowlist secret
      [
        'jwt',
        'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.vJ8eQhVZl2w5uXqO78Fpm_4ZcYc8-Ma5zJ5PpQ', // pragma: allowlist secret
      ],
      ['ssh_private_key', '-----BEGIN OPENSSH PRIVATE KEY-----'], // pragma: allowlist secret
      ['bearer_token', 'Authorization: Bearer abcDEF1234567890abcDEF1234567890'],
      ['azure_storage_key', 'AccountKey=abcDEF1234567890abcDEF1234567890abcDEF1234567890=='], // pragma: allowlist secret
      ['key_value_secret', 'password=abcDEF1234567890!'],
    ] as const;

    for (const [category, text] of cases) {
      expect(detectSecretsInText(text)).toEqual(expect.arrayContaining([
        expect.objectContaining({ category, chunkIndex: 0 }),
      ]));
    }
  });

  it('throws only when the feature is enabled and the KB is not bypassed', () => {
    const chunks = ['ordinary runbook text', 'token=abcDEF1234567890!'];

    expect(() => assertNoIngestSecrets(chunks, {
      relativePath: 'alpha/secret.md',
      knowledgeBaseName: 'alpha',
      scanOptions: { enabled: false, bypassKnowledgeBases: [] },
    })).not.toThrow();

    expect(() => assertNoIngestSecrets(chunks, {
      relativePath: 'alpha/secret.md',
      knowledgeBaseName: 'alpha',
      scanOptions: { enabled: true, bypassKnowledgeBases: ['alpha'] },
    })).not.toThrow();

    expect(() => assertNoIngestSecrets(chunks, {
      relativePath: 'alpha/secret.md',
      knowledgeBaseName: 'alpha',
      scanOptions: { enabled: true, bypassKnowledgeBases: [] },
    })).toThrow(IngestSecretDetectedError);
  });

  it('deduplicates categories and reports chunk indexes only', () => {
    try {
      assertNoIngestSecrets(
        ['password=abcDEF1234567890!', 'Bearer abcDEF1234567890abcDEF1234567890'],
        {
          relativePath: 'alpha/secret.md',
          knowledgeBaseName: 'alpha',
          scanOptions: { enabled: true, bypassKnowledgeBases: [] },
        },
      );
      throw new Error('expected scanner to throw');
    } catch (error) {
      expect(error).toBeInstanceOf(IngestSecretDetectedError);
      const secretError = error as IngestSecretDetectedError;
      expect(secretError.categories).toEqual(['bearer_token', 'key_value_secret']);
      expect(secretError.chunkIndexes).toEqual([0, 1]);
      expect(secretError.locations).toEqual(['chunk']);
      expect(secretError.message).not.toContain('abcDEF');
    }
  });

  it('can report frontmatter findings without inventing chunk indexes', () => {
    try {
      assertNoIngestSecrets(
        [{ content: '{"api_key":"AKIA1234567890ABCDEF"}', location: 'frontmatter' }], // pragma: allowlist secret
        {
          relativePath: 'alpha/secret.md',
          knowledgeBaseName: 'alpha',
          scanOptions: { enabled: true, bypassKnowledgeBases: [] },
        },
      );
      throw new Error('expected scanner to throw');
    } catch (error) {
      expect(error).toBeInstanceOf(IngestSecretDetectedError);
      const secretError = error as IngestSecretDetectedError;
      expect(secretError.categories).toEqual(['aws_access_key', 'key_value_secret']);
      expect(secretError.chunkIndexes).toEqual([]);
      expect(secretError.locations).toEqual(['frontmatter']);
    }
  });

  it('reports a whole-body file finding without inventing a chunk index (#1125)', () => {
    try {
      assertNoIngestSecrets(
        [{ content: 'AKIAIOSFODNN7EXAMPLE', location: 'file' }], // pragma: allowlist secret
        {
          relativePath: 'alpha/secret.md',
          knowledgeBaseName: 'alpha',
          scanOptions: { enabled: true, bypassKnowledgeBases: [] },
        },
      );
      throw new Error('expected scanner to throw');
    } catch (error) {
      expect(error).toBeInstanceOf(IngestSecretDetectedError);
      const secretError = error as IngestSecretDetectedError;
      expect(secretError.categories).toEqual(['aws_access_key']);
      expect(secretError.chunkIndexes).toEqual([]);
      expect(secretError.locations).toEqual(['file']);
    }
  });

  it.each(SECRET_SCANNER_POSITIVE_CORPUS.map((entry) => [entry.name, entry] as const))(
    'flags positive corpus entry: %s',
    (_name, entry) => {
      expect(detectSecretsInText(entry.payload)).toEqual(expect.arrayContaining([
        expect.objectContaining({ category: entry.expectedCategory, chunkIndex: 0 }),
      ]));
    },
  );

  it.each(SECRET_SCANNER_NEGATIVE_CORPUS.map((entry) => [entry.name, entry] as const))(
    'does not flag negative corpus entry: %s',
    (_name, entry) => {
      expect(detectSecretsInText(entry.payload)).toEqual([]);
    },
  );

  it('detects every AWS access-key prefix and rejects a 15-character remainder', () => {
    const prefixes = ['A3TA', 'AKIA', 'ASIA', 'AGPA', 'AIDA', 'AROA', 'AIPA', 'ANPA'] as const; // pragma: allowlist secret
    for (const prefix of prefixes) {
      expect(detectSecretsInText(`${prefix}IOSFODNN7EXAMPLE`)).toEqual(expect.arrayContaining([
        expect.objectContaining({ category: 'aws_access_key' }),
      ]));
    }
    expect(detectSecretsInText('AKIAIOSFODNN7EXAMPL')).toEqual([]); // pragma: allowlist secret
  });

  it('detects every SSH and PKCS#8 private-key BEGIN variant', () => {
    for (const kind of ['OPENSSH', 'RSA', 'DSA', 'EC', 'ENCRYPTED'] as const) {
      expect(detectSecretsInText(`-----BEGIN ${kind} PRIVATE KEY-----`)).toEqual( // pragma: allowlist secret
        expect.arrayContaining([expect.objectContaining({ category: 'ssh_private_key' })]),
      );
    }
    expect(detectSecretsInText('-----BEGIN PRIVATE KEY-----')).toEqual( // pragma: allowlist secret
      expect.arrayContaining([expect.objectContaining({ category: 'ssh_private_key' })]),
    );
  });

  it('detects gh[opsu]_ tokens of 36+ and ignores a ghr_ token as github_token', () => { // pragma: allowlist secret
    const body = '1234567890abcdefghijklmnopqrstuvwxyzABCD';
    for (const prefix of ['ghp_', 'gho_', 'ghu_', 'ghs_'] as const) { // pragma: allowlist secret
      expect(detectSecretsInText(`${prefix}${body}`)).toEqual(expect.arrayContaining([
        expect.objectContaining({ category: 'github_token' }),
      ]));
    }
    const ghrFindings = detectSecretsInText(`ghr_${body}`); // pragma: allowlist secret
    expect(ghrFindings.some((finding) => finding.category === 'github_token')).toBe(false);
  });

  it('skips shaped secrets whose captured value is below the 3.5 entropy floor', () => {
    expect(detectSecretsInText('password=aaaaaaaaaaaa')).toEqual([]);
    expect(detectSecretsInText('Bearer aaaaaaaaaaaaaaaaaaaaa')).toEqual([]);
    expect(detectSecretsInText(`password=${MID_ENTROPY_KEY_VALUE}`)).toEqual(expect.arrayContaining([
      expect.objectContaining({ category: 'key_value_secret' }),
    ]));
  });

  it('applies the 4.2 standalone entropy floor and charset/length gates', () => {
    expect(detectSecretsInText(HIGH_ENTROPY_STANDALONE)).toEqual(expect.arrayContaining([
      expect.objectContaining({ category: 'high_entropy' }),
    ]));
    expect(detectSecretsInText(MID_ENTROPY_STANDALONE)).toEqual([]);
    expect(detectSecretsInText('Aa0.Aa0.Aa0.Aa0.Aa0.Aa0.Aa0.Aa0.Aa0.Aa0x')).toEqual([]);
    expect(detectSecretsInText('abcdefghijklmnopqrstuvwxyz0123456789abc')).toEqual([]);
  });

  it('does not treat hex-only 40+ tokens or missing charset classes as standalone secrets', () => {
    expect(detectSecretsInText('a1b2c3d4e5f6789012345678901234567890abcd')).toEqual([]);
    expect(detectSecretsInText('ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789ABCD')).toEqual([]);
    expect(detectSecretsInText('abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMN')).toEqual([]);
  });

  it('resets global regex lastIndex so a second scan of the same text still matches', () => {
    const text = 'AKIAIOSFODNN7EXAMPLE'; // pragma: allowlist secret
    expect(detectSecretsInText(text)).toEqual(expect.arrayContaining([
      expect.objectContaining({ category: 'aws_access_key' }),
    ]));
    expect(detectSecretsInText(text)).toEqual(expect.arrayContaining([
      expect.objectContaining({ category: 'aws_access_key' }),
    ]));
  });

  it('preserves an explicit chunkIndex on structured inputs', () => {
    try {
      assertNoIngestSecrets(
        [{ content: 'password=Abcdefghijk1', chunkIndex: 3, location: 'chunk' }],
        {
          relativePath: 'alpha/secret.md',
          knowledgeBaseName: 'alpha',
          scanOptions: { enabled: true, bypassKnowledgeBases: [] },
        },
      );
      throw new Error('expected scanner to throw');
    } catch (error) {
      expect(error).toBeInstanceOf(IngestSecretDetectedError);
      expect((error as IngestSecretDetectedError).chunkIndexes).toEqual([3]);
    }
  });

  it('sorts mixed chunk and frontmatter locations without inventing indexes', () => {
    try {
      assertNoIngestSecrets(
        [
          { content: 'password=Abcdefghijk1', location: 'frontmatter' },
          'Bearer abcDEF1234567890abcDEF1234567890',
        ],
        {
          relativePath: 'alpha/secret.md',
          knowledgeBaseName: 'alpha',
          scanOptions: { enabled: true, bypassKnowledgeBases: [] },
        },
      );
      throw new Error('expected scanner to throw');
    } catch (error) {
      expect(error).toBeInstanceOf(IngestSecretDetectedError);
      const secretError = error as IngestSecretDetectedError;
      expect(secretError.locations).toEqual(['chunk', 'frontmatter']);
      expect(secretError.chunkIndexes).toEqual([1]);
    }
  });

  it('detects JSON-formatted, prefixed, and provider/header/URL secrets (#1502)', () => {
    const kvCases = [
      `{"password": "${MID_ENTROPY_KEY_VALUE}"}`,
      `{"api_key": "${MID_ENTROPY_KEY_VALUE}"}`,
      `{"token": "${MID_ENTROPY_KEY_VALUE}"}`,
      `{"secret": "${MID_ENTROPY_KEY_VALUE}"}`,
      `{"client_secret": "${MID_ENTROPY_KEY_VALUE}"}`,
      `{"private_key": "${MID_ENTROPY_KEY_VALUE}"}`,
      `db_password=${MID_ENTROPY_KEY_VALUE}`,
      `DB_PASSWORD=${MID_ENTROPY_KEY_VALUE}`,
      `my_api_key=${MID_ENTROPY_KEY_VALUE}`,
      `access_token: ${MID_ENTROPY_KEY_VALUE}`,
      `client_secret: ${MID_ENTROPY_KEY_VALUE}`,
    ];
    for (const sample of kvCases) {
      expect(detectSecretsInText(sample)).toEqual(
        expect.arrayContaining([expect.objectContaining({ category: 'key_value_secret' })]),
      );
    }

    const providerCases = [
      'sk-proj-abcdefghijklmnopqrstuvwx', // pragma: allowlist secret gitleaks:allow
      'sk-abcdefghijklmnopqrstuvwx', // pragma: allowlist secret gitleaks:allow
      'xoxb-1234567890-token', // pragma: allowlist secret gitleaks:allow
      'ghr_1234567890abcdefghij', // pragma: allowlist secret gitleaks:allow
      'github_pat_1234567890abcdefghij', // pragma: allowlist secret gitleaks:allow
    ];
    for (const sample of providerCases) {
      expect(detectSecretsInText(sample)).toEqual(
        expect.arrayContaining([expect.objectContaining({ category: 'provider_token' })]),
      );
    }

    expect(detectSecretsInText('OPENAI_API_KEY=sk-proj-abcdefghijklmnopqrstuvwx')).toEqual( // pragma: allowlist secret gitleaks:allow
      expect.arrayContaining([
        expect.objectContaining({ category: 'key_value_secret' }),
        expect.objectContaining({ category: 'provider_token' }),
      ]),
    );
    expect(detectSecretsInText('https://appuser:s3cr3tP4ss!@prod.internal/path')).toEqual(
      expect.arrayContaining([expect.objectContaining({ category: 'credential_url' })]),
    );
    expect(detectSecretsInText('Cookie: sessionid=abc123def456')).toEqual(
      expect.arrayContaining([expect.objectContaining({ category: 'cookie_header' })]),
    );
    expect(detectSecretsInText('Authorization: Basic dXNlcjpwYXNzd29yZA')).toEqual(
      expect.arrayContaining([expect.objectContaining({ category: 'authorization_header' })]),
    );
    // Low-entropy values still bypass key_value_secret.
    expect(detectSecretsInText('{"password": "aaaaaaaaaaaa"}')).toEqual([]);
    // Mid-line Cookie prose is not treated as a Cookie header.
    expect(detectSecretsInText('see Cookie: session=abc')).toEqual([]);
  });

  it('does not quarantine suffixed metadata keys or illustrative doc examples (#1530)', () => {
    const benignSamples = [
      'secretName: database-credentials-prod',
      'secret_name: prod-db-secret-bundle',
      'secretPath: /var/run/secrets/db-credentials',
      'tokenEndpoint: https://auth.example.com/oauth2/token',
      'token_endpoint: auth-service.internal/oauth2/token',
      'secretKeyRef: app-production-secret',
      'token_issuer: identity.company.internal',
      'password_policy: require-mixed-case-16chars',
      'postgres://user:password@host',
      'postgres://user:password@host:5432/mydb',
      'https://user:pass@host.example/path',
      'postgres://user:<password>@prod.internal/app',
      'postgres://user:${DB_PASSWORD}@prod.internal/app',
      'postgres://user:***@prod.internal/app',
      'Authorization: Basic <base64-credentials>',
      'Authorization: Basic ${BASIC_AUTH}',
      'Authorization: Basic YOUR_BASE64_CREDENTIALS',
      'Authorization: Basic base64-encoded-credentials',
      'Authorization: Basic aaaaaaaaaaaa',
      'Cookie: name=value',
      'Cookie: session=<token>',
      'Cookie: sessionid=your-session-id',
      'Cookie: sessionid=example-cookie-token',
      'Cookie: sessionid=aaaaaaaaaaaa',
      'Cookie: ...',
      'Set-Cookie: sessionid=<id>; Path=/; HttpOnly; Secure',
      'Set-Cookie: Expires=Wed, 21 Oct 2025 07:28:00 GMT; Path=/',
    ];
    for (const sample of benignSamples) {
      expect(detectSecretsInText(sample)).toEqual([]);
    }

    // Real credential shapes with allowed suffixes, non-placeholder URLs, and
    // high-entropy headers remain detected.
    const realKeyValues = [
      `secret_key=${MID_ENTROPY_KEY_VALUE}`,
      `secretValue: ${MID_ENTROPY_KEY_VALUE}`,
      `DB_PASSWORD_PROD=${MID_ENTROPY_KEY_VALUE}`,
      `api_key_v2=${MID_ENTROPY_KEY_VALUE}`,
      `aws_secret_access_key=${MID_ENTROPY_KEY_VALUE}`,
      `SECRET_KEY_BASE=${MID_ENTROPY_KEY_VALUE}`,
    ];
    for (const sample of realKeyValues) {
      expect(detectSecretsInText(sample)).toEqual(
        expect.arrayContaining([expect.objectContaining({ category: 'key_value_secret' })]),
      );
    }

    expect(detectSecretsInText('postgres://user:$DB_PASSWORD@prod.internal/app')).toEqual([]);
    expect(detectSecretsInText('Cookie: sessionid=$SESSION_TOKEN_PROD')).toEqual([]);
    expect(detectSecretsInText('postgres://svc:$Summer2024@db.prod/app')).toEqual(
      expect.arrayContaining([expect.objectContaining({ category: 'credential_url' })]),
    );
    expect(detectSecretsInText('Cookie: sessionid=$Abcdef12345')).toEqual(
      expect.arrayContaining([expect.objectContaining({ category: 'cookie_header' })]),
    );
    expect(detectSecretsInText('postgres://admin:password@prod-db.internal/app')).toEqual(
      expect.arrayContaining([expect.objectContaining({ category: 'credential_url' })]),
    );
    expect(detectSecretsInText('https://alice:s3cretpass@example.com/repo.git')).toEqual(
      expect.arrayContaining([expect.objectContaining({ category: 'credential_url' })]),
    );
    expect(detectSecretsInText('Set-Cookie: sessionid=abc123def456; HttpOnly; Secure')).toEqual(
      expect.arrayContaining([expect.objectContaining({ category: 'cookie_header' })]),
    );
    expect(detectSecretsInText('Cookie: theme=dark; sessionid=abc123def456')).toEqual(
      expect.arrayContaining([expect.objectContaining({ category: 'cookie_header' })]),
    );
    // Skipping a placeholder URL earlier in the text must not hide a real URL later.
    expect(detectSecretsInText(
      'Example: postgres://user:password@host\nActual: postgres://svc:R3alP4ss!@db.internal/prod',
    )).toEqual(
      expect.arrayContaining([expect.objectContaining({ category: 'credential_url' })]),
    );
  });

  it('uses a length-aware entropy floor for short Basic authorization tokens (#1552)', () => {
    // base64("a:bcdef") -> "YTpiY2RlZg" (length 10, entropy ~3.12 < 3.5 but > log2(10)-0.5)
    expect(detectSecretsInText('Authorization: Basic YTpiY2RlZg')).toEqual(
      expect.arrayContaining([expect.objectContaining({ category: 'authorization_header' })]),
    );
    // Low-entropy short token remains ignored.
    expect(detectSecretsInText('Authorization: Basic abababab')).toEqual([]);
    expect(detectSecretsInText('Authorization: Basic aabbccdd')).toEqual([]);
  });

  it('detects [REDACTED]-prefixed secrets while ignoring standalone [REDACTED] (#1564)', () => {
    expect(detectSecretsInText('password: [REDACTED]Xq7Rt2Vn9Kw4Zp').map((f) => f.category)).toContain('key_value_secret');
    expect(detectSecretsInText('SECRET=[REDACTED]aB3xY9zK1mNpQ2').map((f) => f.category)).toContain('key_value_secret');
    expect(detectSecretsInText('password: [REDACTED]')).toEqual([]);
    expect(detectSecretsInText('password: [REDACTED] trailing prose')).toEqual([]);
    expect(detectSecretsInText('SECRET=[REDACTED]aaaaaaaaaaaa')).toEqual([]);
  });

  it('uses a length-aware entropy floor for 8-11 char session cookies (#1572)', () => {
    expect(detectSecretsInText('Cookie: sid=a1b2c3d4e5').map((f) => f.category)).toContain('cookie_header');
    expect(detectSecretsInText('Cookie: session=abcdefghijk').map((f) => f.category)).toContain('cookie_header');
    expect(detectSecretsInText('Cookie: sid=abababab')).toEqual([]);
  });

  it('detects password-only credential URLs with empty username (#1592)', () => {
    expect(detectSecretsInText('redis://:s3cr3tP4ssw0rd@redis.internal:6379/0').map((f) => f.category)).toContain(
      'credential_url',
    );
    expect(detectSecretsInText('redis://:password@redis.internal:6379/0').map((f) => f.category)).toContain(
      'credential_url',
    );
    // Placeholder host or template password still skips illustrative examples.
    expect(detectSecretsInText('redis://:password@localhost:6379/0')).toEqual([]);
    expect(detectSecretsInText('redis://:<password>@redis.internal:6379/0')).toEqual([]);
  });

  it('detects quoted Authorization: Basic header tokens (#1606)', () => {
    expect(detectSecretsInText('Authorization: Basic "dXNlcjpwYXNzMTIz"').map((f) => f.category)).toContain(
      'authorization_header',
    );
    expect(detectSecretsInText("Authorization: Basic 'dXNlcjpwYXNzMTIz'").map((f) => f.category)).toContain(
      'authorization_header',
    );
    expect(detectSecretsInText('Authorization: Basic "base64-encoded-credentials"')).toEqual([]);
  });
});
