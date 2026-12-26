import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'path';
import { fileURLToPath } from 'url';
import { openDb, type Database } from '../src/indexer/db.js';
import { buildIndex } from '../src/indexer/buildIndex.js';
import { extractNameRefs } from '../src/xpp/nameRefs.js';
import { refKey, verifyNameRefs, verifyXppNames } from '../src/tools/verifyNames.js';
import { seedDb } from './helpers/toolHarness.js';
import { setMeta } from '../src/indexer/db.js';
import { markMethodSourceReady } from '../src/indexer/methodSource.js';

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

describe('extractNameRefs signatures and scopes', () => {
  const kinds = (code: string) => extractNameRefs(code).map((r) => `${r.kind}:${r.text}${r.declaredHere ? ' (here)' : ''}`);

  it('reads return types, base classes and interfaces, and marks the types the code declares', () => {
    const texts = kinds(`
class MyBatch extends GoldMissingBase implements GoldMissingIface, SysPackable
{
    public GoldMissingRet make() { return null; }
    public static MyBatch construct() { return new MyBatch(); }
    void run() { }
}`);
    expect(texts).toEqual(
      expect.arrayContaining(['type:GoldMissingBase', 'type:GoldMissingIface', 'type:SysPackable', 'type:GoldMissingRet', 'new:new MyBatch (here)', 'type:MyBatch (here)'])
    );
    expect(texts.join(' ')).not.toMatch(/type:(make|run|construct|return)\b/);
  });

  it('binds every declarator of a declaration, and each access to the nearest declaration above it', () => {
    const refs = extractNameRefs(`
void one()
{
    GoldCustTrans source, target;
    target.InventedField = 1;
    GoldCustTable buffer;
    buffer.CreditLimit = 0;
}
void two()
{
    GoldCustTrans buffer;
    buffer.Amount = 0;
}`);
    const fields = refs.filter((r) => r.kind === 'field').map((r) => `${r.owner}.${r.member}`);
    expect(fields).toEqual(expect.arrayContaining(['GoldCustTrans.InventedField', 'GoldCustTable.CreditLimit', 'GoldCustTrans.Amount']));
    expect(fields).not.toContain('GoldCustTrans.CreditLimit');
  });

  it('keeps one reference per intrinsic element type', () => {
    const refs = extractNameRefs('info(tableStr(GoldCustTable)); info(classStr(GoldCustTable));');
    expect(refs.filter((r) => r.kind === 'element').map((r) => r.elementType)).toEqual(['Table', 'Class']);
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
        'posting.helperOnly',
        'posting.postAndSettle',
      ].sort()
    );
    expect(missing['custTable.CreditLimt']).toMatchObject({ problem: 'table GoldCustTable has no field CreditLimt', closest: ['CreditLimit'] });
    expect(missing['fieldStr(GoldCustTable, AccountNumber)'].closest).toContain('AccountNum');
    expect(missing['posting.postAndSettle'].problem).toBe('class GoldCustPosting has no method postAndSettle');
    // A private method of a CoC extension is not callable from outside.
    expect(missing['posting.helperOnly'].problem).toBe('class GoldCustPosting has no method helperOnly');
    // Inherited (parmAccountNum on the base class), added by a table extension (ExtLoyaltyTier), system fields and
    // xRecord methods all pass.
    expect(result.notChecked.map((n) => n.text)).toEqual(['Args', 'new Args']);
    expect(result.verified).toBe(result.checked - result.missing.length - result.notChecked.length);
    expect(result.note).toMatch(/do not present code/);
  });

  it('leaves system enums such as NoYes unchecked instead of missing', () => {
    const result = verifyXppNames(db, 'void f(GoldCustTable _t) { if (_t.RecId && NoYes::No == NoYes::Yes) { SortOrder o = SortOrder::Ascending; } }');
    expect(result.missing.map((n) => n.text)).toEqual([]);
    expect(result.notChecked.map((n) => n.text)).toEqual(expect.arrayContaining(['NoYes::No', 'NoYes::Yes', 'SortOrder::Ascending']));
  });

  it('leaves system types such as FieldId unchecked instead of missing', () => {
    const result = verifyXppNames(db, 'public void modifiedField(FieldId _fieldId)\n{\n    TableId tableId;\n    RecId recId;\n    ModifyFieldEventArgs args;\n}');
    expect(result.missing).toEqual([]);
  });

  it('leaves the kernel enum IO_Status unchecked instead of missing', () => {
    const result = verifyXppNames(db, 'void open(AsciiIo file)\n{\n    if (file.status() != IO_Status::Ok)\n    {\n        throw error("x");\n    }\n}');
    expect(result.missing).toEqual([]);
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

  it('does not report types the code declares, and checks intrinsics by element type', () => {
    const result = verifyXppNames(db, `
class MyBatch
{
    public static MyBatch construct() { return new MyBatch(); }
    void run()
    {
        info(tableStr(GoldCustomerEntity));
        info(classStr(GoldCustTable));
        info(fieldStr(GoldMissingTable, AccountNum));
        XppPrePostArgs args;
    }
}`);
    expect(result.missing.map((m) => m.text).sort()).toEqual(['classStr(GoldCustTable)', 'fieldStr(GoldMissingTable, AccountNum)']);
    expect(result.missing.find((m) => m.text === 'classStr(GoldCustTable)')).toMatchObject({ elementType: 'Class', line: 8 });
    expect(result.notChecked.map((n) => n.text)).toEqual(expect.arrayContaining(['MyBatch', 'new MyBatch', 'XppPrePostArgs']));
  });

  it('tells static calls from instance calls and leaves property-dependent system fields unchecked', () => {
    const result = verifyNameRefs(db, [
      { kind: 'staticMethod', owner: 'GoldCustTable', member: 'find' },
      { kind: 'staticMethod', owner: 'GoldCustTable', member: 'insert' },
      { kind: 'staticMethod', owner: 'GoldCustTable', member: 'validateWrite' },
      { kind: 'field', owner: 'GoldCustTable', member: 'RecId' },
      { kind: 'field', owner: 'GoldCustTable', member: 'ModifiedDateTime' },
      { kind: 'method', owner: 'GoldCustomerEntity', member: 'postLoad2' },
    ]);
    expect(result.missing.map((m) => m.text).sort()).toEqual(['GoldCustTable::insert()', 'GoldCustTable::validateWrite()']);
    expect(result.missing[0].problem).toMatch(/instance method/);
    expect(result.notChecked.map((n) => n.text)).toEqual(['GoldCustTable.ModifiedDateTime', 'GoldCustomerEntity.postLoad2()']);
    expect(result.verified).toBe(2);
  });

  it('reports a member whose owner is missing when nothing declares that owner', () => {
    const result = verifyNameRefs(db, [{ kind: 'method', owner: 'GoldMissingClass', member: 'run' }]);
    expect(result.missing).toEqual([expect.objectContaining({ problem: 'no class or table named GoldMissingClass' })]);
  });

  it('binds declarators after an initializer and does not read `in` as a type', () => {
    const refs = extractNameRefs(`
void run()
{
    GoldCustTable first = GoldCustTable::find(conPeek(c, 1), true), second;
    second.CreditLimt = 0;
    if (first.Status in allowed) { }
}`);
    expect(refs.map((r) => `${r.kind}:${r.owner}.${r.member ?? ''}`)).toContain('field:GoldCustTable.CreditLimt');
    expect(refs.filter((r) => r.kind === 'type').map((r) => r.owner)).toEqual(['GoldCustTable']);
  });

  it('reads dataEntityViewStr and marks names that may be .NET types', () => {
    const refs = extractNameRefs('using System.Diagnostics;\nvoid run() { Stopwatch sw = Stopwatch::StartNew(); info(dataEntityViewStr(GoldMissingEntity)); }');
    expect(refs.find((r) => r.kind === 'element')).toMatchObject({ owner: 'GoldMissingEntity', elementType: 'DataEntity' });
    const result = verifyNameRefs(db, refs);
    expect(result.missing.map((m) => m.text)).toEqual(['dataEntityViewStr(GoldMissingEntity)']);
    expect(result.notChecked.map((n) => n.reason)).toEqual(expect.arrayContaining([expect.stringMatching(/\.NET type/)]));
  });

  it('accepts kernel record methods, and a field intrinsic only for a field', () => {
    const result = verifyNameRefs(db, [
      { kind: 'method', owner: 'GoldCustTable', member: 'skipTTSCheck' },
      { kind: 'method', owner: 'GoldCustTable', member: 'isTempDb' },
      { kind: 'field', owner: 'GoldCustTable', member: 'find' },
      { kind: 'field', owner: 'GoldCustTable', member: 'find', elementType: 'Table' },
    ]);
    expect(result.verified).toBe(3);
    expect(result.missing).toEqual([expect.objectContaining({ elementType: 'Table', problem: 'table GoldCustTable has no field find' })]);
  });
});

describe('verifyNameRefs on inheritance and extensions', () => {
  const seeded = () => {
    const seededDb = seedDb([
      { type: 'Table', name: 'BaseTable', fields: [{ name: 'Id' }] },
      { type: 'Table', name: 'DerivedTable', fields: [{ name: 'Extra' }], properties: { extends: 'BaseTable' } },
      { type: 'TableExtension', name: 'BaseTable.Ext', fields: [{ name: 'AddedOnBase' }] },
      { type: 'DataEntity', name: 'SomeEntity' },
      { type: 'Class', name: 'SomeEntity_Extension', methods: [{ name: 'added', accessModifier: 'public' }] },
      { type: 'View', name: 'OpenView', fields: [{ name: 'Id' }] },
      { type: 'ViewExtension', name: 'OpenView.Ext', fields: [{ name: 'AddedOnView' }] },
      { type: 'Form', name: 'BaseTable' },
      { type: 'Class', name: 'BaseTableForm_Extension', methods: [{ name: 'formOnly', accessModifier: 'public' }] },
    ]);
    const xref = seededDb.prepare(`INSERT INTO ax_xref (from_type, from_name, to_type, to_name, xref_kind) VALUES ('Class', ?, ?, ?, 'extension_of')`);
    xref.run('SomeEntity_Extension', 'DataEntity', 'SomeEntity');
    xref.run('BaseTableForm_Extension', 'Form', 'BaseTable');
    setMeta(seededDb, 'extensions_version', '1');
    return seededDb;
  };

  it('finds a field a view extension adds, also when the view itself is in another index', () => {
    const seededDb = seeded();
    const result = verifyNameRefs(seededDb, [
      { kind: 'field', owner: 'OpenView', member: 'AddedOnView' },
      { kind: 'field', owner: 'OpenView', member: 'NotAdded' },
    ]);
    expect([result.verified, result.missing.map((m) => m.problem)]).toEqual([1, ['view OpenView has no field NotAdded']]);
    seededDb.exec(`DELETE FROM ax_objects WHERE type = 'View'`);
    expect(verifyNameRefs(seededDb, [{ kind: 'field', owner: 'OpenView', member: 'AddedOnView' }]).verified).toBe(1);
    seededDb.close();
  });

  it('finds a field a base table extension adds, and keeps a form extension off a same-named table', () => {
    const seededDb = seeded();
    const result = verifyNameRefs(seededDb, [
      { kind: 'field', owner: 'DerivedTable', member: 'AddedOnBase' },
      { kind: 'method', owner: 'BaseTable', member: 'formOnly' },
    ]);
    expect(result.verified).toBe(1);
    expect(result.missing.map((m) => m.text)).toEqual(['BaseTable.formOnly()']);
    seededDb.close();
  });

  it('does not call an entity method missing when only its extension methods are indexed', () => {
    const seededDb = seeded();
    const result = verifyNameRefs(seededDb, [
      { kind: 'method', owner: 'SomeEntity', member: 'added' },
      { kind: 'method', owner: 'SomeEntity', member: 'ownMethod' },
    ]);
    expect(result.verified).toBe(1);
    expect(result.missing).toEqual([]);
    expect(result.notChecked[0].reason).toMatch(/no methods of data entity SomeEntity are indexed/);
    seededDb.close();
  });

  it('reads an entity method\'s modifiers from its declaration, not from comments or the body', () => {
    const seededDb = seeded();
    const entity = seededDb.prepare(`SELECT id FROM ax_objects WHERE name = 'SomeEntity'`).get() as { id: number };
    const add = seededDb.prepare(`INSERT INTO ax_method_source (object_id, kind, ord, method_name, source) VALUES (?, 1, ?, ?, ?)`);
    add.run(entity.id, 0, 'mentionsStatic', '    /// <summary>Not a static method.</summary>\n    public void mentionsStatic()\n    {\n        // static\n    }');
    add.run(entity.id, 1, 'realStatic', `    /// <summary>\n    /// ${'Long documentation. '.repeat(20)}\n    /// </summary>\n    public static SomeEntity realStatic()\n    {\n        return null;\n    }`);
    add.run(entity.id, 2, 'unreadable', '    ??? unreadable(');
    markMethodSourceReady(seededDb);
    const result = verifyNameRefs(seededDb, [
      { kind: 'staticMethod', owner: 'SomeEntity', member: 'mentionsStatic' },
      { kind: 'staticMethod', owner: 'SomeEntity', member: 'realStatic' },
      { kind: 'staticMethod', owner: 'SomeEntity', member: 'unreadable' },
      { kind: 'method', owner: 'SomeEntity', member: 'notThere' },
    ]);
    expect(result.missing.map((m) => m.text).sort()).toEqual(['SomeEntity.notThere()', 'SomeEntity::mentionsStatic()']);
    expect(result.verified).toBe(2);
    seededDb.close();
  });
});

describe('next and this inside a class the code declares', () => {
  const extension = (body: string, header = '[ExtensionOf(classStr(GoldCustPosting))]\nfinal class GoldCustPosting_Draft_Extension') =>
    `${header}\n{\n${body}\n}`;
  const texts = (source: string) => extractNameRefs(source).map((r) => `${r.kind}:${r.text}:${r.owner}`);

  it('ties next and this.method() to the element a Chain of Command class extends', () => {
    const refs = extractNameRefs(
      extension('    public void post()\n    {\n        this.localHelper();\n        this.parmAccountNum();\n        next post();\n    }\n\n    private void localHelper()\n    {\n    }')
    );
    expect(refs.filter((r) => r.kind === 'method')).toEqual([
      { kind: 'method', owner: 'GoldCustPosting', member: 'parmAccountNum', elementType: 'Class', self: 'GoldCustPosting_Draft_Extension', line: 7, text: 'this.parmAccountNum' },
      { kind: 'method', owner: 'GoldCustPosting', member: 'post', elementType: 'Class', line: 8, text: 'next post' },
    ]);
  });

  it('reads the target through other attributes and modifiers, and fields only for a table-like target', () => {
    const table = extension(
      '    public void insert()\n    {\n        int counter;\n        this.Name = "x";\n        this.counter = 1;\n        next insert();\n    }',
      '[SomeAttribute, ExtensionOf(tableStr(GoldCustTable)), Other]\n[Wrappable(true)]\npublic final class GoldCustTable_Draft_Extension'
    );
    expect(texts(table)).toEqual(expect.arrayContaining(['field:this.Name:GoldCustTable', 'method:next insert:GoldCustTable']));
    expect(texts(table)).not.toContain('field:this.counter:GoldCustTable');
    // A class has member variables the index does not hold: this.name without a call is not read.
    expect(texts(extension('    void run()\n    {\n        this.state = 1;\n    }'))).not.toContain('field:this.state:GoldCustPosting');
  });

  it('ties this.method() in a subclass to its base class, and reads nothing without a class header', () => {
    const subclass = 'class GoldDraftPosting extends GoldCustPosting\n{\n    void run()\n    {\n        this.post();\n        this.own();\n    }\n\n    void own()\n    {\n    }\n}';
    expect(extractNameRefs(subclass).filter((r) => r.kind === 'method')).toEqual([
      { kind: 'method', owner: 'GoldCustPosting', member: 'post', elementType: 'Class', self: 'GoldDraftPosting', line: 5, text: 'this.post' },
    ]);
    expect(extractNameRefs('void run()\n{\n    this.anything();\n    next run();\n}')).toEqual([]);
    // Forms and their parts are not checked, and an attribute on an earlier class is not carried over.
    const form = '[ExtensionOf(formStr(GoldCustTable))]\nfinal class GoldCustTableForm_Extension\n{\n    void init()\n    {\n        next init();\n        this.design();\n    }\n}';
    expect(extractNameRefs(form).filter((r) => r.kind === 'method')).toEqual([]);
    const two = `${extension('    void post()\n    {\n        next post();\n    }')}\n\nclass GoldPlain\n{\n    void run()\n    {\n        this.missing();\n    }\n}`;
    expect(extractNameRefs(two).filter((r) => r.kind === 'method').map((r) => r.text)).toEqual(['next post']);
  });

  it('reports a wrapped or called method the extended class does not have, and confirms inherited ones', () => {
    const result = verifyXppNames(
      db,
      extension('    public void post()\n    {\n        this.parmAccountNum();\n        this.noSuchThing();\n        next bogusMethod();\n        next post();\n    }')
    );
    expect(result.missing.map((m) => [m.text, m.problem])).toEqual([
      ['this.noSuchThing', 'class GoldCustPosting has no method noSuchThing'],
      ['next bogusMethod', 'class GoldCustPosting has no method bogusMethod'],
    ]);
    // classStr(GoldCustPosting), this.parmAccountNum (declared on the base class) and next post.
    expect(result.verified).toBe(3);
  });

  it('never lets the class around a this call vouch for a next call of the same name', () => {
    // helperOnly is private in the indexed extension class and GoldCustPosting has no such method: `this.helperOnly()`
    // is fine there, `next helperOnly()` wraps nothing, whichever comes first.
    const header = '[ExtensionOf(classStr(GoldCustPosting))]\nfinal class GoldCustPosting_GoldenExt_Extension';
    for (const body of ['        this.helperOnly();\n        next helperOnly();', '        next helperOnly();\n        this.helperOnly();']) {
      const result = verifyXppNames(db, extension(`    public void post()\n    {\n${body}\n    }`, header));
      expect(result.missing.map((m) => [m.text, m.problem])).toEqual([['next helperOnly', 'class GoldCustPosting has no method helperOnly']]);
    }
  });

  it('keeps the methods and variables of one class out of the next class in the same code', () => {
    const first = extension('    int counter;\n\n    public void localThing()\n    {\n    }');
    const second = extension(
      '    public void insert()\n    {\n        this.localThing();\n        this.counter = 1;\n        this.own();\n        next insert();\n    }\n\n    void own()\n    {\n    }',
      '[ExtensionOf(tableStr(GoldCustTable))]\nfinal class GoldCustTable_Draft_Extension'
    );
    expect(texts(`${first}\n\n${second}`).filter((t) => t.includes('this.'))).toEqual(['method:this.localThing:GoldCustTable', 'field:this.counter:GoldCustTable']);
  });

  it('accepts a private method of the class itself when the index already has that class', () => {
    // helperOnly is private in the indexed extension class, so it is callable only from inside that class.
    const call = '    public void post()\n    {\n        this.helperOnly();\n        next post();\n    }';
    const own = verifyXppNames(db, extension(call, '[ExtensionOf(classStr(GoldCustPosting))]\nfinal class GoldCustPosting_GoldenExt_Extension'));
    expect(own.missing).toEqual([]);
    const other = verifyXppNames(db, extension(call));
    expect(other.missing.map((m) => m.text)).toEqual(['this.helperOnly']);
    // As parts: the class the call is written in travels as `self`.
    const parts = { kind: 'method' as const, owner: 'GoldCustPosting', member: 'helperOnly', elementType: 'Class' };
    expect(verifyNameRefs(db, [{ ...parts, self: 'GoldCustPosting_GoldenExt_Extension' }]).verified).toBe(1);
    expect(verifyNameRefs(db, [parts]).missing).toHaveLength(1);
  });

  it('reports an extended element the index lacks once, not again for each call on it', () => {
    const result = verifyXppNames(
      db,
      extension('    public void post()\n    {\n        this.prepare();\n        next post();\n    }', '[ExtensionOf(classStr(GoldNoSuchClass))]\nfinal class GoldNoSuchClass_Draft_Extension')
    );
    expect(result.missing.map((m) => [m.text, m.problem])).toEqual([['classStr(GoldNoSuchClass)', 'no class named GoldNoSuchClass']]);
    expect(result.notChecked.map((n) => [n.text, n.reason])).toEqual([
      ['this.prepare', 'type GoldNoSuchClass is not in the index'],
      ['next post', 'type GoldNoSuchClass is not in the index'],
    ]);
  });

  it('checks fields and kernel methods of an extended table', () => {
    const result = verifyXppNames(
      db,
      extension(
        '    public void insert()\n    {\n        this.Name = "x";\n        this.NoSuchField = 1;\n        this.RecId;\n        next insert();\n        next bogusInsert();\n    }',
        '[ExtensionOf(tableStr(GoldCustTable))]\nfinal class GoldCustTable_Draft_Extension'
      )
    );
    expect(result.missing.map((m) => m.text)).toEqual(['this.NoSuchField', 'next bogusInsert']);
    expect(result.notChecked).toEqual([]);
  });
});

describe('extension methods of a static _Extension class', () => {
  // The older way to add a method: `public static class X_Extension` whose public static methods take the target as
  // their first parameter, and are then called on a target instance.
  const seeded = () => {
    const seededDb = seedDb([
      { type: 'Table', name: 'OrderLine', fields: [{ name: 'Qty' }] },
      { type: 'Class', name: 'OrderRunnerBase', methods: [{ name: 'run', accessModifier: 'public' }] },
      { type: 'Class', name: 'OrderRunner', properties: { extends: 'OrderRunnerBase' } },
      {
        type: 'Class',
        name: 'OrderLineTools_Extension',
        methods: [
          { name: 'markChecked', isStatic: true, params: [{ name: '_line', type: 'OrderLine' }, { name: '_force', type: 'boolean' }] },
          { name: 'hiddenHelper', isStatic: true, accessModifier: 'private', params: [{ name: '_line', type: 'OrderLine' }] },
          { name: 'forRunners', isStatic: true, params: [{ name: '_runner', type: 'OrderRunnerBase' }] },
          { name: 'notStatic', params: [{ name: '_line', type: 'OrderLine' }] },
          { name: 'noTarget', isStatic: true },
          { name: 'forAnyBuffer', isStatic: true, params: [{ name: '_record', type: 'Common' }] },
        ],
      },
      { type: 'Class', name: 'OrderLineTools', methods: [{ name: 'looksAlike', isStatic: true, params: [{ name: '_line', type: 'OrderLine' }] }] },
    ]);
    setMeta(seededDb, 'extensions_version', '1');
    return seededDb;
  };

  it('accepts a call on the first parameter type or a type derived from it, and nothing else', () => {
    const seededDb = seeded();
    const check = (owner: string, member: string) => {
      const result = verifyNameRefs(seededDb, [{ kind: 'method', owner, member }]);
      return result.missing.length === 0 && result.verified === 1;
    };
    expect(check('OrderLine', 'markChecked')).toBe(true);
    expect(check('OrderLine', 'MARKCHECKED')).toBe(true);
    expect(check('OrderRunner', 'forRunners')).toBe(true);
    // `Common` is every table buffer, and no class.
    expect([check('OrderLine', 'forAnyBuffer'), check('OrderRunner', 'forAnyBuffer')]).toEqual([true, false]);
    // Private, an instance method, no first parameter, another target, and a class not named _Extension.
    for (const member of ['hiddenHelper', 'notStatic', 'noTarget', 'forRunners', 'looksAlike']) expect([member, check('OrderLine', member)]).toEqual([member, false]);
    expect(check('OrderRunner', 'markChecked')).toBe(false);
    // Called on an instance only: `OrderLine::markChecked()` names no static method of the table.
    expect(verifyNameRefs(seededDb, [{ kind: 'staticMethod', owner: 'OrderLine', member: 'markChecked' }]).missing).toHaveLength(1);
    seededDb.close();
  });

  it('leaves out a Chain of Command class, whose static methods are not methods of their first parameter', () => {
    const seededDb = seeded();
    // The same class as a Chain of Command class of OrderRunner: a static helper that takes an OrderLine adds nothing
    // to OrderLine.
    seededDb
      .prepare(`INSERT INTO ax_xref (from_type, from_name, to_type, to_name, xref_kind) VALUES ('Class', 'OrderLineTools_Extension', 'Class', 'OrderRunner', 'extension_of')`)
      .run();
    const result = verifyNameRefs(seededDb, [{ kind: 'method', owner: 'OrderLine', member: 'markChecked' }]);
    expect(result.missing.map((m) => m.problem)).toEqual(['table OrderLine has no method markChecked']);
    seededDb.close();
  });

  it('finds the method in an index that has the extension class and not the type it extends', () => {
    const seededDb = seeded();
    seededDb.exec(`DELETE FROM ax_objects WHERE name IN ('OrderLine', 'OrderRunnerBase', 'OrderRunner')`);
    const result = verifyNameRefs(seededDb, [
      { kind: 'method', owner: 'OrderLine', member: 'markChecked' },
      { kind: 'method', owner: 'OrderLine', member: 'hiddenHelper' },
      // The owner may be a table, so a method for every table buffer counts, unless the reference says it is a class.
      { kind: 'method', owner: 'OrderLine', member: 'forAnyBuffer' },
      { kind: 'method', owner: 'OrderRunner', member: 'forAnyBuffer', elementType: 'Class' },
    ]);
    expect([result.verified, result.missing.map((m) => m.problem)]).toEqual([2, ['no class or table named OrderLine', 'no class named OrderRunner']]);
    seededDb.close();
  });
});

describe('map calls and kernel methods on this', () => {
  const seeded = () => {
    const seededDb = seedDb([
      { type: 'Table', name: 'OrderLine', fields: [{ name: 'Qty' }] },
      { type: 'Map', name: 'LineMap', fields: [{ name: 'Qty' }], methods: [{ name: 'calcAmount', accessModifier: 'public' }] },
      { type: 'Class', name: 'OrderRunner', methods: [{ name: 'run', accessModifier: 'public' }] },
    ]);
    setMeta(seededDb, 'extensions_version', '1');
    return seededDb;
  };
  const tableExtension = (body: string) => `[ExtensionOf(tableStr(OrderLine))]\nfinal class OrderLine_Draft_Extension\n{\n    public void insert()\n    {\n${body}\n        next insert();\n    }\n}`;

  it('reads table.Map::method() as a call of the map method, not as a field of the table', () => {
    const seededDb = seeded();
    const source = tableExtension('        OrderLine other;\n        this.LineMap::calcAmount();\n        other.LineMap::calcAmount();\n        this.LineMap::noSuchCall();\n        other.NoSuchMap::run();');
    expect(extractNameRefs(source).filter((r) => r.text.includes('::')).map((r) => [r.kind, r.owner, r.member, r.elementType, r.text])).toEqual([
      ['method', 'LineMap', 'calcAmount', 'Map', 'LineMap::calcAmount'],
      ['method', 'LineMap', 'noSuchCall', 'Map', 'LineMap::noSuchCall'],
      ['method', 'NoSuchMap', 'run', 'Map', 'NoSuchMap::run'],
    ]);
    const result = verifyXppNames(seededDb, source);
    expect(result.missing.map((m) => [m.text, m.problem])).toEqual([
      ['LineMap::noSuchCall', 'map LineMap has no method noSuchCall'],
      ['NoSuchMap::run', 'no map named NoSuchMap'],
    ]);
    seededDb.close();
  });

  it('accepts the record methods the kernel gives every table buffer, and the .NET methods of every object', () => {
    const seededDb = seeded();
    const record = verifyXppNames(
      seededDb,
      tableExtension(
        '        this.setLink("Other");\n        this.skipDataSourceValidateField(fieldNum(OrderLine, Qty), true);\n        this.skipDataSourceValidateWrite(true);\n        if (this.isFieldDataRetrieved("Qty") && this.isNewRecord()) { }\n        this.relatedTable("Other");\n        this.notAKernelCall();'
      )
    );
    expect(record.missing.map((m) => m.text)).toEqual(['this.notAKernelCall']);
    const object = verifyXppNames(
      seededDb,
      '[ExtensionOf(classStr(OrderRunner))]\nfinal class OrderRunner_Draft_Extension\n{\n    public void run()\n    {\n        info(this.GetType().Name);\n        this.Equals(this);\n        next run();\n    }\n}'
    );
    expect(object.missing).toEqual([]);
    seededDb.close();
  });
});
