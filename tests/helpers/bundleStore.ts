import * as db from '../../src/indexer/db.js';
import * as artifactBundle from '../../src/indexer/artifactBundle.js';
import * as artifactPointers from '../../src/indexer/artifactPointers.js';
import * as capabilityCoverage from '../../src/indexer/capabilityCoverage.js';
import { VERSION } from '../../src/version.js';
// @ts-expect-error untyped build script
import * as bundleStoreModule from '../../scripts/ci/bundle-store.mjs';

export interface PublishBundle {
  /** The index to publish; it is stamped with `version`. */
  dbPath: string;
  storePath: string;
  /** Folder the index's source file paths lie under. */
  sourceRoot: string;
  /** Four-part application version. */
  version: string;
  createdAt?: string;
}

const { publishBundle: publish } = bundleStoreModule as { publishBundle: (modules: object, options: PublishBundle) => string };

/** Publishes an index as the active bundle of a store folder, which is how `serve` gets one; returns the bundle id. */
export function publishBundle(options: PublishBundle): string {
  return publish({ ...db, ...artifactBundle, ...artifactPointers, ...capabilityCoverage, VERSION }, options);
}
