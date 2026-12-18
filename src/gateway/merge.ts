import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { explainSearchHits, type MatchReason } from '../tools/impact.js';
import type { ResultSource } from './types.js';

/** One item of a tool result's content array (text, image, resource, ...). */
export type ContentItem = CallToolResult['content'][number];

/** A result row that says which side produced it. */
export type TaggedRow = Record<string, unknown> & { source: ResultSource };

export interface ParsedPayload {
  /** The first text item parsed as JSON; undefined when there is none or it is not JSON (a miss). */
  json: unknown;
  /** Text of the first text item; '' when the result has none. */
  text: string;
  /** Every other content item in order, e.g. the {"knowledge": ...} item the hosted knowledge filter appends. */
  extras: ContentItem[];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const contentOf = (result: CallToolResult): ContentItem[] => (Array.isArray(result.content) ? result.content : []);

/**
 * Splits a tool result into its parsed payload and the rest. Only the first text item is parsed:
 * later items are metadata of the caller's (knowledge hints, gateway warnings) and must pass through
 * untouched. A plain-text answer such as "Table Foo not found." is not JSON, so `json` is undefined.
 */
export function parsePayload(result: CallToolResult): ParsedPayload {
  const content = contentOf(result);
  const index = content.findIndex((item) => item.type === 'text');
  if (index < 0) return { json: undefined, text: '', extras: [...content] };
  const first = content[index];
  const text = first.type === 'text' ? first.text : '';
  const extras = content.filter((_, position) => position !== index);
  try {
    return { json: JSON.parse(text) as unknown, text, extras };
  } catch {
    return { json: undefined, text, extras };
  }
}

/**
 * True when a result carries no data to merge: the tool failed, or its first text item is not JSON.
 * Tools that answer in plain text (resolve_label) succeed with text; check `text` for those.
 */
export function isMiss(result: CallToolResult): boolean {
  return result.isError === true || parsePayload(result).json === undefined;
}

/**
 * Marks rows with the side they came from. Local rows lose their numeric `id`: it is a rowid of the
 * local database and collides with the hosted ids. Entries that are not objects cannot be tagged and are dropped.
 */
export function tag(rows: readonly unknown[], source: ResultSource): TaggedRow[] {
  return rows.filter(isRecord).map((row) => {
    const { id, ...rest } = row;
    const kept = source === 'local' && typeof id === 'number' ? rest : row;
    return { ...kept, source };
  });
}

/**
 * Removes rows with a repeated key. The first occurrence keeps its position, but a local row always
 * wins over a hosted one, and the surviving local row says it hides a hosted twin with `shadowedHosted: true`.
 * Rows without `source: 'local'` count as hosted.
 */
export function dedupeBy<T extends object>(rows: readonly T[], keyOf: (row: T) => string): (T & { shadowedHosted?: boolean })[] {
  const isLocal = (row: T) => (row as Record<string, unknown>).source === 'local';
  const kept: (T & { shadowedHosted?: boolean })[] = [];
  const positions = new Map<string, number>();
  for (const row of rows) {
    const key = keyOf(row);
    const position = positions.get(key);
    if (position === undefined) {
      positions.set(key, kept.length);
      kept.push(row);
      continue;
    }
    const existing = kept[position];
    if (isLocal(existing) && !isLocal(row)) {
      kept[position] = { ...existing, shadowedHosted: true };
    } else if (!isLocal(existing) && isLocal(row)) {
      kept[position] = { ...row, shadowedHosted: true };
    }
  }
  return kept;
}

/**
 * Removes the hosted row that has a twin on the local side, and says so on the local row with
 * `shadowedHosted: true`. Unlike dedupeBy, rows repeated within one side stay: a list from the index can hold
 * the same row several times (one reference per field with the same EDT, one per data source on the same
 * table), and the tool on that side lists them all. Rows without `source: 'local'` count as hosted; the order
 * is kept.
 */
export function dedupeAcrossSides<T extends object>(rows: readonly T[], keyOf: (row: T) => string): (T & { shadowedHosted?: boolean })[] {
  const isLocal = (row: T) => (row as Record<string, unknown>).source === 'local';
  const localKeys = new Set(rows.filter(isLocal).map(keyOf));
  const hostedKeys = new Set(rows.filter((row) => !isLocal(row)).map(keyOf));
  return rows
    .filter((row) => isLocal(row) || !localKeys.has(keyOf(row)))
    .map((row) => (isLocal(row) && hostedKeys.has(keyOf(row)) ? { ...row, shadowedHosted: true } : row));
}

const MATCH_RANK: Record<MatchReason, number> = { exact: 0, prefix: 1, substring: 2, token: 3, member: 4, glossary: 5, fuzzy: 6, similar: 7 };

const textOf = (value: unknown): string => (typeof value === 'string' ? value : '');

/**
 * Orders merged search hits exact name > prefix > substring > other token > member > glossary > fuzzy > similar member, the same classes
 * explainSearchHits reports. The sort is stable and a local row goes before a hosted one within a class,
 * so the order each side already had (full-text rank) survives inside a class.
 */
export function rankSearchHits<T extends object>(query: string, rows: readonly T[]): T[] {
  const named = rows.map((row) => {
    const fields = row as Record<string, unknown>;
    return {
      name: textOf(fields.name),
      type: textOf(fields.type),
      package: textOf(fields.package),
      member: fields.member,
      memberType: fields.memberType,
      memberMatch: fields.memberMatch,
      glossaryTerm: fields.glossaryTerm,
      fuzzy: fields.fuzzy,
      distance: fields.distance,
    };
  });
  const explained = explainSearchHits(query, named);
  return rows
    .map((row, index) => ({
      row,
      index,
      tier: MATCH_RANK[explained[index].match],
      side: (row as Record<string, unknown>).source === 'local' ? 0 : 1,
    }))
    .sort((a, b) => a.tier - b.tier || a.side - b.side || a.index - b.index)
    .map(({ row }) => row);
}

/** Text of the trailing item withWarnings appends, so a second call can extend it instead of adding another. */
const warningItem = (warnings: readonly string[]): ContentItem => ({
  type: 'text',
  text: JSON.stringify({ gateway: { warnings } }),
});

/** The warnings of an item written by withWarnings, or null when the item is something else. */
function warningsIn(item: ContentItem | undefined): string[] | null {
  if (!item || item.type !== 'text') return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(item.text);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || Object.keys(parsed).length !== 1 || !isRecord(parsed.gateway)) return null;
  const { gateway } = parsed;
  if (Object.keys(gateway).length !== 1 || !Array.isArray(gateway.warnings)) return null;
  return gateway.warnings.every((entry) => typeof entry === 'string') ? (gateway.warnings as string[]) : null;
}

/** The gateway warnings a result already carries (empty when none). */
export function warningsOf(result: CallToolResult): string[] {
  return warningsIn(contentOf(result).at(-1)) ?? [];
}

/**
 * Appends a trailing {"gateway":{"warnings":[...]}} text item. Nothing changes when there are no warnings;
 * warnings the result already carries are kept once, in the same item.
 */
export function withWarnings(result: CallToolResult, warnings: readonly string[]): CallToolResult {
  const content = [...contentOf(result)];
  const existing = warningsIn(content.at(-1));
  const known = new Set(existing ?? []);
  const added = [...new Set(warnings)].filter((warning) => warning !== '' && !known.has(warning));
  if (added.length === 0) return result;
  if (existing) content[content.length - 1] = warningItem([...existing, ...added]);
  else content.push(warningItem(added));
  return { ...result, content };
}

/** Rewrites each warning of the trailing warnings item with `fix`; the result is returned as is when none changes. */
export function mapWarnings(result: CallToolResult, fix: (warning: string) => string): CallToolResult {
  const content = [...contentOf(result)];
  const existing = warningsIn(content.at(-1));
  if (!existing) return result;
  const next = existing.map(fix);
  if (next.every((warning, index) => warning === existing[index])) return result;
  content[content.length - 1] = warningItem([...new Set(next)]);
  return { ...result, content };
}

/** A successful JSON result. extras (e.g. the hosted knowledge item) follow the payload; warnings come last. */
export function jsonResult(value: unknown, extras: readonly ContentItem[] = [], warnings: readonly string[] = []): CallToolResult {
  const payload: ContentItem = { type: 'text', text: JSON.stringify(value) ?? 'null' };
  return withWarnings({ content: [payload, ...extras] }, warnings);
}

/** A successful plain-text result. */
export function textResult(text: string, extras: readonly ContentItem[] = [], warnings: readonly string[] = []): CallToolResult {
  return withWarnings({ content: [{ type: 'text', text }, ...extras] }, warnings);
}

export function errorResult(message: string): CallToolResult {
  return { content: [{ type: 'text', text: message }], isError: true };
}

/** Deeper than any tool argument; a value this nested is treated as private rather than walked. */
const MAX_SCAN_DEPTH = 32;

const IDENTIFIER = /[\p{L}_][\p{L}\p{N}_]*/gu;

/**
 * Whether any string inside `value` (nested objects and arrays included) has an identifier token that
 * starts with one of the prefixes, ignoring case. "Contoso" matches `ContosoCustTable`, `CustTable.Contoso`
 * and `@Contoso:Label` but not `NotContoso`. Object keys are not scanned.
 */
export function containsPrivateName(value: unknown, prefixes: readonly string[]): boolean {
  const wanted = prefixes.map((prefix) => prefix.trim().toLowerCase()).filter((prefix) => prefix !== '');
  if (wanted.length === 0) return false;
  const scan = (node: unknown, depth: number): boolean => {
    if (typeof node === 'string') {
      return (node.match(IDENTIFIER) ?? []).some((token) => {
        const lower = token.toLowerCase();
        return wanted.some((prefix) => lower.startsWith(prefix));
      });
    }
    if (typeof node !== 'object' || node === null) return false;
    if (depth >= MAX_SCAN_DEPTH) return true;
    const children = Array.isArray(node) ? node : Object.values(node);
    return children.some((child) => scan(child, depth + 1));
  };
  return scan(value, 0);
}

/**
 * Identifier chains as object references are written: tokens joined by '.' or ':' (CustTable.insert,
 * SalesFormLetter.run, @SYS:Label). A space or any other character starts a new chain.
 */
const IDENTIFIER_CHAIN = /[\p{L}_][\p{L}\p{N}_]*(?:[.:][\p{L}_][\p{L}\p{N}_]*)*/gu;

/**
 * Whether any string inside `value` (nested objects and arrays included) has an identifier chain that
 * `isListed` does not accept. The predicate gets the whole chain, so a check can tell the reference
 * `CustTable.insert` from a bare `insert`. Object keys are not scanned.
 */
export function containsUnlistedName(value: unknown, isListed: (chain: readonly string[]) => boolean): boolean {
  const scan = (node: unknown, depth: number): boolean => {
    if (typeof node === 'string') {
      return (node.match(IDENTIFIER_CHAIN) ?? []).some((chain) => !isListed(chain.split(/[.:]/)));
    }
    if (typeof node !== 'object' || node === null) return false;
    if (depth >= MAX_SCAN_DEPTH) return true;
    const children = Array.isArray(node) ? node : Object.values(node);
    return children.some((child) => scan(child, depth + 1));
  };
  return scan(value, 0);
}

/** A single string longer than this is a pasted payload, never a name or a short query. */
export const MAX_FORWARDED_STRING_LENGTH = 4096;

/**
 * XML markup, in the forms an exported or drafted AOT element has: a declaration, CDATA, a comment, a closing tag,
 * a tag with an attribute, a self-closing tag, or the opening tag of an AOT element (`<AxClass`, `<AxTable`, ...).
 * A bare `<Name>` is not enough on its own, so a .NET generic type name such as `List<String>` is not markup.
 */
const XML_MARKUP =
  /<\?xml|<!\[CDATA\[|<!--|<\/[A-Za-z_][\w.:-]*\s*>|<[A-Za-z_][\w.:-]*\s+[A-Za-z_][\w.:-]*\s*=\s*["']|<[A-Za-z_][\w.:-]*\s*\/>|<Ax[A-Z]\w*[\s>\/]/;

/**
 * Several lines with X++ statement punctuation (`;`, `{` or `}` anywhere): pasted source rather than a name or a
 * one-line message. Line breaks include U+2028, U+2029 and NEL. Two single-character scans, so it stays linear.
 */
export function looksLikeSource(text: string): boolean {
  return /[\r\n\u2028\u2029\u0085]/.test(text) && /[;{}]/.test(text);
}

/** Options a select statement can carry before its table buffer: these words follow `select` only in X++. */
const SELECT_OPTIONS =
  'firstonly\\d*|firstfast|forupdate|nofetch|crosscompany|reverse|pessimisticlock|optimisticlock|repeatableread|generateonly|forceliterals|forceplaceholders|forcenestedloop|forceselectorder|validtimestate';

/** `ttsbegin;`, `ttscommit;` or `ttsabort;`: not English words, so one is X++ on its own. */
const TTS_STATEMENT = /\btts(?:begin|commit|abort)\s*;/i;

/**
 * A select (or while select) statement, at the start of the text or of a statement, that carries an X++ cue before
 * the `;` or `{` ending it: a select option (`firstonly`, `forupdate`, ...), `==`, `!=`, `::`, or member access right
 * after `where` or `join` (`where custTable.AccountNum`). Negated classes with a bound, so the check stays linear on the at most 4096 characters
 * it sees. "Please select the customer; then post." has no cue and is not X++.
 */
const SELECT_STATEMENT = new RegExp(
  `(?:^|[;{}])\\s*(?:while\\s+)?select\\s+(?:(?:${SELECT_OPTIONS})\\b[^;{}]{0,400}|[^;{}]{0,400}?(?:==|!=|::|\\b(?:where|join)\\s+[A-Za-z_]\\w*\\.[A-Za-z_]\\w*))[^;{}]{0,400}[;{]`,
  'i'
);

/**
 * One-line X++: a transaction statement, or a select statement with an X++ cue. Text without `;`, `{` or `}` is
 * never X++ here, so prose without statement punctuation is not scanned further.
 */
export function looksLikeOneLineXpp(text: string): boolean {
  if (!/[;{}]/.test(text)) return false;
  return TTS_STATEMENT.test(text) || SELECT_STATEMENT.test(text);
}

/**
 * Escaped spellings of the characters XML markup is made of: named, decimal and hex entities, and percent-encoding.
 * The escapes of `&` and `%` themselves come last, so one pass undoes one level of escaping.
 */
const ESCAPED_MARKUP: ReadonlyArray<readonly [RegExp, string]> = [
  [/&lt;|&#0*60;|&#x0*3c;|%3c/gi, '<'],
  [/&gt;|&#0*62;|&#x0*3e;|%3e/gi, '>'],
  [/&quot;|&#0*34;|&#x0*22;|%22/gi, '"'],
  [/&apos;|&#0*39;|&#x0*27;|%27/gi, "'"],
  [/%2f|&#0*47;|&#x0*2f;/gi, '/'],
  [/%3f/gi, '?'],
  [/%21/gi, '!'],
  [/%20/gi, ' '],
  [/%3b/gi, ';'],
  [/&amp;|&#0*38;|&#x0*26;|%26/gi, '&'],
  [/%25/gi, '%'],
];

/** Levels of escaping undone; `&amp;amp;lt;` and `%25253C` are as deep as real double-encoding bugs go. */
const MAX_UNESCAPE_LEVELS = 3;

/** A base64 run long enough to hold an XML tag (16 characters decode to 12 bytes). */
const BASE64_RUN = /[A-Za-z0-9+/]{16,}={0,2}|[A-Za-z0-9_-]{16,}={0,2}/g;

/** XML markup in the text a base64 run decodes to, at any of the four alignments the run may start at. */
function base64HidesXml(text: string): boolean {
  for (const [run] of text.matchAll(BASE64_RUN)) {
    if (!/[0-9+/_-]|[a-z][A-Z]|[A-Z]{2}/.test(run)) continue;
    for (let offset = 0; offset < 4 && run.length - offset >= 16; offset++) {
      const bytes = Buffer.from(run.slice(offset), run.includes('-') || run.includes('_') ? 'base64url' : 'base64');
      const decoded = bytes.toString('utf8');
      // A UTF-16 export decodes with a NUL after each ASCII character.
      const plain = decoded.includes('\u0000') ? bytes.toString('utf16le') : decoded;
      if (XML_MARKUP.test(plain) || XML_MARKUP.test(decoded.replaceAll('\u0000', ''))) return true;
    }
  }
  return false;
}

/** XML markup, also when entity-escaped or percent-encoded (up to three levels) or base64-encoded. Each step is linear. */
function looksLikeXml(text: string): boolean {
  if (XML_MARKUP.test(text)) return true;
  let current = text;
  for (let level = 0; level < MAX_UNESCAPE_LEVELS && /[&%]/.test(current); level++) {
    let unescaped = current;
    for (const [pattern, character] of ESCAPED_MARKUP) unescaped = unescaped.replace(pattern, character);
    if (unescaped === current) break;
    if (XML_MARKUP.test(unescaped)) return true;
    current = unescaped;
  }
  return base64HidesXml(text);
}

/** Why a value counts as custom content: its size, XML markup, X++ source, or nesting too deep to scan. */
export type PrivatePayloadReason = 'size' | 'xml' | 'source' | 'depth';

/** Why a single string counts as custom content, or null. */
function privatePayloadKind(text: string): Exclude<PrivatePayloadReason, 'depth'> | null {
  if (text.length > MAX_FORWARDED_STRING_LENGTH) return 'size';
  if (looksLikeXml(text)) return 'xml';
  if (looksLikeSource(text) || looksLikeOneLineXpp(text)) return 'source';
  return null;
}

/**
 * Why `value` counts as caller-supplied custom content, or null: a string in it, at any depth and including object
 * keys, is XML markup, X++ source or a value over MAX_FORWARDED_STRING_LENGTH characters; or the value is nested
 * deeper than MAX_SCAN_DEPTH (`depth`), so it was not scanned to the end. Such content is handled locally or
 * refused, never sent to the hosted server (F03). The first reason found is returned.
 */
export function privatePayloadReason(value: unknown): PrivatePayloadReason | null {
  const scan = (node: unknown, depth: number): PrivatePayloadReason | null => {
    if (typeof node === 'string') return privatePayloadKind(node);
    if (typeof node !== 'object' || node === null) return null;
    if (depth >= MAX_SCAN_DEPTH) return 'depth';
    if (Array.isArray(node)) {
      for (const child of node) {
        const reason = scan(child, depth + 1);
        if (reason) return reason;
      }
      return null;
    }
    for (const [key, child] of Object.entries(node)) {
      const reason = privatePayloadKind(key) ?? scan(child, depth + 1);
      if (reason) return reason;
    }
    return null;
  };
  return scan(value, 0);
}

/** True when `value` carries custom content (see privatePayloadReason). */
export function containsPrivatePayload(value: unknown): boolean {
  return privatePayloadReason(value) !== null;
}

const MAX_REASON_LENGTH = 200;

/**
 * Reduces an error to one short line that is safe to show an agent: URLs, credentials, file
 * paths and long opaque tokens are replaced, and the text is capped.
 */
export function sanitizeReason(error: unknown): string {
  const raw = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  const text = raw
    .replace(/https?:\/\/\S+/gi, '<url>')
    .replace(/\b(bearer|basic)\s+\S+/gi, '$1 <redacted>')
    .replace(/\b(authorization|x-api-key|api[-_ ]?key|token|secret|password)\b\s*[:=]\s*\S+/gi, '$1=<redacted>')
    .replace(/[A-Za-z]:\\[^\s'"`<>|*?]*/g, '<path>')
    .replace(/\\\\[^\s'"`<>|*?]+/g, '<path>')
    .replace(/(?<![\w:/.~-])\/(?:[^\s/'"`<>|:*?]+\/)+[^\s/'"`<>|:*?]*/g, '<path>')
    .replace(/[A-Za-z0-9_+/=-]{32,}/g, '<redacted>')
    .replace(/\s+/g, ' ')
    .trim();
  if (text === '') return 'unknown error';
  return text.length > MAX_REASON_LENGTH ? `${text.slice(0, MAX_REASON_LENGTH - 1)}…` : text;
}
