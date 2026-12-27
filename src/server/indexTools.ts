import type { McpServer } from '@modelcontextprotocol/server';
import type { Database } from '../indexer/db.js';
import type { QueryPattern } from '../knowledge/queryPatterns.js';
import { registerMetadataTools } from '../tools/metadata.js';
import { registerNavigationTools } from '../tools/navigation.js';
import { registerLabelsTools } from '../tools/labels.js';
import { registerSemanticTools } from '../tools/semantic.js';
import { registerQueryPatternTools } from '../tools/queryPatterns.js';
import { registerSecurityTools } from '../tools/security.js';
import { registerEntityTools } from '../tools/entities.js';
import { registerTelemetryTools } from '../tools/telemetry.js';
import { registerCodeQualityTools } from '../tools/codeQuality.js';
import { registerGeneratorTools } from '../tools/generators.js';
import { registerWithNameAlias } from '../tools/nameAlias.js';
import { registerWithFileTargets, type FileTargetOptions } from '../workspace/fileTargets.js';
import type { ArtifactDescription } from './serverStatus.js';

/**
 * What the index tools of a hosted server are registered with, besides the index itself. Plain data, so the heavy
 * tool worker (heavyLaneWorker.ts) is handed the same values and registers the same tools.
 */
export interface IndexToolSettings {
  /** The server's own application version setting, reported when the index records none. */
  configuredApplicationVersion: string | null;
  /** The bundle the server was activated from. */
  artifact: ArtifactDescription | null;
  /** Where generated files belong; a server that pulls its bundle from Azure has no folders of its own. */
  fileTargets: FileTargetOptions;
}

/**
 * Registers the tools that depend on nothing but the index and the settings: the group `serve` shares between its
 * sessions (sharedRegistrations.ts) and the group the heavy tool worker answers from.
 */
export function registerIndexTools(server: McpServer, db: Database, settings: IndexToolSettings, queryPatterns: QueryPattern[]): void {
  // Every index tool reads `name` as its object-name parameter when it has one under another name (nameAlias.ts).
  registerWithNameAlias(server, () => {
    registerNavigationTools(server, db);
    registerMetadataTools(server, db, {
      sourceFilesAvailable: false,
      configuredApplicationVersion: settings.configuredApplicationVersion,
      artifact: settings.artifact,
    });
    registerLabelsTools(server, db);
    registerSemanticTools(server, db);
    registerQueryPatternTools(server, db, queryPatterns);
    registerTelemetryTools(server, db);
    registerCodeQualityTools(server, db);
    // Generated files learn where they belong when a custom metadata folder is configured.
    registerWithFileTargets(server, settings.fileTargets, () => {
      registerSecurityTools(server, db);
      registerEntityTools(server, db);
      registerGeneratorTools(server, db);
    });
  });
}
