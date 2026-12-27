import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { prepareBundleCommand } from '../src/cli/prepare-bundle-command.js';
import { createArtifactBundle, validateArtifactBundle, type CreateArtifactBundleOptions } from '../src/indexer/artifactBundle.js';
import { ARTIFACT_DATABASE_FILE } from '../src/indexer/artifactContract.js';
import {
  LocalArtifactPublisher,
  resolveAcquisitionPolicy,
  runAcquisitionWorker,
  type AcquisitionRunContext,
} from '../src/indexer/acquisitionWorker.js';
import { DEFAULT_REQUIRED_CAPABILITIES } from '../src/indexer/capabilityCoverage.js';
import { INDEX_SCHEMA_VERSION, openDbReadOnly } from '../src/indexer/db.js';
import { getUsageSnapshotStatus } from '../src/indexer/xrefUsage.js';
import { prepareArtifactBackedIndex } from '../src/server/artifactStartup.js';
import { VERSION } from '../src/version.js';
import type { XrefSqlClient } from '../src/indexer/xrefSql.js';

const fixturesDir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
const APP_VERSION = '10.0.2645.124';
const ACQUIRED_AT = '2025-10-04T05:30:00.1234567Z';

let root: string;
let packagesDir: string;
let sourcesFile: string;
let dbPath: string;
let optionsFile: string;
let stdout: string[];
let stderr: string[];

/** A tiny UDE layout: `<cache root>/<application version>/PackagesLocalDirectory/<Package>/<Model>/<AxType>`. */
function stagePackages(directory: string): void {
  const layout: [string, string, string][] = [
    ['AxTable', 'AxTableSample.xml', 'SampleTable'],
    ['AxClass', 'AxClassSample.xml', 'SampleClass'],
    ['AxForm', 'AxFormSample.xml', 'SampleForm'],
    ['AxSecurityRole', 'AxSecurityRoleSample.xml', 'SampleClerkRole'],
    ['AxSecurityDuty', 'AxSecurityDutySample.xml', 'SampleMaintainDuty'],
    ['AxSecurityPrivilege', 'AxSecurityPrivilegeSample.xml', 'SampleEntityView'],
    ['AxMenuItemDisplay', 'AxMenuItemDisplaySample.xml', 'SampleMenuItem'],
  ];
  for (const [typeDir, fixture, name] of layout) {
    const dir = path.join(directory, 'TestPackage', 'TestModel', typeDir);
    fs.mkdirSync(dir, { recursive: true });
    fs.copyFileSync(path.join(fixturesDir, fixture), path.join(dir, `${name}.xml`));
  }
  const labelDir = path.join(directory, 'TestPackage', 'TestModel', 'AxLabelFile', 'LabelResources', 'en-US');
  fs.mkdirSync(labelDir, { recursive: true });
  fs.writeFileSync(path.join(labelDir, 'SampleLabels.en-US.label.txt'), 'Account=Account\nAmount=Amount\n');
}

function acquiredFile(fileName: string, hashCharacter: string, bytes: number) {
  return { fileName, sha256: hashCharacter.repeat(64), bytes, acquiredAt: ACQUIRED_AT };
}

function sourcesDocument(packagesLocalDirectory = packagesDir): Record<string, unknown> {
  return {
    schemaVersion: 1,
    applicationVersion: APP_VERSION,
    dataverseEnvironmentUri: 'https://contoso.crm.dynamics.com/',
    packagesLocalDirectory,
    sources: {
      systemmetadata: acquiredFile('systemmetadata.zip', 'A', 4_000_000_000),
      finopsvsix22: acquiredFile('FinOps22.vsix', 'b', 2_000),
      crossreference: acquiredFile('DYNAMICSXREFDB.bak', 'C', 3_000),
    },
  };
}

/** Writes `sources.json` the way Windows PowerShell 5.1 does: UTF-8 with a BOM. */
function writeSources(document: Record<string, unknown>, file = sourcesFile): void {
  fs.writeFileSync(file, `﻿${JSON.stringify(document, null, 2)}`, 'utf8');
}

function readOptions(file = optionsFile): CreateArtifactBundleOptions {
  return JSON.parse(fs.readFileSync(file, 'utf8')) as CreateArtifactBundleOptions;
}

function prepare(releaseId?: string): Promise<number> {
  return prepareBundleCommand({ sources: sourcesFile, dbPath, bundleOptions: optionsFile, releaseId });
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'd365-prepare-bundle-'));
  packagesDir = path.join(root, 'cache', APP_VERSION, 'PackagesLocalDirectory');
  stagePackages(packagesDir);
  sourcesFile = path.join(root, 'sources.json');
  dbPath = path.join(root, 'candidate', 'd365_index.db');
  optionsFile = path.join(root, 'bundle-options.json');
  stdout = [];
  stderr = [];
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => void stdout.push(args.join(' ')));
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => void stderr.push(args.join(' ')));
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('prepare-bundle', () => {
  it('indexes the acquired PackagesLocalDirectory and writes bundle options the producer accepts', async () => {
    const document = sourcesDocument();
    // Further downloads may be listed; they are not bundle provenance.
    (document.sources as Record<string, unknown>).finopsvsix = acquiredFile('FinOps.vsix', 'd', 1_000);
    writeSources(document);

    expect(await prepare()).toBe(0);

    expect(stdout).toHaveLength(1);
    expect(JSON.parse(stdout[0])).toEqual({
      applicationVersion: APP_VERSION,
      objects: 7,
      releaseId: `ude-${APP_VERSION}`,
      bundleOptionsFile: optionsFile,
    });
    expect(fs.readFileSync(optionsFile)[0]).toBe('{'.charCodeAt(0));
    const options = readOptions();
    const source = (sourceId: string, hashCharacter: string, bytes: number) => ({
      sourceId,
      version: APP_VERSION,
      acquiredAt: '2025-10-04T05:30:00.123Z',
      sha256: hashCharacter.repeat(64),
      bytes,
    });
    expect(options).toEqual({
      applicationVersion: APP_VERSION,
      sdkVersion: APP_VERSION,
      releaseId: `ude-${APP_VERSION}`,
      generatorVersion: VERSION,
      minimumServerVersion: VERSION,
      maximumServerVersion: VERSION,
      requiredCapabilities: [...DEFAULT_REQUIRED_CAPABILITIES],
      capabilities: expect.any(Object),
      provenance: {
        packagesLocalDirectory: source('systemmetadata', 'a', 4_000_000_000),
        vsixAssets: [source('finopsvsix22', 'b', 2_000)],
        dbrefx: source('crossreference', 'c', 3_000),
        optionalInputs: [],
      },
      relativePathsRoot: packagesDir,
      integrityCheck: true,
    });
    expect(options.capabilities.codeMetadata).toMatchObject({ completeness: 'partial', itemCount: 1 });
    expect(options.capabilities.labelsResources).toMatchObject({ completeness: 'partial', itemCount: 2 });
    expect(options.capabilities.securityGraphs).toMatchObject({ completeness: 'partial', itemCount: 4 });
    expect(options.capabilities.reports.completeness).toBe('absent');

    const bundle = createArtifactBundle(dbPath, path.join(root, 'store'), options);
    expect(validateArtifactBundle(bundle.directory, resolveAcquisitionPolicy()).manifest.d365).toEqual({
      applicationVersion: APP_VERSION,
      sdkVersion: APP_VERSION,
      releaseId: `ude-${APP_VERSION}`,
    });
    const bundled = openDbReadOnly(path.join(bundle.directory, ARTIFACT_DATABASE_FILE));
    const paths = bundled.prepare('SELECT file_path FROM ax_objects').all() as { file_path: string }[];
    const labels = bundled.prepare('SELECT label_id, source_id FROM ax_labels').all() as { source_id: number }[];
    const labelSources = bundled.prepare('SELECT source_file FROM ax_label_sources').all() as { source_file: string }[];
    const usageStatus = getUsageSnapshotStatus(bundled);
    const labelPathIndex = bundled.prepare(`SELECT 1 FROM sqlite_master WHERE name = 'idx_ax_labels_source_id'`).get();
    const journalMode = bundled.prepare('PRAGMA journal_mode').get() as { journal_mode: string };
    bundled.close();
    expect(paths.every((row) => row.file_path.startsWith(`TestPackage${path.sep}`))).toBe(true);
    // Label rows drop the build-only id of their file; the per-file sources keep a relative one.
    expect(labels).toHaveLength(2);
    expect(labels.every((row) => row.source_id === 0)).toBe(true);
    expect(usageStatus).toMatchObject({ status: 'not-imported' });
    expect(labelPathIndex).toBeUndefined();
    expect(labelSources.length).toBeGreaterThan(0);
    expect(labelSources.every((row) => row.source_file.startsWith(`TestPackage${path.sep}`))).toBe(true);
    expect(journalMode.journal_mode).toBe('delete');
    expect(fs.readdirSync(bundle.directory).some((name) => name.endsWith('.normalizing'))).toBe(false);
  });

  it('feeds a full acquisition run that the API accepts with its default required capabilities', async () => {
    const storeRoot = path.join(root, 'published');
    const status = await runAcquisitionWorker(
      {
        runsRoot: path.join(root, 'runs'),
        runId: 'ude-first-run',
        sourceDatabase: 'candidate/d365_index.db',
        bundleOptionsFile: 'bundle-options.json',
        acquire: [{ name: 'acquire-ude-assets', executable: 'unused' }],
        build: [{ name: 'prepare-bundle', executable: 'unused' }],
        timeoutMs: 60_000,
      },
      new LocalArtifactPublisher(storeRoot),
      {},
      {
        executeCommand: async (command, context: AcquisitionRunContext) => {
          const sources = path.join(context.workDirectory, 'sources.json');
          if (command.name === 'acquire-ude-assets') writeSources(sourcesDocument(), sources);
          if (command.name !== 'prepare-bundle') return;
          const code = await prepareBundleCommand({
            sources,
            dbPath: context.sourceDatabase,
            bundleOptions: context.bundleOptionsFile,
            releaseId: 'service-update-45',
          });
          if (code !== 0) throw new Error(`prepare-bundle exited with ${code}: ${stderr.join('\n')}`);
        },
      }
    );

    expect(status.state).toBe('succeeded');
    const prepared = await prepareArtifactBackedIndex({
      storePath: storeRoot,
      indexDbPath: path.join(root, 'api', 'd365_index.db'),
      serverVersion: VERSION,
      indexSchemaVersion: INDEX_SCHEMA_VERSION,
    });
    expect(prepared.bundle.manifest.bundleId).toBe(status.bundleId);
    expect(prepared.bundle.manifest.d365.releaseId).toBe('service-update-45');
    expect(prepared.bundle.manifest.compatibility.requiredCapabilities).toEqual([...DEFAULT_REQUIRED_CAPABILITIES]);
  });

  it('builds the same index in memory and writes the database file once at the end', async () => {
    writeSources(sourcesDocument());
    expect(await prepareBundleCommand({ sources: sourcesFile, dbPath, bundleOptions: optionsFile })).toBe(0);
    const onDisk = { options: readOptions(), summary: stdout.at(-1) };

    const memoryDb = path.join(root, 'memory', 'd365_index.db');
    const memoryOptions = path.join(root, 'memory', 'bundle-options.json');
    expect(await prepareBundleCommand({ sources: sourcesFile, dbPath: memoryDb, bundleOptions: memoryOptions, inMemory: true })).toBe(0);
    expect(stderr.join('\n')).toContain('(force, in memory)');

    // One file, with no write-ahead log beside it: nothing was written there while indexing.
    expect(fs.readdirSync(path.dirname(memoryDb)).sort()).toEqual(['bundle-options.json', 'd365_index.db']);
    expect(readOptions(memoryOptions)).toEqual(onDisk.options);
    expect(JSON.parse(stdout.at(-1) ?? '{}')).toEqual({ ...JSON.parse(onDisk.summary ?? '{}'), bundleOptionsFile: memoryOptions });

    // Table by table, the rows are the ones the build on disk wrote.
    const rows = (file: string): Record<string, number> => {
      const db = openDbReadOnly(file);
      try {
        const all = db.prepare(`SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name LIKE 'ax\\_%' ESCAPE '\\' ORDER BY name`).all() as { name: string; sql: string }[];
        // A search table keeps its segments in tables of its own (<name>_data, <name>_idx, ...). How many rows those
        // hold depends on the order the files were written in, not on what was indexed.
        const search = all.filter(({ sql }) => /^CREATE VIRTUAL TABLE/i.test(sql)).map(({ name }) => name);
        const tables = all.filter(({ name }) => !search.some((virtual) => name.startsWith(`${virtual}_`)));
        return Object.fromEntries(tables.map(({ name }) => [name, Number((db.prepare(`SELECT COUNT(*) AS n FROM "${name}"`).get() as { n: number }).n)]));
      } finally {
        db.close();
      }
    };
    const counts = rows(memoryDb);
    expect(counts).toEqual(rows(dbPath));
    expect(counts.ax_objects).toBeGreaterThan(0);
    expect(counts.ax_labels).toBeGreaterThan(0);
    expect(counts.ax_fts).toBe(counts.ax_objects);
    expect(counts).not.toHaveProperty('ax_fts_data');

    // The file is a complete index: the bundle producer accepts it.
    // What the bundle step strips from its copy is already gone from the file, so that step has nothing to rewrite.
    const column = (file: string, sql: string): unknown[] => {
      const db = openDbReadOnly(file);
      try {
        return db.prepare(sql).all().map((row) => Object.values(row)[0]);
      } finally {
        db.close();
      }
    };
    const paths = column(memoryDb, 'SELECT file_path FROM ax_objects ORDER BY file_path');
    expect(paths).toContain(path.join('TestPackage', 'TestModel', 'AxTable', 'SampleTable.xml'));
    expect(column(memoryDb, 'SELECT DISTINCT source_id FROM ax_labels')).toEqual([0]);
    expect(column(dbPath, 'SELECT file_path FROM ax_objects ORDER BY file_path')[0]).toContain(packagesDir);

    // The file is a complete index, and the bundle made from it serves the rows a build on disk gives.
    const bundle = createArtifactBundle(memoryDb, path.join(root, 'memory-store'), readOptions(memoryOptions));
    expect(validateArtifactBundle(bundle.directory, resolveAcquisitionPolicy()).manifest.d365.applicationVersion).toBe(APP_VERSION);
    const diskBundle = createArtifactBundle(dbPath, path.join(root, 'disk-store'), onDisk.options);
    const served = (directory: string, sql: string) => column(path.join(directory, ARTIFACT_DATABASE_FILE), sql);
    for (const sql of [
      'SELECT file_path FROM ax_objects ORDER BY file_path',
      `SELECT type || ':' || name FROM ax_objects ORDER BY 1`,
      `SELECT label_id || '=' || value || '@' || source_id FROM ax_labels ORDER BY 1`,
      `SELECT name FROM sqlite_master WHERE type = 'index' ORDER BY name`,
    ]) {
      expect(served(bundle.directory, sql), sql).toEqual(served(diskBundle.directory, sql));
    }
    expect(served(bundle.directory, 'SELECT file_path FROM ax_objects ORDER BY file_path')).toEqual(paths);
  });

  it('refuses to build in memory over an existing database, and leaves it alone', async () => {
    writeSources(sourcesDocument());
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    fs.writeFileSync(dbPath, 'not an index');
    expect(await prepareBundleCommand({ sources: sourcesFile, dbPath, bundleOptions: optionsFile, inMemory: true })).toBe(1);
    expect(fs.readFileSync(dbPath, 'utf8')).toBe('not an index');
    expect(fs.existsSync(optionsFile)).toBe(false);
  });

  it('fails before indexing when the SDK folder does not name the declared version', async () => {
    writeSources({ ...sourcesDocument(), applicationVersion: '10.0.2645.125' });

    expect(await prepare()).toBe(1);

    expect(stderr.join('\n')).toMatch(
      /names application version 10\.0\.2645\.124, but sources\.json declares 10\.0\.2645\.125/
    );
    expect(fs.existsSync(dbPath)).toBe(false);
    expect(fs.existsSync(optionsFile)).toBe(false);
    expect(stdout).toEqual([]);
  });

  it('fails when the SDK folder names no application version', async () => {
    const unversioned = path.join(root, 'AosService', 'PackagesLocalDirectory');
    stagePackages(unversioned);
    writeSources(sourcesDocument(unversioned));

    expect(await prepare()).toBe(1);

    expect(stderr.join('\n')).toMatch(/names application version <none>, but sources\.json declares 10\.0\.2645\.124/);
    expect(fs.existsSync(optionsFile)).toBe(false);
  });

  it('rejects a sources file with a missing source, an unknown key or a malformed entry', async () => {
    const missing = sourcesDocument();
    delete (missing.sources as Record<string, unknown>).crossreference;
    writeSources(missing);
    expect(await prepare()).toBe(1);
    expect(stderr.pop()).toMatch(/sources\.crossreference: /);

    writeSources({ ...sourcesDocument(), clientSecret: 'not-here' });
    expect(await prepare()).toBe(1);
    expect(stderr.pop()).toMatch(/Unrecognized key: "clientSecret"/);

    const malformed = sourcesDocument();
    (malformed.sources as Record<string, unknown>).finopsvsix22 = { ...acquiredFile('x.vsix', 'b', 1), sha256: 'abc' };
    writeSources(malformed);
    expect(await prepare()).toBe(1);
    expect(stderr.pop()).toMatch(/sources\.finopsvsix22\.sha256: /);

    expect(fs.existsSync(dbPath)).toBe(false);
    expect(fs.existsSync(optionsFile)).toBe(false);
  });

  it('refuses to overwrite an existing bundle options file', async () => {
    writeSources(sourcesDocument());
    fs.writeFileSync(optionsFile, 'previous');

    expect(await prepare()).toBe(1);

    expect(stderr.join('\n')).toContain(`Refusing to overwrite the existing bundle options file ${optionsFile}`);
    expect(fs.readFileSync(optionsFile, 'utf8')).toBe('previous');
    expect(fs.existsSync(dbPath)).toBe(false);
  });

  it('refuses to index into an existing database', async () => {
    writeSources(sourcesDocument());
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    fs.writeFileSync(`${dbPath}-wal`, '');

    expect(await prepare()).toBe(1);

    expect(stderr.join('\n')).toContain(`Refusing to reuse the existing index ${dbPath}`);
    expect(fs.existsSync(dbPath)).toBe(false);
    expect(fs.existsSync(optionsFile)).toBe(false);
  });

  it('refuses an SDK without labels or security objects', async () => {
    fs.rmSync(path.join(packagesDir, 'TestPackage', 'TestModel', 'AxLabelFile'), { recursive: true });
    writeSources(sourcesDocument());

    expect(await prepare()).toBe(1);

    expect(stderr.join('\n')).toMatch(/The index has nothing for labelsResources; the PackagesLocalDirectory looks incomplete/);
    expect(fs.existsSync(optionsFile)).toBe(false);
  });

  it('records source files that could not be indexed in the capability notes', async () => {
    // A directory named like a label file cannot be read, like a locked or corrupt file.
    fs.mkdirSync(path.join(packagesDir, 'TestPackage', 'TestModel', 'AxLabelFile', 'LabelResources', 'en-US', 'Broken.en-US.label.txt'));
    writeSources(sourcesDocument());

    expect(await prepare()).toBe(0);

    expect(stderr.join('\n')).toMatch(/1 files could not be indexed \(\{"Label":1\}\)/);
    expect(readOptions().capabilities.labelsResources).toMatchObject({
      completeness: 'partial',
      note: expect.stringMatching(/ 1 source files of this kind could not be indexed\.$/),
    });
  });

  it('rejects a release identity the manifest cannot carry', async () => {
    writeSources(sourcesDocument());

    expect(await prepare('release 45')).toBe(1);

    expect(stderr.pop()).toMatch(/d365\.releaseId: /);
    expect(fs.existsSync(optionsFile)).toBe(false);
  });

  describe('--import-xref', () => {
    const CONNECTION = 'Server=localhost,1433;Database=master;User Id=sa;Password=Secret12345;Encrypt=true';
    const row = (source: string, target: string) => ({ __source_path: source, __target_path: target, Kind: 1, Line: 3, Column: 7 });
    const client = (rows: Record<string, unknown>[], closed: { value: boolean }): XrefSqlClient => ({
      source: { consistency: 'serializable', expectedRows: rows.length, tables: [{ name: 'References', columns: ['SourceId', 'TargetId'], keys: [] }] },
      async *batches() { yield { table: 'References', rows }; },
      async close() { closed.value = true; },
    });
    const stageBackup = () => {
      const file = path.join(root, 'cache', APP_VERSION, 'download', 'crossreference', 'DYNAMICSXREFDB.bak');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, 'backup');
      return file;
    };

    it('restores the acquired backup, imports it and builds a bundle that carries the usages', async () => {
      writeSources(sourcesDocument());
      const backup = stageBackup();
      const calls: string[] = [];
      const closed = { value: false };
      const code = await prepareBundleCommand(
        { sources: sourcesFile, dbPath, bundleOptions: optionsFile, inMemory: true, importXref: true },
        { D365_XREF_CONNECTION_STRING: CONNECTION },
        {
          restore: async (connectionString, backupFile) => {
            calls.push(`restore ${connectionString === CONNECTION} ${backupFile}`);
            return { database: 'D365McpXrefRestore', connectionString: 'restored', files: 2 };
          },
          createClient: async (connectionString) => {
            calls.push(`client ${connectionString}`);
            return client([
              row('/Classes/SampleClass/Methods/run', '/Tables/SampleTable/Methods/find'),
              row('/Classes/SampleClass/Methods/run', '/Tables/SampleTable/Fields/AccountNum'),
            ], closed);
          },
          drop: async (connectionString) => { calls.push(`drop ${connectionString === CONNECTION}`); },
        }
      );

      expect(stderr.join('\n')).not.toMatch(/failed/);
      expect(code).toBe(0);
      expect(calls).toEqual([`restore true ${backup}`, 'client restored', 'drop true']);
      expect(closed.value).toBe(true);
      expect(JSON.parse(stdout[0])).toMatchObject({ objects: 7, usageRows: 2 });
      expect(stderr.join('\n')).not.toContain('Secret12345');
      const db = openDbReadOnly(dbPath);
      try {
        expect(getUsageSnapshotStatus(db)).toMatchObject({ status: 'imported', rowCount: 2 });
      } finally {
        db.close();
      }
    });

    it('fails the build, without bundle options, when the restore fails', async () => {
      writeSources(sourcesDocument());
      stageBackup();
      const code = await prepareBundleCommand(
        { sources: sourcesFile, dbPath, bundleOptions: optionsFile, importXref: true },
        { D365_XREF_CONNECTION_STRING: CONNECTION },
        {
          restore: async () => { throw new Error(`cannot open ${CONNECTION}`); },
          createClient: async () => { throw new Error('not reached'); },
          drop: async () => { throw new Error('not reached'); },
        }
      );

      expect(code).toBe(1);
      expect(stderr.join('\n')).toMatch(/cross-reference import failed/);
      expect(stderr.join('\n')).not.toContain('Secret12345');
      expect(fs.existsSync(optionsFile)).toBe(false);
    });

    it('needs the connection string and the backup before it indexes', async () => {
      writeSources(sourcesDocument());
      expect(await prepareBundleCommand({ sources: sourcesFile, dbPath, bundleOptions: optionsFile, importXref: true }, {})).toBe(1);
      expect(stderr.pop()).toMatch(/D365_XREF_CONNECTION_STRING/);
      expect(await prepareBundleCommand(
        { sources: sourcesFile, dbPath, bundleOptions: optionsFile, importXref: true }, { D365_XREF_CONNECTION_STRING: CONNECTION }
      )).toBe(1);
      expect(stderr.pop()).toMatch(/DYNAMICSXREFDB\.bak" does not exist/);
      expect(await prepareBundleCommand(
        { sources: sourcesFile, dbPath, bundleOptions: optionsFile, xrefBackup: '/x.bak' }, {}
      )).toBe(1);
      expect(stderr.pop()).toMatch(/--xref-backup needs --import-xref/);
      expect(fs.existsSync(dbPath)).toBe(false);
    });
  });
});
