import { describe, it, expect } from 'vitest';
import { listModels, searchSymbols, rebuildFts } from '../src/indexer/db.js';
import { verifyNameRefs } from '../src/tools/verifyNames.js';
import { seedDb } from './helpers/toolHarness.js';
import { upsertObject } from './helpers/seedRows.js';

// Calls that held the serving thread for seconds on a hosted index (timed 2026-12-28): a symbol search for a word
// that starts a package or type name, list_models, and a name check with many unknown names.

describe('searchSymbols with a word that starts a type or package name', () => {
  const seeded = () =>
    seedDb([
      ...Array.from({ length: 30 }, (_, i) => ({ type: 'Table', name: `Ledger${String(i).padStart(2, '0')}`, package: 'ApplicationSuite' })),
      { type: 'Class', name: 'AppRunner', package: 'ApplicationSuite' },
      { type: 'Class', name: 'ApplicationSuite', package: 'Other' },
      { type: 'Form', name: 'TableBrowser', package: 'Other' },
    ]);
  const names = (rows: unknown[]) => (rows as { name: string }[]).map((row) => row.name);

  it('puts the names that start with the word first, then fills up with package matches', () => {
    const db = seeded();
    const rows = names(searchSymbols(db, 'App', undefined, 10));
    expect(rows).toHaveLength(10);
    expect(rows.slice(0, 2).sort()).toEqual(['AppRunner', 'ApplicationSuite']);
    expect(rows.slice(2).every((name) => name.startsWith('Ledger'))).toBe(true);
    expect(new Set(rows).size).toBe(10);
    db.close();
  });

  it('keeps the exact name on top and lists an object once when name and package both match', () => {
    const db = seeded();
    const rows = names(searchSymbols(db, 'ApplicationSuite', undefined, 40));
    expect(rows[0]).toBe('ApplicationSuite');
    expect(rows).toHaveLength(32);
    expect(new Set(rows).size).toBe(32);
    db.close();
  });

  it('returns only name matches when they fill the limit, and applies the type filter to both parts', () => {
    const db = seeded();
    expect(names(searchSymbols(db, 'Table', undefined, 1))).toEqual(['TableBrowser']);
    const tables = searchSymbols(db, 'Table', 'Table', 50) as { type: string }[];
    expect(tables).toHaveLength(30);
    expect(tables.every((row) => row.type === 'Table')).toBe(true);
    expect(names(searchSymbols(db, 'App', 'Class', 50)).sort()).toEqual(['AppRunner', 'ApplicationSuite']);
    db.close();
  });
});

describe('listModels', () => {
  it('keeps the counts between calls and counts again after the index changes', () => {
    const db = seedDb([
      { type: 'Table', name: 'A', model: 'One' },
      { type: 'Table', name: 'B', model: 'One' },
      { type: 'Class', name: 'C', model: 'Two' },
    ]);
    const first = listModels(db);
    expect(first).toEqual([{ model: 'One', objectCount: 2 }, { model: 'Two', objectCount: 1 }]);
    // A caller that changes the rows it was given does not change the next answer.
    first[0].objectCount = 99;
    expect(listModels(db)[0].objectCount).toBe(2);
    upsertObject(db, { type: 'Class', name: 'D', package: 'P', model: 'Three', file_path: '/fake/D.xml', raw_xml: '<AxClass />', file_mtime: 1 });
    rebuildFts(db);
    expect(listModels(db).map((row) => row.model)).toEqual(['One', 'Three', 'Two']);
    db.close();
  });
});

describe('verifyNameRefs with many unknown names', () => {
  it('lists close names for the first 15 unknown owners and says so for the rest', () => {
    const db = seedDb([{ type: 'Table', name: 'OrderLine' }]);
    const refs = Array.from({ length: 20 }, (_, i) => ({ kind: 'type' as const, owner: `OrderLine${i}` }));
    const result = verifyNameRefs(db, [...refs, { kind: 'element', owner: refs[0].owner }]);
    expect(result.missing).toHaveLength(21);
    expect(result.missing.slice(0, 15).every((issue) => issue.closest.includes('OrderLine'))).toBe(true);
    expect(result.missing.slice(15, 20).every((issue) => issue.closest.length === 0)).toBe(true);
    // A name seen before is answered from the first lookup, past the cap too.
    expect(result.missing[20].closest).toContain('OrderLine');
    expect(result.note).toContain('first 15 unknown owners');
    expect(verifyNameRefs(db, refs.slice(0, 15)).note).not.toContain('unknown owners');
    db.close();
  });
});
