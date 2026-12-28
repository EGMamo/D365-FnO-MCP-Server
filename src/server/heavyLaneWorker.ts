import { parentPort, workerData } from 'node:worker_threads';
import type { McpServer, CallToolResult } from '@modelcontextprotocol/server';
import { openDbReadOnly } from '../indexer/db.js';
import { findQueryPatternsDir, loadQueryPatterns } from '../knowledge/queryPatterns.js';
import { registerIndexTools } from './indexTools.js';
import { WARM_UP_REQUEST, type HeavyLaneReply, type HeavyLaneRequest, type HeavyLaneWorkerData } from './heavyLane.js';
import { warmHeavyTools } from './heavyWarmUp.js';

/**
 * Heavy tool worker thread (src/server/heavyLane.ts): opens the served index read-only for itself, registers the
 * index tools exactly as `serve` does (registerIndexTools), keeps the callbacks of the tools it was asked for and
 * answers one call at a time. Source file reads stay off, as in `serve` (sourceFiles.ts starts with none allowed).
 */

type ToolCallback = (...args: unknown[]) => CallToolResult | Promise<CallToolResult>;

interface Handler {
  callback: ToolCallback;
  takesArguments: boolean;
}

function collectHandlers(data: HeavyLaneWorkerData): Map<string, Handler> {
  const wanted = new Set(data.tools);
  const handlers = new Map<string, Handler>();
  const db = openDbReadOnly(data.indexDbPath);
  const recorder = {
    registerTool: (name: string, config: { inputSchema?: unknown }, callback: ToolCallback): void => {
      if (wanted.has(name)) handlers.set(name, { callback, takesArguments: config.inputSchema !== undefined });
    },
    registerResource: (): void => undefined,
    registerPrompt: (): void => undefined,
  };
  registerIndexTools(recorder as unknown as McpServer, db, data.settings, loadQueryPatterns(findQueryPatternsDir(data.knowledgeDir)));
  const calls = new Map([...handlers].map(([name, handler]) => [name, (args: unknown) => handler.callback(args, {})]));
  handlers.set(WARM_UP_REQUEST, {
    callback: async () => ({ content: [{ type: 'text', text: JSON.stringify(await warmHeavyTools(db, calls)) }] }),
    takesArguments: false,
  });
  return handlers;
}

const port = parentPort;
if (port) {
  const send = (message: HeavyLaneReply): void => port.postMessage(message);
  const handlers = collectHandlers(workerData as HeavyLaneWorkerData);
  port.on('message', (request: HeavyLaneRequest) => {
    void (async () => {
      const handler = handlers.get(request.name);
      if (!handler) throw new Error(`The heavy tool worker has no tool ${request.name}.`);
      // A tool with an input schema is called with (args, ctx), one without with (ctx); no index tool reads ctx.
      return handler.takesArguments ? handler.callback(request.args, {}) : handler.callback({});
    })().then(
      (result) => send({ type: 'result', id: request.id, result }),
      (error: unknown) => send({ type: 'error', id: request.id, message: error instanceof Error ? error.message : String(error) })
    );
  });
  send({ type: 'ready', tools: [...handlers.keys()] });
}
