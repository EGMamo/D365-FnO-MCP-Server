import { describe, expect, it, vi } from 'vitest';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { createSharedRegistrations } from '../src/server/sharedRegistrations.js';
import { registerWithResultBudget } from '../src/tools/result.js';

const newServer = () => new McpServer({ name: 'shared-test', version: '0.0.0' });
const echo = (server: McpServer) => {
  server.registerTool('echo', { description: 'Echo', inputSchema: z.object({ text: z.string() }) }, async ({ text }) => ({
    content: [{ type: 'text', text }],
  }));
  server.registerPrompt('hello', { description: 'Hello' }, () => ({ messages: [] }));
};

async function connect(server: McpServer): Promise<Client> {
  const [mine, theirs] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'c', version: '0.0.0' });
  await Promise.all([server.connect(theirs), client.connect(mine)]);
  return client;
}

describe('shared registrations', () => {
  it('builds the group once and registers it on every server', async () => {
    const register = vi.fn(echo);
    const shared = createSharedRegistrations();
    for (const word of ['first', 'second']) {
      const server = newServer();
      shared(server, register);
      const client = await connect(server);
      expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(['echo']);
      expect((await client.listPrompts()).prompts.map((prompt) => prompt.name)).toEqual(['hello']);
      expect((await client.callTool({ name: 'echo', arguments: { text: word } })).content).toEqual([{ type: 'text', text: word }]);
      expect((await client.callTool({ name: 'echo', arguments: {} })).isError).toBe(true);
      await client.close();
    }
    expect(register).toHaveBeenCalledTimes(1);
  });

  it('applies the wrappers around it to each server, so per-caller state stays apart', async () => {
    const shared = createSharedRegistrations();
    const calls: string[] = [];
    const build = (caller: string) => {
      const server = newServer();
      const original = server.registerTool.bind(server) as (...args: unknown[]) => unknown;
      (server as unknown as { registerTool: unknown }).registerTool = (...args: unknown[]) => {
        const handler = args.at(-1) as (...callArgs: unknown[]) => unknown;
        return original(...args.slice(0, -1), (...callArgs: unknown[]) => {
          calls.push(caller);
          return handler(...callArgs);
        });
      };
      registerWithResultBudget(server, () => shared(server, echo));
      return server;
    };
    const a = await connect(build('a'));
    const b = await connect(build('b'));
    await a.callTool({ name: 'echo', arguments: { text: 'x' } });
    await b.callTool({ name: 'echo', arguments: { text: 'x' } });
    expect(calls).toEqual(['a', 'b']);
    await Promise.all([a.close(), b.close()]);
  });

  it('does not keep a group whose registration failed', () => {
    const shared = createSharedRegistrations();
    expect(() => shared(newServer(), (server) => { echo(server); throw new Error('boom'); })).toThrow('boom');
    const register = vi.fn(echo);
    shared(newServer(), register);
    expect(register).toHaveBeenCalledTimes(1);
  });
});
