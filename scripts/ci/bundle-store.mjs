#!/usr/bin/env node
/**
 * Writes a small bundle store that `serve` can run from (D365_ARTIFACT_STORE_PATH): one index, published and promoted.
 * The tests publish their own indexes with it; run as a script, it indexes one class, for the container smoke test:
 *
 *   node scripts/ci/bundle-store.mjs <store folder>      (from a folder with a built dist/)
 *
 * The provenance is made up, so never use such a store for anything but tests.
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const ACQUIRED_AT = '2026-09-25T20:00:00.000Z';

/** The indexer modules this needs, from a folder that holds the compiled `src`. */
async function loadModules(srcDir) {
  const load = (file) => import(pathToFileURL(path.join(srcDir, file)).href);
  const modules = await Promise.all(
    ['indexer/db.js', 'indexer/artifactBundle.js', 'indexer/artifactPointers.js', 'indexer/capabilityCoverage.js', 'version.js'].map(load)
  );
  return Object.assign({}, ...modules);
}

/**
 * Publishes the index at `dbPath` to `storePath` as the active bundle and returns its id. `version` is stamped on
 * the index first; source file paths in it must lie under `sourceRoot`.
 */
export function publishBundle(modules, { dbPath, storePath, sourceRoot, version, createdAt }) {
  const { openDb, setMeta, getMeta, META_KEYS, INDEX_SCHEMA_VERSION, VERSION } = modules;
  const requiredCapabilities = [...modules.DEFAULT_REQUIRED_CAPABILITIES];
  const db = openDb(dbPath);
  let capabilities;
  try {
    setMeta(db, META_KEYS.appVersion, version);
    setMeta(db, META_KEYS.schemaVersion, String(INDEX_SCHEMA_VERSION));
    if (!getMeta(db, META_KEYS.builtAt)) setMeta(db, META_KEYS.builtAt, ACQUIRED_AT);
    capabilities = modules.computeCapabilityInventory(db);
  } finally {
    db.close();
  }
  const source = (sourceId, fill) => ({ sourceId, version, acquiredAt: ACQUIRED_AT, sha256: fill.repeat(64), bytes: 1000 });
  const bundle = modules.createArtifactBundle(dbPath, storePath, {
    applicationVersion: version,
    sdkVersion: version,
    releaseId: 'test-fixture',
    generatorVersion: VERSION,
    minimumServerVersion: VERSION,
    maximumServerVersion: VERSION,
    requiredCapabilities,
    capabilities,
    provenance: {
      packagesLocalDirectory: source('packages-local-directory', 'a'),
      vsixAssets: [source('unified-developer-experience-tools-vsix', 'b')],
      dbrefx: source('dbrefx-xref', 'c'),
      optionalInputs: [],
    },
    ...(createdAt ? { createdAt } : {}),
    relativePathsRoot: sourceRoot,
    integrityCheck: true,
  });
  modules.promoteArtifactBundle(storePath, bundle.manifest.bundleId, modules.readArtifactPointers(storePath).revision, {
    serverVersion: VERSION,
    minimumIndexSchemaVersion: INDEX_SCHEMA_VERSION,
    maximumIndexSchemaVersion: INDEX_SCHEMA_VERSION,
    requiredCapabilities,
  });
  return bundle.manifest.bundleId;
}

async function main(storePath) {
  if (!storePath) throw new Error('Usage: node scripts/ci/bundle-store.mjs <store folder>');
  const modules = await loadModules(path.resolve('dist', 'src'));
  const root = path.resolve(storePath);
  fs.mkdirSync(root, { recursive: true });
  const work = fs.mkdtempSync(path.join(root, '.fixture-'));
  try {
    const dbPath = path.join(work, 'source.db');
    const db = modules.openDb(dbPath);
    modules.createIndexWriter(db).upsertObject({
      type: 'Class', name: 'SmokeClass', package: 'SmokePackage', model: 'SmokeModel',
      file_path: path.join(work, 'SmokeClass.xml'), raw_xml: '<AxClass><Name>SmokeClass</Name></AxClass>', file_mtime: 1,
    });
    modules.rebuildFts(db);
    db.close();
    console.log(publishBundle(modules, { dbPath, storePath: root, sourceRoot: work, version: '10.0.2500.1' }));
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  main(process.argv[2]).catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
