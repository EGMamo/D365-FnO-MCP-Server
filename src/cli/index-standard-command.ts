import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { parseAppVersion } from '../indexer/appVersion.js';
import { defaultStandardIndexPath, locateStandardSdk, type SdkLocation } from '../indexer/sdkLocation.js';
import {
  inspectStandardSdk,
  standardIndexSourceFile,
  type StandardIndexSource,
  type StandardSdkInventory,
} from '../indexer/standardSdk.js';

/**
 * `index-standard`: builds the standard local index, an optional index of Microsoft's standard SDK on the developer
 * machine, for when the hosted server is not available. It is a separate file from the custom-code local index
 * (the gateway's D365_LOCAL_INDEX_DB_PATH) and never reads custom code; the gateway lays it under the custom index
 * through D365_GATEWAY_STANDARD_INDEX_DB_PATH.
 */

/** The label languages the team works in (en-US, en-GB, de, nl, ar); the real SDK ships 76, 64% of its input. */
export const STANDARD_DEFAULT_LABEL_LANGUAGES: readonly string[] = ['en-US', 'en-GB', 'de', 'nl', 'ar'];

const LANGUAGE = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/;

const OptionsSchema = z.object({
  packagesDir: z.string().trim().min(1).optional(),
  xppConfig: z.string().trim().min(1).optional(),
  dbPath: z.string().trim().min(1).optional(),
  rawXml: z.enum(['drop', 'keep']).optional(),
  languages: z.string().trim().min(1).optional(),
  appVersion: z
    .string()
    .trim()
    .refine((value) => parseAppVersion(value) !== null, 'must be a four-part version such as 10.0.2790.105')
    .optional(),
  allowPublishers: z.string().trim().optional(),
  force: z.boolean().default(false),
});
export type IndexStandardOptions = z.input<typeof OptionsSchema>;

function splitList(raw: string | undefined): string[] {
  return (raw ?? '').split(',').map((item) => item.trim()).filter(Boolean);
}

/** --languages, else D365_INDEX_LABEL_LANGUAGES when it is set, else the team's five. */
export function resolveLabelLanguages(flag: string | undefined, env: NodeJS.ProcessEnv = process.env): string[] {
  const languages = flag !== undefined ? splitList(flag) : env.D365_INDEX_LABEL_LANGUAGES?.trim() ? splitList(env.D365_INDEX_LABEL_LANGUAGES) : [...STANDARD_DEFAULT_LABEL_LANGUAGES];
  if (languages.length === 0) throw new Error('--languages names no language; pass codes such as en-US,de or * for all.');
  const bad = languages.filter((language) => language !== '*' && !LANGUAGE.test(language));
  if (bad.length) throw new Error(`Not a label language code: ${bad.join(', ')}`);
  return languages.includes('*') ? ['*'] : languages;
}

/** The application version: --app-version, else the folder names, else the XPPConfig name; they must agree. */
export function resolveApplicationVersion(location: SdkLocation, flag: string | undefined, fromPath: string | null): string | null {
  const candidates = [
    { source: '--app-version', value: flag ? parseAppVersion(flag)?.text ?? null : null },
    { source: 'the SDK folder path', value: fromPath },
    { source: `XPPConfig ${location.config?.name ?? ''}`.trim(), value: location.config?.applicationVersion ? parseAppVersion(location.config.applicationVersion)?.text ?? null : null },
  ].filter((candidate): candidate is { source: string; value: string } => candidate.value !== null);
  const distinct = [...new Set(candidates.map((candidate) => candidate.value))];
  if (distinct.length > 1) {
    throw new Error(`The application version is ambiguous: ${candidates.map((c) => `${c.source} says ${c.value}`).join(', ')}.`);
  }
  return distinct[0] ?? null;
}

function removeDbFiles(file: string): void {
  for (const suffix of ['', '-wal', '-shm', '-journal']) fs.rmSync(`${file}${suffix}`, { force: true });
}

/**
 * Takes `<db>.lock` for this process, so two runs for the same index (the default path is shared by every
 * repository of the user) never build into, or delete, each other's staging file. A lock whose process is gone is
 * taken over. Returns the release function.
 */
export function lockStandardIndex(dbPath: string): () => void {
  const lockFile = `${dbPath}.lock`;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.writeFileSync(lockFile, String(process.pid), { flag: 'wx' });
      return () => fs.rmSync(lockFile, { force: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      const owner = Number(fs.readFileSync(lockFile, 'utf8').trim());
      if (Number.isInteger(owner) && owner > 0 && isAlive(owner)) {
        throw new Error(`Another index-standard run (process ${owner}) is building ${dbPath}; wait for it, or pass another --db-path.`);
      }
      fs.rmSync(lockFile, { force: true });
    }
  }
  throw new Error(`Cannot take ${lockFile}; remove it if no index-standard run is going.`);
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

interface ExistingIndex {
  kind: string | null;
  packagesHash: string | null;
  storeRawXml: string | null;
  appVersion: string | null;
  appVersionSource: string | null;
}

async function readExisting(dbPath: string): Promise<ExistingIndex | null> {
  if (!fs.existsSync(dbPath)) return null;
  const { openDbReadOnly, getMeta, META_KEYS } = await import('../indexer/db.js');
  let db: ReturnType<typeof openDbReadOnly>;
  try {
    db = openDbReadOnly(dbPath);
  } catch (err) {
    throw new Error(`${dbPath} exists but cannot be opened as an index (${String(err)}); move it away or pass another --db-path.`);
  }
  try {
    return {
      kind: getMeta(db, META_KEYS.indexKind),
      packagesHash: getMeta(db, META_KEYS.packagesDirHash),
      storeRawXml: getMeta(db, META_KEYS.storeRawXml),
      appVersion: getMeta(db, META_KEYS.appVersion),
      appVersionSource: getMeta(db, META_KEYS.appVersionSource),
    };
  } catch {
    return { kind: null, packagesHash: null, storeRawXml: null, appVersion: null, appVersionSource: null };
  } finally {
    db.close();
  }
}

/** Provenance kept in the index: what it was built from, with package and model names but never a local path. */
function provenance(inventory: StandardSdkInventory, location: SdkLocation, applicationVersion: string | null, labelLanguages: string[], storeRawXml: boolean) {
  const publishers: Record<string, number> = {};
  for (const pkg of inventory.packages) for (const model of pkg.models) publishers[model.publisher] = (publishers[model.publisher] ?? 0) + 1;
  return {
    kind: 'standard',
    located: location.config ? `XPPConfig ${location.config.name}` : '--packages',
    applicationVersion,
    labelLanguages,
    storeRawXml,
    publishers,
    packages: inventory.packages,
  };
}

export async function indexStandardCommand(raw: IndexStandardOptions, env: NodeJS.ProcessEnv = process.env): Promise<number> {
  try {
    const parsed = OptionsSchema.safeParse(raw);
    if (!parsed.success) {
      throw new Error(parsed.error.issues.map((issue) => `${issue.path.join('.') || 'options'}: ${issue.message}`).join('; '));
    }
    const options = parsed.data;
    const customDirs = [env.D365_CUSTOM_METADATA_DIR, env.D365_PROJECT_DIR].filter((dir): dir is string => !!dir?.trim());
    const location = locateStandardSdk({ packagesDir: options.packagesDir, xppConfig: options.xppConfig, customDirs });
    console.error(`Standard SDK ${location.note}: ${location.root}`);

    const inventory = inspectStandardSdk(location.root, {
      privatePrefixes: splitList(env.D365_GATEWAY_PRIVATE_PREFIXES),
      extraPublishers: splitList(options.allowPublishers),
    });
    const models = inventory.packages.reduce((sum, pkg) => sum + pkg.models.length, 0);
    console.error(`${inventory.packages.length} packages, ${models} models, all from allowed publishers`);

    const storeRawXml = options.rawXml === 'keep';
    const labelLanguages = resolveLabelLanguages(options.languages, env);
    const { detectAppVersionFromPackagesDir } = await import('../indexer/appVersion.js');
    const applicationVersion = resolveApplicationVersion(location, options.appVersion, detectAppVersionFromPackagesDir(location.root));

    const dbPath = path.resolve(options.dbPath ?? defaultStandardIndexPath());
    const custom = env.D365_LOCAL_INDEX_DB_PATH?.trim();
    if (custom && custom !== ':memory:' && path.resolve(custom) === dbPath) {
      throw new Error(`--db-path is the custom-code local index (D365_LOCAL_INDEX_DB_PATH); the two are never mixed.`);
    }
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const release = lockStandardIndex(dbPath);
    try {
      await buildStandardIndex({ dbPath, location, inventory, options, storeRawXml, labelLanguages, applicationVersion });
    } finally {
      release();
    }
    return 0;
  } catch (err) {
    console.error(`index-standard failed: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}

interface BuildPlan {
  dbPath: string;
  location: SdkLocation;
  inventory: StandardSdkInventory;
  options: z.output<typeof OptionsSchema>;
  storeRawXml: boolean;
  labelLanguages: string[];
  applicationVersion: string | null;
}

/** Builds or updates the index; the caller holds the index's lock. */
async function buildStandardIndex(plan: BuildPlan): Promise<void> {
  const { dbPath, location, inventory, options, storeRawXml, labelLanguages } = plan;
  const { packagesDirHash, buildIndex, getIndexStats } = await import('../indexer/buildIndex.js');
  const existing = await readExisting(dbPath);
  if (existing && existing.kind !== 'standard') {
    throw new Error(`${dbPath} is not a standard local index; refusing to overwrite it. Pass another --db-path.`);
  }
  // Updated in place only when it read the same folder the same way; a moved SDK or another XML setting starts a
  // new file, because unchanged files would keep their old rows and the old tree's rows would never be pruned.
  const sameFolder = existing !== null && existing.packagesHash === packagesDirHash(location.root);
  const inPlace =
    sameFolder &&
    !options.force &&
    existing.storeRawXml === (storeRawXml ? '1' : '0');
  // A version given once with --app-version holds for later runs over the same folder.
  const kept = plan.applicationVersion === null && sameFolder ? existing.appVersion : null;
  const applicationVersion = plan.applicationVersion ?? kept;
  if (kept) console.error(`Application version ${kept}, as the last run recorded it. Pass --app-version if the SDK in this folder has changed.`);
  const target = inPlace ? dbPath : `${dbPath}.building`;
  // Only this run holds the lock, so a staging file here is a leftover of a run that stopped.
  if (!inPlace) removeDbFiles(target);

  console.error(
    `${inPlace ? 'Updating' : 'Building'} ${dbPath}: labels ${labelLanguages.join(', ')}, raw XML ${storeRawXml ? 'kept' : 'left out (read from the SDK folder)'}`
  );
  const { openDb, setMeta, getMeta, META_KEYS } = await import('../indexer/db.js');
  const started = Date.now();
  const db = openDb(target);
  let stats: Awaited<ReturnType<typeof buildIndex>>;
  let summary: ReturnType<typeof getIndexStats>;
  try {
    stats = await buildIndex(db, location.root, !inPlace, { confined: true, labelLanguages, storeRawXml });
    setMeta(db, META_KEYS.indexKind, 'standard');
    setMeta(db, META_KEYS.standardProvenance, JSON.stringify(provenance(inventory, location, applicationVersion, labelLanguages, storeRawXml)));
    if (applicationVersion && getMeta(db, META_KEYS.appVersion) !== applicationVersion) {
      setMeta(db, META_KEYS.appVersion, applicationVersion);
      setMeta(db, META_KEYS.appVersionSource, kept ? existing?.appVersionSource ?? 'configured' : options.appVersion ? 'configured' : location.config ? 'xppconfig' : 'packages-dir');
    }
    summary = getIndexStats(db);
  } finally {
    db.close();
  }
  if (!inPlace) {
    removeDbFiles(dbPath);
    fs.renameSync(target, dbPath);
  }

  const source: StandardIndexSource = {
    kind: 'standard-local-index',
    packagesDir: location.root,
    applicationVersion,
    storeRawXml,
    labelLanguages,
    builtAt: new Date().toISOString(),
  };
  fs.writeFileSync(standardIndexSourceFile(dbPath), `${JSON.stringify(source, null, 2)}\n`, 'utf8');

  if (stats.errors > 0) console.error(`Warning: ${stats.errors} files could not be indexed (${JSON.stringify(stats.errorsByType)}).`);
  console.error(`Done in ${Math.round((Date.now() - started) / 1000)} s. Use it with D365_GATEWAY_STANDARD_INDEX_DB_PATH=${dbPath}`);
  console.log(
    JSON.stringify({
      dbPath,
      applicationVersion,
      objects: summary.totalObjects,
      labels: summary.totalLabels,
      packages: inventory.packages.length,
      storeRawXml,
      labelLanguages,
      rebuilt: !inPlace,
      added: stats.added,
      updated: stats.updated,
      deleted: stats.deleted,
      errors: stats.errors,
    })
  );
}
