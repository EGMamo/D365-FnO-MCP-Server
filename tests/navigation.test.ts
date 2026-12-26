import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildIndex } from '../src/indexer/buildIndex.js';
import { META_KEYS, MENUS_VERSION, getMeta, getObjectByName, openDb, openDbReadOnly, type Database } from '../src/indexer/db.js';
import { findInClient, type NavigationMatch, type NavigationResult } from '../src/indexer/navigation.js';
import { parseAxMenuExtension } from '../src/indexer/parser.js';
import { captureLocalTools } from '../src/gateway/localTools.js';
import { openLayeredIndex } from '../src/gateway/layeredIndex.js';
import { openLocalIndex } from '../src/gateway/localIndex.js';
import { executeToolCall } from '../src/gateway/router.js';
import type { GatewayWorkspaceConfig, LocalIndex, RouteContext, UpstreamPort } from '../src/gateway/types.js';

const NS = 'xmlns:i="http://www.w3.org/2001/XMLSchema-instance" xmlns="Microsoft.Dynamics.AX.Metadata.V1"';
const entry = (type: string, name: string, body = '', tag = 'AxMenuElement') =>
  `<${tag} xmlns="" i:type="AxMenuElement${type}"><Name>${name}</Name>${body}</${tag}>`;
const item = (name: string, menuItem = name, body = '') => entry('MenuItem', name, `<MenuItemName>${menuItem}</MenuItemName>${body}`);
const submenu = (name: string, label: string, children: string, body = '') =>
  entry('SubMenu', name, `<Label>${label}</Label>${body}<Elements>${children}</Elements>`);
const reference = (name: string, menu = name, tag?: string) => entry('MenuReference', name, `<MenuName>${menu}</MenuName>`, tag);
const menu = (name: string, label: string, elements: string, body = '') =>
  `<?xml version="1.0" encoding="utf-8"?><AxMenu ${NS}><Name>${name}</Name><Label>${label}</Label>${body}<Elements>${elements}</Elements></AxMenu>`;
/** [parent, MenuElement] pairs; an empty parent is the top level, which the file expresses by leaving Parent out. */
const extension = (name: string, added: [string, string][], changes = '', properties = '') =>
  `<?xml version="1.0" encoding="utf-8"?><AxMenuExtension ${NS}><Name>${name}</Name><Elements>${added
    .map(([parent, element]) => `<AxMenuExtensionElement xmlns="">${parent ? `<Parent>${parent}</Parent>` : ''}${element}</AxMenuExtensionElement>`)
    .join('')}</Elements><MenuElementModifications>${changes}</MenuElementModifications><PropertyModifications>${properties}</PropertyModifications></AxMenuExtension>`;
const added = (xml: string) => xml.replace(/^<AxMenuElement /, '<MenuElement ').replace(/<\/AxMenuElement>$/, '</MenuElement>');
const display = (name: string, label: string, form: string, body = '') =>
  `<?xml version="1.0" encoding="utf-8"?><AxMenuItemDisplay ${NS}><Name>${name}</Name><Label>${label}</Label><Object>${form}</Object>${body}</AxMenuItemDisplay>`;
const form = (name: string) => `<?xml version="1.0" encoding="utf-8"?><AxForm ${NS}><Name>${name}</Name></AxForm>`;

function stage(root: string, pkg: string, files: [string, string, string][]) {
  for (const [folder, name, content] of files) {
    const dir = path.join(root, pkg, pkg, folder);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, folder.startsWith('AxLabelFile') ? name : `${name}.xml`), content);
  }
}

const property = (name: string, value: string) => `<AxPropertyModification xmlns=""><Name>${name}</Name><Value>${value}</Value></AxPropertyModification>`;
const change = (name: string, changed: string, value: string) =>
  `<AxExtensionModification xmlns=""><Name>${name}</Name><PropertyModifications>${property(changed, value)}</PropertyModifications></AxExtensionModification>`;

let root: string;
let standardDir: string;
let customDir: string;
let standardDb: string;

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'navigation-'));
  standardDir = path.join(root, 'standard');
  customDir = path.join(root, 'custom');
  stage(standardDir, 'App', [
    ['AxMenu', 'MainMenu', menu('MainMenu', '@App:Main', reference('Common', 'CommonMenu'))],
    ['AxMenu', 'CommonMenu', menu('CommonMenu', '@App:Common', item('VendCommon', 'VendTableListPage'))],
    // As in the SDK: modules reach the main menu through extensions of it.
    ['AxMenuExtension', 'MainMenu.App', extension('MainMenu.App', [['', reference('AccountsPayable', 'AccountsPayable', 'MenuElement')], ['', reference('LoopMenu', 'LoopMenu', 'MenuElement')]])],
    ['AxMenu', 'AccountsPayable', menu('AccountsPayable', '@App:AP',
      submenu('Vendors', '@App:Vendors', item('VendTableListPage') + entry('Tile', 'VendTile', '<Tile>VendTile</Tile>')) +
      submenu('Setup', '@App:Setup', submenu('Forms', 'Forms', item('VendParameters', 'VendParameters', '<Visible>No</Visible>'), '<ConfigurationKey>LedgerBasic</ConfigurationKey><CountryRegionCodes>RU,PL</CountryRegionCodes>')),
      '<FeatureClass>VendFeature</FeatureClass>')],
    ['AxMenu', 'LoopMenu', menu('LoopMenu', 'Loop', reference('Back', 'LoopMenu') + item('LoopItem', 'VendLoop'))],
    // One item under two captions, the exact one second, beside another item whose caption only starts with it.
    ['AxMenu', 'TwiceMenu', menu('TwiceMenu', 'Twice', reference('TwiceLong', 'TwiceTarget') + reference('TwiceShort', 'TwiceTarget').replace('<MenuName>', '<Label>Quota</Label><MenuName>') + item('TwiceOther', 'QuotaSetup'))],
    ['AxMenu', 'TwiceTarget', menu('TwiceTarget', 'All quota', '')],
    // An extension that renames its menu and puts it behind a feature.
    ['AxMenu', 'RenamedMenu', menu('RenamedMenu', 'Old caption', item('RenamedItem', 'RenamedForm'), '<FeatureClass>OldFeature</FeatureClass>')],
    ['AxMenuExtension', 'renamedmenu.App', extension('renamedmenu.App', [], '', property('Label', 'New caption') + property('FeatureClass', 'NewFeature'))],
    ['AxMenuItemDisplay', 'QuotaSetup', display('QuotaSetup', 'Quota setup', 'QuotaSetup')],
    ['AxMenu', 'OrphanMenu', menu('OrphanMenu', 'Orphan', item('OrphanItem', 'VendOrphan'))],
    ['AxMenuItemDisplay', 'VendTableListPage', display('VendTableListPage', '@App:AllVendors', 'VendTable')],
    ['AxMenuItemDisplay', 'VendTable', display('VendTable', '@App:VendDetails', 'VendTable')],
    ['AxMenuItemDisplay', 'VendParameters', display('VendParameters', 'Parameters', 'VendParameters', '<ConfigurationKey>Vend</ConfigurationKey>')],
    ['AxMenuItemDisplay', 'VendLoop', display('VendLoop', 'Loop entry', 'VendLoop')],
    ['AxMenuItemDisplay', 'VendOrphan', display('VendOrphan', 'Orphan entry', 'VendOrphan')],
    ['AxForm', 'VendTable', form('VendTable')],
    ['AxForm', 'VendDialog', form('VendDialog')],
    ['AxLabelFile/LabelResources/en-US', 'App.en-US.label.txt', 'Main=Main menu\nCommon=Common\nAP=Accounts payable\nVendors=Vendors\nSetup=Setup\nAllVendors=All vendors\nVendDetails=Vendor details\n'],
    // Microsoft writes the language of many files in lower case, and other languages come first in the index.
    ['AxLabelFile/LabelResources/ar', 'Low.ar.label.txt', 'Only=Arabic text\n'],
    ['AxLabelFile/LabelResources/en-us', 'Low.en-us.label.txt', 'Only=English text\n'],
    ['AxMenu', 'LowMenu', menu('LowMenu', '@Low:Only', '')],
    ['AxLabelFile/LabelResources/de', 'App.de.label.txt', 'AP=Kreditorenkonten\nVendors=Kreditoren\nAllVendors=Alle Kreditoren\n'],
  ]);
  stage(customDir, 'Contoso', [
    // Lower-case target menu, as 37 Microsoft extensions of NavPaneMenu have it.
    ['AxMenuExtension', 'accountspayable.Contoso', extension('accountspayable.Contoso', [
      ['Setup', added(submenu('ContosoSetup', 'Contoso', item('ContosoVendorRating')))],
      ['Setup', added(submenu('ContosoTwin', 'Contoso twin', ''))],
      ['Setup', added(submenu('ContosoBatches', 'Batches', ['One', 'Two', 'Three'].map((n) => item(`ContosoBatch${n}`)).join('')))],
    ])],
    // Its parent is a submenu another extension adds.
    ['AxMenuExtension', 'AccountsPayable.ContosoMore', extension('AccountsPayable.ContosoMore', [
      ['ContosoSetup', added(item('ContosoVendors', 'VendTableListPage'))],
    ], change('Vendors', 'Label', 'Suppliers') + change('VendParameters', 'Visible', 'Yes'))],
    // A submenu named like one of another menu.
    ['AxMenu', 'ContosoMenu', menu('ContosoMenu', 'Contoso menu', submenu('ContosoTwin', 'Contoso twin', ''))],
    ['AxMenuItemDisplay', 'ContosoVendorRating', display('ContosoVendorRating', 'Vendor rating', 'ContosoVendorRating')],
    ...['One', 'Two', 'Three'].map((n): [string, string, string] => ['AxMenuItemDisplay', `ContosoBatch${n}`, display(`ContosoBatch${n}`, `Contoso batch ${n}`, `ContosoBatch${n}`)]),
    ['AxForm', 'ContosoVendorRating', form('ContosoVendorRating')],
  ]);
  standardDb = path.join(root, 'standard.db');
  const db = openDb(standardDb);
  await buildIndex(db, standardDir, true);
  db.close();
}, 60_000);

afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

function withStandard<T>(read: (db: Database) => T): T {
  const db = openDb(standardDb);
  try {
    return read(db);
  } finally {
    db.close();
  }
}
const find = (query: string, options: { language?: string; maxResults?: number } = {}) =>
  withStandard((db) => findInClient(db, query, { maxResults: 25, ...options })) as MenuResult;
/** An answer about menus; answers about forms are in formFields.test.ts. */
type MenuResult = Omit<NavigationResult, 'matches'> & { matches: NavigationMatch[] };
const pathsOf = (result: { matches: { paths: { path: string }[] }[] }) => result.matches.flatMap((m) => m.paths.map((p) => p.path));

describe('findInClient', () => {
  it('gives every main menu path of a form, through the menu items that open it', () => {
    const result = find('vendtable');
    expect(result.matchedBy).toBe('name');
    expect(pathsOf(result).sort()).toEqual(['Accounts payable > Vendors > All vendors', 'Common > All vendors']);
    expect(result.matches[0]).toMatchObject({ type: 'MenuItemDisplay', name: 'VendTableListPage', opens: { type: 'Form', name: 'VendTable' }, model: 'App' });
    // The item named like the form is in no menu, which is said rather than left out.
    expect(result.matches[1]).toMatchObject({ name: 'VendTable', label: 'Vendor details', paths: [], pathCount: 0 });
    expect(result.notes.join(' ')).toContain('No indexed menu lists');
  });

  it('names the AOT elements behind a path and what has to be on', () => {
    const [match] = find('VendParameters').matches;
    expect(match.paths).toEqual([
      {
        path: 'Accounts payable > Setup > Forms > Parameters',
        elements: ['MainMenu', 'AccountsPayable', 'Setup', 'Forms', 'VendParameters'],
        onMainMenu: true,
        hidden: true,
        requires: { configurationKeys: ['LedgerBasic', 'Vend'], features: ['VendFeature'], countries: ['RU', 'PL'] },
      },
    ]);
  });

  it('finds a caption, best match first, in the asked language with en-US behind it', () => {
    expect(find('vendors')).toMatchObject({ matchedBy: 'text', matches: [{ type: 'Submenu', label: 'Vendors' }, { name: 'VendTableListPage' }] });
    expect(pathsOf(find('alle kreditoren', { language: 'de' })).sort()).toEqual(['Common > Alle Kreditoren', 'Kreditorenkonten > Kreditoren > Alle Kreditoren']);
    expect(find('Accounts payable').matches).toMatchObject([{ type: 'Menu', name: 'AccountsPayable', paths: [{ path: 'Accounts payable' }] }]);
  });

  it('ranks something shown under several captions by the one that matches best', () => {
    expect(find('quota', { maxResults: 1 })).toMatchObject({ matches: [{ type: 'Menu', name: 'TwiceTarget' }], matchCount: 2 });
  });

  it('applies what an extension changes on the menu itself', () => {
    expect(find('RenamedForm').matches[0].paths).toMatchObject([{ path: 'New caption > RenamedForm', requires: { features: ['NewFeature'] } }]);
    expect(find('RenamedMenu').matches[0]).toMatchObject({ label: 'New caption' });
  });

  it('says when a path is not on the main menu, and survives a menu that refers to itself', () => {
    expect(find('VendOrphan').matches[0].paths).toMatchObject([{ path: 'Orphan > Orphan entry', onMainMenu: false }]);
    expect(pathsOf(find('VendLoop'))).toEqual(['Loop > Loop entry']);
  });

  it('reports a form no menu item opens and a name that does not exist, without guessing', () => {
    expect(find('VendDialog')).toMatchObject({ matchedBy: 'name', matches: [{ type: 'Form', name: 'VendDialog', paths: [] }] });
    const missing = find('NoSuchThing');
    expect(missing).toMatchObject({ matchedBy: null, matches: [], matchCount: 0 });
    expect(missing.notes.join(' ')).toContain('Nothing in the index');
  });

  it('shows en-US captions by default also when the label file spells the language en-us', () => {
    expect(find('LowMenu').matches[0].paths[0].path).toBe('English text');
  });

  it('caps matches and says how many there were', () => {
    const result = find('e', { maxResults: 1 });
    expect(result.matches).toHaveLength(1);
    expect(result.matchCount).toBeGreaterThan(1);
  });

  it('reads the menu extension of the real FastTrack sample', () => {
    const file = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures/real/fasttrack/CET/CET/AxMenuExtension/SystemAdministration.CET.xml');
    expect(parseAxMenuExtension(fs.readFileSync(file, 'utf-8')).elements).toMatchObject([
      { name: 'CET_MonitoringSetup', kind: 'submenu', parent: 'Setup', labelId: '@CETM:TelemetryMonitoring' },
      { kind: 'item', parent: 'CET_MonitoringSetup', targetType: 'MenuItemDisplay', targetName: 'CET_MonitoringConfigurationMenuItem' },
      { kind: 'item', parent: 'CET_MonitoringSetup', targetType: 'MenuItemAction', targetName: 'CET_MonitoringBatchAction' },
    ]);
  });
});

describe('menu entries in the index', () => {
  it('are filled by the next run over an index from before they were read, and follow a deleted file', async () => {
    const dir = path.join(root, 'incremental');
    fs.cpSync(standardDir, dir, { recursive: true, preserveTimestamps: true });
    const db = openDb(':memory:');
    try {
      await buildIndex(db, dir, true);
      const count = () => (db.prepare('SELECT COUNT(*) AS n FROM ax_menu_elements').get() as { n: number }).n;
      const full = count();
      expect(full).toBeGreaterThan(0);
      db.exec(`DELETE FROM ax_menu_elements; DELETE FROM ax_meta WHERE key = 'menus_version'`);
      await buildIndex(db, dir, false);
      expect(count()).toBe(full);
      expect(getMeta(db, META_KEYS.menusVersion)).toBe(String(MENUS_VERSION));
      fs.rmSync(path.join(dir, 'App/App/AxMenu/OrphanMenu.xml'));
      await buildIndex(db, dir, false);
      expect(count()).toBe(full - 1);
    } finally {
      db.close();
    }
  });

  it('re-read enums of an index from before the extensible flag was read right', async () => {
    const dir = path.join(root, 'enums');
    stage(dir, 'App', [['AxEnum', 'OpenEnum', '<AxEnum><Name>OpenEnum</Name><IsExtensible>true</IsExtensible></AxEnum>']]);
    const db = openDb(':memory:');
    try {
      await buildIndex(db, dir, true);
      const flag = () => getObjectByName(db, 'OpenEnum', 'Enum')?.properties.isExtensible;
      expect(flag()).toBe('true');
      db.exec(`UPDATE ax_properties SET value = 'false' WHERE key = 'isExtensible'; DELETE FROM ax_meta WHERE key = 'enums_version'`);
      expect(flag()).toBe('false');
      await buildIndex(db, dir, false);
      expect(flag()).toBe('true');
    } finally {
      db.close();
    }
  });

  it('re-read maps of an index from before their fields were read', async () => {
    const dir = path.join(root, 'maps');
    const map = '<AxMap xmlns:i="http://www.w3.org/2001/XMLSchema-instance"><Name>LineMap</Name><Fields><AxMapBaseField xmlns="" i:type="AxMapFieldReal"><Name>LineAmount</Name></AxMapBaseField></Fields></AxMap>';
    stage(dir, 'App', [['AxMap', 'LineMap', map]]);
    const db = openDb(':memory:');
    try {
      await buildIndex(db, dir, true);
      const fields = () => getObjectByName(db, 'LineMap', 'Map')?.fields.map((f) => f.name);
      expect(fields()).toEqual(['LineAmount']);
      db.exec(`DELETE FROM ax_fields; DELETE FROM ax_meta WHERE key = 'maps_version'`);
      expect(fields()).toEqual([]);
      await buildIndex(db, dir, false);
      expect(fields()).toEqual(['LineAmount']);
    } finally {
      db.close();
    }
  });

  it('stay pending after a scan that does not cover the index', async () => {
    const db = openDb(':memory:');
    const part = path.join(root, 'part');
    stage(part, 'App', [['AxForm', 'VendTable', form('VendTable')]]);
    try {
      await buildIndex(db, standardDir, true);
      db.exec(`DELETE FROM ax_menu_elements; DELETE FROM ax_meta WHERE key = 'menus_version'`);
      await buildIndex(db, part, false);
      expect(getMeta(db, META_KEYS.menusVersion)).toBeNull();
      await buildIndex(db, standardDir, false);
      expect(getMeta(db, META_KEYS.menusVersion)).toBe(String(MENUS_VERSION));
      expect(pathsOf(findInClient(db, 'VendTable', { maxResults: 25 }) as MenuResult)).toHaveLength(2);
    } finally {
      db.close();
    }
  });
});

describe('an index opened read-only from before menus were read', () => {
  it('asks for a rebuild instead of failing on the missing table', () => {
    const old = path.join(root, 'old.db');
    fs.copyFileSync(standardDb, old);
    const writable = openDb(old);
    writable.exec(`DROP TABLE ax_menu_elements; DELETE FROM ax_meta WHERE key = 'menus_version'`);
    writable.close();
    const db = openDbReadOnly(old);
    try {
      for (const query of ['VendTable', 'All vendors']) {
        const result = findInClient(db, query, { maxResults: 25 });
        expect(pathsOf(result as ReturnType<typeof find>)).toEqual([]);
        expect(result.notes.join(' ')).toContain('Run the index command again');
        expect(result.notes.join(' ')).not.toContain('No indexed menu lists');
      }
    } finally {
      db.close();
    }
  });
});

describe('find_in_client through the gateway', () => {
  const workspace = (): GatewayWorkspaceConfig => ({
    workspaceDir: '', customMetadataDir: customDir, targetProject: '', targetPackage: '', targetModel: '', targetSolution: '', writableModels: [],
  });
  const readPayload = (result: { content: { type: string; text?: string }[] }) => JSON.parse(result.content[0].text!) as MenuResult;
  let index: LocalIndex;

  beforeAll(async () => {
    index = await openLocalIndex({ customDir, dbPath: path.join(root, 'custom.db'), ttlMs: 60_000, debounceMs: 50 });
    await index.ensureFresh();
  }, 60_000);
  afterAll(() => index.close());

  const offline: UpstreamPort = {
    configured: false, isAvailable: () => false, listTools: async () => [], serverVersion: null,
    callTool: async () => { throw new Error('must not be called'); },
  };
  const contextOf = (extra: Partial<RouteContext>): RouteContext =>
    ({ upstream: offline, localIndex: index, local: captureLocalTools(index.db, index, workspace()), privatePrefixes: [], skewedTools: new Set(), ...extra }) as RouteContext;

  it('joins custom menus to the standard ones when a standard index is on the machine', async () => {
    const layered = openLayeredIndex(standardDb, index.attachUri);
    try {
      const ctx = contextOf({ layered: captureLocalTools(layered.db, index, workspace()) });
      const rating = readPayload(await executeToolCall('find_in_client', { query: 'Vendor rating' }, ctx));
      expect(rating.matches[0]).toMatchObject({
        name: 'ContosoVendorRating',
        model: 'Contoso',
        paths: [{ path: 'Accounts payable > Setup > Contoso > Vendor rating', addedBy: { extension: 'accountspayable.Contoso', model: 'Contoso' }, onMainMenu: true }],
      });
      // An extension of an extension, and changes to a standard caption and to Visible.
      expect(pathsOf(readPayload(await executeToolCall('find_in_client', { query: 'VendTable' }, ctx))).sort()).toEqual([
        'Accounts payable > Setup > Contoso > All vendors',
        'Accounts payable > Suppliers > All vendors',
        'Common > All vendors',
      ]);
      const parameters = readPayload(await executeToolCall('find_in_client', { query: 'VendParameters' }, ctx));
      expect(parameters.matches[0].paths[0].hidden).toBeUndefined();
    } finally {
      layered.close();
    }
  });

  it('asks for a rebuild of a standard index from before menus were read, and keeps the custom paths', async () => {
    const old = path.join(root, 'old-standard.db');
    fs.copyFileSync(standardDb, old);
    const writable = openDb(old);
    writable.exec(`DROP TABLE ax_menu_elements; DELETE FROM ax_meta WHERE key = 'menus_version'`);
    writable.close();
    const layered = openLayeredIndex(old, index.attachUri);
    try {
      const ctx = contextOf({ layered: captureLocalTools(layered.db, index, workspace()) });
      const standard = readPayload(await executeToolCall('find_in_client', { query: 'VendParameters' }, ctx));
      expect(standard.notes.join(' ')).toContain('Run the index command again');
      expect(standard.notes.join(' ')).not.toContain('No indexed menu lists');
      expect(pathsOf(readPayload(await executeToolCall('find_in_client', { query: 'ContosoVendorRating' }, ctx)))).toHaveLength(1);
    } finally {
      layered.close();
    }
  });

  describe('with a hosted answer that does not fit the local one', () => {
    const hostedAnswer = (result: unknown, isError = false): UpstreamPort => ({
      configured: true, isAvailable: () => true, listTools: async () => [], serverVersion: '1.0.0',
      callTool: async () => ({ content: [{ type: 'text', text: typeof result === 'string' ? result : JSON.stringify(result) }], isError }),
    });

    it('says name when a custom object replaces hosted text matches', async () => {
      const text = { query: 'ContosoVendorRating', matchedBy: 'text', matches: [{ type: 'Submenu', name: 'Other', label: 'ContosoVendorRating', paths: [], pathCount: 0 }], matchCount: 1, notes: ['A hosted note.'] };
      const merged = readPayload(await executeToolCall('find_in_client', { query: 'ContosoVendorRating' }, contextOf({ upstream: hostedAnswer(text) })));
      expect(merged).toMatchObject({ matchedBy: 'name', matches: [{ name: 'ContosoVendorRating' }], matchCount: 1 });
      expect(merged.notes).not.toContain('A hosted note.');
    });

    it('keeps the custom answer when the hosted tool fails, and says that it did', async () => {
      const upstream = hostedAnswer('Tool find_in_client not found', true);
      const result = await executeToolCall('find_in_client', { query: 'ContosoVendorRating' }, contextOf({ upstream }));
      expect(result.isError).not.toBe(true);
      expect(pathsOf(readPayload(result))).toEqual(['AccountsPayable > Setup > Contoso > Vendor rating']);
      expect(JSON.stringify(result.content)).toContain('hosted unavailable');
      // With nothing found here either, the failure is the answer.
      expect((await executeToolCall('find_in_client', { query: 'NoSuchThing' }, contextOf({ upstream }))).isError).toBe(true);
    });
  });

  it('adds custom paths to the hosted answer and sends only the question upstream', async () => {
    const db = openDb(standardDb);
    const sent: unknown[] = [];
    try {
      const hostedTools = captureLocalTools(db, index, workspace());
      const upstream: UpstreamPort = {
        configured: true, isAvailable: () => true, listTools: async () => [], serverVersion: '1.0.0',
        callTool: async (name, args) => { sent.push(args); return hostedTools.call(name, args); },
      };
      const ctx = contextOf({ upstream });
      const vend = readPayload(await executeToolCall('find_in_client', { query: 'VendTable' }, ctx));
      const listPage = vend.matches.find((match) => match.name === 'VendTableListPage')!;
      expect(listPage.paths.map((row) => ({ path: row.path, source: (row as { source?: string }).source, incomplete: row.incomplete }))).toEqual([
        { path: 'Accounts payable > Vendors > All vendors', source: 'hosted', incomplete: undefined },
        { path: 'Common > All vendors', source: 'hosted', incomplete: undefined },
        { path: 'AccountsPayable > Setup > Contoso > VendTableListPage', source: 'local', incomplete: true },
      ]);
      const rating = readPayload(await executeToolCall('find_in_client', { query: 'ContosoVendorRating' }, ctx));
      expect(rating.matches).toMatchObject([{ source: 'local', paths: [{ path: 'AccountsPayable > Setup > Contoso > Vendor rating' }] }]);
      expect(rating.notes.join(' ')).not.toContain('Nothing in the index');
      expect(sent).toEqual([{ query: 'VendTable' }, { query: 'ContosoVendorRating' }]);
    } finally {
      db.close();
    }
  });

  it('keeps the totals of a capped answer when it merges', async () => {
    const db = openDb(standardDb);
    try {
      const hostedTools = captureLocalTools(db, index, workspace());
      const upstream: UpstreamPort = {
        configured: true, isAvailable: () => true, listTools: async () => [], serverVersion: '1.0.0',
        callTool: async (name, args) => hostedTools.call(name, args),
      };
      const total = async (query: string, maxResults: number) => {
        const { matchCount, matches } = readPayload(await executeToolCall('find_in_client', { query, maxResults }, contextOf({ upstream })));
        return { matchCount, shown: matches.length, pathCounts: matches.map((match) => match.pathCount) };
      };
      // Submenus of the same name in two menus are two matches.
      expect(await total('Contoso twin', 10)).toEqual({ matchCount: 2, shown: 2, pathCounts: [1, 1] });
      // Only the custom index has these, then both sides have some.
      expect(await total('Contoso batch', 1)).toEqual({ matchCount: 3, shown: 1, pathCounts: [1] });
      const all = await total('vend', 100);
      expect(all.matchCount).toBe(all.shown);
      expect((await total('vend', 1)).matchCount).toBe(all.matchCount);
      // Two hosted paths and one custom path of the same item, with one of them shown.
      expect((await total('VendTableListPage', 1)).pathCounts).toEqual([3]);
    } finally {
      db.close();
    }
  });

  it('answers from the custom index alone in local mode', async () => {
    const rating = readPayload(await executeToolCall('find_in_client', { query: 'vendor rating' }, contextOf({})));
    expect(pathsOf(rating)).toEqual(['AccountsPayable > Setup > Contoso > Vendor rating']);
    expect(rating.notes.join(' ')).toContain('main menu is not in this index');
  });
});
