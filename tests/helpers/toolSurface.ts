import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { InMemoryTransport, McpServer } from '@modelcontextprotocol/server';
import type { Tool } from '@modelcontextprotocol/server';
import { Client } from '@modelcontextprotocol/client';
import { openDb } from '../../src/indexer/db.js';
import { KnowledgeSession } from '../../src/knowledge/filter.js';
import { registerWithKnowledgeFilter } from '../../src/knowledge/toolWrapper.js';
import { registerWithFileTargets } from '../../src/workspace/fileTargets.js';
import { registerCodeQualityTools } from '../../src/tools/codeQuality.js';
import { registerDocsTools } from '../../src/tools/docs.js';
import { registerEntityTools } from '../../src/tools/entities.js';
import { registerGeneratorTools } from '../../src/tools/generators.js';
import { registerLabelsTools } from '../../src/tools/labels.js';
import { registerMetadataTools } from '../../src/tools/metadata.js';
import { registerNavigationTools } from '../../src/tools/navigation.js';
import { registerTaskGuidanceTool } from '../../src/tools/knowledge.js';
import { registerWithToolProfile, type ToolProfile } from '../../src/tools/profiles.js';
import { registerReleasePlanTools } from '../../src/tools/releasePlans.js';
import { registerSecurityTools } from '../../src/tools/security.js';
import { registerSemanticTools } from '../../src/tools/semantic.js';
import { registerQueryPatternTools } from '../../src/tools/queryPatterns.js';
import { registerTelemetryTools } from '../../src/tools/telemetry.js';
import { registerTraceTools } from '../../src/tools/traces.js';
import { registerWorkspaceTools } from '../../src/tools/workspace.js';
import { registerWriterTools } from '../../src/tools/writers.js';

export interface SurfaceOptions {
  profile?: ToolProfile;
  /** D365_ENABLE_WRITE_TOOLS; on by default so the full surface is every tool the source can register. */
  writeTools?: boolean;
  /** D365_KNOWLEDGE_FILTER; on by default, as on a server. */
  knowledgeFilter?: boolean;
}

/**
 * Lists the tools of a server built the way createMcpServer in src/server/start.ts builds one, over an empty
 * in-memory index. Nothing is written: the writers are registered only so they can be listed.
 */
export async function listSurface({ profile = 'full', writeTools = true, knowledgeFilter = true }: SurfaceOptions = {}): Promise<Tool[]> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'd365-tool-surface-'));
  const db = openDb(':memory:');
  const server = new McpServer({ name: 'tool-surface', version: '0.0.0' });
  const client = new Client({ name: 'tool-surface-client', version: '0.0.0' });
  try {
    const session = new KnowledgeSession();
    registerWithToolProfile(server, profile, () => {
      registerWithKnowledgeFilter(server, () => null, () => {
        registerNavigationTools(server, db);
        registerMetadataTools(server, db, { sourceFilesAvailable: true });
        registerLabelsTools(server, db);
        registerSemanticTools(server, db);
        registerQueryPatternTools(server, db, []);
        registerTraceTools(server, db);
        registerTelemetryTools(server, db);
        registerCodeQualityTools(server, db);
        registerReleasePlanTools(server, db);
        registerDocsTools(server, db);
        registerWithFileTargets(server, {
          customMetadataDir: '',
          targetModel: '',
          targetPackage: '',
          writableModels: [],
          workspaceDir: '',
          targetSolution: '',
          targetProject: '',
        }, () => {
          registerSecurityTools(server, db);
          registerEntityTools(server, db);
          registerGeneratorTools(server, db);
        });
      }, session);
      if (knowledgeFilter) registerTaskGuidanceTool(server, () => null, session);
      registerWriterTools(server, db, { enableWriteTools: writeTools, projectDir: root, customMetadataDir: root, writableModels: [] });
      registerWorkspaceTools(server, {
        workspaceDir: '',
        customMetadataDir: root,
        targetProject: '',
        targetPackage: '',
        targetModel: '',
        targetSolution: '',
        writableModels: [],
        projectDir: root,
        enableWriteTools: writeTools,
      });
    });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
    return (await client.listTools()).tools;
  } finally {
    await client.close();
    await server.close();
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

/** Characters and estimated tokens (characters / 4, rounded up) of what a client loads for these tools. */
export interface SurfaceSize {
  tools: number;
  descriptionChars: number;
  schemaChars: number;
  descriptionTokens: number;
  schemaTokens: number;
  totalTokens: number;
}

export const estimateTokens = (chars: number): number => Math.ceil(chars / 4);

export function measureSurface(tools: readonly Tool[]): SurfaceSize {
  const descriptionChars = tools.reduce((sum, tool) => sum + (tool.description ?? '').length, 0);
  const schemaChars = tools.reduce((sum, tool) => sum + JSON.stringify(tool.inputSchema).length, 0);
  return {
    tools: tools.length,
    descriptionChars,
    schemaChars,
    descriptionTokens: estimateTokens(descriptionChars),
    schemaTokens: estimateTokens(schemaChars),
    totalTokens: estimateTokens(descriptionChars + schemaChars),
  };
}

/** The part of a tool a client's calls depend on: its name and its input schema keys (required ones marked). */
export function surfaceEntry(tool: Tool): { input: string[] } {
  const required = new Set(tool.inputSchema.required ?? []);
  return { input: Object.keys(tool.inputSchema.properties ?? {}).sort().map((key) => (required.has(key) ? `${key}*` : key)) };
}
