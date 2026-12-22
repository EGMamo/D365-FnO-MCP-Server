import type { McpServer } from '@modelcontextprotocol/server';

/** The registration methods the tool modules call on a server. */
const REGISTER_METHODS = ['registerTool', 'registerResource', 'registerPrompt'] as const;
type RegisterMethod = (typeof REGISTER_METHODS)[number];

/** Registers on `server` what `register` adds; `register` itself runs only on the first call. */
export type SharedRegistrations = (server: McpServer, register: (server: McpServer) => void) => void;

/**
 * Keeps one group of registrations for every server built afterwards.
 *
 * A 2026-era request gets a server of its own, and building the zod schemas of all tools took most of the request
 * (about 3 ms). The first call runs `register` and records what it registers; every call, the first included, then
 * makes those registrations on its server, with the same schemas and handlers.
 *
 * So the group must not depend on the caller or the session: per-caller wrappers (the knowledge filter, the result
 * budget) go around the call and are applied to each server anew. `register` may use only the methods above, and not
 * what they return.
 */
export function createSharedRegistrations(): SharedRegistrations {
  let recorded: { method: RegisterMethod; args: unknown[] }[] | null = null;
  return (server, register) => {
    if (!recorded) {
      const calls: { method: RegisterMethod; args: unknown[] }[] = [];
      const recorder = Object.fromEntries(
        REGISTER_METHODS.map((method) => [method, (...args: unknown[]): void => void calls.push({ method, args })])
      );
      register(recorder as unknown as McpServer);
      // Kept only once `register` finished, so a failed first call is not replayed half done.
      recorded = calls;
    }
    const target = server as unknown as Record<RegisterMethod, (...args: unknown[]) => unknown>;
    for (const { method, args } of recorded) target[method](...args);
  };
}
