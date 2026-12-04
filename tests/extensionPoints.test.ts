import { describe, it, expect, afterAll } from 'vitest';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { extractExtensionPoints, type ExtensionPoint } from '../src/xpp/extensionPoints.js';
import { openDb, getMeta, META_KEYS, setMeta, EXTENSIONS_VERSION } from '../src/indexer/db.js';
import { buildIndex } from '../src/indexer/buildIndex.js';
import { findExtensions } from '../src/indexer/extensionPoints.js';

const testDir = path.dirname(fileURLToPath(import.meta.url));

const methods = (entries: Record<string, string>) => new Map(Object.entries(entries));
const brief = (points: ExtensionPoint[]) =>
  points.map((p) => [p.kind, p.method, p.targetType, p.targetName, p.targetElement, p.targetMember, p.event]);

describe('extractExtensionPoints', () => {
  it('reads a CoC class and keeps only methods that call next as wrappers', () => {
    const points = extractExtensionPoints(
      '[ExtensionOf(classStr(SalesFormLetter))]\nfinal class SalesFormLetter_Contoso_Extension\n{\n}',
      methods({
        run: 'public void run()\n{\n    next run();\n}',
        // Same name as a base method but no next call: a new method, not a wrapper.
        validate: 'public boolean validate()\n{\n    return true;\n}',
        // next inside a comment or a string does not count.
        printJournal: 'public void printJournal()\n{\n    // next printJournal();\n    info("next printJournal()");\n}',
      })
    );
    expect(brief(points)).toEqual([
      ['coc', '', 'Class', 'SalesFormLetter', '', '', ''],
      ['coc', 'run', 'Class', 'SalesFormLetter', '', 'run', ''],
    ]);
    expect(points[1].line).toBe(3);
  });

  it('reads every target intrinsic of [ExtensionOf], including nested form elements', () => {
    const target = (decl: string) => brief(extractExtensionPoints(decl, new Map()))[0];
    expect(target('[ExtensionOf(tableStr(CustTable))] final class A {}')).toEqual(['coc', '', 'Table', 'CustTable', '', '', '']);
    expect(target('[ExtensionOf(formStr(CustTable))] final class A {}')).toEqual(['coc', '', 'Form', 'CustTable', '', '', '']);
    expect(target('[ExtensionOf(dataEntityViewStr(CustCustomerV3Entity))] final class A {}')).toEqual([
      'coc', '', 'DataEntity', 'CustCustomerV3Entity', '', '', '',
    ]);
    expect(target('[ExtensionOf(formDataSourceStr(CustTable, CustTable))] final class A {}')).toEqual([
      'coc', '', 'Form', 'CustTable', 'CustTable', '', '',
    ]);
    expect(target('[ExtensionOf(formDataFieldStr(CustTable, CustTable, AccountNum))] final class A {}')).toEqual([
      'coc', '', 'Form', 'CustTable', 'CustTable.AccountNum', '', '',
    ]);
    expect(target('[ExtensionOf(formControlStr(CustTable, OKButton))] final class A {}')).toEqual([
      'coc', '', 'Form', 'CustTable', 'OKButton', '', '',
    ]);
    // Spread over lines, odd spacing and casing.
    expect(target('[ ExtensionOf (\n    TABLESTR( SalesLine )\n) ]\nfinal class A {}')).toEqual(['coc', '', 'Table', 'SalesLine', '', '', '']);
  });

  it('ignores attributes in comments and strings', () => {
    const points = extractExtensionPoints(
      '// [ExtensionOf(classStr(Fake))]\n/* [ExtensionOf(tableStr(Fake))] */\nclass Plain {}',
      methods({ m: 'str m()\n{\n    return "[PostHandlerFor(classStr(Fake), methodStr(Fake, run))]";\n}' })
    );
    expect(points).toEqual([]);
  });

  it('reads pre/post handlers, delegate subscribers and data and form event handlers', () => {
    const points = extractExtensionPoints(
      'class ContosoHandlers {}',
      methods({
        pre: '[PreHandlerFor(classStr(SalesFormLetter), methodStr(SalesFormLetter, run))]\npublic static void pre(XppPrePostArgs _a) {}',
        post: '[PostHandlerFor(tableStr(CustTable), tableMethodStr(CustTable, insert))]\npublic static void post(XppPrePostArgs _a) {}',
        literal: "[PostHandlerFor('SalesLineType', 'insert'), Hookable(false)]\npublic static void literal(XppPrePostArgs _a) {}",
        sub: '[SubscribesTo(classStr(SalesFormLetter), delegateStr(SalesFormLetter, posted))]\npublic static void sub() {}',
        data: '[DataEventHandler(tableStr(CustTable), DataEventType::ValidatedWrite)]\npublic static void data(Common _s, DataEventArgs _e) {}',
        form: '[FormEventHandler(formStr(CustTable), FormEventType::Initialized)]\npublic static void form(xFormRun _s, FormEventArgs _e) {}',
        ds: '[FormDataSourceEventHandler(formDataSourceStr(CustTable, CustTable), FormDataSourceEventType::Written)]\npublic static void ds() {}',
        field:
          '[FormDataFieldEventHandler(formDataFieldStr(CustTable, CustTable, AccountNum), FormDataFieldEventType::Modified)]\npublic static void field() {}',
        control: '[FormControlEventHandler(formControlStr(CustTable, OKButton), FormControlEventType::Clicked)]\npublic static void control() {}',
      })
    );
    expect(brief(points)).toEqual([
      ['pre', 'pre', 'Class', 'SalesFormLetter', '', 'run', ''],
      ['post', 'post', 'Table', 'CustTable', '', 'insert', ''],
      ['post', 'literal', 'Class', 'SalesLineType', '', 'insert', ''],
      ['delegate', 'sub', 'Class', 'SalesFormLetter', '', 'posted', ''],
      ['data', 'data', 'Table', 'CustTable', '', '', 'ValidatedWrite'],
      ['form', 'form', 'Form', 'CustTable', '', '', 'Initialized'],
      ['formDataSource', 'ds', 'Form', 'CustTable', 'CustTable', '', 'Written'],
      ['formDataField', 'field', 'Form', 'CustTable', 'CustTable.AccountNum', '', 'Modified'],
      ['formControl', 'control', 'Form', 'CustTable', 'OKButton', '', 'Clicked'],
    ]);
  });

  it('skips an attribute whose target is not a plain name', () => {
    expect(extractExtensionPoints('[ExtensionOf(classStr(#Macro))] class A {}', new Map())).toEqual([]);
    expect(extractExtensionPoints('[ExtensionOf(classStr(A)', new Map())).toEqual([]);
  });
});

describe('extension points in the index', () => {
  const roots: string[] = [];
  afterAll(() => {
    for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
  });

  function stage(files: Record<string, string>): string {
    const root = fs.mkdtempSync(path.join(testDir, '.tmp-ext-'));
    roots.push(root);
    for (const [name, xml] of Object.entries(files)) {
      const dir = path.join(root, 'Contoso', 'Contoso', 'AxClass');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, `${name}.xml`), xml);
    }
    return root;
  }

  const cocClass = (name: string, target: string) => `<?xml version="1.0" encoding="utf-8"?>
<AxClass><Name>${name}</Name><SourceCode>
<Declaration><![CDATA[
[ExtensionOf(classStr(${target}))]
final class ${name}
{
}
]]></Declaration>
<Methods><Method><Name>run</Name><Source><![CDATA[
public void run()
{
    next run();
}
]]></Source></Method></Methods>
</SourceCode></AxClass>`;

  it('fills ax_extension_points and extension_of xrefs, and records the extraction version', async () => {
    const root = stage({ SalesFormLetter_Contoso_Extension: cocClass('SalesFormLetter_Contoso_Extension', 'SalesFormLetter') });
    const db = openDb(':memory:');
    await buildIndex(db, root, true);
    expect(getMeta(db, META_KEYS.extensionsVersion)).toBe(String(EXTENSIONS_VERSION));
    const result = findExtensions(db, { name: 'salesformletter', limit: 10 });
    expect(result.summary).toEqual({ coc: 2 });
    expect(result.extensions[1]).toMatchObject({
      extensionClass: 'SalesFormLetter_Contoso_Extension',
      method: 'run',
      targetMember: 'run',
      package: 'Contoso',
      model: 'Contoso',
    });
    // The extended class is standard code and not in this index; the answer says so.
    expect(result.targetIndexed).toBe(false);
    expect(result.notes[0]).toContain('salesformletter is not in this index');
    const xrefs = db.prepare(`SELECT from_name, to_type, to_name, xref_kind FROM ax_xref WHERE xref_kind = 'extension_of'`).all();
    expect(xrefs).toEqual([
      { from_name: 'SalesFormLetter_Contoso_Extension', to_type: 'Class', to_name: 'SalesFormLetter', xref_kind: 'extension_of' },
    ]);
    db.close();
  });

  it('re-reads unchanged classes once when the index predates the extraction', async () => {
    const root = stage({ SalesFormLetter_Contoso_Extension: cocClass('SalesFormLetter_Contoso_Extension', 'SalesFormLetter') });
    const db = openDb(':memory:');
    await buildIndex(db, root, true);
    // Simulate an index built before extension points: no rows, no version.
    db.exec(`DELETE FROM ax_extension_points; DELETE FROM ax_meta WHERE key = 'extensions_version'`);
    expect(findExtensions(db, { name: 'SalesFormLetter', limit: 10 }).notes[0]).toContain('before extension points were extracted');

    const first = await buildIndex(db, root, false);
    expect(first.updated).toBe(1);
    expect(findExtensions(db, { name: 'SalesFormLetter', limit: 10 }).extensions).toHaveLength(2);

    const second = await buildIndex(db, root, false);
    expect(second.skipped).toBe(1);
    setMeta(db, META_KEYS.extensionsVersion, String(EXTENSIONS_VERSION));
    db.close();
  });

  it('answers with a note when the index has no ax_extension_points table', () => {
    const db = openDb(':memory:');
    db.exec('DROP TABLE ax_extension_points');
    const result = findExtensions(db, { name: 'CustTable', limit: 10 });
    expect(result.extensions).toEqual([]);
    expect(result.notes[0]).toContain('no ax_extension_points table');
    db.close();
  });
});
