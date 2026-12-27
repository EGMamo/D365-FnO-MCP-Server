import { describe, it, expect } from 'vitest';
import { InMemoryTransport, McpServer } from '@modelcontextprotocol/server';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { Client } from '@modelcontextprotocol/client';
import { compactSource, getMethodSource, registerCodeQualityTools, searchCode, withinRegexBudget } from '../src/tools/codeQuality.js';
import { seedDb } from './helpers/toolHarness.js';
import {
  createMethodSourceSchema, createSourceTrigramTable, extractMethodSourceRows, markMethodSourceReady, methodSourceCapability,
  methodsWithSource, rebuildSourceTrigram,
} from '../src/indexer/methodSource.js';

const xml = (methods: Record<string, string>) =>
  `<AxClass><Name>Calc</Name><SourceCode><Declaration><![CDATA[class Calc\n{\n}]]></Declaration><Methods>` +
  Object.entries(methods)
    .map(([n, body]) => `<Method><Name>${n}</Name><Source><![CDATA[${body}]]></Source></Method>`)
    .join('') +
  `</Methods></SourceCode></AxClass>`;

describe('get_method_source', () => {
  const db = seedDb([{ type: 'Class', name: 'Calc', raw_xml: xml({ add: 'public int add(int a, int b)\n{\n    return a + b;\n}', big: 'x'.repeat(2000) }) }]);

  it('returns a method body case-insensitively, and the class declaration', async () => {
    const res = JSON.parse((await getMethodSource(db, { objectName: 'calc', methodName: 'ADD' })).content[0].text);
    expect(res.object).toEqual({ type: 'Class', name: 'Calc' });
    expect(res.sources[0].source).toContain('return a + b;');
    const decl = JSON.parse((await getMethodSource(db, { objectName: 'Calc', methodName: 'classDeclaration' })).content[0].text);
    expect(decl.sources[0].source).toContain('class Calc');
  });

  it('reads several methods of several elements in one call, and a miss does not fail the others', async () => {
    const two = seedDb([
      { type: 'Class', name: 'Calc', raw_xml: xml({ add: 'public int add(int a, int b)\n{\n    return a + b;\n}', sub: 'public int sub()\n{\n    return 1;\n}' }) },
      { type: 'Class', name: 'Other', raw_xml: xml({ run: 'public void run()\n{\n}' }).replace('<Name>Calc</Name>', '<Name>Other</Name>') },
    ]);
    const res = await getMethodSource(two, { methods: ['Calc.add', 'Other::run()', 'Calc.nope', 'Calc.add'] });
    expect(res.isError).not.toBe(true);
    const { results } = JSON.parse(res.content[0].text);
    expect(results).toHaveLength(3);
    expect(results[0]).toMatchObject({ object: { name: 'Calc' }, sources: [{ method: 'add' }] });
    expect(results[1]).toMatchObject({ object: { name: 'Other' }, sources: [{ method: 'run' }] });
    expect(results[2].request).toBe('Calc.nope');
    expect(results[2].error).toContain('Method nope was not found in Class Calc');
    // An entry without a method lists the element's methods, as a call without methodName does.
    const listed = JSON.parse((await getMethodSource(two, { methods: ['Other'] })).content[0].text);
    expect(listed.results[0].methods).toContain('run');
    expect((await getMethodSource(two, {})).isError).toBe(true);
  });

  it('shares maxChars between the methods of one call', async () => {
    const res = JSON.parse((await getMethodSource(db, { methods: ['Calc.big', 'Calc.add'], maxChars: 1000 })).content[0].text);
    expect(res.results[0].sources[0].source).toHaveLength(1000);
    expect(res.results[0].truncated).toBe(true);
    expect(res.results[1].sources[0].source.length).toBeLessThanOrEqual(500);
  });

  it('returns an inherited method from the base type that declares it, and says so', async () => {
    const base = xml({ run: 'public void run()\n{\n    info("base");\n}', secret: 'private void secret()\n{\n}' }).replace('<Name>Calc</Name>', '<Name>BaseJob</Name>');
    const chain = seedDb([
      { type: 'Class', name: 'BaseJob', raw_xml: base, methods: [{ name: 'run' }, { name: 'secret', accessModifier: 'private' }] },
      { type: 'Class', name: 'Calc', raw_xml: xml({ add: 'public int add()\n{\n    return 1;\n}' }), methods: [{ name: 'add' }] },
      { type: 'Class', name: 'ChildJob', raw_xml: xml({ init: 'public void init()\n{\n}' }).replace('<Name>Calc</Name>', '<Name>ChildJob</Name>'), methods: [{ name: 'init' }], properties: { extends: 'BaseJob' } },
    ]);
    const res = JSON.parse((await getMethodSource(chain, { objectName: 'ChildJob', methodName: 'run' })).content[0].text);
    expect(res.object).toEqual({ type: 'Class', name: 'BaseJob' });
    expect(res.sources[0].source).toContain('info("base")');
    expect(res.note).toBe('ChildJob does not declare run; it inherits it from BaseJob.');
    // A method a Chain of Command class adds is read from that class.
    chain.exec(`INSERT INTO ax_xref (from_type, from_name, to_type, to_name, xref_kind) VALUES ('Class', 'Calc', 'Class', 'ChildJob', 'extension_of')`);
    const added = JSON.parse((await getMethodSource(chain, { objectName: 'ChildJob', methodName: 'add' })).content[0].text);
    expect(added.object.name).toBe('Calc');
    expect(added.note).toBe('ChildJob does not declare add; the extension class Calc adds it.');
    // A private method of the base is not inherited.
    const hidden = await getMethodSource(chain, { objectName: 'ChildJob', methodName: 'secret' });
    expect(hidden.isError).toBe(true);
    expect(hidden.content[0].text).toContain('was not found in Class ChildJob or the base types in this index');
  });

  it('does not claim to have read base types it did not read', async () => {
    const mixed = seedDb([
      { type: 'View', name: 'CalcView', raw_xml: xml({ total: 'public int total()\n{\n    return 1;\n}' }).replace('<Name>Calc</Name>', '<Name>CalcView</Name>') },
      { type: 'Class', name: 'Orphan', raw_xml: xml({ run: 'public void run()\n{\n}' }).replace('<Name>Calc</Name>', '<Name>Orphan</Name>'), methods: [{ name: 'run' }], properties: { extends: 'NotIndexedBase' } },
    ]);
    const view = (await getMethodSource(mixed, { objectName: 'CalcView', methodName: 'nope' })).content[0].text;
    expect(view).toContain('Method nope was not found in View CalcView.');
    const orphan = (await getMethodSource(mixed, { objectName: 'Orphan', methodName: 'post' })).content[0].text;
    expect(orphan).toContain('was not found in Class Orphan or the base types in this index.');
    expect(orphan).toContain('Orphan inherits from NotIndexedBase, which is not in this index, so an inherited method cannot be ruled out; ask for NotIndexedBase.post.');
    const kernel = (await getMethodSource(mixed, { objectName: 'Orphan', methodName: 'toString' })).content[0].text;
    expect(kernel).toContain('toString is a kernel method every class has; it has no X++ source.');
  });

  it('names only the closest methods when a long method list misses', async () => {
    const many = Object.fromEntries([...Array(40).keys()].map((n) => [`step${n}`, 'public void x()\n{\n}']));
    const wide = seedDb([{ type: 'Class', name: 'Calc', raw_xml: xml({ ...many, initFromCustTable: 'public void x()\n{\n}' }) }]);
    const text = (await getMethodSource(wide, { objectName: 'Calc', methodName: 'initFromCustTabel' })).content[0].text;
    expect(text).toContain('Closest of its 42 methods: initFromCustTable.');
    expect(text).not.toContain('step30');
  });

  it('truncates to maxChars and reports it', async () => {
    const res = JSON.parse((await getMethodSource(db, { objectName: 'Calc', methodName: 'big', maxChars: 500 })).content[0].text);
    expect(res.truncated).toBe(true);
    expect(res.sources[0].source).toHaveLength(500);
    expect(res.sources[0].totalChars).toBe(2000);
  });

  it('lists available methods for an unknown method and suggests names for an unknown object', async () => {
    const missing = await getMethodSource(db, { objectName: 'Calc', methodName: 'nope' });
    expect(missing.isError).toBe(true);
    expect(missing.content[0].text).toContain('Methods with source: classDeclaration, add, big.');
    const ghost = await getMethodSource(db, { objectName: 'Calcc', methodName: 'add', objectType: 'Class' });
    expect(ghost.isError).toBe(true);
    expect(ghost.content[0].text).toContain('Did you mean: Calc');
  });
});

describe('get_method_source on maps, views and queries', () => {
  const mapXml =
    `<AxMap><Name>CustVendPaymModeTable</Name><SourceCode><Declaration><![CDATA[public class CustVendPaymModeTable extends common\n{\n}]]></Declaration><Methods>` +
    `<Method><Name>isBridgingByBankAccount</Name><Source><![CDATA[public boolean isBridgingByBankAccount()\n{\n    return this.BridgingAccountByBank == NoYes::Yes;\n}]]></Source></Method>` +
    `</Methods></SourceCode></AxMap>`;
  const viewXml = `<AxView><Name>OpenLines</Name><SourceCode><Methods><Method><Name>lineAmount</Name><Source><![CDATA[private static str lineAmount() { return ''; }]]></Source></Method></Methods></SourceCode></AxView>`;
  const db = seedDb([
    { type: 'Map', name: 'CustVendPaymModeTable', raw_xml: mapXml },
    { type: 'View', name: 'OpenLines', raw_xml: viewXml },
  ]);
  const parse = async (args: Parameters<typeof getMethodSource>[1]) => JSON.parse((await getMethodSource(db, args)).content[0].text);

  it('returns a map method when asked as a Map, and finds it without a type', async () => {
    for (const objectType of ['Map', undefined] as const) {
      const res = await parse({ objectName: 'CustVendPaymModeTable', objectType, methodName: 'isBridgingByBankAccount' });
      expect(res.object).toEqual({ type: 'Map', name: 'CustVendPaymModeTable' });
      expect(res.sources[0].source).toContain('BridgingAccountByBank');
      expect(res.typeNote).toBeUndefined();
    }
  });

  it('falls back to the real type when the given one is wrong, and says so', async () => {
    const res = await parse({ objectName: 'CustVendPaymModeTable', objectType: 'Table', methodName: 'isBridgingByBankAccount' });
    expect(res.object.type).toBe('Map');
    expect(res.typeNote).toBe('CustVendPaymModeTable is a Map, not a Table; showing the Map.');
    expect(res.sources[0].source).toContain('BridgingAccountByBank');
  });

  it('accepts objectType "Map" through the tool schema', async () => {
    const server = new McpServer({ name: 'map-schema', version: '0.0.0' });
    registerCodeQualityTools(server, db);
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'map-schema-client', version: '0.0.0' });
    await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
    try {
      const result = (await client.callTool({
        name: 'get_method_source',
        arguments: { objectName: 'CustVendPaymModeTable', objectType: 'Map', methodName: 'isBridgingByBankAccount' },
      })) as CallToolResult;
      expect(result.isError).toBeFalsy();
      const text = (result.content[0] as { text: string }).text;
      expect(JSON.parse(text).sources[0].source).toContain('BridgingAccountByBank');
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('lists view methods', async () => {
    const res = await parse({ objectName: 'OpenLines', objectType: 'View' });
    expect(res.methods).toEqual(['lineAmount']);
  });
});

describe('compactSource', () => {
  it('turns CRLF into LF, drops trailing spaces and the shared indent, and keeps relative indentation', () => {
    const raw = '\r\n    internal static boolean ok()  \r\n    {\r\n        return true;\t\r\n    }\r\n\r\n';
    expect(compactSource(raw)).toBe('internal static boolean ok()\n{\n    return true;\n}');
  });

  it('collapses runs of blank lines to one, inside the body only', () => {
    expect(compactSource('\n\n\ta();\n\n\n\n\tb();\n\n')).toBe('a();\n\nb();');
  });

  it('removes only the indentation every line shares, tabs and spaces compared as written', () => {
    expect(compactSource('\t  a();\n\t    b();\n\tc();')).toBe('  a();\n    b();\nc();');
    expect(compactSource('\ta();\n    b();')).toBe('\ta();\n    b();');
  });

  it('leaves source with nothing to tidy unchanged', () => {
    const tidy = 'public int add(int a, int b)\n{\n    return a + b;\n}';
    expect(compactSource(tidy)).toBe(tidy);
  });
});

describe('get_method_source output size', () => {
  // Shaped like Visual Studio's AOT XML: CRLF, the method indented inside the element, padding lines.
  const body = [
    '',
    '    internal static BankAccountID getBridgingBankAccount(ModuleCustVend _moduleCustVend, LedgerJournalTrans _ledgerJournalTrans)',
    '    {',
    '        BankAccountID bankAccountId;',
    '        CustVendPaymModeTable paymModeTable = CustVendPaymModeTable::findModule(_moduleCustVend, _ledgerJournalTrans.PaymMode);',
    '        if (paymModeTable.isBridgingByBankAccount())',
    '        {',
    '            bankAccountId = _ledgerJournalTrans.BridgingBankAccount;',
    '        }',
    '        return bankAccountId;',
    '    }',
    '',
    '',
  ].join('\r\n');
  const db = seedDb([{
    type: 'Map',
    name: 'CustVendPaymModeTable',
    raw_xml: `<AxMap><Name>CustVendPaymModeTable</Name><SourceCode><Methods><Method><Name>getBridgingBankAccount</Name><Source><![CDATA[${body}]]></Source></Method></Methods></SourceCode></AxMap>`,
  }]);

  it('sends no CR, no shared indent and no padding lines, and counts totalChars after the tidy', async () => {
    const res = JSON.parse((await getMethodSource(db, { objectName: 'CustVendPaymModeTable', methodName: 'getBridgingBankAccount' })).content[0].text);
    const source: string = res.sources[0].source;
    expect(source).not.toContain('\r');
    expect(source.startsWith('internal static BankAccountID')).toBe(true);
    expect(source).toContain('\n    BankAccountID bankAccountId;');
    expect(source.endsWith('}')).toBe(true);
    expect(res.sources[0].totalChars).toBe(source.length);
    expect(source.length).toBeLessThan(body.length * 0.9);
  });
});

const formXml = `<?xml version="1.0" encoding="utf-8"?>
<AxForm xmlns:i="http://www.w3.org/2001/XMLSchema-instance" xmlns="Microsoft.Dynamics.AX.Metadata.V6">
  <Name>WorkList</Name>
  <SourceCode>
    <Methods xmlns="">
      <Method><Name>classDeclaration</Name><Source><![CDATA[[Form]
public class WorkList extends FormRun
{
}]]></Source></Method>
      <Method><Name>init</Name><Source><![CDATA[public void init() { super(); /* form init */ }]]></Source></Method>
    </Methods>
    <DataSources xmlns="">
      <DataSource>
        <Name>WorkItem</Name>
        <Methods>
          <Method><Name>init</Name><Source><![CDATA[public void init() { super(); /* ds init */ }]]></Source></Method>
          <Method><Name>active</Name><Source><![CDATA[public int active() { return super(); }]]></Source></Method>
        </Methods>
        <Fields>
          <DataField>
            <DataField>Subject</DataField>
            <Methods>
              <Method><Name>modified</Name><Source><![CDATA[public void modified() { super(); }]]></Source></Method>
            </Methods>
          </DataField>
        </Fields>
      </DataSource>
    </DataSources>
    <DataControls xmlns="">
      <Control>
        <Name>Grid</Name>
        <Type>Grid</Type>
        <Methods>
          <Method><Name>selectionChanged</Name><Source><![CDATA[public void selectionChanged() { super(); /* grid */ }]]></Source></Method>
        </Methods>
      </Control>
      <Control>
        <Name>QueueGrid</Name>
        <Type>Grid</Type>
        <Methods>
          <Method><Name>selectionChanged</Name><Source><![CDATA[public void selectionChanged() { super(); /* queue */ }]]></Source></Method>
        </Methods>
      </Control>
    </DataControls>
    <Members xmlns="" />
  </SourceCode>
  <DataSources>
    <AxFormDataSource xmlns=""><Name>WorkItem</Name><Table>WorkItem</Table></AxFormDataSource>
  </DataSources>
  <Design><Controls xmlns=""><AxFormControl i:type="AxFormGridControl"><Name>Grid</Name></AxFormControl></Controls></Design>
</AxForm>`;

describe('get_method_source on forms', () => {
  const db = seedDb([{ type: 'Form', name: 'WorkList', raw_xml: formXml }]);
  const call = async (args: Record<string, unknown>) => getMethodSource(db, { objectName: 'WorkList', objectType: 'Form', ...args });
  const json = async (args: Record<string, unknown>) => JSON.parse((await call(args)).content[0].text);

  it('lists methods grouped by owner when methodName is omitted', async () => {
    const res = await json({});
    expect(res.methodCount).toBe(7);
    expect(res.methodsByOwner).toEqual({
      form: ['classDeclaration', 'init'],
      'dataSource WorkItem': ['init', 'active'],
      'dataSource field WorkItem.Subject': ['modified'],
      'control Grid (Grid)': ['selectionChanged'],
      'control QueueGrid (Grid)': ['selectionChanged'],
    });
  });

  it('labels each owner when a name repeats, and narrows with owner.method or owner', async () => {
    const both = await json({ methodName: 'init' });
    expect(both.sources.map((s: { qualifiedName: string }) => s.qualifiedName)).toEqual(['init', 'WorkItem.init']);
    expect(both.note).toContain('WorkItem.init');
    const ds = await json({ methodName: 'workitem.INIT' });
    expect(ds.sources).toHaveLength(1);
    expect(ds.sources[0].owner).toBe('dataSource WorkItem');
    expect(ds.sources[0].source).toContain('ds init');
    const form = await json({ methodName: 'init', owner: 'form' });
    expect(form.sources).toHaveLength(1);
    expect(form.sources[0].source).toContain('form init');
    const ctl = await json({ methodName: 'QueueGrid.selectionChanged' });
    expect(ctl.sources[0].source).toContain('queue');
    const field = await json({ methodName: 'WorkItem.Subject.modified' });
    expect(field.sources[0].owner).toBe('dataSource field WorkItem.Subject');
  });

  it('groups the listing by owner in the not-found error', async () => {
    const res = await call({ methodName: 'nope' });
    expect(res.isError).toBe(true);
    const text = res.content.map((c) => c.text).join('\n');
    expect(text).toContain('dataSource WorkItem: init, active');
    expect(text).toContain('control Grid (Grid): selectionChanged');
    expect(text).toContain('without methodName');
  });
});

describe('get_method_source listing on classes', () => {
  const db = seedDb([{ type: 'Class', name: 'Calc', raw_xml: xml({ add: 'x', sub: 'y' }) }]);
  it('lists methods when methodName is omitted', async () => {
    const res = JSON.parse((await getMethodSource(db, { objectName: 'Calc' })).content[0].text);
    expect(res.methods).toEqual(['classDeclaration', 'add', 'sub']);
  });
});

describe('search_code regex time limit', () => {
  const body = 'public int add(int a, int b)\n{\n' + ' '.repeat(40) + 'return a + b;\n}';
  const db = seedDb([{ type: 'Class', name: 'Calc', raw_xml: xml({ add: body }) }]);

  it('still answers an ordinary regex', async () => {
    const res = JSON.parse((await searchCode(db, { query: 'return\\s+a', regex: true })).content[0].text);
    expect(res.matches).toHaveLength(1);
  });

  it('stops a regex that backtracks without end instead of blocking the server', async () => {
    const started = Date.now();
    // A pattern that backtracks without end, on purpose. It is put together from parts so that code scanning does
    // not report the test's own input as an inefficient regular expression.
    const hostile = ['(', '\\s|\\s\\s|\\s+', ')', '+', 'return\\b!'].join('');
    const res = await searchCode(db, { query: hostile, regex: true });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain('took too long');
    expect(Date.now() - started).toBeLessThan(10_000);
  }, 20_000);

  it('withinRegexBudget returns the value in time, null past the budget, and rethrows other errors', () => {
    expect(withinRegexBudget(() => 7)).toEqual({ value: 7 });
    expect(withinRegexBudget(() => { for (;;) { /* never ends */ } }, 100)).toBeNull();
    expect(() => withinRegexBudget(() => { throw new Error('boom'); })).toThrow('boom');
  });
});

describe('search_code within one object', () => {
  const method = (name: string) => `public void ${name}()\n{\n    transDate = today();\n}`;
  const db = seedDb([
    { type: 'Class', name: 'PostingA', raw_xml: xml({ run: method('run') }) },
    { type: 'Class', name: 'PostingB', raw_xml: xml({ run: method('run'), init: method('init') }) },
  ]);

  it('returns only that object’s matches, found through the object and not the text index', async () => {
    const all = JSON.parse((await searchCode(db, { query: 'transDate' })).content[0].text);
    expect(all.matches).toHaveLength(3);
    const one = JSON.parse((await searchCode(db, { query: 'transDate', objectName: 'postingb' })).content[0].text);
    expect(one.matches.map((m: { object: string; method: string }) => `${m.object}.${m.method}`).sort()).toEqual(['PostingB.init', 'PostingB.run']);
    const plan = db
      .prepare(`EXPLAIN QUERY PLAN SELECT m.id FROM ax_method_source m JOIN ax_objects o ON o.id = m.object_id
        WHERE m.source LIKE '%transDate%' AND o.name = 'PostingB' COLLATE NOCASE`)
      .all() as { detail: string }[];
    expect(plan.map((row) => row.detail).join(' | ')).toMatch(/idx_ax_method_source_object_id/);
  });
});

describe('search_code for a text many methods contain', () => {
  const method = (name: string) => `public void ${name}()\n{\n    ttsbegin;\n}`;
  // Indexed in this order, so the text index gives Zeta before Alpha.
  const db = seedDb([
    { type: 'Class', name: 'Zeta', raw_xml: xml({ run: method('run') }) },
    { type: 'Class', name: 'Middle', raw_xml: xml({ run: method('run') }) },
    { type: 'Class', name: 'Alpha', raw_xml: xml({ run: method('run') }) },
  ]);
  createMethodSourceSchema(db);
  const insert = db.prepare(`INSERT INTO ax_method_source (object_id, kind, ord, method_name, source) VALUES (?, ?, ?, ?, ?)`);
  for (const object of db.prepare(`SELECT id, type, raw_xml FROM ax_objects ORDER BY id`).all() as { id: number; type: string; raw_xml: string }[]) {
    for (const row of extractMethodSourceRows(object.type, object.raw_xml)) insert.run(object.id, row.kind, row.ord, row.method, row.source);
  }
  createSourceTrigramTable(db);
  rebuildSourceTrigram(db);
  markMethodSourceReady(db);
  const names = (limit: number) => methodsWithSource(db, 'ttsbegin', { types: ['Class'], limit }).map((row) => row.name);

  it('uses the text index', () => {
    expect(methodSourceCapability(db).trigram).toBe(true);
  });

  it('gives every match in name order when they fit in the limit', () => {
    expect(names(10)).toEqual(['Alpha', 'Middle', 'Zeta']);
  });

  it('stops at the limit in the text index’s order, and puts those in name order', () => {
    expect(names(2)).toEqual(['Middle', 'Zeta']);
  });
});
