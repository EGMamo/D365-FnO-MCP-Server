/**
 * Spike S3: trigram substring search (src/indexer/trigram.ts). Every answer must equal the LIKE scan it replaces
 * (same rows, same order), an older schema-3 bundle without the trigram tables must still answer search_labels
 * through LIKE, and the gateway's layered connection must not read them.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { buildIndex } from '../src/indexer/buildIndex.js';
import { getMeta, INDEX_SCHEMA_VERSION, likeContains, META_KEYS, openDb, openDbReadOnly, searchSymbols, type Database } from '../src/indexer/db.js';
import { snapshotIndex } from '../src/indexer/indexSnapshot.js';
import { searchLabelsSubstring, searchNamesSubstring, trigramCapability, trigramUsable, wordPrefilter } from '../src/indexer/trigram.js';
import { registerLabelsTools } from '../src/tools/labels.js';
import { openLayeredIndex } from '../src/gateway/layeredIndex.js';
import { openLocalIndex } from '../src/gateway/localIndex.js';
import { resetRuntimeTuning } from '../src/runtimeTuning.js';

const LABELS: Record<string, string[]> = {
  'en-US': [
    'Customer account', 'Vendor invoice journal', 'Post the invoice now', '100% discount_rate', 'Path C:\\temp\\file',
    'Straße und Weg', 'Ölpreis', 'Приход товара', 'emoji 😀 label', 'Customer accounts receivable', 'INVOICE totals',
    'Lines 1 to %1 of %2', 'a', 'ab', 'Sales order line', 'Unmatched label text here',
  ],
  de: ['Kundenkonto', 'Kreditorenrechnung Journal', 'Rechnung buchen', 'Straße', 'customer account (de)', 'Invoice journal DE'],
  fr: ['Compte client', 'Journal des factures', 'Facture fournisseur', 'customer ACCOUNT fr', 'remise de 100% discount_rate'],
};
const OBJECTS = ['CustTable', 'CustInvoiceJour', 'VendInvoiceJour', 'SalesLine', 'SalesTable', 'Cust_Helper', 'InventTable'];

const QUERIES = [
  'account', 'ACCOUNT', 'invoice', 'Invoice journal', 'journal', 'customer account', 'ustomer acc', 'omer account (',
  '100%', '%', '_rate', 'discount_', 'C:\\temp', '\\', 'Straße', 'straße', 'Ölp', 'ölp', 'Приход', 'приход', '😀 la',
  'a', 'ab', 'xyz', 'Unmatched label text', 'of %1', 'Lines 1', 'Sales order', 'nothing matches this', 'de)', ' ', '  ',
];

let root: string;
let dbFile: string;
let db: Database;

function writePackages(dir: string, labels: Record<string, string[]>): void {
  for (const [language, values] of Object.entries(labels)) {
    const folder = path.join(dir, 'Pkg', 'Pkg', 'AxLabelFile', 'LabelResources', language);
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, `Lbl.${language}.label.txt`), values.map((v, i) => `L${i}=${v}`).join('\n') + '\n');
  }
  for (const name of OBJECTS) {
    const folder = path.join(dir, 'Pkg', 'Pkg', 'AxClass');
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, `${name}.xml`), `<?xml version="1.0" encoding="utf-8"?><AxClass><Name>${name}</Name></AxClass>`);
  }
}

/** The scans the trigram search replaces, exactly as search_labels and search_symbols ran them before. */
function scanLabels(handle: Database, query: string, language: string | undefined, limit: number) {
  return handle
    .prepare(`SELECT label_id, language, value FROM ax_labels WHERE value LIKE ? ESCAPE '\\' ${language ? 'AND language = ? COLLATE NOCASE' : ''} LIMIT ?`)
    .all(likeContains(query), ...(language ? [language] : []), limit)
    .map((row) => ({ ...row }));
}
function scanNames(handle: Database, query: string, type: string | undefined, limit: number) {
  return handle
    .prepare(`SELECT name, type, package, id FROM ax_objects WHERE name LIKE ? ESCAPE '\\' ${type ? 'AND type = ?' : ''} ORDER BY length(name), name, id LIMIT ?`)
    .all(likeContains(query), ...(type ? [type] : []), limit)
    .map((row) => ({ ...row }));
}

function expectSameAnswers(handle: Database): void {
  for (const query of QUERIES) {
    for (const language of [undefined, 'en-US', 'en-us', 'de', 'fr', 'nl']) {
      for (const limit of [1, 3, 500]) {
        const label = `${JSON.stringify(query)} ${language} ${limit}`;
        expect(searchLabelsSubstring(handle, query, language, limit).map((row) => ({ ...row })), label).toEqual(scanLabels(handle, query, language, limit));
      }
    }
    for (const type of [undefined, 'Class', 'Table']) {
      expect(searchNamesSubstring(handle, query, type, 5).map((row) => ({ ...row })), `${query} ${type}`).toEqual(scanNames(handle, query, type, 5));
    }
  }
}

function searchLabelsTool(handle: Database) {
  let callback: ((args: Record<string, unknown>) => Promise<CallToolResult>) | undefined;
  const server = {
    tool: (...args: unknown[]) => {
      if (args[0] === 'search_labels') callback = args.at(-1) as typeof callback;
    },
  } as unknown as McpServer;
  registerLabelsTools(server, handle);
  return async (query: string, language?: string) => {
    const result = await callback!({ query, language, limit: 20 });
    return JSON.parse((result.content[0] as { text: string }).text) as unknown[];
  };
}

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'trigram-'));
  writePackages(path.join(root, 'packages'), LABELS);
  dbFile = path.join(root, 'index.db');
  db = openDb(dbFile);
  await buildIndex(db, path.join(root, 'packages'), true);
});

afterAll(() => {
  db.close();
  delete process.env.D365_INDEX_SEARCH_LANGUAGES;
  resetRuntimeTuning();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('trigram helpers', () => {
  it('uses the trigram index only for three characters in a row that are not wildcards', () => {
    expect(['abc', 'a%bcd', 'Приход'].map(trigramUsable)).toEqual([true, true, true]);
    expect(['ab', 'a%b_c\\d', '%%%', ''].map(trigramUsable)).toEqual([false, false, false, false]);
  });

  it('builds a word prefilter from whole words and the start of the last one', () => {
    expect(wordPrefilter('Unmatched label text')).toBe('"label text"*');
    expect(wordPrefilter('customer account')).toBe('"account"*');
    expect(wordPrefilter('of %1 ')).toBe('"%1"');
    expect(wordPrefilter('invoice')).toBeNull();
    expect(wordPrefilter('a "quoted" word')).toBe('"""quoted"" word"*');
  });
});

describe('Spike S3: trigram search in a fresh index', () => {
  it('builds the trigram tables for en-US only, and marks them without changing the schema version', () => {
    expect(trigramCapability(db)).toEqual({ labelLanguages: ['en-US'], names: true });
    expect(getMeta(db, META_KEYS.schemaVersion)).toBe(String(INDEX_SCHEMA_VERSION));
    expect(INDEX_SCHEMA_VERSION).toBe(3);
    const viaIndex = (text: string) =>
      db.prepare(`SELECT COUNT(*) AS n FROM ax_labels_tri WHERE value LIKE ?`).get(`%${text}%`) as { n: number };
    expect(viaIndex('Vendor invoice').n).toBe(1);
    expect(viaIndex('Kreditorenrechnung').n).toBe(0);
  });

  it('answers exactly like the LIKE scan, for every language, limit and odd query', () => {
    expectSameAnswers(db);
  });

  it('keeps the trigram tables current when a label or object file changes', async () => {
    const packages = path.join(root, 'packages');
    const labelFile = path.join(packages, 'Pkg', 'Pkg', 'AxLabelFile', 'LabelResources', 'en-US', 'Lbl.en-US.label.txt');
    fs.writeFileSync(labelFile, 'L0=Freshly added caption\nL1=Vendor invoice journal\n');
    fs.utimesSync(labelFile, new Date(Date.now() + 5000), new Date(Date.now() + 5000));
    const classFile = path.join(packages, 'Pkg', 'Pkg', 'AxClass', 'ZebraHelper.xml');
    fs.writeFileSync(classFile, '<?xml version="1.0" encoding="utf-8"?><AxClass><Name>ZebraHelper</Name></AxClass>');
    await buildIndex(db, packages, false);
    expect(trigramCapability(db).labelLanguages).toEqual(['en-US']);
    expect(searchLabelsSubstring(db, 'shly add', 'en-US', 5).map((row) => row.value)).toEqual(['Freshly added caption']);
    expect(searchLabelsSubstring(db, 'Customer account', 'en-US', 5)).toEqual([]);
    expect(searchNamesSubstring(db, 'ebraHel', undefined, 5).map((row) => row.name)).toEqual(['ZebraHelper']);
    expectSameAnswers(db);
  });

  it('re-indexes the label languages when D365_INDEX_SEARCH_LANGUAGES changes', async () => {
    process.env.D365_INDEX_SEARCH_LANGUAGES = 'de,en-US';
    resetRuntimeTuning();
    try {
      await buildIndex(db, path.join(root, 'packages'), false);
      expect(trigramCapability(db).labelLanguages).toEqual(['de', 'en-US']);
      expect((db.prepare(`SELECT COUNT(*) AS n FROM ax_labels_tri WHERE value LIKE '%Kreditoren%'`).get() as { n: number }).n).toBe(1);
      expectSameAnswers(db);
    } finally {
      delete process.env.D365_INDEX_SEARCH_LANGUAGES;
      resetRuntimeTuning();
    }
    await buildIndex(db, path.join(root, 'packages'), false);
    expect(trigramCapability(db).labelLanguages).toEqual(['en-US']);
  });
});

describe('Spike S3: older bundles and the gateway', () => {
  let bundle: string;
  beforeAll(() => {
    bundle = path.join(root, 'bundle.db');
    snapshotIndex(dbFile, bundle, { relativePathsRoot: path.join(root, 'packages') });
  });

  it('serves the trigram tables from a snapshot', async () => {
    const served = openDbReadOnly(bundle);
    try {
      expect(trigramCapability(served)).toEqual({ labelLanguages: ['en-US'], names: true });
      expectSameAnswers(served);
      expect(await searchLabelsTool(served)('voice jour', 'en-US')).toEqual([{ label_id: 'Lbl:L1', language: 'en-US', value: 'Vendor invoice journal' }]);
    } finally {
      served.close();
    }
  });

  it('answers search_labels through LIKE from a schema-3 bundle without trigram tables', async () => {
    const legacy = path.join(root, 'legacy-bundle.db');
    fs.copyFileSync(bundle, legacy);
    const writable = openDb(legacy);
    try {
      writable.exec(`DROP TABLE ax_labels_tri; DROP TABLE ax_names_tri; DELETE FROM ax_meta WHERE key IN ('trigram_version', 'trigram_languages')`);
    } finally {
      writable.close();
    }
    const served = openDbReadOnly(legacy);
    try {
      expect(getMeta(served, META_KEYS.schemaVersion)).toBe('3');
      expect(trigramCapability(served)).toEqual({ labelLanguages: null, names: false });
      expect(await searchLabelsTool(served)('voice jour', 'en-US')).toEqual([{ label_id: 'Lbl:L1', language: 'en-US', value: 'Vendor invoice journal' }]);
      expect(await searchLabelsTool(served)('journal')).toEqual(scanLabels(served, 'journal', undefined, 20));
      expect(searchSymbols(served, 'nvoiceJ')).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'CustInvoiceJour' })]));
      expectSameAnswers(served);
    } finally {
      served.close();
    }
  });

  it('ignores trigram tables a bundle has without the marker', () => {
    const unmarked = path.join(root, 'unmarked-bundle.db');
    fs.copyFileSync(bundle, unmarked);
    const writable = openDb(unmarked);
    try {
      writable.exec(`DELETE FROM ax_meta WHERE key = 'trigram_version'`);
      expect(trigramCapability(writable)).toEqual({ labelLanguages: null, names: false });
      expectSameAnswers(writable);
    } finally {
      writable.close();
    }
  });

  it('never reads trigram tables through the layered connection, so custom labels are found', async () => {
    const customDir = path.join(root, 'custom');
    writePackages(customDir, { 'en-US': ['Contoso loyalty points caption'] });
    const local = await openLocalIndex({ customDir, dbPath: ':memory:', ttlMs: 0, debounceMs: 0 });
    const layered = openLayeredIndex(bundle, local.attachUri);
    try {
      expect(trigramCapability(local.db).labelLanguages).toEqual(['en-US']);
      expect(trigramCapability(layered.db)).toEqual({ labelLanguages: null, names: false });
      expect(searchLabelsSubstring(layered.db, 'loyalty point', undefined, 5).map((row) => row.value)).toEqual(['Contoso loyalty points caption']);
      expect(searchLabelsSubstring(layered.db, 'voice jour', 'en-US', 5).map((row) => row.value)).toEqual(['Vendor invoice journal']);
    } finally {
      layered.close();
      local.close();
    }
  });
});
