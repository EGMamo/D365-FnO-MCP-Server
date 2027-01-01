import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import fsp from 'fs/promises';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import type { Database } from '../src/indexer/db.js';
import { SqliteDatabase } from '../src/indexer/sqlite.js';
import { openDb, prune, getObjectByName, searchSymbols, resolveLabelByLanguage, setMeta, getMeta, META_KEYS, suggestObjectNames, type Xref } from '../src/indexer/db.js';
import { buildIndex, getIndexStats, type IndexProgress } from '../src/indexer/buildIndex.js';
import { setSourceFileReads } from '../src/indexer/sourceFiles.js';
import { logger } from '../src/utils/logger.js';
import { collectMetadataTools } from './helpers/toolHarness.js';
import { validateCoCTarget } from '../src/validation/grounding.js';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const fixturesDir = path.join(testDir, 'fixtures');

function xrefsFrom(db: Database, name: string, type: string): Xref[] {
  return db.prepare('SELECT * FROM ax_xref WHERE from_name = ? AND from_type = ?').all(name, type) as unknown as Xref[];
}

/** Build a fake PackagesLocalDirectory layout: <root>/<Package>/<Model>/<AxType>/<Name>.xml */
function stagePackages(root: string) {
  const layout: [string, string, string][] = [
    ['AxTable', 'AxTableSample.xml', 'SampleTable'],
    ['AxClass', 'AxClassSample.xml', 'SampleClass'],
    ['AxEnum', 'AxEnumSample.xml', 'SampleEnum'],
    ['AxForm', 'AxFormSample.xml', 'SampleForm'],
    ['AxQuery', 'AxQuerySample.xml', 'SampleQuery'],
    ['AxDataEntityView', 'AxDataEntityViewSample.xml', 'SampleEntity'],
    ['AxEdt', 'AxEdtSample.xml', 'SampleEdt'],
  ];

  for (const [typeDir, fixture, name] of layout) {
    const dir = path.join(root, 'TestPackage', 'TestModel', typeDir);
    fs.mkdirSync(dir, { recursive: true });
    fs.copyFileSync(path.join(fixturesDir, fixture), path.join(dir, `${name}.xml`));
  }

  const labelDir = path.join(root, 'TestPackage', 'TestModel', 'AxLabelFile', 'LabelResources', 'en-US');
  fs.mkdirSync(labelDir, { recursive: true });
  fs.writeFileSync(path.join(labelDir, 'SampleLabels.en-US.label.txt'), '@SYS1=Account\n@SYS2=Amount\n');
}

describe('Indexer DB Tests', () => {
  it('migrates older databases before creating indexes on new columns', () => {
    const tmpDir = fs.mkdtempSync(path.join(testDir, '.tmp-old-db-'));
    const dbPath = path.join(tmpDir, 'old.db');
    const oldDb = new SqliteDatabase(dbPath);
    oldDb.exec(`
      CREATE TABLE ax_objects (
        id INTEGER PRIMARY KEY,
        type TEXT NOT NULL,
        name TEXT NOT NULL,
        package TEXT NOT NULL,
        model TEXT NOT NULL DEFAULT '',
        file_path TEXT NOT NULL,
        raw_xml TEXT,
        file_mtime INTEGER NOT NULL DEFAULT 0,
        UNIQUE(type, name)
      );
      CREATE TABLE ax_fields (
        id INTEGER PRIMARY KEY,
        object_id INTEGER REFERENCES ax_objects(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        type TEXT,
        edt TEXT,
        label_id TEXT,
        mandatory INTEGER DEFAULT 0,
        allow_edit INTEGER DEFAULT 1
      );
      CREATE TABLE ax_methods (
        id INTEGER PRIMARY KEY,
        object_id INTEGER REFERENCES ax_objects(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        access_modifier TEXT DEFAULT 'public',
        return_type TEXT,
        params TEXT,
        is_static INTEGER DEFAULT 0,
        is_abstract INTEGER DEFAULT 0
      );
      CREATE TABLE ax_labels (
        id INTEGER PRIMARY KEY,
        label_id TEXT NOT NULL,
        language TEXT NOT NULL DEFAULT 'en-US',
        value TEXT NOT NULL,
        UNIQUE(label_id, language)
      );
      CREATE TABLE ax_xref (
        id INTEGER PRIMARY KEY,
        from_type TEXT NOT NULL,
        from_name TEXT NOT NULL,
        to_type TEXT NOT NULL,
        to_name TEXT NOT NULL,
        xref_kind TEXT
      );
      CREATE TABLE ax_enum_values (
        id INTEGER PRIMARY KEY,
        object_id INTEGER REFERENCES ax_objects(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        value TEXT,
        label_id TEXT
      );
      CREATE TABLE ax_datasources (
        id INTEGER PRIMARY KEY,
        object_id INTEGER REFERENCES ax_objects(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        table_name TEXT
      );
      CREATE TABLE ax_form_controls (
        id INTEGER PRIMARY KEY,
        object_id INTEGER REFERENCES ax_objects(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        type TEXT,
        parent_name TEXT
      );
      CREATE TABLE ax_properties (
        id INTEGER PRIMARY KEY,
        object_id INTEGER REFERENCES ax_objects(id) ON DELETE CASCADE,
        key TEXT NOT NULL,
        value TEXT,
        UNIQUE(object_id, key)
      );
    `);
    oldDb.close();

    const db = openDb(dbPath);
    try {
      const labelCols = (db.prepare(`PRAGMA table_info(ax_labels)`).all() as { name: string }[]).map((c) => c.name);
      expect(labelCols).toContain('source_id');
      expect(labelCols).not.toContain('source_file');
      const indexes = (db.prepare(`PRAGMA index_list(ax_labels)`).all() as { name: string }[]).map((i) => i.name);
      expect(indexes).toContain('idx_ax_labels_source_id');
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('moves label rows that carry their file path to numbered label files, keeping every label', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'd365-label-paths-'));
    const dbPath = path.join(tmpDir, 'index.db');
    const first = '/pkg/AxLabelFile/LabelResources/en-US/A.en-US.label.txt';
    const second = '/pkg/AxLabelFile/LabelResources/de/A.de.label.txt';
    const unlisted = '/pkg/AxLabelFile/LabelResources/fr/A.fr.label.txt';
    const oldDb = new SqliteDatabase(dbPath);
    oldDb.exec(`
      CREATE TABLE ax_labels (
        id INTEGER PRIMARY KEY,
        label_id TEXT NOT NULL,
        language TEXT NOT NULL DEFAULT 'en-US',
        value TEXT NOT NULL,
        source_file TEXT NOT NULL DEFAULT '',
        UNIQUE(label_id, language)
      );
      CREATE TABLE ax_label_sources (
        source_file TEXT PRIMARY KEY,
        file_mtime INTEGER NOT NULL DEFAULT 0,
        label_count INTEGER NOT NULL DEFAULT 0,
        file_size INTEGER
      );
      CREATE INDEX idx_ax_labels_source_file ON ax_labels(source_file);
    `);
    const addLabel = oldDb.prepare(`INSERT INTO ax_labels (label_id, language, value, source_file) VALUES (?, ?, ?, ?)`);
    addLabel.run('A:One', 'en-US', 'One', first);
    addLabel.run('A:Two', 'en-US', 'Two', first);
    addLabel.run('A:One', 'de', 'Eins', second);
    addLabel.run('A:One', 'fr', 'Un', unlisted);
    addLabel.run('Legacy', 'en-US', 'No file', '');
    const addSource = oldDb.prepare(`INSERT INTO ax_label_sources VALUES (?, ?, ?, ?)`);
    addSource.run(first, 111, 2, 20);
    addSource.run(second, 222, 1, 10);
    oldDb.close();

    try {
      // Opened twice: the second open must find nothing left to move.
      openDb(dbPath).close();
      const db = openDb(dbPath);
      try {
        const rows = db
          .prepare(
            `SELECT l.label_id || '/' || l.language || '=' || l.value AS label, s.source_file, s.file_mtime, s.label_count, s.file_size
             FROM ax_labels l LEFT JOIN ax_label_sources s ON s.id = l.source_id ORDER BY 1`
          )
          .all()
          .map((row) => ({ ...row }));
        expect(rows).toEqual([
          { label: 'A:One/de=Eins', source_file: second, file_mtime: 222, label_count: 1, file_size: 10 },
          { label: 'A:One/en-US=One', source_file: first, file_mtime: 111, label_count: 2, file_size: 20 },
          // A path without a source row gets one the next index run reads again.
          { label: 'A:One/fr=Un', source_file: unlisted, file_mtime: 0, label_count: 0, file_size: null },
          { label: 'A:Two/en-US=Two', source_file: first, file_mtime: 111, label_count: 2, file_size: 20 },
          { label: 'Legacy/en-US=No file', source_file: null, file_mtime: null, label_count: null, file_size: null },
        ]);
        expect(db.prepare(`SELECT source_id FROM ax_labels WHERE label_id = 'Legacy'`).get()).toEqual({ source_id: 0 });
        const columns = (db.prepare(`PRAGMA table_info(ax_labels)`).all() as { name: string }[]).map((c) => c.name);
        expect(columns).not.toContain('source_file');
        const indexes = (db.prepare(`PRAGMA index_list(ax_labels)`).all() as { name: string }[]).map((i) => i.name);
        expect(indexes).not.toContain('idx_ax_labels_source_file');
        // The label search still reads the rows through the rebuilt table.
        expect(db.prepare(`SELECT COUNT(*) AS n FROM ax_labels`).get()).toEqual({ n: 5 });
      } finally {
        db.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('prunes rows whose files were not seen, inside SQLite', () => {
    const db = openDb(':memory:');
    try {
      db.exec(`
        INSERT INTO ax_objects (id, type, name, package, file_path) VALUES
          (1, 'Class', 'Kept', 'Pkg', '/pkg/AxClass/Kept.xml'),
          (2, 'Class', 'Gone', 'Pkg', '/pkg/AxClass/Gone.xml');
        INSERT INTO ax_methods (object_id, name) VALUES (2, 'run');
        INSERT INTO ax_xref (from_type, from_name, to_type, to_name) VALUES
          ('Class', 'Kept', 'Class', 'Gone'),
          ('Class', 'Gone', 'Class', 'Kept'),
          ('Table', 'NeverIndexed', 'Class', 'Kept');
        INSERT INTO ax_label_sources (id, source_file, label_count) VALUES
          (1, '/labels/A.en-US.label.txt', 1),
          (2, '/labels/B.en-US.label.txt', 1);
        INSERT INTO ax_labels (label_id, language, value, source_id) VALUES
          ('A1', 'en-US', 'Kept label', 1),
          ('B1', 'en-US', 'Gone label', 2),
          ('Orphan1', 'en-US', 'Label of a file no source row names', 9),
          ('Legacy1', 'en-US', 'Untracked label', 0);
      `);

      const stats = prune(db, new Set(['/pkg/AxClass/Kept.xml']), new Set(['/labels/A.en-US.label.txt']));

      expect(stats).toEqual({ objects: 1, labels: 2, xrefs: 1 });
      const names = (rows: unknown[]) => rows.map((r) => Object.values(r as object).join('>'));
      expect(names(db.prepare(`SELECT name FROM ax_objects`).all())).toEqual(['Kept']);
      expect(db.prepare(`SELECT COUNT(*) AS n FROM ax_methods`).get()).toEqual({ n: 0 });
      // Xrefs *to* a deleted object stay as unresolved references.
      expect(names(db.prepare(`SELECT from_name, to_name FROM ax_xref`).all())).toEqual(['Kept>Gone']);
      expect(names(db.prepare(`SELECT label_id FROM ax_labels ORDER BY label_id`).all())).toEqual(['A1', 'Legacy1']);
      expect(names(db.prepare(`SELECT source_file FROM ax_label_sources`).all())).toEqual([
        '/labels/A.en-US.label.txt',
      ]);
      expect(db.prepare(`SELECT COUNT(*) AS n FROM temp.sqlite_master`).get()).toEqual({ n: 0 });
    } finally {
      db.close();
    }
  });
});

describe('buildIndex with fixtures', () => {
  let db: Database;
  let root: string;

  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(testDir, '.tmp-packages-'));
    stagePackages(root);
    setSourceFileReads(true, root);
    db = openDb(':memory:');
    await buildIndex(db, root, true);
  });

  afterAll(() => {
    db.close();
    setSourceFileReads(false);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('indexes all object types', () => {
    const stats = getIndexStats(db);
    expect(stats.byType).toMatchObject({
      Table: 1,
      Class: 1,
      Enum: 1,
      Form: 1,
      Query: 1,
      DataEntity: 1,
      Edt: 1,
    });
    expect(stats.totalLabels).toBe(2);
  });

  it('suggestObjectNames offers typo and substring candidates (exported for scripts/bench/lookups.mjs)', () => {
    expect(suggestObjectNames(db, 'SampleTabl', 'Table')).toContain('SampleTable');
    expect(suggestObjectNames(db, 'ample', 'Table')).toContain('SampleTable');
    expect(suggestObjectNames(db, 'ZzzNoSuchName', 'Table')).toEqual([]);
    // Too short an input never suggests anything.
    expect(suggestObjectNames(db, 'a', 'Table')).toEqual([]);
  });

  it('stores table fields with correct types', () => {
    const table = getObjectByName(db, 'SampleTable', 'Table')!;
    expect(table.fields.map((f) => [f.name, f.type])).toEqual([
      ['AccountNum', 'String'],
      ['LineNum', 'Int'],
      ['Amount', 'Real'],
    ]);
    expect(table.properties.extends).toBe('BaseTable');
  });

  it('stores class methods with params', () => {
    const cls = getObjectByName(db, 'SampleClass', 'Class')!;
    const construct = cls.methods.find((m) => m.name === 'construct')!;
    expect(construct).toBeDefined();
    expect(construct.is_static).toBe(1);
    const build = cls.methods.find((m) => m.name === 'buildMessage')!;
    expect(build.params).toEqual([
      { name: '_prefix', type: 'str' },
      { name: '_count', type: 'int' },
    ]);
    expect(build.access_modifier).toBe('protected');
  });

  it('stores enum values', () => {
    const en = getObjectByName(db, 'SampleEnum', 'Enum')!;
    expect(en.enumValues).toEqual([
      { name: 'None', value: '0', label_id: '@SYS1000' },
      { name: 'Open', value: '1', label_id: '' },
      { name: 'Closed', value: '2', label_id: '' },
    ]);
  });

  it('stores form datasources and controls', () => {
    const form = getObjectByName(db, 'SampleForm', 'Form')!;
    expect(form.dataSources).toEqual([{ name: 'SampleTable', table_name: 'SampleTable' }]);
    expect(form.properties.pattern).toBe('SimpleListDetails');
    const controlNames = form.controls.map((c) => c.name);
    expect(controlNames).toContain('MainGroup');
    expect(controlNames).toContain('AccountNum');
    const nested = form.controls.find((c) => c.name === 'AccountNum')!;
    expect(nested.parent_name).toBe('MainGroup');
  });

  it('stores query datasources', () => {
    const q = getObjectByName(db, 'SampleQuery', 'Query')!;
    expect(q.dataSources).toEqual([
      { name: 'SampleTable', table_name: 'SampleTable' },
      { name: 'ChildTable', table_name: 'ChildTable' },
    ]);
  });

  it('stores data entity fields and properties', () => {
    const e = getObjectByName(db, 'SampleEntity', 'DataEntity')!;
    expect(e.fields.map((f: { name: string; data_field: string }) => [f.name, f.data_field])).toEqual([
      ['AccountNum', 'AccountNum'],
      ['Amount', 'Amount'],
    ]);
    expect(e.properties.stagingTable).toBe('SampleEntityStaging');
    expect(e.properties.isPublic).toBe('true');
  });

  it('stores EDT properties', () => {
    const edt = getObjectByName(db, 'SampleEdt', 'Edt')!;
    expect(edt.properties).toMatchObject({
      extends: 'CustAccount',
      label: '@SYS4001',
      helpText: '@SYS4002',
      stringSize: '30',
    });
  });

  it('records cross references', () => {
    const tableXrefs = xrefsFrom(db, 'SampleTable', 'Table');
    expect(tableXrefs.some((x) => x.to_name === 'BaseTable' && x.xref_kind === 'extends')).toBe(true);
    expect(tableXrefs.some((x) => x.to_name === 'CustAccount' && x.to_type === 'Edt')).toBe(true);

    const formXrefs = xrefsFrom(db, 'SampleForm', 'Form');
    expect(formXrefs.some((x) => x.to_name === 'SampleTable' && x.xref_kind === 'datasource')).toBe(true);

    const classXrefs = xrefsFrom(db, 'SampleClass', 'Class');
    expect(classXrefs.some((x) => x.to_name === 'SysPackable' && x.xref_kind === 'implements')).toBe(true);
  });

  it('supports full-text search over indexed objects', () => {
    const results = searchSymbols(db, 'SampleTable') as { name: string; type: string }[];
    expect(results.some((r) => r.name === 'SampleTable' && r.type === 'Table')).toBe(true);
  });

  it('finds objects by name prefix and by substring, exact names first', () => {
    const names = (query: string, type?: string) => (searchSymbols(db, query, type) as { name: string }[]).map((r) => r.name);
    expect(names('Sample', 'Table')).toEqual(['SampleTable']);
    expect(names('SampleClass')[0]).toBe('SampleClass');
    expect(names('Entity', 'DataEntity')).toEqual(['SampleEntity']);
    expect(names('%')).toEqual([]);
  });

  it('finds the objects that own a matching field or method when no object name matches', () => {
    const hits = searchSymbols(db, 'accountnum') as { name: string; type: string; member?: string; memberType?: string }[];
    expect(hits.find((hit) => hit.name === 'SampleTable')).toMatchObject({ type: 'Table', member: 'AccountNum', memberType: 'Field' });
    expect(hits.every((hit) => typeof hit.member === 'string')).toBe(true);
    // An object name match wins: no member rows are mixed into a normal name search.
    expect((searchSymbols(db, 'SampleTable') as { member?: string }[]).some((hit) => hit.member)).toBe(false);
    expect(searchSymbols(db, 'AccountNum', 'Class')).toEqual(
      (searchSymbols(db, 'AccountNum') as { type: string }[]).filter((hit) => hit.type === 'Class')
    );
  });

  it('looks names up case-insensitively, preferring the exact spelling', () => {
    expect(getObjectByName(db, 'sampletable', 'Table')?.name).toBe('SampleTable');
    expect(getObjectByName(db, 'SampleTable', 'Class')).toBeNull();
  });

  it('skips unchanged files on a second incremental run', async () => {
    const stats = await buildIndex(db, root, false);
    expect(stats.skipped).toBe(stats.total);
    expect(stats.added).toBe(0);
    expect(stats.updated).toBe(0);
    expect(stats.errors).toBe(0);
    expect(stats.deleted).toBe(0);
    expect(stats.collisions).toBe(0);
  });

  it('skips the FTS rebuild on an incremental run', async () => {
    const info = vi.spyOn(logger, 'info').mockImplementation(() => {});
    try {
      const stats = await buildIndex(db, root, false);
      expect(stats.skipped).toBe(stats.total);
      expect(info).toHaveBeenCalledWith('Skipping FTS rebuild; changed rows were updated in place');
      expect(info).not.toHaveBeenCalledWith('Rebuilding FTS index', expect.anything());
    } finally {
      info.mockRestore();
    }
  });

  it('rebuilds both FTS indexes on force even when only objects are scanned', async () => {
    const objectOnlyRoot = fs.mkdtempSync(path.join(testDir, '.tmp-object-only-'));
    const classDir = path.join(objectOnlyRoot, 'TestPackage', 'TestModel', 'AxClass');
    fs.mkdirSync(classDir, { recursive: true });
    fs.copyFileSync(path.join(fixturesDir, 'AxClassSample.xml'), path.join(classDir, 'SampleClass.xml'));
    const objectOnlyDb = openDb(':memory:');
    const info = vi.spyOn(logger, 'info').mockImplementation(() => {});
    try {
      await buildIndex(objectOnlyDb, objectOnlyRoot, true);
      expect(info).toHaveBeenCalledWith('Rebuilding FTS index', { objects: true, labels: true });
    } finally {
      info.mockRestore();
      objectOnlyDb.close();
      fs.rmSync(objectOnlyRoot, { recursive: true, force: true });
    }
  });
});

describe('index lifecycle: pruning, renames and collisions', () => {
  let db: Database;
  let root: string;

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(testDir, '.tmp-lifecycle-'));
    stagePackages(root);
    db = openDb(':memory:');
    await buildIndex(db, root, true);
  });

  afterEach(() => {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('reads only the label languages asked for, and prunes the rows of languages dropped later', async () => {
    const deDir = path.join(root, 'TestPackage', 'TestModel', 'AxLabelFile', 'LabelResources', 'de');
    fs.mkdirSync(deDir, { recursive: true });
    fs.writeFileSync(path.join(deDir, 'SampleLabels.de.label.txt'), '@SYS1=Konto\n');
    await buildIndex(db, root, false);
    const languages = () =>
      (db.prepare('SELECT DISTINCT language FROM ax_labels ORDER BY language').all() as { language: string }[]).map((r) => r.language);
    expect(languages()).toEqual(['de', 'en-US']);

    await buildIndex(db, root, false, { labelLanguages: ['DE'] });
    expect(languages()).toEqual(['de']);
    expect(getObjectByName(db, 'SampleClass', 'Class')).not.toBeNull();

    await buildIndex(db, root, false, { labelLanguages: ['*'] });
    expect(languages()).toEqual(['de', 'en-US']);
  });

  it('indexes labels from a .Label.txt file, with no collision', async () => {
    const deDir = path.join(root, 'TestPackage', 'TestModel', 'AxLabelFile', 'LabelResources', 'de');
    const frDir = path.join(root, 'TestPackage', 'TestModel', 'AxLabelFile', 'LabelResources', 'fr');
    fs.mkdirSync(deDir, { recursive: true });
    fs.mkdirSync(frDir, { recursive: true });
    fs.writeFileSync(path.join(deDir, 'SampleLabels.de.Label.txt'), '@SYS1=Konto\n');
    fs.writeFileSync(path.join(frDir, 'SampleLabels.fr.Label.txt'), '@SYS1=Compte\n');

    const stats = await buildIndex(db, root, false);

    expect(stats.collisions).toBe(0);
    const rows = db.prepare(`SELECT language, value FROM ax_labels WHERE value IN ('Konto', 'Compte') ORDER BY language`).all();
    expect(rows).toEqual([{ language: 'de', value: 'Konto' }, { language: 'fr', value: 'Compte' }]);
    expect((await buildIndex(db, root, false)).updated).toBe(0);
  });

  it('prunes objects whose file was removed from disk', async () => {
    fs.rmSync(path.join(root, 'TestPackage', 'TestModel', 'AxClass', 'SampleClass.xml'));

    const stats = await buildIndex(db, root, false);

    expect(stats.deleted).toBe(1);
    expect(getObjectByName(db, 'SampleClass', 'Class')).toBeNull();
    expect(xrefsFrom(db, 'SampleClass', 'Class')).toEqual([]);
    expect(getObjectByName(db, 'SampleTable', 'Table')).not.toBeNull();
    const results = searchSymbols(db, 'SampleClass') as { name: string }[];
    expect(results.some((r) => r.name === 'SampleClass')).toBe(false);
  });

  it('does not prune when the scan returns no files at all', async () => {
    const emptyRoot = fs.mkdtempSync(path.join(testDir, '.tmp-empty-'));
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      const stats = await buildIndex(db, emptyRoot, false);
      expect(stats.total).toBe(0);
      expect(stats.deleted).toBe(0);
      expect(warn).toHaveBeenCalledWith(
        'Skipping prune: no files were scanned',
        expect.anything()
      );
      expect(getIndexStats(db).totalObjects).toBe(7);
      expect(getObjectByName(db, 'SampleClass', 'Class')).not.toBeNull();
    } finally {
      warn.mockRestore();
      fs.rmSync(emptyRoot, { recursive: true, force: true });
    }
  });

  it('does not prune when more than half the scanned files fail to parse', async () => {
    const corruptRoot = fs.mkdtempSync(path.join(testDir, '.tmp-corrupt-'));
    const dir = path.join(corruptRoot, 'TestPackage', 'TestModel', 'AxClass');
    fs.mkdirSync(dir, { recursive: true });
    for (let i = 0; i < 4; i++) {
      fs.writeFileSync(path.join(dir, `Corrupt${i}.xml`), '<AxClass><Name>Corrupt</Name');
    }

    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      const stats = await buildIndex(db, corruptRoot, false);
      expect(stats.total).toBe(4);
      expect(stats.errors / stats.total).toBeGreaterThan(0.5);
      expect(stats.deleted).toBe(0);
      expect(warn).toHaveBeenCalledWith(
        'Skipping prune: too many files failed to parse',
        expect.anything()
      );
      expect(getObjectByName(db, 'SampleClass', 'Class')).not.toBeNull();
      expect(getObjectByName(db, 'SampleTable', 'Table')).not.toBeNull();
    } finally {
      warn.mockRestore();
      fs.rmSync(corruptRoot, { recursive: true, force: true });
    }
  });

  it('updates file_path on rename without leaving a stale row', async () => {
    const dir = path.join(root, 'TestPackage', 'TestModel', 'AxClass');
    const oldPath = path.join(dir, 'SampleClass.xml');
    const newDir = path.join(root, 'OtherPackage', 'OtherModel', 'AxClass');
    fs.mkdirSync(newDir, { recursive: true });
    const newPath = path.join(newDir, 'SampleClass.xml');
    fs.copyFileSync(oldPath, newPath);
    fs.rmSync(oldPath);

    const stats = await buildIndex(db, root, false);

    expect(stats.deleted).toBe(0);
    const rows = db
      .prepare(`SELECT file_path, package FROM ax_objects WHERE type = 'Class' AND name = 'SampleClass'`)
      .all() as { file_path: string; package: string }[];
    expect(rows).toHaveLength(1);
    expect(rows[0].file_path.replace(/\\/g, '/')).toBe(newPath.replace(/\\/g, '/'));
    expect(rows[0].package).toBe('OtherPackage');
  });

  it('logs a collision when two files define the same type and name', async () => {
    const dupDir = path.join(root, 'DupPackage', 'DupModel', 'AxClass');
    fs.mkdirSync(dupDir, { recursive: true });
    fs.copyFileSync(
      path.join(root, 'TestPackage', 'TestModel', 'AxClass', 'SampleClass.xml'),
      path.join(dupDir, 'SampleClass.xml')
    );

    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      const stats = await buildIndex(db, root, false);
      expect(stats.collisions).toBe(1);
      expect(warn).toHaveBeenCalledWith(
        expect.stringMatching(/^Collision: Class SampleClass defined in both .+ and .+$/),
        expect.anything()
      );
    } finally {
      warn.mockRestore();
    }

    const rows = db
      .prepare(`SELECT file_path FROM ax_objects WHERE type = 'Class' AND name = 'SampleClass'`)
      .all();
    expect(rows).toHaveLength(1);
  });

  it('prunes labels when their label file is removed', async () => {
    const labelPath = path.join(
      root,
      'TestPackage',
      'TestModel',
      'AxLabelFile',
      'LabelResources',
      'en-US',
      'SampleLabels.en-US.label.txt'
    );
    const sourced = db
      .prepare(`SELECT COUNT(*) as count FROM ax_labels WHERE source_id <> 0`)
      .get() as { count: number };
    expect(sourced.count).toBe(2);

    fs.rmSync(labelPath);
    await buildIndex(db, root, false);

    expect(getIndexStats(db).totalLabels).toBe(0);
  });

  it('re-indexing a label file replaces its previous labels', async () => {
    const labelPath = path.join(
      root,
      'TestPackage',
      'TestModel',
      'AxLabelFile',
      'LabelResources',
      'en-US',
      'SampleLabels.en-US.label.txt'
    );
    fs.writeFileSync(labelPath, '@SYS1=Account renamed\n');

    await buildIndex(db, root, false);

    const rows = db.prepare(`SELECT label_id, value FROM ax_labels`).all() as {
      label_id: string;
      value: string;
    }[];
    expect(rows).toEqual([{ label_id: 'SYS1', value: 'Account renamed' }]);
  });

  it('does not re-parse an unchanged label file', async () => {
    const labelPath = path.join(
      root,
      'TestPackage',
      'TestModel',
      'AxLabelFile',
      'LabelResources',
      'en-US',
      'SampleLabels.en-US.label.txt'
    );
    db.prepare(`UPDATE ax_labels SET value = ? WHERE label_id = ?`).run('Manual value', 'SYS1');

    const stats = await buildIndex(db, root, false);

    expect(stats.skipped).toBe(stats.total);
    const row = db.prepare(`SELECT value FROM ax_labels WHERE label_id = ?`).get('SYS1') as { value: string };
    expect(row.value).toBe('Manual value');
    expect(fs.existsSync(labelPath)).toBe(true);
  });

  it('re-applies a duplicate label from a surviving source when the winning source is deleted', async () => {
    const duplicateRoot = fs.mkdtempSync(path.join(testDir, '.tmp-label-dupe-'));
    const labelDir = path.join(duplicateRoot, 'TestPackage', 'TestModel', 'AxLabelFile', 'LabelResources', 'en-US');
    fs.mkdirSync(labelDir, { recursive: true });
    const first = path.join(labelDir, 'A.en-US.label.txt');
    const second = path.join(labelDir, 'B.en-US.label.txt');
    fs.writeFileSync(first, '@SYS1=First\n');
    fs.writeFileSync(second, '@SYS1=Second\n');
    const duplicateDb = openDb(':memory:');

    try {
      await buildIndex(duplicateDb, duplicateRoot, true);
      const winner = duplicateDb.prepare(`SELECT s.source_file FROM ax_labels l JOIN ax_label_sources s ON s.id = l.source_id WHERE l.label_id = ?`).get('SYS1') as {
        source_file: string;
      };
      const survivor = winner.source_file === first ? second : first;
      fs.rmSync(winner.source_file);

      await buildIndex(duplicateDb, duplicateRoot, false);

      const row = duplicateDb.prepare(`SELECT l.value, s.source_file FROM ax_labels l JOIN ax_label_sources s ON s.id = l.source_id WHERE l.label_id = ?`).get('SYS1') as {
        value: string;
        source_file: string;
      };
      expect(row).toBeDefined();
      expect(row.source_file).toBe(survivor);
    } finally {
      duplicateDb.close();
      fs.rmSync(duplicateRoot, { recursive: true, force: true });
    }
  });

  it('retries label recovery on the next run when re-applying the survivor fails', async () => {
    const duplicateRoot = fs.mkdtempSync(path.join(testDir, '.tmp-label-retry-'));
    const labelDir = path.join(duplicateRoot, 'TestPackage', 'TestModel', 'AxLabelFile', 'LabelResources', 'en-US');
    fs.mkdirSync(labelDir, { recursive: true });
    const first = path.join(labelDir, 'A.en-US.label.txt');
    const second = path.join(labelDir, 'B.en-US.label.txt');
    fs.writeFileSync(first, '@SYS1=First\n');
    fs.writeFileSync(second, '@SYS1=Second\n');
    const retryDb = openDb(':memory:');
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const realOpen = fsp.open;

    try {
      await buildIndex(retryDb, duplicateRoot, true);
      const winner = retryDb.prepare(`SELECT s.source_file FROM ax_labels l JOIN ax_label_sources s ON s.id = l.source_id WHERE l.label_id = ?`).get('SYS1') as {
        source_file: string;
      };
      const survivor = winner.source_file === first ? second : first;
      fs.rmSync(winner.source_file);

      // Fail reads of the survivor so the post-prune recovery pass fails. A
      // chmod 0o000 cannot do this portably: Windows ignores POSIX permission
      // bits and root bypasses them, so the file would stay readable.
      const open = vi.spyOn(fsp, 'open').mockImplementation((async (file: unknown, ...rest: unknown[]) => {
        if (file === survivor) {
          throw Object.assign(new Error(`EACCES: permission denied, open '${survivor}'`), { code: 'EACCES' });
        }
        return (realOpen as (...args: unknown[]) => Promise<unknown>)(file, ...rest);
      }) as typeof fsp.open);
      try {
        // Small recovery work stays inline under the usual worker threshold.
        await buildIndex(retryDb, duplicateRoot, false, { indexWorkers: 2 });
        expect(open).toHaveBeenCalledWith(survivor, 'r');
      } finally {
        open.mockRestore();
      }

      expect(warn).toHaveBeenCalledWith(
        'Failed to re-apply label source after prune; will retry next run',
        expect.objectContaining({ filePath: survivor })
      );

      // The tracked mtime must be cleared so the next run cannot skip the file.
      const tracked = retryDb
        .prepare(`SELECT file_mtime FROM ax_label_sources WHERE source_file = ?`)
        .get(survivor) as { file_mtime: number };
      expect(tracked.file_mtime).toBe(0);

      await buildIndex(retryDb, duplicateRoot, false);

      const row = retryDb.prepare(`SELECT s.source_file FROM ax_labels l JOIN ax_label_sources s ON s.id = l.source_id WHERE l.label_id = ?`).get('SYS1') as {
        source_file: string;
      };
      expect(row?.source_file).toBe(survivor);
    } finally {
      warn.mockRestore();
      retryDb.close();
      fs.rmSync(duplicateRoot, { recursive: true, force: true });
    }
  });

  it('prunes label source tracking for removed empty label files', async () => {
    const emptyRoot = fs.mkdtempSync(path.join(testDir, '.tmp-empty-label-'));
    const labelDir = path.join(emptyRoot, 'TestPackage', 'TestModel', 'AxLabelFile', 'LabelResources', 'en-US');
    const classDir = path.join(emptyRoot, 'TestPackage', 'TestModel', 'AxClass');
    fs.mkdirSync(labelDir, { recursive: true });
    fs.mkdirSync(classDir, { recursive: true });
    const labelPath = path.join(labelDir, 'Empty.en-US.label.txt');
    fs.writeFileSync(labelPath, '# no parseable labels\n');
    fs.copyFileSync(path.join(fixturesDir, 'AxClassSample.xml'), path.join(classDir, 'SampleClass.xml'));
    const emptyDb = openDb(':memory:');

    try {
      await buildIndex(emptyDb, emptyRoot, true);
      expect(emptyDb.prepare(`SELECT COUNT(*) as count FROM ax_label_sources`).get()).toEqual({ count: 1 });
      fs.rmSync(labelPath);
      await buildIndex(emptyDb, emptyRoot, false);
      expect(emptyDb.prepare(`SELECT COUNT(*) as count FROM ax_label_sources`).get()).toEqual({ count: 0 });
    } finally {
      emptyDb.close();
      fs.rmSync(emptyRoot, { recursive: true, force: true });
    }
  });
});

describe('raw XML storage options', () => {
  let db: Database;
  let root: string;
  let previousStoreRawXml: string | undefined;

  beforeEach(async () => {
    previousStoreRawXml = process.env.D365_INDEX_STORE_RAW_XML;
    process.env.D365_INDEX_STORE_RAW_XML = '0';
    root = fs.mkdtempSync(path.join(testDir, '.tmp-rawxml-'));
    stagePackages(root);
    setSourceFileReads(true, root);
    db = openDb(':memory:');
    await buildIndex(db, root, true);
  });

  afterEach(() => {
    if (previousStoreRawXml === undefined) {
      delete process.env.D365_INDEX_STORE_RAW_XML;
    } else {
      process.env.D365_INDEX_STORE_RAW_XML = previousStoreRawXml;
    }
    db.close();
    setSourceFileReads(false);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('can omit raw_xml and read get_element_xml from the source file', async () => {
    const table = getObjectByName(db, 'SampleTable', 'Table')!;
    expect(table.raw_xml).toBeNull();

    const tools = collectMetadataTools(db);
    const getElementXml = tools.get('get_element_xml');
    if (!getElementXml) throw new Error('get_element_xml was not registered');

    const result = await getElementXml({ name: 'SampleTable', type: 'Table' });
    expect(result.content[0].text).toContain('<AxTable');
    expect(result.content[0].text).toContain('<Name>AccountNum</Name>');
  });

  it('reports a clear message when raw_xml is omitted and the source file is gone', async () => {
    const tablePath = path.join(root, 'TestPackage', 'TestModel', 'AxTable', 'SampleTable.xml');
    fs.rmSync(tablePath);

    const tools = collectMetadataTools(db);
    const getElementXml = tools.get('get_element_xml');
    if (!getElementXml) throw new Error('get_element_xml was not registered');

    const result = await getElementXml({ name: 'SampleTable', type: 'Table' });
    expect(result.content[0].text).toContain('Raw XML for Table SampleTable is not stored in the index');
    expect(result.content[0].text).toContain(tablePath);
  });

  it('keeps Chain of Command target validation safe when raw_xml is omitted', () => {
    const classPath = path.join(root, 'TestPackage', 'TestModel', 'AxClass', 'MyExtension.xml');
    fs.writeFileSync(
      classPath,
      '<AxClass><Name>MyExtension</Name><Source>[ExtensionOf(classStr(SalesLineType))] class MyExtension {}</Source></AxClass>'
    );

    return buildIndex(db, root, false).then(() => {
      expect(getObjectByName(db, 'MyExtension', 'Class')?.raw_xml).toBeNull();
      expect(validateCoCTarget(db, 'MyExtension')).toMatchObject({
        ok: false,
        error: expect.stringContaining('already an extension class'),
      });
    });
  });
});

describe('upgrade path from a pre-existing populated index', () => {
  let root: string;
  let workDir: string;
  let dbPath: string;
  let previousStoreRawXml: string | undefined;

  beforeEach(async () => {
    previousStoreRawXml = process.env.D365_INDEX_STORE_RAW_XML;
    delete process.env.D365_INDEX_STORE_RAW_XML;

    root = fs.mkdtempSync(path.join(testDir, '.tmp-upgrade-'));
    workDir = fs.mkdtempSync(path.join(testDir, '.tmp-upgradedb-'));
    dbPath = path.join(workDir, 'd365_index.db');
    stagePackages(root);

    // Populate a database the way the previous release did: raw_xml stored and
    // no label-source tracking table at all.
    const seedDb = openDb(dbPath);
    await buildIndex(seedDb, root, true);
    seedDb.close();

    const rawDb = new SqliteDatabase(dbPath);
    rawDb.exec(`DROP TABLE IF EXISTS ax_label_sources`);
    rawDb.close();
  });

  afterEach(() => {
    if (previousStoreRawXml === undefined) {
      delete process.env.D365_INDEX_STORE_RAW_XML;
    } else {
      process.env.D365_INDEX_STORE_RAW_XML = previousStoreRawXml;
    }
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(workDir, { recursive: true, force: true });
  });

  it('reopens an old populated database without error or data loss', () => {
    const db = openDb(dbPath);
    try {
      expect(getIndexStats(db).totalObjects).toBe(7);
      expect(getIndexStats(db).totalLabels).toBe(2);
    } finally {
      db.close();
    }
  });

  it('skips unchanged objects and only catches up labels on the first upgraded run', async () => {
    process.env.D365_INDEX_STORE_RAW_XML = '0';
    const db = openDb(dbPath);
    try {
      const stats = await buildIndex(db, root, false);

      // Every AOT object is untouched on disk, so none may be re-parsed.
      expect(stats.added).toBe(0);
      expect(stats.skipped).toBe(7);
      // Only the label file is reprocessed, because ax_label_sources starts empty.
      expect(stats.updated).toBe(1);
      expect(stats.deleted).toBe(0);
    } finally {
      db.close();
    }
  });

  it('keeps raw_xml already stored for objects that were skipped', async () => {
    process.env.D365_INDEX_STORE_RAW_XML = '0';
    const db = openDb(dbPath);
    try {
      await buildIndex(db, root, false);

      const table = getObjectByName(db, 'SampleTable', 'Table')!;
      expect(table.raw_xml).toBeTruthy();
      expect(table.raw_xml).toContain('<AxTable');

      // Delete the source file to prove get_element_xml served raw_xml and never
      // needed the on-disk fallback for these pre-existing rows.
      fs.rmSync(path.join(root, 'TestPackage', 'TestModel', 'AxTable', 'SampleTable.xml'));

      const getElementXml = collectMetadataTools(db).get('get_element_xml');
      if (!getElementXml) throw new Error('get_element_xml was not registered');
      const result = await getElementXml({ name: 'SampleTable', type: 'Table' });
      expect(result.content[0].text).toContain('<AxTable');
    } finally {
      db.close();
    }
  });

  it('settles into a fully skipped run with no FTS rebuild after the label catch-up', async () => {
    const db = openDb(dbPath);
    try {
      await buildIndex(db, root, false);

      const infoSpy = vi.spyOn(logger, 'info');
      const stats = await buildIndex(db, root, false);

      expect(stats.skipped).toBe(8);
      expect(stats.added).toBe(0);
      expect(stats.updated).toBe(0);
      expect(infoSpy.mock.calls.some(([msg]) => msg === 'Rebuilding FTS index')).toBe(false);
      expect(
        infoSpy.mock.calls.some(([msg]) => msg === 'Skipping FTS rebuild; changed rows were updated in place')
      ).toBe(true);
      infoSpy.mockRestore();

      // Labels survived the catch-up and remain searchable.
      expect(getIndexStats(db).totalLabels).toBe(2);
    } finally {
      db.close();
    }
  });
});

describe('prune guard: partially available packages directory', () => {
  const dbs: Database[] = [];
  const roots: string[] = [];

  function stageClasses(names: string[]): string {
    const root = fs.mkdtempSync(path.join(testDir, '.tmp-partial-'));
    roots.push(root);
    const dir = path.join(root, 'TestPackage', 'TestModel', 'AxClass');
    fs.mkdirSync(dir, { recursive: true });
    for (const name of names) {
      fs.copyFileSync(path.join(fixturesDir, 'AxClassSample.xml'), path.join(dir, `${name}.xml`));
    }
    return root;
  }

  function openTracked(): Database {
    const db = openDb(':memory:');
    dbs.push(db);
    return db;
  }

  afterEach(() => {
    for (const db of dbs.splice(0)) db.close();
    for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
  });

  it('does not prune when only a fraction of the indexed objects is present', async () => {
    const root = stageClasses(['ClassA', 'ClassB', 'ClassC']);
    const db = openTracked();
    await buildIndex(db, root, true);
    expect(getIndexStats(db).totalObjects).toBe(3);

    const dir = path.join(root, 'TestPackage', 'TestModel', 'AxClass');
    fs.rmSync(path.join(dir, 'ClassB.xml'));
    fs.rmSync(path.join(dir, 'ClassC.xml'));
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      const stats = await buildIndex(db, root, false);
      expect(stats.deleted).toBe(0);
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('Pruning skipped: only 1 of 3 existing objects overlap'),
        expect.anything()
      );
    } finally {
      warn.mockRestore();
    }

    expect(getIndexStats(db).totalObjects).toBe(3);
    expect(getObjectByName(db, 'ClassB', 'Class')).not.toBeNull();
    expect(getObjectByName(db, 'ClassC', 'Class')).not.toBeNull();
  });

  it('prunes when the scan still covers at least half of the indexed objects', async () => {
    const root = stageClasses(['ClassA', 'ClassB', 'ClassC']);
    const db = openTracked();
    await buildIndex(db, root, true);

    fs.rmSync(path.join(root, 'TestPackage', 'TestModel', 'AxClass', 'ClassC.xml'));
    const stats = await buildIndex(db, root, false);

    expect(stats.deleted).toBe(1);
    expect(getObjectByName(db, 'ClassC', 'Class')).toBeNull();
    expect(getObjectByName(db, 'ClassA', 'Class')).not.toBeNull();
    expect(getObjectByName(db, 'ClassB', 'Class')).not.toBeNull();
  });

  it('skips pruning when a disjoint scan of similar size does not overlap the existing objects', async () => {
    const original = stageClasses(['ClassA', 'ClassB', 'ClassC']);
    const db = openTracked();
    await buildIndex(db, original, true);
    expect(getIndexStats(db).totalObjects).toBe(3);

    // Disjoint tree: 2 new objects but 0 overlap vs 3 previously indexed => prune skipped.
    const replacement = stageClasses(['ClassD', 'ClassE']);
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      const stats = await buildIndex(db, replacement, false);
      expect(stats.deleted).toBe(0);
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('Pruning skipped: only 0 of 3 existing objects overlap'),
        expect.anything()
      );
    } finally {
      warn.mockRestore();
    }

    expect(getObjectByName(db, 'ClassA', 'Class')).not.toBeNull();
    expect(getObjectByName(db, 'ClassB', 'Class')).not.toBeNull();
    expect(getObjectByName(db, 'ClassC', 'Class')).not.toBeNull();
    expect(getIndexStats(db).totalObjects).toBe(5);
  });

  it('prunes the missing object when the scan overlaps two of three indexed objects', async () => {
    const root = stageClasses(['ClassA', 'ClassB', 'ClassC']);
    const db = openTracked();
    await buildIndex(db, root, true);
    expect(getIndexStats(db).totalObjects).toBe(3);

    // Keep ClassA/ClassB (overlap 2 >= 1.5), drop ClassC, add a brand new file.
    const dir = path.join(root, 'TestPackage', 'TestModel', 'AxClass');
    fs.rmSync(path.join(dir, 'ClassC.xml'));
    fs.copyFileSync(path.join(fixturesDir, 'AxClassSample.xml'), path.join(dir, 'ClassD.xml'));

    const stats = await buildIndex(db, root, false);

    expect(stats.deleted).toBe(1);
    expect(getObjectByName(db, 'ClassC', 'Class')).toBeNull();
    expect(getObjectByName(db, 'ClassA', 'Class')).not.toBeNull();
    expect(getObjectByName(db, 'ClassB', 'Class')).not.toBeNull();
    expect(getObjectByName(db, 'ClassD', 'Class')).not.toBeNull();
    expect(getIndexStats(db).totalObjects).toBe(3);
  });

  it('prunes despite the magnitude guard when D365_BYPASS_PRUNE_GUARD=1', async () => {
    const original = stageClasses(['ClassA', 'ClassB', 'ClassC']);
    const db = openTracked();
    await buildIndex(db, original, true);

    const replacement = stageClasses(['ClassD']);
    process.env.D365_BYPASS_PRUNE_GUARD = '1';
    try {
      const stats = await buildIndex(db, replacement, false);
      expect(stats.deleted).toBe(3);
    } finally {
      delete process.env.D365_BYPASS_PRUNE_GUARD;
    }

    expect(getObjectByName(db, 'ClassA', 'Class')).toBeNull();
    expect(getObjectByName(db, 'ClassD', 'Class')).not.toBeNull();
  });
});

describe('Label files in the Visual Studio layout', () => {
  let labelRoot: string;
  let labelDb: Database;

  beforeEach(() => {
    labelRoot = fs.mkdtempSync(path.join(testDir, '.tmp-label-layout-'));
    const resources = path.join(labelRoot, 'TestPackage', 'TestModel', 'AxLabelFile', 'LabelResources');
    fs.mkdirSync(path.join(resources, 'en-US'), { recursive: true });
    fs.mkdirSync(path.join(resources, 'de'), { recursive: true });
    fs.writeFileSync(path.join(resources, 'en-US', 'MyLabels.en-US.label.txt'), '﻿Greeting=Hello\r\n ;Shown on the start page\r\n');
    fs.writeFileSync(path.join(resources, 'de', 'MyLabels.de.label.txt'), 'Greeting=Hallo\n');
    fs.writeFileSync(path.join(resources, 'en-US', 'SYS.en-US.label.txt'), '@SYS1=Account\n');
    labelDb = openDb(':memory:');
  });

  afterEach(() => {
    labelDb.close();
    fs.rmSync(labelRoot, { recursive: true, force: true });
  });

  it('stores labels under the ids code references, per language', async () => {
    await buildIndex(labelDb, labelRoot, true);

    expect(resolveLabelByLanguage(labelDb, '@MyLabels:Greeting', 'en-US')?.value).toBe('Hello');
    expect(resolveLabelByLanguage(labelDb, '@MyLabels:Greeting', 'de')?.value).toBe('Hallo');
    expect(resolveLabelByLanguage(labelDb, '@SYS1', 'en-us')?.value).toBe('Account');
    expect(getIndexStats(labelDb).totalLabels).toBe(3);
  });

  it('re-reads every label file when the index was built before label ids were namespaced', async () => {
    await buildIndex(labelDb, labelRoot, true);
    labelDb.prepare(`UPDATE ax_labels SET label_id = 'Greeting' WHERE label_id = 'MyLabels:Greeting'`).run();
    labelDb.prepare(`INSERT INTO ax_labels (label_id, language, value) VALUES ('Old', 'en-US', 'x')`).run();
    setMeta(labelDb, META_KEYS.schemaVersion, '2');

    await buildIndex(labelDb, labelRoot, false);

    const ids = (labelDb.prepare(`SELECT label_id FROM ax_labels ORDER BY label_id, language`).all() as { label_id: string }[])
      .map((r) => r.label_id);
    expect(ids).toEqual(['MyLabels:Greeting', 'MyLabels:Greeting', 'SYS1']);
    expect(getMeta(labelDb, META_KEYS.schemaVersion)).toBe('3');
  });
  it('keeps a label another file declares when the owning file stops declaring it', async () => {
    const resources = path.join(labelRoot, 'TestPackage', 'TestModel', 'AxLabelFile', 'LabelResources', 'en-US');
    const first = path.join(resources, 'A.en-US.label.txt');
    const second = path.join(resources, 'B.en-US.label.txt');
    fs.writeFileSync(first, '@L1=From A\n@L2=Only A\n');
    fs.writeFileSync(second, '@L1=From B\n');
    await buildIndex(labelDb, labelRoot, true);
    const owner = (labelDb.prepare(`SELECT s.source_file FROM ax_labels l JOIN ax_label_sources s ON s.id = l.source_id WHERE l.label_id = 'L1'`).get() as { source_file: string }).source_file;
    const other = owner === first ? second : first;
    const later = new Date(Date.now() + 60_000);
    fs.writeFileSync(owner, owner === first ? '@L2=Only A\n' : '\n');
    fs.utimesSync(owner, later, later);

    await buildIndex(labelDb, labelRoot, false);

    const row = labelDb.prepare(`SELECT s.source_file FROM ax_labels l JOIN ax_label_sources s ON s.id = l.source_id WHERE l.label_id = 'L1'`).get() as { source_file: string } | undefined;
    expect(row?.source_file).toBe(other);
  });
});

describe('Incremental runs', () => {
  let incRoot: string;
  let incDb: Database;

  beforeEach(() => {
    incRoot = fs.mkdtempSync(path.join(testDir, '.tmp-incremental-'));
    const classDir = path.join(incRoot, 'TestPackage', 'TestModel', 'AxClass');
    fs.mkdirSync(classDir, { recursive: true });
    fs.copyFileSync(path.join(fixturesDir, 'AxClassSample.xml'), path.join(classDir, 'SampleClass.xml'));
    incDb = openDb(':memory:');
  });

  afterEach(() => {
    incDb.close();
    fs.rmSync(incRoot, { recursive: true, force: true });
  });

  it('rebuilds search after a run that stopped before its FTS rebuild', async () => {
    await buildIndex(incDb, incRoot, true);
    const ftsHits = () => incDb.prepare(`SELECT COUNT(*) AS n FROM ax_fts WHERE ax_fts MATCH '"SampleClass"'`).get();
    // What a crashed run leaves: committed rows the FTS table does not know, and the pending flag.
    incDb.exec(`INSERT INTO ax_fts(ax_fts) VALUES('delete-all')`);
    setMeta(incDb, META_KEYS.ftsPending, '1');
    expect(ftsHits()).toEqual({ n: 0 });

    const stats = await buildIndex(incDb, incRoot, false);

    expect(stats.skipped).toBe(1);
    expect(ftsHits()).toEqual({ n: 1 });
    expect(getMeta(incDb, META_KEYS.ftsPending)).toBe('0');
  });

  it('keeps both search indexes current through adds, edits and deletes without a rebuild', async () => {
    const classDir = path.join(incRoot, 'TestPackage', 'TestModel', 'AxClass');
    const labelDir = path.join(incRoot, 'TestPackage', 'TestModel', 'AxLabelFile', 'LabelResources', 'en-US');
    const labelFile = path.join(labelDir, 'Inc.en-US.label.txt');
    fs.copyFileSync(path.join(fixturesDir, 'AxClassSample.xml'), path.join(classDir, 'KeptClass.xml'));
    fs.copyFileSync(path.join(fixturesDir, 'AxClassSample.xml'), path.join(classDir, 'GoneClass.xml'));
    fs.mkdirSync(labelDir, { recursive: true });
    fs.writeFileSync(labelFile, 'Greeting=Hello there\n');
    await buildIndex(incDb, incRoot, true);

    fs.rmSync(path.join(classDir, 'GoneClass.xml'));
    fs.copyFileSync(path.join(fixturesDir, 'AxClassSample.xml'), path.join(classDir, 'AddedClass.xml'));
    fs.writeFileSync(labelFile, 'Greeting=Goodbye now\n');
    const later = new Date(Date.now() + 5000);
    fs.utimesSync(labelFile, later, later);

    const info = vi.spyOn(logger, 'info').mockImplementation(() => {});
    try {
      const stats = await buildIndex(incDb, incRoot, false);
      expect(stats).toMatchObject({ added: 1, updated: 1, deleted: 1 });
      expect(info).not.toHaveBeenCalledWith('Rebuilding FTS index', expect.anything());
    } finally {
      info.mockRestore();
    }

    const objectHits = (name: string) =>
      (incDb.prepare(`SELECT COUNT(*) AS n FROM ax_fts WHERE ax_fts MATCH ?`).get(`"${name}"`) as { n: number }).n;
    const labelHits = (word: string) =>
      (incDb.prepare(`SELECT COUNT(*) AS n FROM ax_labels_fts WHERE ax_labels_fts MATCH ?`).get(word) as { n: number }).n;
    expect(objectHits('AddedClass')).toBe(1);
    expect(objectHits('KeptClass')).toBe(1);
    expect(objectHits('GoneClass')).toBe(0);
    expect(labelHits('Goodbye')).toBe(1);
    expect(labelHits('Hello')).toBe(0);
    // Throws when an external-content FTS table disagrees with its content table.
    incDb.exec(`INSERT INTO ax_fts(ax_fts, rank) VALUES('integrity-check', 1)`);
    incDb.exec(`INSERT INTO ax_labels_fts(ax_labels_fts, rank) VALUES('integrity-check', 1)`);
  });

  it('keeps the other files of a batch when one fails to parse', async () => {
    const classDir = path.join(incRoot, 'TestPackage', 'TestModel', 'AxClass');
    for (let i = 0; i < 5; i++) {
      fs.copyFileSync(path.join(fixturesDir, 'AxClassSample.xml'), path.join(classDir, `Good${i}.xml`));
    }
    fs.writeFileSync(path.join(classDir, 'Broken.xml'), '<AxClass><Name>Broken</Name');

    const stats = await buildIndex(incDb, incRoot, true);

    expect(stats.errors).toBe(1);
    expect(stats.added).toBe(6);
    expect(getObjectByName(incDb, 'Good4', 'Class')).not.toBeNull();
    expect(getObjectByName(incDb, 'Broken', 'Class')).toBeNull();
    expect(incDb.isTransaction).toBe(false);
  });

  it('retries an unchanged XML file after a failed forced read and keeps its previous rows', async () => {
    const options = { indexWorkers: 0 };
    await buildIndex(incDb, incRoot, true, options);
    const open = vi.spyOn(fsp, 'open').mockRejectedValueOnce(new Error('temporary read failure'));
    try {
      const failed = await buildIndex(incDb, incRoot, true, options);
      expect(failed.errors).toBe(1);
      expect(incDb.prepare("SELECT file_mtime FROM ax_objects WHERE name = 'SampleClass'").get()).toEqual({ file_mtime: -1 });
    } finally {
      open.mockRestore();
    }
    const retried = await buildIndex(incDb, incRoot, false, options);
    expect(retried.updated).toBe(1);
    expect(retried.errors).toBe(0);
    expect((await buildIndex(incDb, incRoot, false, options)).skipped).toBe(1);
  });

  it('re-reads a file restored with an older modification time', async () => {
    const file = path.join(incRoot, 'TestPackage', 'TestModel', 'AxClass', 'SampleClass.xml');
    await buildIndex(incDb, incRoot, true);
    const earlier = new Date(Date.now() - 3600 * 1000);
    fs.utimesSync(file, earlier, earlier);

    const stats = await buildIndex(incDb, incRoot, false);

    expect(stats.updated).toBe(1);
  });
});

describe('buildIndex progress', () => {
  let progressRoot: string;
  let progressDb: Database;

  beforeEach(() => {
    progressRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'd365-index-progress-'));
    stagePackages(progressRoot);
    progressDb = openDb(':memory:');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    progressDb.close();
    fs.rmSync(progressRoot, { recursive: true, force: true });
  });

  /** Adds `count` more class files so the scan passes the 500-file log interval. */
  function addClassFiles(count: number): void {
    const classDir = path.join(progressRoot, 'TestPackage', 'TestModel', 'AxClass');
    for (let i = 0; i < count; i++) {
      fs.copyFileSync(path.join(fixturesDir, 'AxClassSample.xml'), path.join(classDir, `Bulk${i}.xml`));
    }
  }

  it('reports the start, every scanned file and one finish, even for a tiny tree', async () => {
    const calls: IndexProgress[] = [];

    const stats = await buildIndex(progressDb, progressRoot, true, { onProgress: (progress) => calls.push({ ...progress }) });

    expect(stats.total).toBeGreaterThan(0);
    expect(calls[0]).toEqual({ files: 0, done: false });
    expect(calls[calls.length - 1]).toEqual({ files: stats.total, done: true });
    expect(calls.filter((call) => call.done)).toHaveLength(1);
    for (let i = 1; i < calls.length; i++) {
      expect(calls[i].files).toBeGreaterThanOrEqual(calls[i - 1].files);
    }
    expect(calls).toHaveLength(stats.total + 2);
  });

  it('reports an empty scan with a start and a finish', async () => {
    const emptyRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'd365-index-progress-empty-'));
    const calls: IndexProgress[] = [];
    try {
      const stats = await buildIndex(progressDb, emptyRoot, false, { onProgress: (progress) => calls.push({ ...progress }) });

      expect(stats.total).toBe(0);
      expect(calls).toEqual([
        { files: 0, done: false },
        { files: 0, done: true },
      ]);
    } finally {
      fs.rmSync(emptyRoot, { recursive: true, force: true });
    }
  });

  it('still honours the scan options passed alongside the callback', async () => {
    const calls: IndexProgress[] = [];

    const stats = await buildIndex(progressDb, progressRoot, true, {
      confined: true,
      onProgress: (progress) => calls.push({ ...progress }),
    });

    expect(stats.added).toBe(7);
    expect(calls[calls.length - 1]).toEqual({ files: stats.total, done: true });
  });

  it.each([
    ['before the scan', (progress: IndexProgress) => progress.files === 0 && !progress.done],
    ['in the middle of the scan', (progress: IndexProgress) => progress.files === 3],
    ['after the scan', (progress: IndexProgress) => progress.done],
  ])('finishes a complete index when the callback throws %s', async (_when, shouldThrow) => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const calls: IndexProgress[] = [];

    const stats = await buildIndex(progressDb, progressRoot, true, {
      onProgress: (progress) => {
        calls.push({ ...progress });
        if (shouldThrow(progress)) throw new Error('renderer broke');
      },
    });

    expect(stats.added).toBe(7);
    expect(stats.errors).toBe(0);
    expect(getMeta(progressDb, META_KEYS.ftsPending)).toBe('0');
    expect(progressDb.isTransaction).toBe(false);
    // The FTS triggers were dropped for the rebuild and put back after it.
    const triggers = progressDb.prepare(`SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'trigger'`).get() as { n: number };
    expect(triggers.n).toBeGreaterThan(0);
    expect((searchSymbols(progressDb, 'SampleClass') as { name: string }[]).map((row) => row.name)).toContain('SampleClass');
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('Progress callback failed'),
      expect.objectContaining({ error: 'renderer broke' })
    );
    // The call that threw is the last one made.
    expect(calls.filter(shouldThrow)).toHaveLength(1);
    expect(shouldThrow(calls[calls.length - 1])).toBe(true);
  });

  it('survives a callback that returns a rejected promise', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const onProgress = vi.fn(async () => {
      throw new Error('async renderer broke');
    });

    const stats = await buildIndex(progressDb, progressRoot, true, { onProgress });

    expect(stats.added).toBe(7);
    expect(getMeta(progressDb, META_KEYS.ftsPending)).toBe('0');
    expect(onProgress).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('Progress callback failed'),
      expect.objectContaining({ error: 'async renderer broke' })
    );
  });

  it('leaves the structured progress log to the callback when one is set', async () => {
    addClassFiles(600);
    const info = vi.spyOn(logger, 'info').mockImplementation(() => {});

    await buildIndex(progressDb, progressRoot, true, { onProgress: () => {} });
    expect(info).not.toHaveBeenCalledWith('Indexing progress', expect.anything());

    info.mockClear();
    await buildIndex(progressDb, progressRoot, true);
    expect(info).toHaveBeenCalledWith('Indexing progress', { files: 500 });
  });
});
