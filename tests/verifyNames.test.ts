import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'path';
import { fileURLToPath } from 'url';
import { openDb, type Database } from '../src/indexer/db.js';
import { buildIndex } from '../src/indexer/buildIndex.js';
import { extractNameRefs } from '../src/xpp/nameRefs.js';
import { refKey, verifyNameRefs, verifyXppNames } from '../src/tools/verifyNames.js';

const fixtureRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'golden');
let db: Database;

beforeAll(async () => {
  db = openDb(':memory:');
  await buildIndex(db, fixtureRoot, true);
});
afterAll(() => db.close());

const DRAFT = `
public static void postAll(GoldCustAccount _account)
{
    GoldCustTable custTable = GoldCustTable::find(_account);
    GoldCustPosting posting = new GoldCustPosting();
    // GoldCustTable::inventedInComment() is ignored, as is 'GoldCustTable::inString()'.
    custTable.Name = "x";
    custTable.ExtLoyaltyTier = 1;
    custTable.RecId;
    custTable.validateWrite();
    custTable.insert();
    custTable.CreditLimt = 0;
    posting.parmAccountNum(_account);
    posting.helperOnly();
    posting.postAndSettle();
    if (custTable.Status == GoldCustStatus::Active || custTable.Status == GoldCustStatus::Closed) { }
    GoldCustTable::findByName('x');
    info(tableStr(GoldCustTable));
    info(fieldStr(GoldCustTable, AccountNumber));
    Args args = new Args();
    GoldMissingHelper helper;
    container c = conNull();
}`;

describe('extractNameRefs', () => {
  it('reads types, statics, enum values, members of declared variables and intrinsics, not comments or strings', () => {
    const refs = extractNameRefs(DRAFT);
    const texts = refs.map((r) => `${r.kind}:${r.text}`);
    expect(texts).toEqual(
      expect.arrayContaining([
        'type:GoldCustAccount',
        'type:GoldCustTable',
        'staticMethod:GoldCustTable::find',
        'new:new GoldCustPosting',
        'field:custTable.ExtLoyaltyTier',
        'method:posting.helperOnly',
        'enumValue:GoldCustStatus::Closed',
        'element:tableStr(GoldCustTable)',
        'field:fieldStr(GoldCustTable, AccountNumber)',
        'type:GoldMissingHelper',
      ])
    );
    expect(texts.join(' ')).not.toMatch(/inventedInComment|inString/);
    expect(texts).not.toContain('type:container');
    expect(refs.find((r) => r.text === 'posting.postAndSettle')?.line).toBe(15);
  });
});

describe('verifyXppNames', () => {
  it('lists the invented names with the closest real ones and confirms the rest', () => {
    const result = verifyXppNames(db, DRAFT);
    const missing = Object.fromEntries(result.missing.map((m) => [m.text, m]));
    expect(Object.keys(missing).sort()).toEqual(
      [
        'GoldCustStatus::Closed',
        'GoldCustTable::findByName',
        'GoldMissingHelper',
        'custTable.CreditLimt',
        'fieldStr(GoldCustTable, AccountNumber)',
        'posting.postAndSettle',
      ].sort()
    );
    expect(missing['custTable.CreditLimt']).toMatchObject({ problem: 'table GoldCustTable has no field CreditLimt', closest: ['CreditLimit'] });
    expect(missing['fieldStr(GoldCustTable, AccountNumber)'].closest).toContain('AccountNum');
    expect(missing['posting.postAndSettle'].problem).toBe('class GoldCustPosting has no method postAndSettle');
    // Inherited (parmAccountNum on the base class), added by a CoC extension (helperOnly), by a table extension
    // (ExtLoyaltyTier), system fields and xRecord methods all pass.
    expect(result.notChecked.map((n) => n.text)).toEqual(['Args', 'new Args']);
    expect(result.verified).toBe(result.checked - result.missing.length - result.notChecked.length);
    expect(result.note).toMatch(/do not present code/);
  });

  it('checks names passed as parts', () => {
    const result = verifyNameRefs(db, [
      { kind: 'method', owner: 'GoldCustTable', member: 'validateWrite' },
      { kind: 'method', owner: 'GoldCustTable', member: 'validateWirte' },
    ]);
    expect(result.verified).toBe(1);
    expect(result.missing).toEqual([
      expect.objectContaining({ text: 'GoldCustTable.validateWirte()', owner: 'GoldCustTable', member: 'validateWirte', closest: ['validateWrite'] }),
    ]);
    expect(result.missing[0]).not.toHaveProperty('line');
    expect(refKey(result.missing[0])).toBe(refKey({ kind: 'method', owner: 'goldcusttable', member: 'VALIDATEWIRTE' }));
  });

  it('suggests close names of any allowed type, closest first', () => {
    const result = verifyNameRefs(db, [{ kind: 'type', owner: 'GoldCustTabel' }]);
    expect(result.missing[0].closest[0]).toBe('GoldCustTable');
  });
});
