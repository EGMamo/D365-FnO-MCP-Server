/**
 * Fuzzy object-name matching (src/indexer/fuzzyNames.ts): typos and CamelCase abbreviations, wired into
 * suggestObjectNames ("did you mean") and the last fallback of search_symbols.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb, searchSymbols, suggestObjectNames, notFoundMessage, type Database } from '../src/indexer/db.js';
import { abbreviationMatches, fuzzyNameMatches, maxTypoEdits, nameWords, osaDistance } from '../src/indexer/fuzzyNames.js';
import { explainSearchHits } from '../src/tools/impact.js';
import { rankSearchHits } from '../src/gateway/merge.js';
import { SqliteDatabase } from '../src/indexer/sqlite.js';

const OBJECTS: [string, string][] = [
  ['Table', 'CustTable'],
  ['Table', 'CostTable'],
  ['Table', 'CustTrans'],
  ['Table', 'VendTable'],
  ['Table', 'SalesLine'],
  ['Table', 'SalesTable'],
  ['Table', 'InventTransOrigin'],
  ['Table', 'InventTrans'],
  ['Table', 'LedgerJournalTrans'],
  ['Table', 'TaxRuntimeLookupStructureBindingVersion'],
  ['Table', 'BookPost_Purch_Cancel_RU'],
  ['Form', 'CustTable'],
  ['Class', 'SalesLineType'],
  ['Class', 'TSTimesheetTableForCopy'],
];

let dir: string;
let db: Database;

function insert(handle: Database, type: string, name: string): void {
  handle.prepare(`INSERT INTO ax_objects(type, name, package, file_path) VALUES (?, ?, 'ApplicationSuite', ?)`).run(type, name, `${type}/${name}.xml`);
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fuzzy-'));
  db = openDb(path.join(dir, 'index.db'));
  for (const [type, name] of OBJECTS) insert(db, type, name);
});

afterEach(() => {
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('edit distance and words', () => {
  it('counts an adjacent swap as one edit and stops past the bound', () => {
    expect(osaDistance('custtabel', 'custtable', 2)).toBe(1);
    expect(osaDistance('cusstable', 'custtable', 2)).toBe(1);
    expect(osaDistance('abc', 'abc', 0)).toBe(0);
    expect(osaDistance('abcdef', 'uvwxyz', 2)).toBe(3);
    expect(osaDistance('a', 'abcdefgh', 2)).toBe(3);
  });

  it('allows two edits, then one per four characters', () => {
    expect(maxTypoEdits('Custs')).toBe(2);
    expect(maxTypoEdits('CustTabel')).toBe(2);
    expect(maxTypoEdits('TaxRuntimeLokoupStructure')).toBe(6);
  });

  it('splits CamelCase, acronyms, digits and underscores', () => {
    expect(nameWords('TSTimesheetTable_RU')).toEqual(['TS', 'Timesheet', 'Table', 'RU']);
    expect(nameWords('SalesQuotationLineD365')).toEqual(['Sales', 'Quotation', 'Line', 'D', '365']);
  });

  it('matches abbreviations word by word, the first word at the start', () => {
    const w = (s: string) => nameWords(s).map((x) => x.toLowerCase());
    expect(abbreviationMatches(w('InvTransOrig'), w('InventTransOrigin'))).toBe(true);
    expect(abbreviationMatches(w('InvOrig'), w('InventTransOrigin'))).toBe(true);
    expect(abbreviationMatches(w('TransOrig'), w('InventTransOrigin'))).toBe(false);
    expect(abbreviationMatches(w('InvOrigTrans'), w('InventTransOrigin'))).toBe(false);
    expect(abbreviationMatches([], w('InventTransOrigin'))).toBe(false);
  });
});

describe('fuzzyNameMatches', () => {
  it('finds typos of the given type, nearest first', () => {
    const found = fuzzyNameMatches(db, 'CustTabel', { type: 'Table' });
    expect(found[0]).toMatchObject({ name: 'CustTable', type: 'Table', kind: 'typo', distance: 1 });
    expect(found.every((m) => m.type === 'Table')).toBe(true);
  });

  it('finds a typo in the middle of a long name', () => {
    expect(fuzzyNameMatches(db, 'TaxRuntimeLokoupStructureBindingVersion', { type: 'Table' })[0]?.name).toBe('TaxRuntimeLookupStructureBindingVersion');
    expect(fuzzyNameMatches(db, 'BookPost_Purcs_Cancel_RU', { type: 'Table' })[0]?.name).toBe('BookPost_Purch_Cancel_RU');
  });

  it('finds abbreviations', () => {
    const found = fuzzyNameMatches(db, 'InvTransOrig', { type: 'Table' });
    expect(found[0]).toMatchObject({ name: 'InventTransOrigin', kind: 'abbreviation' });
    expect(fuzzyNameMatches(db, 'TSTimesTabForCop')[0]?.name).toBe('TSTimesheetTableForCopy');
  });

  it('lists every type when no type is given, each object once', () => {
    const found = fuzzyNameMatches(db, 'CustTabel', { limit: 10 });
    expect(found.filter((m) => m.name === 'CustTable').map((m) => m.type).sort()).toEqual(['Form', 'Table']);
    expect(new Set(found.map((m) => m.id)).size).toBe(found.length);
  });

  it('returns nothing for short, empty or far-off queries', () => {
    expect(fuzzyNameMatches(db, 'Cu')).toEqual([]);
    expect(fuzzyNameMatches(db, 'Cist', { type: 'Table' })).toEqual([]);
    expect(fuzzyNameMatches(db, '   ')).toEqual([]);
    expect(fuzzyNameMatches(db, '123')).toEqual([]);
    expect(fuzzyNameMatches(db, 'ZzzNoSuchNameAtAll', { type: 'Table' })).toEqual([]);
    expect(fuzzyNameMatches(db, 'CustTabel', { limit: 0 })).toEqual([]);
  });

  it('never suggests the query itself', () => {
    expect(fuzzyNameMatches(db, 'custtable', { type: 'Table' }).map((m) => m.name)).not.toContain('CustTable');
  });

  it('sees objects written after the first call', () => {
    expect(fuzzyNameMatches(db, 'PurchTabel', { type: 'Table' })).toEqual([]);
    insert(db, 'Table', 'PurchTable');
    expect(fuzzyNameMatches(db, 'PurchTabel', { type: 'Table' })[0]?.name).toBe('PurchTable');
  });

  it('sees objects another connection committed', () => {
    expect(fuzzyNameMatches(db, 'PurchLien', { type: 'Table' })).toEqual([]);
    const other = new SqliteDatabase(path.join(dir, 'index.db'));
    try {
      insert(other, 'Table', 'PurchLine');
    } finally {
      other.close();
    }
    expect(fuzzyNameMatches(db, 'PurchLien', { type: 'Table' })[0]?.name).toBe('PurchLine');
  });

  it('works on an empty index', () => {
    const empty = openDb(path.join(dir, 'empty.db'));
    try {
      expect(fuzzyNameMatches(empty, 'CustTabel')).toEqual([]);
    } finally {
      empty.close();
    }
  });
});

describe('suggestObjectNames', () => {
  it('puts the near miss first and keeps substring suggestions', () => {
    expect(suggestObjectNames(db, 'CustTabel', 'Table')[0]).toBe('CustTable');
    expect(suggestObjectNames(db, 'InvTransOrig', 'Table')[0]).toBe('InventTransOrigin');
    expect(suggestObjectNames(db, 'JournalTrans', 'Table')).toContain('LedgerJournalTrans');
    expect(new Set(suggestObjectNames(db, 'CustTabel', 'Table')).size).toBe(suggestObjectNames(db, 'CustTabel', 'Table').length);
  });

  it('says it in the not-found message', () => {
    expect(notFoundMessage(db, 'Table', 'LedierJournalTrans', 'Table')).toContain('Did you mean: LedgerJournalTrans');
  });
});

describe('search_symbols fallback', () => {
  it('returns near misses only when nothing else matched, tagged fuzzy', () => {
    const rows = searchSymbols(db, 'CustTabel', 'Table') as { name: string; type: string; package: string; fuzzy?: string; distance?: number }[];
    expect(rows[0]).toMatchObject({ name: 'CustTable', type: 'Table', package: 'ApplicationSuite', fuzzy: 'typo', distance: 1 });
    const abbreviated = searchSymbols(db, 'InvTransOrig') as { name: string; fuzzy?: string; distance?: number }[];
    expect(abbreviated[0]).toMatchObject({ name: 'InventTransOrigin', fuzzy: 'abbreviation' });
    expect(abbreviated[0].distance).toBeUndefined();
    const exact = searchSymbols(db, 'CustTable', 'Table') as { name: string; fuzzy?: string }[];
    expect(exact.some((row) => row.fuzzy)).toBe(false);
  });

  it('explains and ranks fuzzy rows below every other match class', () => {
    const fuzzyRow = { name: 'CustTable', type: 'Table', package: 'P', fuzzy: 'typo', distance: 1 };
    const [explained] = explainSearchHits('CustTabel', [fuzzyRow]);
    expect(explained.match).toBe('fuzzy');
    expect(explained.explanation).toContain('1 edit away');
    const [abbrev] = explainSearchHits('InvTransOrig', [{ name: 'InventTransOrigin', type: 'Table', package: 'P', fuzzy: 'abbreviation' }]);
    expect(abbrev.explanation).toContain('abbreviation');
    const glossaryRow = { name: 'VendTable', type: 'Table', package: 'P', glossaryTerm: 'supplier' };
    expect(rankSearchHits('CustTabel', [fuzzyRow, glossaryRow])).toEqual([glossaryRow, fuzzyRow]);
  });
});
