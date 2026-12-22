import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildClientEntry,
  printClientEntry,
} from '../src/utils/clientEntry.js';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

/** Captures what the printer writes, one entry per call. */
function capture(): { writes: string[]; write: (text: string) => void } {
  const writes: string[] = [];
  return { writes, write: (text) => void writes.push(text) };
}

/** What the gateway printed for this entry before the printer was extracted, as compact JSON with its key order. */
const GATEWAY_ENTRY_JSON =
  '{"inputs":[{"id":"d365-gateway-token","type":"promptString","description":"D365 gateway token","password":true}],' +
  '"servers":{"d365-fno":{"type":"http","url":"http://127.0.0.1:3101/mcp","headers":{"Authorization":"Bearer ${input:d365-gateway-token}"}}}}';

describe('buildClientEntry', () => {
  it('gives an Authorization header with a Bearer prefix by default', () => {
    const entry = buildClientEntry({
      url: 'http://127.0.0.1:3101/mcp',
      inputId: 'some-input',
      inputDescription: 'Some description',
    });

    expect(entry.servers['d365-fno']?.headers).toEqual({ Authorization: 'Bearer ${input:some-input}' });
  });

  it('gives the bare input reference for an X-API-Key header, with no Bearer prefix', () => {
    const entry = buildClientEntry({
      url: 'http://localhost:3000/mcp',
      header: 'X-API-Key',
      inputId: 'd365-mcp-api-key',
      inputDescription: 'D365 FnO MCP API key',
    });

    expect(entry.servers['d365-fno']?.headers).toEqual({ 'X-API-Key': '${input:d365-mcp-api-key}' });
    expect(JSON.stringify(entry)).not.toContain('Bearer');
  });

  it('uses a custom entry name when one is given', () => {
    const entry = buildClientEntry({
      name: 'other-name',
      url: 'http://localhost:3000/mcp',
      inputId: 'id',
      inputDescription: 'description',
    });

    expect(Object.keys(entry.servers)).toEqual(['other-name']);
  });
});

describe('printClientEntry', () => {
  it('prints the gateway entry byte for byte', () => {
    const entry = buildClientEntry({
      name: 'd365-fno',
      url: 'http://127.0.0.1:3101/mcp',
      header: 'Authorization',
      inputId: 'd365-gateway-token',
      inputDescription: 'D365 gateway token',
    });
    const heading = 'D365 gateway listening on http://127.0.0.1:3101/mcp (hosted server: hosted.example.com)';
    const instruction =
      'Register it in place of the hosted d365-fno entry: .vscode/mcp.json for VS Code, .mcp.json for Visual Studio.';
    const notes = [
      'The token is the value of D365_GATEWAY_TOKEN.',
      'Other clients send the same URL with an "Authorization: Bearer <token>" header.',
    ];
    const { writes, write } = capture();

    printClientEntry({ heading, instruction, entry, notes }, write);

    expect(writes).toEqual([`${heading}\n`, instruction, JSON.stringify(entry, null, 2), `\n${notes.join('\n')}`]);
    const printed = JSON.parse(writes[2] ?? '') as unknown;
    expect(printed).toEqual({
      inputs: [{ id: 'd365-gateway-token', type: 'promptString', description: 'D365 gateway token', password: true }],
      servers: {
        'd365-fno': {
          type: 'http',
          url: 'http://127.0.0.1:3101/mcp',
          headers: { Authorization: 'Bearer ${input:d365-gateway-token}' },
        },
      },
    });
    // toEqual ignores key order; the compact form does not.
    expect(JSON.stringify(printed)).toBe(GATEWAY_ENTRY_JSON);
    expect(writes[2]).toBe(JSON.stringify(JSON.parse(GATEWAY_ENTRY_JSON), null, 2));
  });

  it('writes to the console by default', () => {
    const entry = buildClientEntry({ url: 'http://localhost:3000/mcp', inputId: 'id', inputDescription: 'description' });
    const logged: string[] = [];
    const spy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => void logged.push(args.join(' ')));

    printClientEntry({ heading: 'heading', instruction: 'instruction', entry, notes: ['note'] });

    expect(spy).toHaveBeenCalledTimes(4);
    expect(logged).toEqual(['heading\n', 'instruction', JSON.stringify(entry, null, 2), '\nnote']);
  });
});

describe('import boundary', () => {
  const srcRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');
  /** Modules that validate the server's environment eagerly and exit the process on a problem. */
  const forbidden = ['config.js', 'configLoader.js', path.join('server', 'start.js')].map((file) => path.join(srcRoot, file));

  const sourceFiles = (dir: string): string[] =>
    fs.readdirSync(dir, { withFileTypes: true }).flatMap((item) =>
      item.isDirectory() ? sourceFiles(path.join(dir, item.name)) : item.name.endsWith('.ts') ? [path.join(dir, item.name)] : []
    );

  /** Absolute paths (with the `.js` suffix as written) of every relative module a file imports. */
  function relativeImports(file: string): string[] {
    const specifiers = [...fs.readFileSync(file, 'utf8').matchAll(/(?:\bfrom\s+|\bimport\s*\(?\s*)['"](\.[^'"]*)['"]/g)];
    return specifiers.map((match) => path.resolve(path.dirname(file), match[1] ?? ''));
  }

  it('keeps the shared client entry and the gateway free of the eagerly validated server modules', () => {
    const files = [path.join(srcRoot, 'utils', 'clientEntry.ts'), ...sourceFiles(path.join(srcRoot, 'gateway'))];
    expect(files.length).toBeGreaterThan(1);

    const offenders = files.flatMap((file) =>
      relativeImports(file)
        .filter((target) => forbidden.includes(target))
        .map((target) => `${path.relative(srcRoot, file)} imports ${path.relative(srcRoot, target)}`)
    );

    expect(offenders).toEqual([]);
  });

  it('reads the imports of the modules it checks', () => {
    // The gateway has its own config.js; the guard must see it and tell it from src/config.js.
    const imports = relativeImports(path.join(srcRoot, 'gateway', 'server.ts'));
    expect(imports).toContain(path.join(srcRoot, 'gateway', 'config.js'));
    expect(imports).toContain(path.join(srcRoot, 'utils', 'clientEntry.js'));
    expect(imports).not.toContain(path.join(srcRoot, 'config.js'));
  });
});
