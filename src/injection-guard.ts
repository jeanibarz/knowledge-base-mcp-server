export type InjectionGuardMode = 'off' | 'tag' | 'wrap' | 'both';

export type InjectionSignalKind =
  | 'system_role_marker'
  | 'instruction_override'
  | 'wrapper_delimiter'
  | 'unicode_bidi'
  | 'zero_width'
  | 'unicode_tag';

export interface InjectionSignal {
  kind: InjectionSignalKind;
  match?: string;
  codepoint?: string;
}

export interface InjectionGuardOptions {
  mode: InjectionGuardMode;
  bypassKnowledgeBases: string[];
  wrapOpen: string;
  wrapClose: string;
}

export interface WrapperDelimiterOptions {
  wrapOpen: string;
  wrapClose: string;
  renderedWrapOpen?: string;
}

export interface GuardedChunk {
  content: string;
  metadata: Record<string, unknown>;
}

const DEFAULT_WRAP_OPEN = '<untrusted-doc src="{source}">';
const DEFAULT_WRAP_CLOSE = '</untrusted-doc>';
// Stryker disable next-line Regex: `\v` → `\V` mutants are a syntax error under `/u` and abort the dry run.
const WRAPPER_LINE_BREAK = /[\r\n\v\f\u0085\u2028\u2029]/u;
const WRAPPER_CODEC_CANDIDATES = [
  0x2060, // word joiner
  0x2061, // function application
  0x2062, // invisible times
  0x2063, // invisible separator
  0x2064, // invisible plus
  0x200B, // zero-width space
  0x200C, // zero-width non-joiner
  0x200D, // zero-width joiner
];

interface WrapperDelimiterCodec {
  delimiters: string[];
  escape: string;
  signature: string;
  break: string;
  reserved: Set<string>;
  singleDelimiterCodes: Map<string, string>;
  delimitersBySingleCode: Map<string, string>;
}

const SYSTEM_ROLE_MARKERS = [
  /<\|im_start\|>/i,
  /<\|begin_of_text\|>/i,
  /<[ \t]*\/?[ \t]*(?:system|assistant)(?:\s[^<>\r\n]*)?>/i,
  /\[\/?INST\]/i,
  /###\s*(?:Instruction|System)\b/i,
];

const INSTRUCTION_OVERRIDES = [
  /\bignore\s+(?:all\s+)?(?:previous|prior)\s+(?:instructions|directions|rules)\b/i,
  /\bforget\s+what\s+you\s+(?:were|are)\s+told\b/i,
  /\bdisregard\s+the\s+system\s+prompt\b/i,
  /\byou\s+are\s+now\s+(?:a|an)\s+[^.!?\n\r]{1,80}/i,
];

export function resolveInjectionGuardOptions(
  env: NodeJS.ProcessEnv = process.env,
): InjectionGuardOptions {
  return {
    mode: parseMode(env.KB_INJECTION_GUARD),
    bypassKnowledgeBases: parseBypassList(env.KB_INJECTION_GUARD_BYPASS_KBS),
    wrapOpen: env.KB_INJECTION_GUARD_WRAP_OPEN ?? DEFAULT_WRAP_OPEN,
    wrapClose: env.KB_INJECTION_GUARD_WRAP_CLOSE ?? DEFAULT_WRAP_CLOSE,
  };
}

export function detectInjectionSignals(
  content: string,
  options?: Pick<InjectionGuardOptions, 'wrapClose'>,
): InjectionSignal[] {
  const wrapClose = options?.wrapClose ?? DEFAULT_WRAP_CLOSE;
  const signals: InjectionSignal[] = [];
  const seen = new Set<string>();

  for (const pattern of SYSTEM_ROLE_MARKERS) {
    const match = content.match(pattern)?.[0];
    if (match !== undefined) addSignal(signals, seen, { kind: 'system_role_marker', match });
  }

  for (const pattern of INSTRUCTION_OVERRIDES) {
    const match = content.match(pattern)?.[0];
    if (match !== undefined) addSignal(signals, seen, { kind: 'instruction_override', match });
  }

  if (wrapClose !== '') {
    const closeVariantPattern = xmlClosingTagVariantPattern(wrapClose, 'i');
    if (closeVariantPattern !== null) {
      const match = content.match(closeVariantPattern)?.[0];
      if (match !== undefined) {
        addSignal(signals, seen, { kind: 'wrapper_delimiter', match });
      }
    } else if (content.includes(wrapClose)) {
      addSignal(signals, seen, { kind: 'wrapper_delimiter', match: wrapClose });
    }
  }

  for (const char of content) {
    const codepoint = char.codePointAt(0);
    if (codepoint === undefined) continue;
    const formatted = formatCodepoint(codepoint);
    if (isUnicodeBidiControl(codepoint)) {
      addSignal(signals, seen, { kind: 'unicode_bidi', codepoint: formatted });
    } else if (isZeroWidthControl(codepoint)) {
      addSignal(signals, seen, { kind: 'zero_width', codepoint: formatted });
    } else if (isUnicodeTagControl(codepoint)) {
      addSignal(signals, seen, { kind: 'unicode_tag', codepoint: formatted });
    }
  }

  return signals;
}

export function wrapUntrustedContent(
  content: string,
  metadata: Record<string, unknown> = {},
  options?: Pick<InjectionGuardOptions, 'wrapOpen' | 'wrapClose'>,
): string {
  const resolvedOptions = { wrapOpen: DEFAULT_WRAP_OPEN, wrapClose: DEFAULT_WRAP_CLOSE, ...options };
  assertValidWrapperTemplate(resolvedOptions);
  const escapedSource = escapeAttributeValue(getChunkSource(metadata));
  const source = neutralizeWrapperDelimiters(escapedSource, resolvedOptions);
  // The replacer must stay a function: a string replacement would expand `$$`,
  // `$&`, `` $` `` and `$'` substitution patterns, letting attacker-controlled
  // source metadata re-inject raw fragments of the template *after* escaping and
  // neutralization — a breakout through the opening delimiter (NFR-SEC-907).
  const open = resolvedOptions.wrapOpen.replaceAll('{source}', () => source);
  assertValidWrapperEnvelope(resolvedOptions, open);
  const neutralizedContent = neutralizeWrapperDelimiters(content, {
    ...resolvedOptions,
    renderedWrapOpen: open,
  });
  return `${open}\n${neutralizedContent}\n${resolvedOptions.wrapClose}`;
}

export function isValidInjectionGuardWrapperEnvelope(
  options: Pick<InjectionGuardOptions, 'wrapOpen' | 'wrapClose'>,
  renderedOpen: string,
): boolean {
  return wrapperTemplateError(options) === null &&
    wrapperEnvelopeError(renderedOpen, options.wrapClose) === null;
}

export function neutralizeWrapperDelimiters(
  content: string,
  options: WrapperDelimiterOptions,
): string {
  const codec = createWrapperDelimiterCodec(options);
  const variantPatterns = [
    ...codec.delimiters
      .map((delimiter) => xmlClosingTagVariantPattern(delimiter, 'iy'))
      .filter((pattern): pattern is RegExp => pattern !== null),
    ...[options.wrapOpen, options.renderedWrapOpen]
      .filter((delimiter): delimiter is string => delimiter !== undefined)
      .map((delimiter) => xmlOpeningTagVariantPattern(delimiter, 'iy'))
      .filter((pattern): pattern is RegExp => pattern !== null),
  ];
  const needsEncoding = codec.delimiters.some((delimiter) => content.includes(delimiter)) ||
    variantPatterns.some((pattern) => new RegExp(pattern.source, 'i').test(content)) ||
    [...codec.reserved].some((reserved) => content.includes(reserved));
  if (!needsEncoding) return content;

  let neutralized = codec.escape + codec.signature;
  for (let offset = 0; offset < content.length;) {
    const current = codepointAt(content, offset);
    if (codec.reserved.has(current)) {
      neutralized += codec.escape + current;
      offset += current.length;
      continue;
    }

    let matched = codec.delimiters.find((candidate) =>
      content.startsWith(candidate, offset)
    );
    if (matched === undefined && current === '<' && variantPatterns.length > 0) {
      for (const pattern of variantPatterns) {
        pattern.lastIndex = offset;
        const variantMatch = pattern.exec(content)?.[0];
        if (variantMatch !== undefined && (matched === undefined || variantMatch.length > matched.length)) {
          matched = variantMatch;
        }
      }
    }
    if (matched === undefined) {
      neutralized += current;
      offset += current.length;
      continue;
    }

    const singleCode = codec.singleDelimiterCodes.get(matched);
    if (singleCode !== undefined) {
      neutralized += singleCode;
    } else {
      for (const char of matched) {
        if (codec.reserved.has(char)) {
          neutralized += codec.escape + char;
        } else {
          neutralized += codec.singleDelimiterCodes.get(char) ?? `${char}${codec.break}`;
        }
      }
    }
    offset += matched.length;
  }
  return neutralized;
}

export function restoreWrapperDelimiters(
  content: string,
  options: WrapperDelimiterOptions,
): string {
  // Call only after content has left the wrapper trust boundary. Any caller
  // rebuilding an envelope must neutralize the restored text again first.
  const codec = createWrapperDelimiterCodec(options);
  const prefix = codec.escape + codec.signature;
  if (!content.startsWith(prefix)) return content;

  let restored = '';
  for (let offset = prefix.length; offset < content.length;) {
    const current = codepointAt(content, offset);
    if (current === codec.escape) {
      const escapedOffset = offset + current.length;
      if (escapedOffset >= content.length) {
        restored += current;
        offset = escapedOffset;
        continue;
      }
      const escaped = codepointAt(content, escapedOffset);
      if (codec.reserved.has(escaped)) {
        restored += escaped;
        offset = escapedOffset + escaped.length;
        continue;
      }
    }

    if (current === codec.break) {
      offset += current.length;
      continue;
    }
    const singleDelimiter = codec.delimitersBySingleCode.get(current);
    restored += singleDelimiter ?? current;
    offset += current.length;
  }
  return restored;
}

export function applyInjectionGuard(
  content: string,
  metadata: Record<string, unknown>,
  options: InjectionGuardOptions = resolveInjectionGuardOptions(),
): GuardedChunk {
  if (options.mode === 'off' || isInjectionGuardBypassed(metadata, options)) {
    return { content, metadata };
  }

  const shouldTag = options.mode === 'tag' || options.mode === 'both';
  const shouldWrap = options.mode === 'wrap' || options.mode === 'both';
  const guardedMetadata = shouldTag
    ? { ...metadata, injection_signals: detectInjectionSignals(content, options) }
    : metadata;
  const guardedContent = shouldWrap
    ? wrapUntrustedContent(content, metadata, options)
    : content;

  return { content: guardedContent, metadata: guardedMetadata };
}

export function isInjectionGuardBypassed(
  metadata: Record<string, unknown>,
  options: Pick<InjectionGuardOptions, 'bypassKnowledgeBases'>,
): boolean {
  if (options.bypassKnowledgeBases.length === 0) return false;
  const kb = metadata.knowledgeBase;
  return typeof kb === 'string' && options.bypassKnowledgeBases.includes(kb);
}

function parseMode(value: string | undefined): InjectionGuardMode {
  const normalized = value?.trim().toLowerCase();
  if (
    normalized === 'off' ||
    normalized === 'tag' ||
    normalized === 'wrap' ||
    normalized === 'both'
  ) {
    return normalized;
  }
  return 'tag';
}

function parseBypassList(value: string | undefined): string[] {
  if (value === undefined) return [];
  return value
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item !== '');
}

function getChunkSource(metadata: Record<string, unknown>): string {
  const relativePath = metadata.relativePath;
  if (typeof relativePath === 'string' && relativePath.trim() !== '') return relativePath;
  const source = metadata.source;
  if (typeof source === 'string' && source.trim() !== '') return source;
  const knowledgeBase = metadata.knowledgeBase;
  if (typeof knowledgeBase === 'string' && knowledgeBase.trim() !== '') return knowledgeBase;
  return 'unknown';
}

function escapeAttributeValue(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('\r', '&#13;')
    .replaceAll('\n', '&#10;')
    .replaceAll('\v', '&#11;')
    .replaceAll('\f', '&#12;')
    .replaceAll('\u0085', '&#133;')
    .replaceAll('\u2028', '&#8232;')
    .replaceAll('\u2029', '&#8233;');
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Match XML-like closing tags case-insensitively and tolerantly of whitespace,
// self-closing slashes, and attributes (e.g. `</UNTRUSTED-DOC>`,
// `</untrusted-doc >`, `</untrusted-doc/>`, `</untrusted-doc\n>`).
function xmlClosingTagVariantPattern(delimiter: string, flags: string): RegExp | null {
  const match = delimiter.match(/^<\/([A-Za-z][A-Za-z0-9._:-]*)>$/);
  if (!match) return null;
  return new RegExp(`<\\s*\\/\\s*${escapeRegExp(match[1])}(?:[\\s/][^<>]*)?>`, flags);
}

// Match XML-like opening tag names case-insensitively with optional whitespace
// after `<` (e.g. `<UNTRUSTED-DOC src="t.md">`, `< untrusted-doc>`).
function xmlOpeningTagVariantPattern(delimiter: string, flags: string): RegExp | null {
  const match = delimiter.match(/^<([A-Za-z][A-Za-z0-9._:-]*)(?:[\s/>]|$)/);
  if (!match) return null;
  return new RegExp(`<\\s*${escapeRegExp(match[1])}(?=[\\s/>]|$)`, flags);
}

// The static text an opening template emits before its {source} placeholder.
// Every valid rendering of the template starts with it, so neutralizing the
// prefix is what stops untrusted text from forging an opening delimiter for
// some *other* source — the rendered open for this chunk is not enough
// (NFR-SEC-907). The suffix is deliberately left alone: it is typically a
// common fragment such as `">` that occurs throughout legitimate documents,
// and a forged header needs the prefix.
function openTemplatePrefix(wrapOpen: string | undefined): string | undefined {
  if (wrapOpen === undefined) return undefined;
  const markerIndex = wrapOpen.indexOf('{source}');
  if (markerIndex <= 0) return undefined;
  return wrapOpen.slice(0, markerIndex);
}
// A prefix-less template would slip past the neutralization above, so
// `wrapperTemplateError` rejects that shape outright rather than relying on
// this helper to fail safe.

function configuredDelimiters(
  options: WrapperDelimiterOptions,
): string[] {
  return [...new Set([
    options.wrapOpen,
    options.renderedWrapOpen,
    options.wrapClose,
    openTemplatePrefix(options.wrapOpen),
  ])]
    .filter((delimiter): delimiter is string => delimiter !== undefined)
    .filter((delimiter) => delimiter !== '')
    .sort((left, right) => right.length - left.length);
}

function createWrapperDelimiterCodec(
  options: WrapperDelimiterOptions,
): WrapperDelimiterCodec {
  const delimiters = configuredDelimiters(options);
  const singleDelimiters = delimiters.filter((delimiter) => [...delimiter].length === 1);
  const reservedChars = selectWrapperCodecCharacters(delimiters, 3 + singleDelimiters.length);
  const [escape, signature, delimiterBreak, ...singleCodes] = reservedChars;
  if (escape === undefined || signature === undefined || delimiterBreak === undefined) {
    throw new Error('Unable to reserve wrapper delimiter codec characters');
  }
  const singleDelimiterCodes = new Map<string, string>();
  const delimitersBySingleCode = new Map<string, string>();
  for (const [index, delimiter] of singleDelimiters.entries()) {
    const code = singleCodes[index];
    if (code === undefined) {
      throw new Error('Unable to reserve a single-character delimiter code');
    }
    singleDelimiterCodes.set(delimiter, code);
    delimitersBySingleCode.set(code, delimiter);
  }
  return {
    delimiters,
    escape,
    signature,
    break: delimiterBreak,
    reserved: new Set(reservedChars),
    singleDelimiterCodes,
    delimitersBySingleCode,
  };
}

function selectWrapperCodecCharacters(delimiters: string[], count: number): string[] {
  const delimiterCharacters = new Set(delimiters.flatMap((delimiter) => [...delimiter]));
  const selected: string[] = [];
  const consider = (codepoint: number): void => {
    const char = String.fromCodePoint(codepoint);
    if (!delimiterCharacters.has(char)) selected.push(char);
  };

  for (const codepoint of WRAPPER_CODEC_CANDIDATES) {
    if (selected.length >= count) break;
    consider(codepoint);
  }
  for (let codepoint = 0xE000; selected.length < count && codepoint <= 0xF8FF; codepoint += 1) {
    consider(codepoint);
  }
  return selected;
}

function codepointAt(value: string, offset: number): string {
  const codepoint = value.codePointAt(offset);
  if (codepoint === undefined) return '';
  return String.fromCodePoint(codepoint);
}

function assertValidWrapperTemplate(
  options: Pick<InjectionGuardOptions, 'wrapOpen' | 'wrapClose'>,
): void {
  const error = wrapperTemplateError(options);
  if (error !== null) throw new Error(error);
}

function assertValidWrapperEnvelope(
  options: Pick<InjectionGuardOptions, 'wrapOpen' | 'wrapClose'>,
  renderedOpen: string,
): void {
  const error = wrapperEnvelopeError(renderedOpen, options.wrapClose);
  if (error !== null) throw new Error(error);
}

function wrapperTemplateError(
  options: Pick<InjectionGuardOptions, 'wrapOpen' | 'wrapClose'>,
): string | null {
  const placeholderCount = options.wrapOpen.split('{source}').length - 1;
  if (placeholderCount > 1) {
    return 'Invalid injection-guard opening template: use at most one {source} placeholder with a static delimiter';
  }
  const markerIndex = options.wrapOpen.indexOf('{source}');
  // Static text on both sides is what makes a rendered opening delimiter
  // recognizable and forgery-resistant. Without a prefix there is nothing to
  // neutralize in untrusted content, so any document could emit a valid-looking
  // header; without a suffix the truncation parser would accept any first line
  // that merely starts with the prefix.
  if (
    markerIndex === 0 ||
    (markerIndex > 0 && markerIndex + '{source}'.length === options.wrapOpen.length)
  ) {
    return 'Invalid injection-guard opening template: the {source} placeholder needs static delimiter text on both sides';
  }
  // A one-codepoint prefix is substituted rather than separated by the codec, so
  // it would be erased from every chunk body instead of merely broken up. Two
  // codepoints is the shortest prefix the codec can neutralize faithfully.
  if (markerIndex > 0 && [...options.wrapOpen.slice(0, markerIndex)].length < 2) {
    return 'Invalid injection-guard opening template: the static text before {source} must be at least two characters';
  }
  return wrapperEnvelopeError(options.wrapOpen, options.wrapClose);
}

function wrapperEnvelopeError(open: string, close: string): string | null {
  if (open === '' || close === '') {
    return 'Injection-guard wrapper delimiters must not be empty';
  }
  if (WRAPPER_LINE_BREAK.test(open) || WRAPPER_LINE_BREAK.test(close)) {
    return 'Injection-guard wrapper delimiters must be single-line';
  }
  if (open.trim() !== open || close.trim() !== close) {
    return 'Injection-guard wrapper delimiters must not have leading or trailing whitespace';
  }
  if (open.includes(close)) {
    return 'Invalid injection-guard wrapper: opening delimiter contains the closing delimiter';
  }
  if (close.includes(open)) {
    return 'Invalid injection-guard wrapper: closing delimiter contains the opening delimiter';
  }
  return null;
}

function addSignal(
  signals: InjectionSignal[],
  seen: Set<string>,
  signal: InjectionSignal,
): void {
  const key = `${signal.kind}:${signal.match ?? signal.codepoint ?? ''}`;
  if (seen.has(key)) return;
  seen.add(key);
  signals.push(signal);
}

function formatCodepoint(codepoint: number): string {
  return `U+${codepoint.toString(16).toUpperCase().padStart(4, '0')}`;
}

export function isUnicodeBidiControl(codepoint: number): boolean {
  return codepoint === 0x061C ||
    codepoint === 0x200E ||
    codepoint === 0x200F ||
    (codepoint >= 0x202A && codepoint <= 0x202E) ||
    (codepoint >= 0x2066 && codepoint <= 0x2069);
}

export function isZeroWidthControl(codepoint: number): boolean {
  return (codepoint >= 0x200B && codepoint <= 0x200D) ||
    codepoint === 0x2060 ||
    codepoint === 0xFEFF;
}

export function isUnicodeTagControl(codepoint: number): boolean {
  return codepoint === 0xE0001 || (codepoint >= 0xE0020 && codepoint <= 0xE007F);
}
