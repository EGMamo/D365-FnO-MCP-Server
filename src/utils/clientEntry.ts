/**
 * The MCP client entry (VS Code `.vscode/mcp.json` / Visual Studio `.mcp.json` shape) that `gateway` prints
 * once it listens. This module must stay free of `src/config.ts`, `src/configLoader.ts` and
 * `src/server/start.ts`: the gateway imports it, and those modules validate the server's environment eagerly.
 */

/** Name agents and the prebuilt agent definitions expect for the D365 server entry; shared so a pasted entry replaces the old one. */
export const CLIENT_ENTRY_NAME = 'd365-fno';

export interface ClientEntryOptions {
  /** Entry name under "servers"; defaults to `d365-fno`. */
  name?: string;
  url: string;
  /** `Authorization` sends `Bearer <input>`, `X-API-Key` sends the input as is; defaults to `Authorization`. */
  header?: 'Authorization' | 'X-API-Key';
  /** The input id the client asks the secret under; the VS Code form of a secret prompt. */
  inputId: string;
  inputDescription: string;
}

export interface ClientEntry {
  inputs: Array<{ id: string; type: 'promptString'; description: string; password: true }>;
  servers: Record<string, { type: 'http'; url: string; headers: Record<string, string> }>;
}

/** Builds the entry object; property order is part of the printed text, so keep it as is. */
export function buildClientEntry(options: ClientEntryOptions): ClientEntry {
  const reference = '${input:' + options.inputId + '}';
  const headerName = options.header ?? 'Authorization';
  return {
    inputs: [{ id: options.inputId, type: 'promptString', description: options.inputDescription, password: true }],
    servers: {
      [options.name ?? CLIENT_ENTRY_NAME]: {
        type: 'http',
        url: options.url,
        headers: { [headerName]: headerName === 'Authorization' ? 'Bearer ' + reference : reference },
      },
    },
  };
}

export interface ClientEntryPrintout {
  /** First line, followed by a blank line. */
  heading: string;
  /** Says where the entry goes. */
  instruction: string;
  entry: ClientEntry;
  /** Lines printed after a blank line, below the entry. */
  notes: readonly string[];
}

/** Prints a client entry that points at a server, ready to paste. Writes to stdout unless told otherwise. */
export function printClientEntry(printout: ClientEntryPrintout, write: (text: string) => void = (text) => console.log(text)): void {
  write(`${printout.heading}\n`);
  write(printout.instruction);
  write(JSON.stringify(printout.entry, null, 2));
  write(`\n${printout.notes.join('\n')}`);
}
