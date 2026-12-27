import type { McpServer, CallToolResult, ToolAnnotations } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { Database } from '../indexer/db.js';
import { READ_ONLY_TOOL } from '../tools/annotations.js';
import { registerCodeQualityTools } from '../tools/codeQuality.js';
import { registerEntityTools } from '../tools/entities.js';
import { applyNameAlias, nameAliasTarget } from '../tools/nameAlias.js';
import { registerGeneratorTools } from '../tools/generators.js';
import { registerLabelsTools } from '../tools/labels.js';
import { registerMetadataTools } from '../tools/metadata.js';
import { registerNavigationTools } from '../tools/navigation.js';
import { registerSecurityTools } from '../tools/security.js';
import { registerSemanticTools } from '../tools/semantic.js';
import { registerWorkspaceTools } from '../tools/workspace.js';
import type { GatewayWorkspaceConfig, LocalIndex, LocalToolDefinition, LocalTools } from './types.js';

const STATUS_TOOL = 'local_index_status';
const STATUS_DESCRIPTION =
  'Gateway only. State of the local custom-model index (object and label counts, last refresh, watcher and refresh errors) plus what the gateway knows about the hosted server. Reports the custom directory by name only.';

type ToolHandler = (...args: unknown[]) => CallToolResult | Promise<CallToolResult>;

interface CapturedTool {
  name: string;
  description: string;
  /** Null when the tool was registered without an input schema. */
  shape: z.ZodRawShape | null;
  /** The object the SDK would validate against; unknown keys are stripped and defaults applied. */
  schema: z.ZodObject;
  /** The parameter `name` stands for (src/tools/nameAlias.ts), as on the hosted server. */
  aliasTarget: string | null;
  handler: ToolHandler;
}

/** What a register* function passes to McpServer.registerTool. Every tool here declares its input as a z.object. */
interface ToolConfig {
  description?: string;
  inputSchema?: z.ZodObject;
  annotations?: ToolAnnotations;
}

/** Collects the tools a register* function adds, in place of an McpServer. */
function createToolCollector(): { server: McpServer; tools: Map<string, CapturedTool> } {
  const tools = new Map<string, CapturedTool>();
  // Mirrors McpServer.registerTool(name, config, handler).
  const registerTool = (name: string, config: ToolConfig, handler: unknown) => {
    if (tools.has(name)) throw new Error(`Tool ${name} is already registered`);
    if (typeof handler !== 'function') throw new Error(`Tool ${name} has no handler.`);
    const schema = config.inputSchema;
    if (schema !== undefined && !(schema instanceof z.ZodObject)) throw new Error(`Tool ${name} does not declare its input as a z.object.`);
    // The gateway lists every local tool as read-only (asTool in server.ts), so one that says otherwise must not be captured.
    if (config.annotations?.readOnlyHint !== true) throw new Error(`Tool ${name} is not declared read-only, so the gateway cannot list it.`);
    tools.set(name, {
      name,
      description: config.description ?? '',
      shape: schema ? schema.shape : null,
      schema: schema ?? z.object({}),
      aliasTarget: schema ? nameAliasTarget(Object.keys(schema.shape)) : null,
      handler: handler as ToolHandler,
    });
  };
  return { server: { registerTool } as unknown as McpServer, tools };
}

/** Same conversion, with the same options, the SDK makes to describe a tool in tools/list (JSON Schema 2020-12). */
function toInputSchema(schema: z.ZodObject | null): LocalToolDefinition['inputSchema'] {
  if (!schema) return { type: 'object', properties: {} };
  return { type: 'object', ...schema['~standard'].jsonSchema.input({ target: 'draft-2020-12' }) } as LocalToolDefinition['inputSchema'];
}

/** The message text the SDK builds for invalid tool arguments, so local and hosted errors read alike. */
function describeIssues(error: z.ZodError): string {
  return error.issues.map((issue) => (issue.path.length > 0 ? `${issue.path.map(String).join('.')}: ${issue.message}` : issue.message)).join(', ');
}

const failure = (text: string): CallToolResult => ({ content: [{ type: 'text', text }], isError: true });

/** Replaces an absolute directory, as written in JSON text on any platform, with a label. */
function hideDirectory(text: string, dir: string, label: string): string {
  if (dir.length < 2) return text;
  const backslashes = dir.replace(/\//g, '\\');
  const variants = [...new Set([dir, dir.replace(/\\/g, '/'), backslashes, backslashes.replace(/\\/g, '\\\\')])];
  return variants.sort((a, b) => b.length - a.length).reduce((out, variant) => out.split(variant).join(label), text);
}

/**
 * Captures the read-only tool handlers registered against the LOCAL database, so the gateway can
 * answer from them directly. Trace, telemetry and writer tools are hosted only and the
 * knowledge filter is not applied. Captured handlers skip the SDK's input validation, so `call` and
 * `parseArgs` run the tool's zod shape first.
 */
export function captureLocalTools(db: Database, localIndex: LocalIndex, workspace: GatewayWorkspaceConfig): LocalTools {
  const { server, tools } = createToolCollector();
  registerMetadataTools(server, db, { sourceFilesAvailable: true });
  registerLabelsTools(server, db);
  registerSemanticTools(server, db);
  registerSecurityTools(server, db);
  registerNavigationTools(server, db);
  registerEntityTools(server, db);
  registerCodeQualityTools(server, db);
  registerGeneratorTools(server, db);
  registerWorkspaceTools(server, {
    workspaceDir: workspace.workspaceDir,
    customMetadataDir: workspace.customMetadataDir,
    targetProject: workspace.targetProject,
    targetPackage: workspace.targetPackage,
    targetModel: workspace.targetModel,
    targetSolution: workspace.targetSolution,
    writableModels: [],
    enableWriteTools: false,
  });

  let statusExtras: () => Record<string, unknown> = () => ({});
  server.registerTool(
    STATUS_TOOL,
    { description: STATUS_DESCRIPTION, inputSchema: z.object({}), annotations: READ_ONLY_TOOL },
    async () => ({
      content: [
        {
          type: 'text' as const,
          // The extras are free-form, so keep the custom directory out of them as well.
          text: hideDirectory(
            JSON.stringify({ localIndex: localIndex.status(), ...statusExtras() }),
            localIndex.customDir,
            '<customDir>'
          ),
        },
      ],
    })
  );

  const definitions: LocalToolDefinition[] = [...tools.values()].map(({ name, description, shape, schema }) => ({
    name,
    description,
    inputSchema: toInputSchema(shape ? schema : null),
  }));

  const lookup = (name: string): CapturedTool => {
    const captured = tools.get(name);
    if (!captured) throw new Error(`Tool ${name} not found`);
    return captured;
  };

  return {
    has: (name) => tools.has(name),
    async call(name, args) {
      const captured = tools.get(name);
      if (!captured) return failure(`Tool ${name} not found`);
      const parsed = captured.schema.safeParse(applyNameAlias(captured.aliasTarget, args));
      if (!parsed.success) {
        return failure(`Input validation error: Invalid arguments for tool ${name}: ${describeIssues(parsed.error)}`);
      }
      try {
        // Tools with an input schema receive (args, ctx); tools without one receive (ctx).
        return await (captured.shape ? captured.handler(parsed.data, {}) : captured.handler({}));
      } catch (error) {
        return failure(error instanceof Error ? error.message : String(error));
      }
    },
    parseArgs: (name, args) => {
      const captured = lookup(name);
      return captured.schema.parse(applyNameAlias(captured.aliasTarget, args));
    },
    shapeKeys: (name) => {
      const captured = tools.get(name);
      return captured ? Object.keys(captured.shape ?? {}) : null;
    },
    definitions: () => definitions.map((definition) => ({ ...definition })),
    setStatusExtras(fn) {
      statusExtras = fn;
    },
  };
}
