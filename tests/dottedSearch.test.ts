import { describe, it, expect } from 'vitest';
import { parseDottedQuery, searchSymbols } from '../src/indexer/db.js';
import { seedDb } from './helpers/toolHarness.js';

describe('parseDottedQuery', () => {
  it('reads Object.member with optional * on either part', () => {
    expect(parseDottedQuery('CustTable.insert')).toEqual({ object: 'CustTable', objectPrefix: false, member: 'insert', memberPrefix: false });
    expect(parseDottedQuery(' Cust*.ins* ')).toEqual({ object: 'Cust', objectPrefix: true, member: 'ins', memberPrefix: true });
    expect(parseDottedQuery('CustTable.*')).toEqual({ object: 'CustTable', objectPrefix: false, member: '', memberPrefix: true });
  });

  it('leaves other queries alone', () => {
    for (const query of ['CustTable', 'CustTable.', '.insert', 'A.B.C', 'Cust Table.insert', '*.insert', 'open PO']) {
      expect(parseDottedQuery(query)).toBeNull();
    }
  });
});

describe('dotted search_symbols', () => {
  const db = seedDb([
    {
      type: 'Table',
      name: 'CustTable',
      fields: [{ name: 'AccountNum' }, { name: 'InsertedDate' }],
      methods: [{ name: 'insert' }, { name: 'insertFromParty' }, { name: 'find' }],
    },
    { type: 'TableExtension', name: 'CustTable.Contoso', fields: [{ name: 'ContosoInsertCode' }] },
    { type: 'Table', name: 'CustTrans', methods: [{ name: 'insert' }] },
    { type: 'Class', name: 'CustInsertHelper', methods: [{ name: 'run' }] },
  ]);
  const brief = (rows: unknown[]) =>
    (rows as { name: string; member?: string; memberMatch?: string }[]).map((r) => [r.name, r.member ?? null, r.memberMatch ?? null]);

  it('lists the exact member first, then members it prefixes, of that object only', () => {
    expect(brief(searchSymbols(db, 'CustTable.insert'))).toEqual([
      ['CustTable', 'insert', 'exact'],
      // Member names are compared without regard to case, as X++ does.
      ['CustTable', 'InsertedDate', 'prefix'],
      ['CustTable', 'insertFromParty', 'prefix'],
    ]);
  });

  it('finds fields added by an extension under the base name', () => {
    // An object named like the query comes first, then members the member part prefixes.
    expect(brief(searchSymbols(db, 'custtable.contoso'))).toEqual([
      ['CustTable.Contoso', null, null],
      ['CustTable.Contoso', 'ContosoInsertCode', 'prefix'],
    ]);
    expect(brief(searchSymbols(db, 'CustTable.ContosoIns'))).toEqual([['CustTable.Contoso', 'ContosoInsertCode', 'prefix']]);
  });

  it('takes * as a prefix on the object part and the type filter', () => {
    expect(brief(searchSymbols(db, 'Cust*.insert', 'Table'))).toEqual([
      ['CustTable', 'insert', 'exact'],
      ['CustTrans', 'insert', 'exact'],
      ['CustTable', 'InsertedDate', 'prefix'],
      ['CustTable', 'insertFromParty', 'prefix'],
    ]);
  });

  it('falls back to the plain search when no member matches', () => {
    expect(brief(searchSymbols(db, 'CustInsertHelper.nothing'))).toEqual([]);
    expect(brief(searchSymbols(db, 'CustTable.zzz'))).toEqual([]);
  });
});
