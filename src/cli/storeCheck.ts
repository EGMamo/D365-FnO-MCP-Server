import path from 'node:path';
import { artifactBundleDirectory } from '../indexer/artifactBundle.js';
import { ARTIFACT_DATABASE_FILE } from '../indexer/artifactContract.js';
import { readArtifactPointers } from '../indexer/artifactPointers.js';
import { openDbReadOnly, type Database } from '../indexer/db.js';
import { readIndexApplicationVersion } from '../indexer/buildIndex.js';
import { glossaryHealth } from '../indexer/glossary.js';
import type { CheckResult } from './checks.js';

/** Whether every object the curated business glossary names is in the index; missing ones are dropped at run time. */
function checkGlossary(db: Database): CheckResult {
  try {
    const health = glossaryHealth(db);
    if (health.missing.length === 0) {
      return { name: 'glossary', status: 'pass', message: `${health.entries} glossary terms; every object they name is indexed` };
    }
    // An index of a few models (custom code, a test package) holds few of the standard objects the glossary
    // names; that is expected, not a glossary fault. Warn only for an index that holds most of them.
    if (health.grounded * 2 < health.entries) {
      return {
        name: 'glossary',
        status: 'pass',
        message: `${health.grounded}/${health.entries} glossary terms resolve in this index; the rest name standard objects it does not hold and are left out of results`,
      };
    }
    const shown = health.missing.slice(0, 10).join('; ');
    const more = health.missing.length > 10 ? ` (and ${health.missing.length - 10} more)` : '';
    return {
      name: 'glossary',
      status: 'warn',
      message: `${health.missing.length} glossary references are not in the index and are left out of results: ${shown}${more}. ${health.grounded}/${health.entries} terms still resolve.`,
    };
  } catch (err) {
    return { name: 'glossary', status: 'warn', message: `Glossary not checked: ${String(err)}` };
  }
}

/**
 * The bundle store `serve` runs from. A mounted store is read here: its active bundle is opened read-only. Checksums are
 * left to `serve`, which validates the whole bundle at startup. An Azure store is not contacted.
 */
export async function checkArtifactStore(env: NodeJS.ProcessEnv): Promise<CheckResult[]> {
  const name = 'artifact-store';
  const store = env.D365_ARTIFACT_STORE_PATH?.trim() ?? '';
  if (store === '') {
    return [{
      name, status: 'fail',
      message: 'D365_ARTIFACT_STORE_PATH is not set. serve runs from a bundle store only: a mounted store folder, or Azure Blob with D365_ARTIFACT_SOURCE=azure-blob.',
    }];
  }
  if (env.D365_ARTIFACT_SOURCE?.trim() === 'azure-blob') {
    const missing = ['D365_ARTIFACT_ACCOUNT_URL', 'D365_ARTIFACT_CONTAINER'].filter((key) => !env[key]?.trim());
    return missing.length > 0
      ? [{ name, status: 'fail', message: `D365_ARTIFACT_SOURCE=azure-blob also needs ${missing.join(' and ')}.` }]
      : [{ name, status: 'pass', message: 'Azure Blob store configured, not contacted here; artifact status shows its active bundle.' }];
  }
  try {
    const { active } = readArtifactPointers(store);
    if (!active) return [{ name, status: 'warn', message: `No active bundle in "${path.resolve(store)}" yet.` }];
    const db = openDbReadOnly(path.join(artifactBundleDirectory(store, active.bundleId), ARTIFACT_DATABASE_FILE));
    try {
      const objects = Number((db.prepare('SELECT COUNT(*) AS n FROM ax_objects').get() as { n: number | bigint }).n);
      const version = readIndexApplicationVersion(db).version ?? 'unknown';
      return [
        { name, status: 'pass', message: `Active bundle ${active.bundleId}: application version ${version}, ${objects} objects` },
        checkGlossary(db),
      ];
    } finally {
      db.close();
    }
  } catch (err) {
    return [{ name, status: 'fail', message: `Cannot read the active bundle in "${path.resolve(store)}": ${err instanceof Error ? err.message : String(err)}` }];
  }
}
