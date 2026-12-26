/**
 * Minimal X++ source scanner: masks comments and string literals (preserving offsets and
 * newlines so line numbers stay valid), extracts method sources from AOT XML and finds
 * loop and select statements. Heuristic by design — there is no public X++ grammar to reuse.
 */

export interface XppComment {
  text: string;
  line: number;
}

export interface MaskedSource {
  /** Source with comment and string contents replaced by spaces (same length, same newlines). */
  code: string;
  comments: XppComment[];
}

export interface XppMethodSource {
  /** Method name, or "classDeclaration" for the declaration block. */
  name: string;
  source: string;
}

export interface XppBlock {
  kind: 'whileSelect' | 'while' | 'for' | 'do';
  /** Offset of the loop keyword. */
  start: number;
  /** Body range in the masked code (exclusive end). */
  bodyStart: number;
  bodyEnd: number;
  /** Header text (masked), e.g. "while select forupdate t where t.Qty > 0". */
  header: string;
}

const blank = (s: string) => s.replace(/[^\n]/g, ' ');

export function maskXpp(source: string): MaskedSource {
  const comments: XppComment[] = [];
  let out = '';
  let line = 1;
  let i = 0;
  while (i < source.length) {
    const c = source[i];
    const n = source[i + 1];
    if (c === '/' && n === '/') {
      const end = source.indexOf('\n', i);
      const stop = end === -1 ? source.length : end;
      comments.push({ text: source.slice(i, stop), line });
      out += blank(source.slice(i, stop));
      i = stop;
      continue;
    }
    if (c === '/' && n === '*') {
      const end = source.indexOf('*/', i + 2);
      const stop = end === -1 ? source.length : end + 2;
      const text = source.slice(i, stop);
      comments.push({ text, line });
      out += blank(text);
      line += (text.match(/\n/g) ?? []).length;
      i = stop;
      continue;
    }
    if (c === '"' || c === "'" || (c === '@' && (n === '"' || n === "'"))) {
      const verbatim = c === '@';
      const quote = verbatim ? n : c;
      let j = i + (verbatim ? 2 : 1);
      while (j < source.length) {
        if (!verbatim && source[j] === '\\') { j += 2; continue; }
        if (source[j] === quote) {
          if (verbatim && source[j + 1] === quote) { j += 2; continue; }
          break;
        }
        j++;
      }
      const stop = Math.min(j + 1, source.length);
      const text = source.slice(i, stop);
      const inner = text.slice(verbatim ? 2 : 1, text.length - 1);
      out += (verbatim ? ' ' : '') + quote + blank(inner) + quote;
      line += (text.match(/\n/g) ?? []).length;
      i = stop;
      continue;
    }
    if (c === '\n') line++;
    out += c;
    i++;
  }
  return { code: out.slice(0, source.length), comments };
}

/**
 * `source` with comments blanked (same length, same newlines) and string literals left as written, for
 * readers that need literal contents (attribute arguments, label ids). `masked` is `maskXpp(source).code`.
 */
export function maskComments(source: string, masked: string = maskXpp(source).code): string {
  let out = '';
  let inString = '';
  for (let i = 0; i < source.length; i++) {
    const c = source[i];
    if (inString) {
      out += c;
      // maskXpp keeps the closing quote and blanks escaped ones, so the masked text says where the literal ends.
      if (c === inString && masked[i] === inString) inString = '';
      continue;
    }
    if ((c === '"' || c === "'") && masked[i] === c) {
      inString = c;
      out += c;
      continue;
    }
    out += masked[i] === c ? c : masked[i];
  }
  return out;
}

/** Newline offsets of the last text `lineAt` saw; checks call it many times on one method. */
let lineIndex: { code: string; newlines: number[] } | undefined;

/** 1-based line of `offset`, by binary search over a cached newline index (linear scans made checks quadratic). */
export function lineAt(code: string, offset: number): number {
  if (lineIndex?.code !== code) {
    const newlines: number[] = [];
    for (let i = code.indexOf('\n'); i >= 0; i = code.indexOf('\n', i + 1)) newlines.push(i);
    lineIndex = { code, newlines };
  }
  const { newlines } = lineIndex;
  let low = 0;
  let high = newlines.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (newlines[mid] < offset) low = mid + 1;
    else high = mid;
  }
  return low + 1;
}

/** Index just past the bracket matching the one at `open`, or code.length when unbalanced. */
export function matchBrace(code: string, open: number, openCh = '{', closeCh = '}'): number {
  let depth = 0;
  for (let i = open; i < code.length; i++) {
    if (code[i] === openCh) depth++;
    else if (code[i] === closeCh) {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  return code.length;
}

function skipSpace(code: string, i: number): number {
  while (i < code.length && /\s/.test(code[i])) i++;
  return i;
}

/** Body of a statement starting at `i`: a braced block or a single statement up to `;`. */
function statementBody(code: string, i: number): [number, number] {
  const s = skipSpace(code, i);
  if (code[s] === '{') return [s, matchBrace(code, s)];
  const semi = code.indexOf(';', s);
  return [s, semi === -1 ? code.length : semi + 1];
}

/** Finds `while select`, `while (…)`, `for (…)` and `do { … }` loops in masked code. */
export function findLoops(code: string): XppBlock[] {
  const loops: XppBlock[] = [];
  const re = /\b(while|for|do)\b/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(code)) !== null) {
    const kw = m[1].toLowerCase();
    const start = m.index;
    let after = skipSpace(code, start + m[0].length);
    if (kw === 'while' && /^select\b/i.test(code.slice(after, after + 7))) {
      // Header runs to the first `{` or `;`; a `{` opens the body, a `;` means a single-statement body.
      const brace = code.indexOf('{', after);
      const semi = code.indexOf(';', after);
      if (brace !== -1 && (semi === -1 || brace < semi)) {
        loops.push({ kind: 'whileSelect', start, bodyStart: brace, bodyEnd: matchBrace(code, brace), header: code.slice(start, brace).trim() });
      } else {
        const end = semi === -1 ? code.length : semi + 1;
        loops.push({ kind: 'whileSelect', start, bodyStart: start, bodyEnd: end, header: code.slice(start, end).trim() });
      }
      continue;
    }
    if (kw === 'do') {
      if (code[after] !== '{') continue;
      loops.push({ kind: 'do', start, bodyStart: after, bodyEnd: matchBrace(code, after), header: 'do' });
      continue;
    }
    if (code[after] !== '(') continue;
    const closeParen = matchBrace(code, after, '(', ')');
    // `} while (cond);` closes a do-loop rather than starting a new loop.
    after = skipSpace(code, closeParen);
    if (kw === 'while' && code[after] === ';') continue;
    const [bodyStart, bodyEnd] = statementBody(code, closeParen);
    loops.push({ kind: kw === 'for' ? 'for' : 'while', start, bodyStart, bodyEnd, header: code.slice(start, closeParen).trim() });
  }
  return loops;
}

const XML_METHOD_HEAD_RE = /^<Method>\s*<Name>([^<]+)<\/Name>/;
const CLASS_HEAD_RE = /\b(?:class|interface)\s+[A-Za-z_]\w*/i;

/**
 * Splits X++ pasted as one whole class (attributes, `class Name { fields; methods }`) into the declaration and its
 * methods, the pieces an AOT element stores, so the per-method checks see each method under its own name. The
 * declaration keeps the attributes, the class line and the member variables. Null when the text is not one class
 * with its methods inside its braces (a single method, statements, a declaration alone, or a class followed by more
 * code, which would otherwise go unchecked).
 */
export function splitClassSource(source: string): XppMethodSource[] | null {
  const { code } = maskXpp(source);
  // Only the first class of the text is looked at, and its brace is found by position: one pass, whatever the input.
  const head = CLASS_HEAD_RE.exec(code);
  if (!head) return null;
  const open = code.indexOf('{', head.index);
  const semicolon = code.indexOf(';', head.index);
  if (open < 0 || (semicolon >= 0 && semicolon < open)) return null;
  const close = matchBrace(code, open);
  if (code[close - 1] !== '}') return null;
  // More code after the class (a second class, statements) would go unchecked, so the text stays one block.
  if (/\S/.test(code.slice(close))) return null;
  const methods: XppMethodSource[] = [];
  let fields = '';
  let start = open + 1;
  for (let i = start; i < close - 1; i++) {
    const ch = code[i];
    if (ch === '#' && !/\S/.test(code.slice(start, i))) {
      // A macro directive between members (#define.CurrentVersion(1), #localmacro ... #endmacro, #MacroLib) belongs
      // to the declaration; it is neither a member variable nor the start of a method.
      const block = /^#localmacro\b/i.test(code.slice(i, i + 12)) ? code.toLowerCase().indexOf('#endmacro', i) : -1;
      const lineEnd = code.indexOf('\n', block >= 0 ? block : i);
      const end = Math.min(lineEnd < 0 ? close - 1 : lineEnd, close - 1);
      fields += source.slice(start, end);
      start = end;
      i = end - 1;
    } else if (ch === ';') {
      // A member variable (or a stray semicolon after a method).
      fields += source.slice(start, i + 1);
      start = i + 1;
    } else if (ch === '(') {
      // A parameter list or an attribute argument list.
      i = matchBrace(code, i, '(', ')') - 1;
    } else if (ch === '{') {
      const end = matchBrace(code, i);
      // The method name is the identifier before its parameter list; attributes before the signature are skipped.
      let header = code.slice(start, i);
      for (let at = header.search(/\S/); at >= 0 && header[at] === '['; at = header.search(/\S/)) {
        const end = matchBrace(header, at, '[', ']');
        header = ' '.repeat(end) + header.slice(end);
      }
      const name = /([A-Za-z_]\w*)\s*\(/.exec(header);
      if (!name) return null;
      methods.push({ name: name[1], source: source.slice(start, end).replace(/^\s*\n/, '') });
      start = end;
      i = end - 1;
    }
  }
  if (methods.length === 0) return null;
  // Whatever follows the last member, inside the class and after it, is comments and blank lines: they stay with the
  // declaration, so a comment check (a TODO left at the end) still sees them.
  fields += source.slice(start, close - 1);
  const declaration = `${source.slice(0, open + 1)}${fields.trimEnd()}\n}${source.slice(close).trimEnd()}`;
  return [{ name: 'classDeclaration', source: declaration }, ...methods];
}

const XML_SOURCE_RE = /<Source>\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*<\/Source>/;
const XML_DECL_RE = /<Declaration>\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*<\/Declaration>/;

/**
 * Method sources of any AOT element with X++ code (class, table, form, data entity, map…).
 * Each `<Method>` is cut at the next one before its source is matched, so a method
 * without a source cannot make the search rescan the rest of the document.
 */
export function extractMethodSources(xml: string): XppMethodSource[] {
  const out: XppMethodSource[] = [];
  const declEnd = xml.indexOf('</Declaration>');
  const declStart = declEnd < 0 ? -1 : xml.lastIndexOf('<Declaration>', declEnd);
  const decl = declStart < 0 ? null : XML_DECL_RE.exec(xml.slice(declStart, declEnd + '</Declaration>'.length));
  if (decl && decl[1].trim()) out.push({ name: 'classDeclaration', source: decl[1] });
  for (let start = xml.indexOf('<Method>'); start >= 0; ) {
    const next = xml.indexOf('<Method>', start + 1);
    const segment = xml.slice(start, next < 0 ? xml.length : next);
    const head = XML_METHOD_HEAD_RE.exec(segment);
    const source = head ? XML_SOURCE_RE.exec(segment) : null;
    if (head && source) out.push({ name: head[1].trim(), source: source[1] });
    start = next;
  }
  return out;
}

export type XppMethodOwnerKind = 'form' | 'dataSource' | 'dataSourceField' | 'control';

export interface XppMethodOwner {
  kind: XppMethodOwnerKind;
  /** Data source, "DataSource.Field" or control name; absent for form-level methods. */
  name?: string;
  /** Control type (Button, Grid…), when the XML records one. */
  controlType?: string;
}

export interface XppOwnedMethodSource extends XppMethodSource {
  owner: XppMethodOwner;
  /** "init" for form-level methods, otherwise "<owner>.<method>", e.g. "CustTable.init" or "Grid.selectionChanged". */
  qualifiedName: string;
}

const OWNER_TAGS = new Set(['DataSource', 'DataField', 'Control']);
const XML_TOKEN_RE = /<!\[CDATA\[[\s\S]*?\]\]>|<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<(\/?)([A-Za-z_][\w.:-]*)[^>]*?(\/?)>/g;
const XML_LEAF_RE = /(?:[^<]*|\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*)<\/([A-Za-z_][\w.:-]*)>/y;

interface OpenElement {
  tag: string;
  name?: string;
  type?: string;
  source?: string;
}

/**
 * Method sources of a form, each tagged with the object that owns it: the form itself, a data
 * source, a data source field, or a control. Form XML keeps these under SourceCode/Methods,
 * SourceCode/DataSources/DataSource(/Fields/DataField)/Methods and SourceCode/DataControls/Control/Methods,
 * so the same method name (init, active, selectionChanged…) can appear several times.
 */
export function extractFormMethodSources(xml: string): XppOwnedMethodSource[] {
  const out: XppOwnedMethodSource[] = [];
  const stack: OpenElement[] = [];
  XML_TOKEN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = XML_TOKEN_RE.exec(xml)) !== null) {
    const tag = m[2];
    if (!tag) continue; // CDATA, comment or processing instruction outside a leaf
    if (m[1]) {
      const closed = stack.pop();
      if (closed?.tag === 'Method' && closed.name && closed.source !== undefined) {
        const owner = ownerOf(stack);
        const qualifiedName = owner.kind === 'form' ? closed.name : `${owner.name}.${closed.name}`;
        out.push({ name: closed.name, source: closed.source, owner, qualifiedName });
      }
      continue;
    }
    if (m[3]) continue; // self-closing
    XML_LEAF_RE.lastIndex = XML_TOKEN_RE.lastIndex;
    const leaf = XML_LEAF_RE.exec(xml);
    if (leaf && leaf[2] === tag) {
      const text = leaf[1] ?? leaf[0].slice(0, leaf[0].lastIndexOf('</')).trim();
      const top = stack[stack.length - 1];
      if (top) {
        if (tag === 'Name' && top.name === undefined) top.name = text.trim();
        else if (tag === 'DataField' && top.tag === 'DataField' && top.name === undefined) top.name = text.trim();
        else if (tag === 'Type' && top.tag === 'Control') top.type = text.trim();
        else if (tag === 'Source' && top.tag === 'Method') top.source = leaf[1] ?? '';
      }
      XML_TOKEN_RE.lastIndex += leaf[0].length;
      continue;
    }
    stack.push({ tag });
  }
  return out;
}

function ownerOf(stack: OpenElement[]): XppMethodOwner {
  const owners = stack.filter((e) => OWNER_TAGS.has(e.tag) && e.name);
  const inner = owners[owners.length - 1];
  if (!inner) return { kind: 'form' };
  if (inner.tag === 'Control') return { kind: 'control', name: inner.name, ...(inner.type ? { controlType: inner.type } : {}) };
  if (inner.tag === 'DataField') {
    const ds = owners.filter((e) => e.tag === 'DataSource').pop();
    return { kind: 'dataSourceField', name: ds ? `${ds.name}.${inner.name}` : inner.name };
  }
  return { kind: 'dataSource', name: inner.name };
}

/** Select qualifiers that are not buffer names. */
const SELECT_KEYWORDS = new Set([
  'select', 'while', 'firstonly', 'firstonly10', 'firstonly100', 'firstonly1000', 'firstfast', 'forupdate',
  'nofetch', 'reverse', 'crosscompany', 'forceplaceholders', 'forceliterals', 'forceselectorder',
  'forcenestedloop', 'pessimisticlock', 'optimisticlock', 'repeatableread', 'generateonly', 'validtimestate',
  'count', 'sum', 'avg', 'minof', 'maxof',
]);

export interface SelectInfo {
  offset: number;
  isWhile: boolean;
  keywords: Set<string>;
  hasFieldList: boolean;
  buffer: string;
}

const MAX_SELECT_HEAD_LENGTH = 2_048;

/** Parses each `select` statement head: qualifiers, field list presence and target buffer. */
export function findSelects(code: string): SelectInfo[] {
  const out: SelectInfo[] = [];
  const re = /\bselect\b/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(code)) !== null) {
    const before = code.slice(Math.max(0, m.index - 20), m.index);
    // `update_recordset`/`delete_from` have no `select`; `join` targets are handled by the outer select.
    const isWhile = /\bwhile\s*$/i.test(before);
    const rest = code.slice(m.index + 6, m.index + 6 + MAX_SELECT_HEAD_LENGTH);
    const stop = rest.search(/\b(where|join|exists|notexists|outer|order|group|index)\b|[{;)]/i);
    const head = (stop === -1 ? rest : rest.slice(0, stop)).replace(/\([^)]*\)/g, ' ');
    const words = head.match(/[A-Za-z_]\w*/g) ?? [];
    const keywords = new Set(words.map((w) => w.toLowerCase()).filter((w) => SELECT_KEYWORDS.has(w)));
    const fromIdx = words.findIndex((w) => w.toLowerCase() === 'from');
    const hasFieldList = fromIdx !== -1;
    const candidates = (hasFieldList ? words.slice(fromIdx + 1) : words).filter((w) => !SELECT_KEYWORDS.has(w.toLowerCase()));
    const buffer = hasFieldList ? candidates[0] ?? '' : candidates[candidates.length - 1] ?? '';
    out.push({ offset: m.index, isWhile, keywords, hasFieldList, buffer });
  }
  return out;
}
