#!/usr/bin/env node
/**
 * Verification scaffolding only. Builds a disposable bundle store that `serve`
 * can open, from this repo's golden AOT fixtures. The provenance hashes are
 * made up (same helper CI uses). Never treat the store as a production bundle.
 *
 *   node prepare-serve-store.mjs <repoRoot> <packagesDir> <storeDir> <dbPath>
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const [repoRoot, packagesDir, storeDir, dbPath] = process.argv.slice(2);
if (!repoRoot || !packagesDir || !storeDir || !dbPath) {
  console.error('Usage: node prepare-serve-store.mjs <repoRoot> <packagesDir> <storeDir> <dbPath>');
  process.exit(2);
}

const distIndex = path.join(repoRoot, 'dist', 'src', 'cli', 'index-command.js');
if (!fs.existsSync(distIndex)) {
  console.error(`Missing ${distIndex}. Run npm run build in ${repoRoot} first.`);
  process.exit(1);
}

fs.mkdirSync(path.dirname(dbPath), { recursive: true });
fs.mkdirSync(storeDir, { recursive: true });
if (fs.existsSync(dbPath)) fs.rmSync(dbPath);

const { runIndexPass } = await import(pathToFileURL(distIndex).href);
await runIndexPass(packagesDir, dbPath, true);

const load = (file) => import(pathToFileURL(path.join(repoRoot, 'dist', 'src', file)).href);
const modules = Object.assign(
  {},
  ...(await Promise.all(
    ['indexer/db.js', 'indexer/artifactBundle.js', 'indexer/artifactPointers.js', 'indexer/capabilityCoverage.js', 'version.js'].map(load)
  ))
);
const { publishBundle } = await import(pathToFileURL(path.join(repoRoot, 'scripts', 'ci', 'bundle-store.mjs')).href);
const bundleId = publishBundle(modules, {
  dbPath,
  storePath: storeDir,
  sourceRoot: packagesDir,
  version: '10.0.2500.1',
});
process.stdout.write(`${bundleId}\n`);
