import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';

/**
 * `name` as another spelling of a tool's object-name parameter.
 *
 * The tools name the object they read in different ways (find_usages takes `name`, get_data_entity_details
 * `entityName`, get_table_schema `tableName`), and a model that has just used one tool often calls the next with
 * `name`. That call used to fail validation and cost the chat a second round trip. A tool that has exactly one of
 * the parameters below, and no `name` of its own, now reads `name` as that parameter when it is not given. The
 * listed schema does not change: `name` is accepted, not advertised.
 */
export const NAME_ALIAS_TARGETS: readonly string[] = Object.freeze([
  'className',
  'edtName',
  'entityName',
  'enumName',
  'formName',
  'objectName',
  'queryName',
  'tableName',
]);

/** The parameter `name` stands for in a tool with this input shape, or null when the tool takes no alias. */
export function nameAliasTarget(shapeKeys: readonly string[]): string | null {
  if (shapeKeys.includes('name')) return null;
  const targets = shapeKeys.filter((key) => NAME_ALIAS_TARGETS.includes(key));
  return targets.length === 1 ? (targets[0] as string) : null;
}

/** `args` with `name` moved to `target`, when `name` is a string and `target` is not given; otherwise `args` itself. */
export function applyNameAlias(target: string | null, args: unknown): unknown {
  if (!target || typeof args !== 'object' || args === null || Array.isArray(args)) return args;
  const record = args as Record<string, unknown>;
  if (typeof record.name !== 'string' || record[target] !== undefined) return args;
  const { name, ...rest } = record;
  return { ...rest, [target]: name };
}

/**
 * The schema to register in place of `schema`: the same object, except that validation applies the alias first.
 * Returns `schema` itself when the tool takes no alias.
 */
export function withNameAlias<T extends z.ZodObject>(schema: T): T {
  const target = nameAliasTarget(Object.keys(schema.shape));
  if (!target) return schema;
  const standard = schema['~standard'];
  const aliased = { ...standard, validate: (value: unknown, ...rest: unknown[]) => (standard.validate as (...args: unknown[]) => unknown)(applyNameAlias(target, value), ...rest) };
  return new Proxy(schema, {
    get: (object, property) => {
      if (property === '~standard') return aliased;
      const value: unknown = Reflect.get(object, property, object);
      return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(object) : value;
    },
  });
}

/** Runs `register` with `server.registerTool` patched so every tool it registers accepts the alias (withNameAlias). */
export function registerWithNameAlias(server: McpServer, register: () => void): void {
  const original = server.registerTool.bind(server) as (...args: unknown[]) => unknown;
  const patched = (...args: unknown[]) => {
    const config = args[1] as { inputSchema?: unknown } | undefined;
    if (config && config.inputSchema instanceof z.ZodObject) args[1] = { ...config, inputSchema: withNameAlias(config.inputSchema) };
    return original(...args);
  };
  (server as unknown as { registerTool: typeof patched }).registerTool = patched;
  try {
    register();
  } finally {
    (server as unknown as { registerTool: typeof original }).registerTool = original;
  }
}
