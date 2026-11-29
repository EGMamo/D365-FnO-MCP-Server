import fs from 'node:fs/promises';
import path from 'node:path';
import { openDb } from '../indexer/db.js';
import { parseODataMetadata, publishODataMetadata } from '../indexer/odataMetadata.js';

export interface IndexODataMetadataOptions {
  /** A saved `GET /data/$metadata` response. */
  file?: string;
  dbPath?: string;
}

/**
 * Imports a saved OData `$metadata` file into the index, replacing any earlier import. Offline: the file is
 * read from disk, and nothing connects to an environment. get_entity_relationships then cross-checks the
 * relations it derives from AOT metadata against the navigation properties in the file.
 */
export async function indexODataMetadataCommand(options: IndexODataMetadataOptions, env: NodeJS.ProcessEnv = process.env): Promise<number> {
  if (!options.file) {
    console.error('index-odata-metadata needs --file <metadata.xml>: the saved response of GET https://<environment>/data/$metadata.');
    return 1;
  }
  const dbPath = options.dbPath ?? env.D365_INDEX_DB_PATH ?? './d365_index.db';
  try {
    const xml = await fs.readFile(options.file, 'utf-8');
    const types = parseODataMetadata(xml);
    const db = openDb(path.resolve(dbPath));
    try {
      const stored = publishODataMetadata(db, `file:${path.basename(options.file)}`, xml, types);
      console.log(`Imported ${stored.entityTypes} OData entity types and ${stored.navigation} navigation properties into ${dbPath}.`);
    } finally {
      db.close();
    }
    return 0;
  } catch (err) {
    console.error(`OData metadata import failed: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}
