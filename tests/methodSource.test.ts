import { describe, it, expect } from 'vitest';
import { getMethodSource } from '../src/tools/codeQuality.js';
import { seedDb } from './helpers/toolHarness.js';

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

  it('truncates to maxChars and reports it', async () => {
    const res = JSON.parse((await getMethodSource(db, { objectName: 'Calc', methodName: 'big', maxChars: 500 })).content[0].text);
    expect(res.truncated).toBe(true);
    expect(res.sources[0].source).toHaveLength(500);
    expect(res.sources[0].totalChars).toBe(2000);
  });

  it('lists available methods for an unknown method and suggests names for an unknown object', async () => {
    const missing = await getMethodSource(db, { objectName: 'Calc', methodName: 'nope' });
    expect(missing.isError).toBe(true);
    expect(missing.content[0].text).toContain('Methods with source: classDeclaration, add, big');
    const ghost = await getMethodSource(db, { objectName: 'Calcc', methodName: 'add', objectType: 'Class' });
    expect(ghost.isError).toBe(true);
    expect(ghost.content[0].text).toContain('Did you mean: Calc');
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
