import { resolveIngestSecretScanOptions, type IngestSecretScanOptions } from './config/ingest.js';

export type SecretFindingCategory =
  | 'aws_access_key'
  | 'gcp_api_key'
  | 'github_token'
  | 'provider_token'
  | 'jwt'
  | 'ssh_private_key'
  | 'bearer_token'
  | 'authorization_header'
  | 'cookie_header'
  | 'credential_url'
  | 'azure_storage_key'
  | 'key_value_secret'
  | 'high_entropy';

export type SecretScanLocation = 'chunk' | 'frontmatter' | 'file';

export interface SecretScanInput {
  content: string;
  chunkIndex?: number;
  location: SecretScanLocation;
}

export interface SecretScanFinding {
  category: SecretFindingCategory;
  chunkIndex?: number;
  location: SecretScanLocation;
}

export class IngestSecretDetectedError extends Error {
  readonly code = 'KB_INGEST_SECRET_DETECTED';
  readonly categories: SecretFindingCategory[];
  readonly chunkIndexes: number[];
  readonly locations: SecretScanLocation[];

  constructor(relativePath: string, findings: readonly SecretScanFinding[]) {
    const categories = uniqueSorted(findings.map((finding) => finding.category));
    const chunkIndexes = uniqueSortedNumbers(
      findings.flatMap((finding) => (
        typeof finding.chunkIndex === 'number' ? [finding.chunkIndex] : []
      )),
    );
    const locations = uniqueSortedStrings(findings.map((finding) => finding.location)) as SecretScanLocation[];
    super(
      `secret-like content detected in ${relativePath} ` +
        `(${categories.join(', ')}); file quarantined before embedding`,
    );
    this.name = 'IngestSecretDetectedError';
    this.categories = categories;
    this.chunkIndexes = chunkIndexes;
    this.locations = locations;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

const SECRET_PATTERNS: ReadonlyArray<{
  category: SecretFindingCategory;
  pattern: RegExp;
  entropyCheck?: boolean;
}> = [
  { category: 'aws_access_key', pattern: /\b(?:A3T[A-Z0-9]|AKIA|ASIA|AGPA|AIDA|AROA|AIPA|ANPA)[A-Z0-9]{16}\b/g },
  { category: 'gcp_api_key', pattern: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { category: 'github_token', pattern: /\bgh[opsu]_[A-Za-z0-9_]{36,}\b/g },
  {
    category: 'provider_token',
    pattern: /\b(?:sk-(?:proj-)?[A-Za-z0-9_-]{20,}|ghr_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abprs]-[A-Za-z0-9-]{10,})\b/g,
  },
  { category: 'jwt', pattern: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g },
  { category: 'ssh_private_key', pattern: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/g },
  { category: 'credential_url', pattern: /\b[a-z][a-z0-9+.-]{0,30}:\/\/([^/\s:@]*):([^/\s@]+)@([^/\s:?#]*)/gi },
  {
    category: 'authorization_header',
    pattern: /\bAuthorization\s*:\s*Basic\s+(?:(["'])((?:\\.|(?!\1)[^\\\r\n])+)\1|([^\s"'`,;]+))/gi,
  },
  { category: 'cookie_header', pattern: /^[ \t]*(?:Cookie|Set-Cookie)\s*:\s*(\S[^\r\n]*)/gim },
  { category: 'bearer_token', pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}\b/gi, entropyCheck: true },
  { category: 'azure_storage_key', pattern: /\bAccountKey=[A-Za-z0-9+/=]{40,}\b/gi, entropyCheck: true },
  {
    category: 'key_value_secret',
    pattern: /\b[A-Za-z0-9_-]{0,63}(?:password|passwd|pwd|api[_-]?key|client[_-]?secret|private[_-]?key|secret|token)(?:[_-]?(?:(?:access|signing|encryption|master|session|auth|api)[_-]?key|key[_-]?(?:base|val(?:ue)?)|val(?:ue)?|key|secret|token|raw|b64|base64|hex|pem|prod|dev|staging|stage|test|live|local|primary|secondary|old|new|current|next|backup|v?\d+))?['"]?\s*[:=]\s*['"]?(?:\[REDACTED\])?([A-Za-z0-9._~+/=-]{12,})/gi,
    entropyCheck: true,
  },
];

const HIGH_ENTROPY_TOKEN = /\b[A-Za-z0-9._~+/=-]{40,}\b/g;
const MIN_SECRET_ENTROPY = 3.5;
const MIN_STANDALONE_ENTROPY = 4.2;
const MIN_COOKIE_SECRET_LENGTH = 8;

const PLACEHOLDER_LITERALS = new Set([
  'changeme',
  'change-me',
  'change_me',
  'placeholder',
  'example',
  'dummy',
  'redacted',
  '[redacted]',
  'value',
  'todo',
  'tbd',
  'none',
  'null',
]);

const PLACEHOLDER_CREDENTIAL_WORDS = new Set([
  'pass',
  'password',
  'passwd',
  'pwd',
  'secret',
  'token',
  'key',
  'apikey',
  'api_key',
  'api-key',
]);

const PLACEHOLDER_USERS = new Set([
  'user',
  'username',
  'usr',
  'u',
  'login',
  'name',
  'account',
  'demo',
  'example',
  'foo',
  'bar',
  'me',
  'you',
]);

const PLACEHOLDER_HOSTS = new Set([
  'host',
  'hostname',
  'db',
  'dbhost',
  'db-host',
  'db_host',
  'server',
  'localhost',
  '127.0.0.1',
  'example',
  'example.com',
  'example.org',
  'example.net',
  'host.example',
]);

const PLACEHOLDER_HOST_SUFFIXES = [
  '.example',
  '.example.com',
  '.example.org',
  '.example.net',
  '.local',
  '.invalid',
];

const COOKIE_ATTRIBUTES = new Set([
  'path',
  'domain',
  'expires',
  'max-age',
  'samesite',
  'priority',
  'httponly',
  'secure',
  'partitioned',
]);

export function detectSecretsInText(
  text: string,
  chunkIndex = 0,
  location: SecretScanLocation = 'chunk',
): SecretScanFinding[] {
  const findings: SecretScanFinding[] = [];
  const seen = new Set<string>();

  for (const { category, pattern, entropyCheck } of SECRET_PATTERNS) {
    pattern.lastIndex = 0;
    for (const match of text.matchAll(pattern)) {
      if (shouldSkipSecretMatch(category, match)) {
        continue;
      }
      const value = match[1] ?? match[0];
      if (entropyCheck === true && shannonEntropy(value) < MIN_SECRET_ENTROPY) {
        continue;
      }
      addFinding(findings, seen, { category, chunkIndex, location });
      break;
    }
  }

  HIGH_ENTROPY_TOKEN.lastIndex = 0;
  for (const match of text.matchAll(HIGH_ENTROPY_TOKEN)) {
    const token = match[0];
    if (looksLikeStandaloneSecret(token) && shannonEntropy(token) >= MIN_STANDALONE_ENTROPY) {
      addFinding(findings, seen, { category: 'high_entropy', chunkIndex, location });
      break;
    }
  }

  return findings;
}

export function assertNoIngestSecrets(
  chunks: ReadonlyArray<string | SecretScanInput>,
  options: {
    relativePath: string;
    knowledgeBaseName: string;
    scanOptions?: IngestSecretScanOptions;
  },
): void {
  const scanOptions = options.scanOptions ?? resolveIngestSecretScanOptions();
  if (!scanOptions.enabled || scanOptions.bypassKnowledgeBases.includes(options.knowledgeBaseName)) {
    return;
  }

  const findings = chunks.flatMap((chunk, chunkIndex) => {
    if (typeof chunk === 'string') {
      return detectSecretsInText(chunk, chunkIndex, 'chunk');
    }
    const findingsForInput = detectSecretsInText(chunk.content, chunk.chunkIndex ?? 0, chunk.location);
    if (chunk.chunkIndex !== undefined) return findingsForInput;
    return findingsForInput.map((finding) => ({
      category: finding.category,
      location: finding.location,
    }));
  });
  if (findings.length > 0) {
    throw new IngestSecretDetectedError(options.relativePath, findings);
  }
}

function shouldSkipSecretMatch(category: SecretFindingCategory, match: RegExpMatchArray): boolean {
  if (category === 'credential_url') {
    const user = match[1] ?? '';
    const password = match[2] ?? '';
    const host = match[3] ?? '';
    if (isPlaceholderTemplateOrLiteral(password)) return true;
    return (
      isPlaceholderCredentialWord(password) &&
      ((user.length > 0 && isPlaceholderUser(user)) || isPlaceholderHost(host))
    );
  }
  if (category === 'authorization_header') {
    const token = match[2] ?? match[3] ?? '';
    if (!/^[A-Za-z0-9+/=_-]{8,}$/.test(token)) return true;
    if (isPlaceholderTemplateOrLiteral(token)) return true;
    if (/placeholder|example|redacted|base64|credentials|encoded|your[-_]/i.test(token)) return true;
    // Shannon entropy is bounded above by log2(length), so short real Basic
    // tokens (e.g. 10-char base64 of `a:bcdef`, max ~3.32) can never hit 3.5.
    const minEntropy = Math.min(MIN_SECRET_ENTROPY, Math.log2(token.length) - 0.5);
    return shannonEntropy(token) < minEntropy;
  }
  if (category === 'cookie_header') {
    const headerValue = match[1] ?? '';
    for (const part of headerValue.split(';')) {
      const eq = part.indexOf('=');
      if (eq === -1) continue;
      const name = part.slice(0, eq).trim().toLowerCase();
      if (COOKIE_ATTRIBUTES.has(name)) continue;
      const rawVal = part.slice(eq + 1).trim().replace(/^(['"])(.*)\1$/, '$2');
      if (rawVal.length < MIN_COOKIE_SECRET_LENGTH) continue;
      if (isPlaceholderTemplateOrLiteral(rawVal)) continue;
      if (/placeholder|example|redacted|your[-_]/i.test(rawVal)) continue;
      // Shannon entropy is bounded above by log2(length), so 8-11 char real
      // session cookies (e.g. 10 distinct chars, max ~3.32) can never hit 3.5.
      const minEntropy = Math.min(MIN_SECRET_ENTROPY, Math.log2(rawVal.length) - 0.5);
      if (shannonEntropy(rawVal) >= minEntropy) return false;
    }
    return true;
  }
  return false;
}

function isPlaceholderTemplateOrLiteral(value: string): boolean {
  if (value.length === 0) return true;
  if (/^(?:<[^>]*>|\$\{[^}]*\}|\{\{[^}]*\}\})$/.test(value)) return true;
  // Case-sensitive so real `$MixedCase` passwords/tokens are not mistaken for env vars.
  if (/^\$[A-Z_][A-Z0-9_]*$/.test(value)) return true;
  if (/^(.)\1+$/.test(value)) return true;
  if (/^your[-_]/i.test(value)) return true;
  return PLACEHOLDER_LITERALS.has(value.toLowerCase());
}

function isPlaceholderCredentialWord(value: string): boolean {
  return PLACEHOLDER_CREDENTIAL_WORDS.has(value.toLowerCase());
}

function isPlaceholderUser(value: string): boolean {
  return isPlaceholderTemplateOrLiteral(value) || PLACEHOLDER_USERS.has(value.toLowerCase());
}

function isPlaceholderHost(value: string): boolean {
  if (isPlaceholderTemplateOrLiteral(value)) return true;
  const normalized = value.replace(/:\d+$/, '').toLowerCase();
  if (PLACEHOLDER_HOSTS.has(normalized)) return true;
  return PLACEHOLDER_HOST_SUFFIXES.some((suffix) => normalized.endsWith(suffix));
}

function looksLikeStandaloneSecret(token: string): boolean {
  if (/^https?:\/\//i.test(token)) return false;
  if (/^[0-9a-f]{40,}$/i.test(token)) return false;
  return (
    /[a-z]/.test(token) &&
    /[A-Z]/.test(token) &&
    /\d/.test(token) &&
    /[._~+/=-]/.test(token)
  );
}

function shannonEntropy(value: string): number {
  if (value.length === 0) return 0;
  const counts = new Map<string, number>();
  for (const char of value) {
    counts.set(char, (counts.get(char) ?? 0) + 1);
  }
  let entropy = 0;
  for (const count of counts.values()) {
    const probability = count / value.length;
    entropy -= probability * Math.log2(probability);
  }
  return entropy;
}

function addFinding(
  findings: SecretScanFinding[],
  seen: Set<string>,
  finding: SecretScanFinding,
): void {
  const key = `${finding.category}:${finding.location}:${finding.chunkIndex ?? 'none'}`;
  if (seen.has(key)) return;
  seen.add(key);
  findings.push(finding);
}

function uniqueSorted(values: readonly SecretFindingCategory[]): SecretFindingCategory[] {
  return Array.from(new Set(values)).sort((a, b) => a.localeCompare(b));
}

function uniqueSortedNumbers(values: readonly number[]): number[] {
  return Array.from(new Set(values)).sort((a, b) => a - b);
}

function uniqueSortedStrings(values: readonly string[]): string[] {
  return Array.from(new Set(values)).sort((a, b) => a.localeCompare(b));
}
