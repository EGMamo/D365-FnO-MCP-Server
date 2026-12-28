import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';

/**
 * Other spellings of a tool's object-name parameter.
 *
 * The tools name the object they read in different ways (find_usages takes `name`, get_data_entity_details
 * `entityName`, get_table_schema `tableName`, get_method_source `objectName`), and a model that has just used one
 * tool often calls the next with the previous tool's spelling. That call used to fail and cost the chat a second
 * round trip. A tool that has exactly one of the parameters below now reads any of the others as that parameter
 * when it is not given. The listed schema does not change: the other spellings are accepted, not advertised.
 */
export const NAME_ALIAS_TARGETS: readonly string[] = Object.freeze([
  'className',
  'edtName',
  'entityName',
  'enumName',
  'formName',
  'name',
  'objectName',
  'queryName',
  'tableName',
]);

/** The parameter the other spellings stand for in a tool with this input shape, or null when the tool takes no alias. */
export function nameAliasTarget(shapeKeys: readonly string[]): string | null {
  const targets = shapeKeys.filter((key) => NAME_ALIAS_TARGETS.includes(key));
  return targets.length === 1 ? (targets[0] as string) : null;
}

/**
 * `args` with another spelling moved to `target`, when `target` is not given and the other spellings that are given
 * as strings all carry the same value; otherwise `args` itself.
 */
export function applyNameAlias(target: string | null, args: unknown): unknown {
  if (!target || typeof args !== 'object' || args === null || Array.isArray(args)) return args;
  const record = args as Record<string, unknown>;
  if (record[target] !== undefined) return args;
  const given = NAME_ALIAS_TARGETS.filter((key) => key !== target && typeof record[key] === 'string');
  if (given.length === 0 || given.some((key) => record[key] !== record[given[0] as string])) return args;
  const rest = Object.fromEntries(Object.entries(record).filter(([key]) => !given.includes(key)));
  return { ...rest, [target]: record[given[0] as string] };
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
