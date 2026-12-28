import { describe, it, expect } from 'vitest';
import { openDb, notFoundMessage, type Database } from '../src/indexer/db.js';
import { KERNEL_TYPES, kernelKind, kernelTypeNote } from '../src/xpp/kernelTypes.js';
import { upsertObject } from './helpers/seedRows.js';
import { collectMetadataTools } from './helpers/toolHarness.js';

function obj(db: Database, type: string, name: string) {
  upsertObject(db, { type, name, package: 'P', model: 'M', file_path: `/f/${name}.xml`, raw_xml: null, file_mtime: 1 });
}

/** Names close enough to the kernel ones that the "Did you mean" list used to offer them. */
function setup(): Database {
  const db = openDb(':memory:');
  for (const [type, name] of [
    ['Enum', 'NoYesId'], ['Enum', 'NoYesCombo'], ['Edt', 'RefRecId'], ['Edt', 'RecIdCount'], ['Class', 'ObjectStore'], ['Class', 'SysObject'],
    ['Table', 'CommonTable'],
  ] as const) obj(db, type, name);
  return db;
}

const text = async (db: Database, tool: string, args: Record<string, unknown>) =>
  ((await collectMetadataTools(db).get(tool)!(args)) as { content: { text: string }[] }).content.map((part) => part.text).join('\n');

describe('kernel type list', () => {
  it('knows the kind of each name, in any letter case, and nothing else', () => {
    expect(kernelKind('NoYes')).toBe('enum');
    expect(kernelKind(' recid ')).toBe('type');
    expect(kernelKind('OBJECT')).toBe('class');
    expect(kernelKind('Common')).toBe('record');
    expect(kernelKind('CustTable')).toBeUndefined();
    expect(kernelTypeNote('CustTable', 'Table')).toBeUndefined();
    expect(KERNEL_TYPES.has('noyes')).toBe(true);
    expect([...KERNEL_TYPES].every((name) => name === name.toLowerCase() && kernelKind(name) !== undefined)).toBe(true);
  });

  it('says the type exists, what it is, and that the asked type is another one when it is', () => {
    expect(kernelTypeNote('NoYes', 'Enum')).toBe(
      'NoYes is a kernel enum. It exists and can be used in X++ as it is, but it is built into the runtime and no metadata file ' +
        'declares it, so the index has no details for it and no similar name should be used in its place. Its values are No (0) and Yes (1).'
    );
    expect(kernelTypeNote('Object', 'Enum')).toMatch(/^Object is a kernel class, not an enum\. It exists/);
    expect(kernelTypeNote('Common', 'Table')).toMatch(/^Common is the kernel base type of every table buffer\. It exists/);
    expect(kernelTypeNote('RecId')).toMatch(/^RecId is a kernel system type\. It exists.* 64-bit integer/);
  });
});

describe('kernel types in the tools', () => {
  it('answers that the name exists instead of offering similar names', async () => {
    const db = setup();
    // The suggestions these names drew before, so the test fails if the seed stops provoking them.
    expect(notFoundMessage(db, 'Enum', 'NoYe', 'Enum')).toContain('Did you mean: NoYes');
    for (const [tool, args, start] of [
      ['get_enum_values', { enumName: 'NoYes' }, 'NoYes is a kernel enum.'],
      ['get_edt_details', { edtName: 'RecId' }, 'RecId is a kernel system type.'],
      ['get_class_hierarchy', { className: 'Object' }, 'Object is a kernel class.'],
      ['get_method_signature', { className: 'object', methodName: 'toString' }, 'object is a kernel class.'],
      ['analyze_impact', { name: 'RecId', type: 'Edt' }, 'RecId is a kernel system type.'],
      ['analyze_impact', { name: 'NoYes', type: 'Enum' }, 'NoYes is a kernel enum.'],
      ['get_table_schema', { tableName: 'Common' }, 'Common is the kernel base type of every table buffer.'],
      ['get_table_schema', { tableName: 'NoYes' }, 'NoYes is a kernel enum, not a table.'],
    ] as const) {
      const answer = await text(db, tool, args);
      expect(answer.startsWith(start), `${tool}: ${answer}`).toBe(true);
      expect(answer).not.toContain('Did you mean');
      expect(answer).not.toContain('not found');
    }
  });

  it('answers from the index when the index does have the name', async () => {
    const db = setup();
    obj(db, 'Enum', 'NoYes');
    expect(JSON.parse(await text(db, 'get_enum_values', { enumName: 'noyes' }))).toMatchObject({ name: 'NoYes' });
  });

  it('adds the note to a search that finds only other names, and leaves it out once the name itself is found', async () => {
    const db = setup();
    const miss = await text(db, 'search_symbols', { query: 'NoYes', limit: 20, explain: false });
    expect(miss).toContain('NoYesId');
    expect(miss).toContain('NoYes is a kernel enum.');
    obj(db, 'Enum', 'NoYes');
    expect(await text(db, 'search_symbols', { query: 'NoYes', limit: 20, explain: false })).not.toContain('kernel');
    expect(await text(db, 'search_symbols', { query: 'NoYesId', limit: 20, explain: false })).not.toContain('kernel');
  });
});
