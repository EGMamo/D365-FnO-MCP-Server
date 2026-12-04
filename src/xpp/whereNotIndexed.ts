/**
 * WhereNotIndexed: a select whose where clause filters its table on fields none of which leads an index, so
 * SQL Server scans. Heuristic: the buffer's table comes from declarations in the method or class declaration,
 * only equality-style references `buffer.Field` in the first where clause (before any join) are read, and an
 * index counts when one of those fields is its first field. RecId is always indexed.
 */
import { findSelects, lineAt, maskXpp, type XppMethodSource } from './scanner.js';
import type { BpFinding } from './bestPractices.js';

export interface SelectWhere {
  method: string;
  line: number;
  buffer: string;
  /** Declared type of the buffer; checked against the index as a table name. */
  table: string;
  fields: string[];
}

export interface TableIndexInfo {
  /** Field lists of the enabled indexes, in key order. */
  indexes: string[][];
  /** Set when the table should not be checked (temporary or parameter table). */
  skipReason?: string;
}

const NOT_TYPES = new Set([
  'return', 'new', 'select', 'while', 'if', 'else', 'case', 'throw', 'next', 'delete_from', 'update_recordset',
  'insert_recordset', 'where', 'join', 'exists', 'notexists', 'outer', 'firstonly', 'forupdate', 'static', 'public',
  'private', 'protected', 'final', 'const', 'var', 'void', 'int', 'int64', 'real', 'str', 'boolean', 'date', 'utcdatetime',
  'container', 'anytype', 'guid', 'internal', 'extends', 'implements', 'class', 'as', 'is', 'in', 'switch', 'for', 'do',
  'ttsbegin', 'ttscommit', 'print', 'info', 'warning', 'error',
]);

/** Variable name (lower case) -> declared type, from `Type a, b;` and `Type a = ...;` declarations. */
function declarations(code: string): Map<string, string> {
  const out = new Map<string, string>();
  const re = /\b([A-Za-z_]\w*)\s+([A-Za-z_]\w*(?:\s*,\s*[A-Za-z_]\w*)*)\s*(?=[;=,)])/g;
  for (let m = re.exec(code); m; m = re.exec(code)) {
    if (NOT_TYPES.has(m[1].toLowerCase())) continue;
    for (const name of m[2].split(',').map((n) => n.trim())) {
      if (!NOT_TYPES.has(name.toLowerCase()) && !out.has(name.toLowerCase())) out.set(name.toLowerCase(), m[1]);
    }
  }
  return out;
}

/** The where clauses of a method's selects, with the table of each select's buffer when it is declared. */
export function selectWheres(methods: XppMethodSource[]): SelectWhere[] {
  const declaration = methods.find((m) => m.name === 'classDeclaration');
  const classVars = declaration ? declarations(maskXpp(declaration.source).code) : new Map<string, string>();
  const out: SelectWhere[] = [];
  for (const method of methods) {
    if (method.name === 'classDeclaration') continue;
    const code = maskXpp(method.source).code;
    if (!/\bselect\b/i.test(code)) continue;
    const locals = declarations(code);
    for (const sel of findSelects(code)) {
      if (!sel.buffer) continue;
      const table = locals.get(sel.buffer.toLowerCase()) ?? classVars.get(sel.buffer.toLowerCase());
      if (!table) continue;
      const rest = code.slice(sel.offset);
      const end = rest.search(/[;{]/);
      const statement = (end === -1 ? rest : rest.slice(0, end)).split(/\bjoin\b/i)[0];
      const where = /\bwhere\b([\s\S]*)$/i.exec(statement);
      if (!where) continue;
      const buf = sel.buffer.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const fields = [...where[1].matchAll(new RegExp(`\\b${buf}\\s*\\.\\s*(\\w+)\\b(?!\\s*\\()`, 'gi'))].map((f) => f[1]);
      if (fields.length === 0) continue;
      out.push({ method: method.name, line: lineAt(code, sel.offset), buffer: sel.buffer, table, fields: [...new Set(fields)] });
    }
  }
  return out;
}

/** Findings for the selects whose table is known and whose where fields lead no index. */
export function whereNotIndexedFindings(wheres: SelectWhere[], tables: ReadonlyMap<string, TableIndexInfo>): BpFinding[] {
  const findings: BpFinding[] = [];
  for (const w of wheres) {
    const info = tables.get(w.table.toLowerCase());
    if (!info || info.skipReason) continue;
    const used = new Set(w.fields.map((f) => f.toLowerCase()));
    if (used.has('recid')) continue;
    const leading = info.indexes.map((fields) => fields[0]).filter((field): field is string => Boolean(field));
    if (leading.some((field) => used.has(field.toLowerCase()))) continue;
    findings.push({
      rule: 'WhereNotIndexed',
      severity: 'Info',
      method: w.method,
      line: w.line,
      message:
        `The where clause on ${w.buffer} (${w.table}) uses ${w.fields.join(', ')}, none of which leads an index of ${w.table}` +
        `${leading.length ? ` (indexes start with ${[...new Set(leading)].join(', ')})` : ' (it has no index)'}; the query may scan the table. ` +
        'Filter on an index key, or add an index if this query is frequent and the table is large.',
    });
  }
  return findings;
}
