import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildIndex } from '../src/indexer/buildIndex.js';
import { META_KEYS, LAYOUT_VERSION, getMeta, openDb, openDbReadOnly, type Database } from '../src/indexer/db.js';
import { findInClient, type FieldMatch, type NavigationMatch, type NavigationResult } from '../src/indexer/navigation.js';
import { parseAxFormExtension } from '../src/indexer/parser.js';
import { captureLocalTools } from '../src/gateway/localTools.js';
import { openLayeredIndex } from '../src/gateway/layeredIndex.js';
import { openLocalIndex } from '../src/gateway/localIndex.js';
import { executeToolCall } from '../src/gateway/router.js';
import type { GatewayWorkspaceConfig, LocalIndex, RouteContext, UpstreamPort } from '../src/gateway/types.js';

const NS = 'xmlns:i="http://www.w3.org/2001/XMLSchema-instance" xmlns="Microsoft.Dynamics.AX.Metadata.V6"';
const file = (tag: string, name: string, body: string, attributes = '') =>
  `<?xml version="1.0" encoding="utf-8"?><${tag} ${NS}${attributes}><Name>${name}</Name>${body}</${tag}>`;
const label = (id: string) => (id ? `<Label>${id}</Label>` : '');

const control = (type: string, name: string, body = '', children?: string, tag = 'AxFormControl') =>
  `<${tag} xmlns="" i:type="AxForm${type}Control"><Name>${name}</Name><Type>${type}</Type>${children === undefined ? '' : `<Controls>${children}</Controls>`}${body}</${tag}>`;
const bound = (name: string, source: string, field: string, body = '') =>
  control('String', name, `<DataField>${field}</DataField><DataSource>${source}</DataSource>${body}`);
const tab = (name: string, caption: string, children: string, body = '') => control('TabPage', name, `<Caption>${caption}</Caption>${body}`, children);
const button = (name: string, menuItem: string, body = '') => control('MenuFunctionButton', name, `<MenuItemName>${menuItem}</MenuItemName>${body}`);
const dataSource = (name: string, table = name, body = '') => `<AxFormDataSource xmlns=""><Name>${name}</Name><Table>${table}</Table>${body}</AxFormDataSource>`;
const part = (name: string, menuItem: string) => `<AxFormPartReference xmlns=""><Name>${name}</Name><MenuItemName>${menuItem}</MenuItemName></AxFormPartReference>`;
const form = (name: string, sources: string, controls: string, parts = '') =>
  file('AxForm', name, `<DataSources>${sources}</DataSources><Design><Controls xmlns="">${controls}</Controls></Design><Parts>${parts}</Parts>`);
const modification = (name: string, property: string, value: string) =>
  `<AxExtensionModification xmlns=""><Name>${name}</Name><PropertyModifications><AxPropertyModification><Name>${property}</Name><Value>${value}</Value></AxPropertyModification></PropertyModifications></AxExtensionModification>`;
const formExtension = (name: string, added: [string, string][], changes = '', sources = '') =>
  file('AxFormExtension', name, `<ControlModifications>${changes}</ControlModifications><Controls>${added
    .map(([parent, xml]) => `<AxFormExtensionControl xmlns=""><Name>x</Name>${xml.replace(/^<AxFormControl /, '<FormControl ').replace(/<\/AxFormControl>$/, '</FormControl>')}${parent ? `<Parent>${parent}</Parent>` : ''}</AxFormExtensionControl>`)
    .join('')}</Controls><DataSources>${sources}</DataSources>`);

const field = (name: string, body = '', type = 'String') => `<AxTableField xmlns="" i:type="AxTableField${type}"><Name>${name}</Name>${body}</AxTableField>`;
const edtOf = (name: string) => `<ExtendedDataType>${name}</ExtendedDataType>`;
const group = (name: string, labelId: string) => `<AxTableFieldGroup><Name>${name}</Name>${label(labelId)}<Fields /></AxTableFieldGroup>`;
const table = (name: string, fields: string, body = '', groups = '') => file('AxTable', name, `${body}<FieldGroups>${groups}</FieldGroups><Fields>${fields}</Fields>`);
const edt = (name: string, body: string, type = 'String') => file('AxEdt', name, body, ` i:type="AxEdt${type}"`);
const menuItem = (name: string, labelId: string, target: string) => file('AxMenuItemDisplay', name, `${label(labelId)}<Object>${target}</Object>`);
const menu = (name: string, labelId: string, items: string[]) =>
  file('AxMenu', name, `${label(labelId)}<Elements>${items.map((item) => `<AxMenuElement xmlns="" i:type="AxMenuElementMenuItem"><Name>${item}</Name><MenuItemName>${item}</MenuItemName></AxMenuElement>`).join('')}</Elements>`);

function stage(root: string, pkg: string, files: [string, string, string][]) {
  for (const [folder, name, content] of files) {
    const dir = path.join(root, pkg, pkg, folder);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, folder.startsWith('AxLabelFile') ? name : `${name}.xml`), content);
  }
}

let root: string;
let standardDir: string;
let customDir: string;
let standardDb: string;

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'form-fields-'));
  standardDir = path.join(root, 'standard');
  customDir = path.join(root, 'custom');
  stage(standardDir, 'App', [
    ['AxMenu', 'MainMenu', menu('MainMenu', 'Main', ['VendTable', 'PaymTerm'])],
    ['AxMenuItemDisplay', 'VendTable', menuItem('VendTable', '@App:AllVendors', 'VendTable')],
    ['AxMenuItemDisplay', 'PaymTerm', menuItem('PaymTerm', '@App:Terms', 'PaymTerm')],
    ['AxMenuItemDisplay', 'VendSetup', menuItem('VendSetup', 'Vendor setup', 'VendSetup')],
    ['AxMenuItemDisplay', 'VendFactBox', menuItem('VendFactBox', '', 'VendFactBox')],
    ['AxEdt', 'PaymTermId', edt('PaymTermId', '<Label>@App:Terms</Label>')],
    ['AxEdt', 'VendPaymTermId', edt('VendPaymTermId', '<Extends>PaymTermId</Extends>')],
    ['AxEdt', 'Dims', edt('Dims', '<Label>Department</Label><ArrayElements><AxEdtArrayElement><Name>Dims2</Name><Index>2</Index><Label>Cost centre</Label></AxEdtArrayElement></ArrayElements>')],
    ['AxEdt', 'VendBlockedEdt', edt('VendBlockedEdt', '<EnumType>VendBlocked</EnumType>', 'Enum')],
    ['AxEnum', 'VendBlocked', file('AxEnum', 'VendBlocked', '<Label>@App:Hold</Label><EnumValues />')],
    ['AxTable', 'PartyTable', table('PartyTable', field('Name', '<Label>Party name</Label>'), '<SourceCode><Methods><Method><Name>find</Name><Source><![CDATA[public static void find() { }]]></Source></Method></Methods></SourceCode>')],
    ['AxTable', 'VendTable', table('VendTable',
      field('PaymTermId', edtOf('VendPaymTermId')) + field('Blocked', '<EnumType>VendBlocked</EnumType>', 'Enum') + field('Hold2', edtOf('VendBlockedEdt'), 'Enum') +
        field('Dimension', edtOf('Dims')) + field('CreditMax', '<Label>@App:Limit</Label>', 'Real') + field('Unused', '<Label>Unused</Label>'),
      '<Extends>PartyTable</Extends>', group('Payment', '@App:Payment'))],
    ['AxView', 'VendView', file('AxView', 'VendView', `<Fields><AxViewField xmlns="" i:type="AxViewFieldBound"><Name>Terms</Name><DataField>PaymTermId</DataField><DataSource>V</DataSource></AxViewField></Fields><ViewMetadata><DataSources><AxQuerySimpleRootDataSource xmlns=""><Name>V</Name><Table>VendTable</Table></AxQuerySimpleRootDataSource></DataSources></ViewMetadata>`)],
    ['AxView', 'VendViewTop', file('AxView', 'VendViewTop', `<Fields><AxViewField xmlns="" i:type="AxViewFieldBound"><Name>TopTerms</Name><DataField>Terms</DataField><DataSource>V</DataSource></AxViewField></Fields><ViewMetadata><DataSources><AxQuerySimpleRootDataSource xmlns=""><Name>V</Name><Table>VendView</Table></AxQuerySimpleRootDataSource></DataSources></ViewMetadata>`)],
    ['AxForm', 'VendTop', form('VendTop', dataSource('VendViewTop'), bound('TopTerms', 'VendViewTop', 'TopTerms'))],
    ['AxForm', 'VendTable', form('VendTable',
      dataSource('Vend', 'VendTable') + dataSource('PartyDs', 'PartyTable', '<DerivedDataSources><AxFormDataSourceDerived><Name>PartyDs_Vend</Name><Table>VendTable</Table></AxFormDataSourceDerived></DerivedDataSources>'),
      control('ActionPane', 'ActionPane', '<Caption>Never shown</Caption>',
        control('ActionPaneTab', 'VendTab', '<Caption>Vendor</Caption>', control('ButtonGroup', 'SetupGroup', '<Caption>Set up</Caption>', button('SetupButton', 'VendSetup') + button('Self', 'VendTable')))) +
        control('Tab', 'Tab', '',
          tab('TabPayment', '@App:Payment', control('Group', 'Payment', '<DataGroup>Payment</DataGroup><DataSource>Vend</DataSource>', bound('Payment_PaymTermId', 'Vend', 'PaymTermId'))) +
          tab('TabCredit', 'Credit', control('Grid', 'Grid', '', bound('Credit_Max', 'vend', 'CreditMax', '<Label>Own caption</Label><ConfigurationKey>LedgerBasic</ConfigurationKey>') + bound('Dim1', 'Vend', 'Dimension[1]') + bound('Dim', 'Vend', 'Dimension[2]')), '<Visible>No</Visible><CountryRegionCodes>RU,PL</CountryRegionCodes>') +
          tab('TabParty', 'Party', bound('Party_Name', 'PartyDs_Vend', 'Name') + control('ReferenceGroup', 'BlockedRef', '<DataSource>Vend</DataSource><ReferenceField>Blocked</ReferenceField>', '') + control('String', 'Plain'))),
      part('FactBox', 'VendFactBox'))],
    ['AxForm', 'VendSetup', form('VendSetup', dataSource('VendTable'), tab('General', 'General', bound('PaymTermId', 'VendTable', 'PaymTermId')))],
    ['AxForm', 'VendFactBox', form('VendFactBox', dataSource('VendView') + dataSource('VendTable'), bound('Terms', 'VendView', 'Terms') + bound('Hold2', 'VendTable', 'Hold2') + bound('RecId', 'VendView', 'RecId') + bound('Limit', 'VendTable', 'CreditMax', '<Label>Old caption</Label>'))],
    ['AxForm', 'PaymTerm', form('PaymTerm', dataSource('VendTable'), tab('Waiting', '@App:Waiting', bound('Department', 'VendTable', 'Dimension[1]')))],
    ['AxLabelFile/LabelResources/en-us', 'App.en-us.label.txt', 'AllVendors=All vendors\nTerms=Terms of payment\nPayment=Payment\nHold=On hold\nLimit=Credit limit\nWaiting=Waiting\n'],
    ['AxLabelFile/LabelResources/de', 'App.de.label.txt', 'Terms=Zahlungsbedingungen\nPayment=Zahlung\nWaiting=On hold\n'],
  ]);
  stage(customDir, 'Contoso', [
    ['AxTableExtension', 'VendTable.Contoso', file('AxTableExtension', 'VendTable.Contoso',
      `<FieldGroups /><FieldModifications>${modification('CreditMax', 'Label', 'Ceiling')}</FieldModifications><Fields>${field('ConRating', '<Label>Contoso rating</Label>')}</Fields>`)],
    // The base form in another casing, a data source of the base form, a hidden tab shown again and a caption changed.
    ['AxFormExtension', 'vendtable.Contoso', formExtension('vendtable.Contoso', [
      ['TabPayment', bound('ConRating', 'Vend', 'ConRating')],
      ['TabCredit', bound('ConLimit', 'Vend', 'CreditMax')],
      ['', tab('ConTab', 'Contoso', button('ConButton', 'ConForm', '<Text>Open Contoso</Text>'))],
    ], modification('TabCredit', 'Visible', 'Yes') + modification('TabParty', 'Caption', 'Address book') + modification('Plain', 'Label', 'Now captioned'))],
    // Its data source is named like its table, so it can be placed without the standard form at hand.
    ['AxFormExtension', 'VendSetup.Contoso', formExtension('VendSetup.Contoso', [['General', bound('ConTerms', 'VendTable', 'PaymTermId')], ['General', bound('ConRating2', 'VendTable', 'ConRating')], ['General', button('ConFactBox', 'VendFactBox')]])],
    // A caption cleared: the control shows the one of its field again.
    ['AxFormExtension', 'VendFactBox.Contoso', formExtension('VendFactBox.Contoso', [], modification('Limit', 'Label', ''))],
    ['AxMenuItemDisplay', 'ConForm', menuItem('ConForm', 'Contoso form', 'ConForm')],
    // A custom way to a standard form.
    ['AxMenuItemDisplay', 'ConSetup', menuItem('ConSetup', 'Contoso setup', 'VendSetup')],
    ['AxMenu', 'ConMenu', menu('ConMenu', 'Contoso menu', ['ConSetup', 'ConTop'])],
    ['AxMenuItemDisplay', 'ConTop', menuItem('ConTop', 'Contoso top', 'VendTop')],
    ['AxForm', 'ConForm', form('ConForm', '', '')],
  ]);
  standardDb = path.join(root, 'standard.db');
  const db = openDb(standardDb);
  await buildIndex(db, standardDir, true);
  db.close();
}, 60_000);

afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

function find(query: string, options: { language?: string; maxResults?: number } = {}): NavigationResult {
  const db = openDb(standardDb);
  try {
    return findInClient(db, query, { maxResults: 25, ...options });
  } finally {
    db.close();
  }
}
const fieldOf = (result: NavigationResult): FieldMatch => {
  expect(result.matches[0]).toHaveProperty('forms');
  return result.matches[0] as FieldMatch;
};
/** `Form: caption path` of every location of a field. */
const placesOf = (match: FieldMatch): string[] => match.forms.flatMap((f) => f.shownAt.map((at) => `${f.form}: ${at.path}`));

describe('a field, by name', () => {
  it('is found under the captions around it, on the form named like the table first', () => {
    const result = find('vendtable.paymtermid');
    expect(result).toMatchObject({ matchedBy: 'name', matchCount: 1 });
    const match = fieldOf(result);
    // Label from the base of the field's EDT; the group's from the table's field group.
    expect(match).toMatchObject({ type: 'Field', name: 'VendTable.PaymTermId', label: 'Terms of payment', model: 'App', formCount: 2 });
    expect(match.forms[0]).toEqual({
      form: 'VendTable', model: 'App',
      shownAt: [{ path: 'Payment > Payment > Terms of payment', control: 'Payment_PaymTermId' }],
      menuPaths: ['All vendors'], menuPathCount: 1,
    });
  });

  it('names the button behind which a form without a menu entry is', () => {
    const setup = fieldOf(find('VendTable.PaymTermId')).forms[1];
    expect(setup).toMatchObject({ form: 'VendSetup', menuPaths: [], menuPathCount: 0 });
    expect(setup.openedFrom).toEqual([{ form: 'VendTable', path: 'Vendor > Set up > Vendor setup', control: 'SetupButton', menuPath: 'All vendors' }]);
  });

  it('answers in the asked language', () => {
    expect(placesOf(fieldOf(find('VendTable.PaymTermId', { language: 'de' })))[0]).toBe('VendTable: Zahlung > Zahlung > Zahlungsbedingungen');
  });

  it('marks what is switched off or conditional, inherited from what is around it', () => {
    expect(fieldOf(find('VendTable.CreditMax')).forms[0].shownAt).toEqual([
      { path: 'Credit > Own caption', control: 'Credit_Max', hidden: true, requires: { configurationKeys: ['LedgerBasic'], countries: ['RU', 'PL'] } },
    ]);
  });

  it('finds array elements, reference groups, derived data sources and system fields', () => {
    expect(placesOf(fieldOf(find('VendTable.Dimension')))).toEqual(['VendTable: Credit > Department', 'VendTable: Credit > Cost centre', 'PaymTerm: Waiting > Department']);
    expect(fieldOf(find('VendTable.Dimension[2]'))).toMatchObject({ name: 'VendTable.Dimension[2]', label: 'Cost centre', forms: [{ shownAt: [{ control: 'Dim' }] }] });
    expect((find('cost centre').matches[0] as FieldMatch).forms[0].shownAt.map((at) => at.control)).toEqual(['Dim']);
    expect(placesOf(fieldOf(find('VendTable.Blocked')))).toEqual(['VendTable: Party > On hold']);
    expect(placesOf(fieldOf(find('PartyTable.Name')))).toEqual(['VendTable: Party > Party name']);
    expect(fieldOf(find('VendTable.Name'))).toMatchObject({ label: 'Party name', formCount: 1 });
    expect(placesOf(fieldOf(find('VendView.RecId')))).toEqual(['VendFactBox: RecId']);
  });

  it('says which form shows an embedded form', () => {
    expect(fieldOf(find('VendView.Terms')).forms[0]).toMatchObject({
      form: 'VendFactBox', shownAt: [{ path: 'Terms of payment' }], openedFrom: [{ form: 'VendTable', embedded: true, control: 'FactBox', menuPath: 'All vendors' }],
    });
  });

  it('reports a field on no form, and does not guess at one that does not exist', () => {
    const unused = find('VendTable.Unused');
    expect(fieldOf(unused)).toMatchObject({ forms: [], formCount: 0 });
    expect(unused.notes.join(' ')).toContain('No indexed form shows this field');
    const missing = find('VendTable.RecId');
    expect(missing).toMatchObject({ matchedBy: null, matches: [] });
    expect(missing.notes.join(' ')).toContain('declares no such field');
  });
});

describe('text on a form', () => {
  it('gives the menu entry and every field with that caption, however the field gets it', () => {
    const result = find('terms of payment');
    expect(result.matchedBy).toBe('text');
    expect(result.matches.map((match) => match.name)).toEqual(['PaymTerm', 'VendTable.PaymTermId', 'VendView.Terms', 'VendViewTop.TopTerms']);
    expect(result.matchCount).toBe(4);
    expect(find('zahlungsbedingungen', { language: 'de' }).matches.map((match) => match.name)).toContain('VendTable.PaymTermId');
    // The enum behind a field, and the one behind its EDT.
    expect(find('On hold').matches.map((match) => match.name).sort()).toEqual(['VendTable.Blocked', 'VendTable.Hold2']);
  });

  it('finds tabs, groups and buttons, and a caption only where the control shows it', () => {
    expect(find('Payment').matches.map((match) => [match.type, match.name])).toEqual([
      ['TabPage', 'VendTable.TabPayment'], ['Group', 'VendTable.Payment'],
      // Menu entries that only contain the text come last.
      ['MenuItemDisplay', 'PaymTerm'],
    ]);
    expect(find('own caption').matches.map((match) => match.name)).toEqual(['VendTable.CreditMax']);
    expect(find('Credit limit').matches).toEqual([]);
    // The client does not show the caption of an action pane.
    expect(find('Never shown').matches).toEqual([]);
  });
});

describe('a caption that is not on the control', () => {
  it('is found when a button takes it from its menu item', () => {
    expect(find('vendor setup').matches).toMatchObject([{ type: 'MenuFunctionButton', name: 'VendTable.SetupButton', forms: [{ shownAt: [{ path: 'Vendor > Set up > Vendor setup' }] }] }]);
  });

  it('is found in any casing when it is plain text, on the control, its field or its data type', () => {
    expect(find('oWN cAPTION').matches).toMatchObject([{ name: 'VendTable.CreditMax' }]);
    expect(find('PARTY NAME').matches).toMatchObject([{ name: 'VendTable.Name' }]);
    expect(find('dEPARTMENT').matches).toMatchObject([{ name: 'VendTable.Dimension' }]);
  });

  it('is found through a label without a translation beside one whose translation is the same text', () => {
    expect(find('On hold', { language: 'de' }).matches.map((match) => match.name).sort()).toEqual(['PaymTerm.Waiting', 'VendTable.Blocked', 'VendTable.Hold2']);
    expect(find('Waiting', { language: 'de' }).matches).toEqual([]);
  });

  it('gives no more forms than asked for, and says how many there are', () => {
    expect(find('Department').matches).toMatchObject([{ name: 'VendTable.Dimension', forms: [{ form: 'VendTable' }, { form: 'PaymTerm' }], formCount: 2 }]);
    expect(find('Department', { maxResults: 1 }).matches).toMatchObject([{ forms: [{ form: 'VendTable' }], formCount: 2 }]);
  });

  it('is found through a view over a view', () => {
    expect(find('Terms of payment').matches.map((match) => match.name)).toContain('VendViewTop.TopTerms');
  });
});

describe('a menu item on no menu', () => {
  it('gets the buttons that open it, not the ones on the form itself', () => {
    const match = find('VendSetup').matches[0] as NavigationMatch;
    expect(match).toMatchObject({ type: 'MenuItemDisplay', pathCount: 0, openedFrom: [{ form: 'VendTable', path: 'Vendor > Set up > Vendor setup' }] });
    expect((find('VendTable').matches[0] as NavigationMatch).openedFrom).toBeUndefined();
  });
});

describe('form layouts in the index', () => {
  it('are filled by the next run over an index from before they were read', async () => {
    const db = openDb(':memory:');
    try {
      await buildIndex(db, standardDir, true);
      const count = () => ['ax_form_layout', 'ax_caption_sources'].map((name) => (db.prepare(`SELECT COUNT(*) AS n FROM ${name}`).get() as { n: number }).n);
      const full = count();
      expect(Math.min(...full)).toBeGreaterThan(0);
      // Code that did not change is left alone, so the re-read does not swell the source search index.
      const sources = () => db.prepare('SELECT id, method_name FROM ax_method_source').all();
      db.exec(`CREATE TEMP TABLE touched (id INTEGER); CREATE TEMP TRIGGER watch AFTER INSERT ON main.ax_method_source BEGIN INSERT INTO touched VALUES (new.id); END`);
      const before = sources();
      expect(before.length).toBeGreaterThan(0);
      db.exec(`DELETE FROM ax_form_layout; DELETE FROM ax_caption_sources; DELETE FROM ax_meta WHERE key = 'layout_version'`);
      expect(findInClient(db, 'VendTable.PaymTermId', { maxResults: 5 }).notes.join(' ')).toContain('did not read form layouts');
      // A scan of part of the tree leaves the re-read to the next full one.
      const part = path.join(root, 'part');
      stage(part, 'App', [['AxMenu', 'PartMenu', menu('PartMenu', '', [])]]);
      await buildIndex(db, part, false);
      expect(getMeta(db, META_KEYS.layoutVersion)).toBeNull();
      await buildIndex(db, standardDir, false);
      expect(count()).toEqual(full);
      expect(sources()).toEqual(before);
      expect(db.prepare('SELECT * FROM touched').all()).toEqual([]);
      expect(getMeta(db, META_KEYS.layoutVersion)).toBe(String(LAYOUT_VERSION));
    } finally {
      db.close();
    }
  });

  it('are read again when a file could not be read in the run that adds them', async () => {
    const tree = path.join(root, 'retry');
    fs.cpSync(standardDir, tree, { recursive: true });
    const broken = path.join(tree, 'App/App/AxForm/VendSetup.xml');
    const mtime = new Date('2026-01-01T00:00:00Z');
    fs.utimesSync(broken, mtime, mtime);
    const good = fs.readFileSync(broken, 'utf-8');
    const db = openDb(':memory:');
    try {
      await buildIndex(db, tree, true);
      db.exec(`DELETE FROM ax_form_layout; DELETE FROM ax_caption_sources; DELETE FROM ax_meta WHERE key = 'layout_version'`);
      // Same size and time, so only the failure itself can bring the file back.
      fs.writeFileSync(broken, '<'.repeat(Buffer.byteLength(good)));
      fs.utimesSync(broken, mtime, mtime);
      expect((await buildIndex(db, tree, false)).errors).toBe(1);
      fs.writeFileSync(broken, good);
      fs.utimesSync(broken, mtime, mtime);
      await buildIndex(db, tree, false);
      expect(findInClient(db, 'VendTable.PaymTermId', { maxResults: 25 }).matches).toMatchObject([{ formCount: 2 }]);
    } finally {
      db.close();
    }
  });

  it('ask for a rebuild instead of failing when a read-only index has no tables for them', () => {
    const old = path.join(root, 'old.db');
    fs.copyFileSync(standardDb, old);
    const writable = openDb(old);
    writable.exec(`DROP TABLE ax_form_layout; DROP TABLE ax_caption_sources; DELETE FROM ax_meta WHERE key = 'layout_version'`);
    writable.close();
    const db = openDbReadOnly(old);
    try {
      for (const query of ['VendTable.PaymTermId', 'terms of payment', 'VendTable']) {
        const said = findInClient(db, query, { maxResults: 25 }).notes.join(' ');
        expect(said).toContain('Run the index command again');
        expect(said).not.toContain('No indexed form');
      }
      expect(findInClient(db, 'VendTable', { maxResults: 25 }).matches).toMatchObject([{ paths: [{ path: 'All vendors' }] }]);
    } finally {
      db.close();
    }
  });

  it('read the form extension of the real FastTrack sample', () => {
    const sample = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures/real/fasttrack/CET/CET/AxFormExtension/SysIntParameters.CET.xml');
    const { layout } = parseAxFormExtension(fs.readFileSync(sample, 'utf-8'));
    expect(layout[0]).toMatchObject({ kind: 'control', name: 'Monitoring', type: 'TabPage', parent: 'TableOfContents', captionId: '@CETM:Monitoring' });
    expect(layout).toContainEqual(expect.objectContaining({ name: 'FormGroupMonitoringParameters_EnableBatch', parent: 'FormGroupMonitoringParameters', dataTable: 'CET_MonitoringParameters', dataField: 'EnableBatch' }));
  });
});

describe('fields through the gateway', () => {
  const workspace = (): GatewayWorkspaceConfig => ({
    workspaceDir: '', customMetadataDir: customDir, targetProject: '', targetPackage: '', targetModel: '', targetSolution: '', writableModels: [],
  });
  const ask = async (query: string, ctx: RouteContext): Promise<NavigationResult> => {
    const result = await executeToolCall('find_in_client', { query }, ctx);
    return JSON.parse((result.content[0] as { text: string }).text) as NavigationResult;
  };
  let index: LocalIndex;
  let standard: Database;
  beforeAll(async () => {
    index = await openLocalIndex({ customDir, dbPath: path.join(root, 'custom.db'), ttlMs: 60_000, debounceMs: 50 });
    await index.ensureFresh();
    standard = openDb(standardDb);
  }, 60_000);
  afterAll(() => {
    standard.close();
    index.close();
  });
  const contextOf = (extra: Partial<RouteContext>): RouteContext =>
    ({
      upstream: { configured: false, isAvailable: () => false, listTools: async () => [], serverVersion: null, callTool: async () => { throw new Error('must not be called'); } } as UpstreamPort,
      localIndex: index, local: captureLocalTools(index.db, index, workspace()), privatePrefixes: [], skewedTools: new Set(), ...extra,
    }) as RouteContext;

  it('merges custom form and table extensions into the standard forms on this machine', async () => {
    const layered = openLayeredIndex(standardDb, index.attachUri);
    try {
      const ctx = contextOf({ layered: captureLocalTools(layered.db, index, workspace()) });
      const rating = fieldOf(await ask('VendTable.ConRating', ctx));
      expect(rating).toMatchObject({ label: 'Contoso rating', model: 'Contoso' });
      expect(rating.formCount).toBe(2);
      expect(rating.forms[0]).toEqual({
        form: 'VendTable', model: 'App',
        shownAt: [{ path: 'Payment > Contoso rating', control: 'ConRating', addedBy: { extension: 'vendtable.Contoso', model: 'Contoso' } }],
        menuPaths: ['All vendors'], menuPathCount: 1,
      });
      // The extension shows the tab again and renames the field; a control's own caption still wins.
      const credit = fieldOf(await ask('VendTable.CreditMax', ctx));
      expect(credit.label).toBe('Ceiling');
      expect(credit.forms[0].shownAt.map((at) => [at.path, at.hidden])).toEqual([['Credit > Own caption', undefined], ['Credit > Ceiling', undefined]]);
      expect(placesOf(fieldOf(await ask('PartyTable.Name', ctx)))).toEqual(['VendTable: Address book > Party name']);
      expect((await ask('contoso rating', ctx)).matches.map((match) => match.name)).toEqual(['VendTable.ConRating']);
      expect((await ask('terms of payment', ctx)).matches.map((match) => match.name)).toContain('VendTable.PaymTermId');
      // An extension cleared the caption of the control on the fact box, which now shows its field's.
      const ceiling = fieldOf(await ask('ceiling', ctx));
      expect(ceiling.forms.map((form) => form.form).sort()).toEqual(['VendFactBox', 'VendTable']);
      expect((await ask('Old caption', ctx)).matches).toEqual([]);
      // A control without anything to show until the extension gave it a caption.
      expect((await ask('now captioned', ctx)).matches).toMatchObject([{ name: 'VendTable.Plain', forms: [{ shownAt: [{ path: 'Address book > Now captioned' }] }] }]);
      expect((await ask('address book', ctx)).matches).toMatchObject([{ type: 'TabPage', name: 'VendTable.TabParty' }]);
      expect((await ask('Party', ctx)).matches).toEqual([]);
      expect((await ask('ConForm', ctx)).matches).toMatchObject([{ openedFrom: [{ form: 'VendTable', path: 'Contoso > Open Contoso', menuPath: 'All vendors' }] }]);
    } finally {
      layered.close();
    }
  });

  it('asks for a rebuild of a standard index from before layouts were read, whatever the custom one holds', async () => {
    const old = path.join(root, 'old-standard.db');
    fs.copyFileSync(standardDb, old);
    const writable = openDb(old);
    writable.exec(`DROP TABLE ax_form_layout; DROP TABLE ax_caption_sources; DELETE FROM ax_meta WHERE key = 'layout_version'`);
    writable.close();
    const layered = openLayeredIndex(old, index.attachUri);
    try {
      const ctx = contextOf({ layered: captureLocalTools(layered.db, index, workspace()) });
      expect((await ask('VendTable.CreditMax', ctx)).notes.join(' ')).toContain('did not read form layouts');
      expect(fieldOf(await ask('VendTable.ConRating', ctx)).formCount).toBeGreaterThan(0);
    } finally {
      layered.close();
    }
  });

  it('adds custom locations to the hosted answer and sends only the question upstream', async () => {
    const sent: unknown[] = [];
    const hosted = captureLocalTools(standard, index, workspace());
    const ctx = contextOf({
      upstream: { configured: true, isAvailable: () => true, listTools: async () => [], serverVersion: '1.0.0', callTool: async (name, args) => { sent.push(args); return hosted.call(name, args); } } as UpstreamPort,
    });
    const terms = fieldOf(await ask('VendTable.PaymTermId', ctx));
    expect(terms).toMatchObject({ formCount: 2, forms: [{ form: 'VendTable', menuPaths: ['All vendors'] }, { form: 'VendSetup' }] });
    expect(terms.forms[1].shownAt).toMatchObject([{ path: 'General > Terms of payment', source: 'hosted' }, { path: 'General > PaymTermId', incomplete: true, source: 'local' }]);
    // The hosted server knows no menu path to the form, the custom menu gives one.
    expect(terms.forms[1]).toMatchObject({ menuPaths: ['Contoso menu > Contoso setup'], menuPathCount: 1 });
    expect(terms.forms[1]).not.toHaveProperty('openedFrom');
    const rating = fieldOf(await ask('VendTable.ConRating', ctx));
    expect(rating).toMatchObject({ source: 'local', forms: [{ form: 'VendSetup', shownAt: [{ path: 'General > Contoso rating', incomplete: true }] }] });
    expect(sent).toEqual([{ query: 'VendTable.PaymTermId' }, { query: 'VendTable.ConRating' }]);
    // A custom menu item to a standard form on which the custom models change nothing.
    expect(fieldOf(await ask('VendViewTop.TopTerms', ctx))).toMatchObject({ source: 'hosted', formCount: 1, forms: [{ form: 'VendTop', menuPaths: ['Contoso menu > Contoso top'], menuPathCount: 1 }] });
    expect(sent.at(-1)).toEqual({ query: 'VendViewTop.TopTerms' });
    // The custom index knows the standard menu item only from the button that opens it.
    const factBox = (await ask('VendFactBox', ctx)).matches.filter((match) => match.type === 'MenuItemDisplay');
    expect(factBox).toHaveLength(1);
    expect(factBox[0]).toMatchObject({ openedFrom: [{ form: 'VendTable', source: 'hosted' }, { form: 'VendSetup', control: 'ConFactBox', source: 'local' }] });
  });
});
