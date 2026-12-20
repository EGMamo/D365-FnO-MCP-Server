import fs from 'node:fs';
import path from 'node:path';
import { StreamableHTTPClientTransport, SdkHttpError, isInitializeRequest, isJSONRPCRequest } from '@modelcontextprotocol/client';
import type { JSONRPCMessage, JSONRPCRequest, Transport } from '@modelcontextprotocol/client';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { processIsAlive, readGatewayState } from '../gateway/stateFile.js';

/**
 * `connect`: an MCP server on stdin/stdout that forwards every message to a running gateway over Streamable HTTP.
 *
 * It exists for agent plugins (GitHub Copilot app, Copilot CLI, VS Code): a plugin's HTTP server entry is used as
 * written, with no environment variables, so it cannot carry each developer's gateway token. A plugin starts this
 * command instead, and the command finds the gateway and its token on this machine. Nothing is indexed or answered
 * here; the gateway's routing and privacy rules apply unchanged.
 */

const DEFAULT_PORT = 3101;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
/** JSON-RPC error code for "the gateway could not be reached"; in the implementation-defined server range. */
export const GATEWAY_UNREACHABLE = -32000;

export interface GatewayConnection {
  url: string;
  token: string;
  /** Where the URL and token came from, for messages; never the token itself. */
  source: string;
}

/** Why no connection could be resolved; the text goes to the agent and to stderr. */
export class ConnectSetupError extends Error {}

function readToken(file: string): string {
  let token: string;
  try {
    token = fs.readFileSync(file, 'utf8').trim();
  } catch (error) {
    throw new ConnectSetupError(
      `cannot read the gateway token file ${file} (${(error as NodeJS.ErrnoException).code ?? 'unknown error'}). ` +
        'Start the gateway once (d365-fno-mcp gateway) so it creates it, or set D365_GATEWAY_TOKEN.'
    );
  }
  if (!token) throw new ConnectSetupError(`the gateway token file ${file} is empty`);
  return token;
}

function checkedUrl(raw: string, name: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ConnectSetupError(`${name} must be an absolute URL such as http://127.0.0.1:${DEFAULT_PORT}/mcp`);
  }
  const loopback = url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname);
  if (url.protocol !== 'https:' && !loopback) {
    throw new ConnectSetupError(`${name} must use https:// (plain http:// is accepted only for 127.0.0.1, localhost and ::1)`);
  }
  return url.toString();
}

/**
 * Finds the gateway to forward to. In order:
 * 1. D365_GATEWAY_URL, if set, with D365_GATEWAY_TOKEN or the token file below;
 * 2. the state file a running gateway writes (~/.d365-fno/gateway.json, or D365_GATEWAY_STATE_FILE), if its process
 *    is alive: its URL and token file;
 * 3. http://127.0.0.1:<D365_GATEWAY_PORT or 3101>/mcp with D365_GATEWAY_TOKEN or the token file beside
 *    D365_LOCAL_INDEX_DB_PATH (default ./.d365/custom_index.db, from the current folder), as the gateway itself does.
 * D365_GATEWAY_TOKEN, when set, always wins over a token file.
 */
export function resolveGatewayConnection(env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()): GatewayConnection {
  const envToken = env.D365_GATEWAY_TOKEN?.trim() || null;
  const localTokenFile = (): string => {
    const dbPath = env.D365_LOCAL_INDEX_DB_PATH?.trim() || path.join('.d365', 'custom_index.db');
    return path.join(path.dirname(path.resolve(cwd, dbPath)), 'gateway-token');
  };
  const explicitUrl = env.D365_GATEWAY_URL?.trim();
  if (explicitUrl) {
    const url = checkedUrl(explicitUrl, 'D365_GATEWAY_URL');
    return { url, token: envToken ?? readToken(localTokenFile()), source: 'D365_GATEWAY_URL' };
  }
  const state = readGatewayState(env);
  if (state && processIsAlive(state.pid)) {
    return {
      url: checkedUrl(state.url, 'the gateway state file URL'),
      token: envToken ?? readToken(state.tokenFile),
      source: 'the running gateway',
    };
  }
  const portText = env.D365_GATEWAY_PORT?.trim();
  const port = portText ? Number(portText) : DEFAULT_PORT;
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new ConnectSetupError('D365_GATEWAY_PORT must be a port number');
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    token: envToken ?? readToken(localTokenFile()),
    source: 'the default gateway address',
  };
}

export interface BridgeOptions {
  /** The client side: the stdio transport in production, an in-memory one in tests. */
  client: Transport;
  /** Resolves the gateway each time a connection is opened, so a restarted gateway on a new port is found. */
  resolve: () => GatewayConnection;
  /** Diagnostics; stdout belongs to the protocol. */
  log?: (line: string) => void;
}

/** The handle of a running bridge. */
export interface Bridge {
  /** Resolves once the client side has closed and the gateway session has been ended. */
  closed: Promise<void>;
  close(): Promise<void>;
}

function isSessionGone(error: unknown): boolean {
  return error instanceof SdkHttpError && error.status === 404;
}

/**
 * Forwards messages between `client` and the gateway. The upstream connection opens on the first message.
 * When the gateway restarts, its sessions are gone (HTTP 404): the bridge then repeats the client's own
 * `initialize` on a new connection, hidden from the client, and sends the message again once. A request that
 * cannot be delivered is answered with a JSON-RPC error that says how to start the gateway.
 */
export function startBridge(options: BridgeOptions): Bridge {
  const { client, resolve } = options;
  const log = options.log ?? ((line: string) => process.stderr.write(`[d365-fno connect] ${line}\n`));
  let upstream: StreamableHTTPClientTransport | null = null;
  let clientInitialize: JSONRPCRequest | null = null;
  let initializedSent = false;
  let replaySeq = 0;
  const internal = new Map<string | number, (message: JSONRPCMessage) => void>();
  let closing = false;
  let resolveClosed!: () => void;
  const closed = new Promise<void>((r) => (resolveClosed = r));

  const onUpstreamMessage = (transport: StreamableHTTPClientTransport) => (message: JSONRPCMessage) => {
    if (transport !== upstream) return;
    if ('id' in message && message.id !== undefined && !('method' in message)) {
      const waiter = internal.get(message.id);
      if (waiter) {
        internal.delete(message.id);
        waiter(message);
        return;
      }
      if (clientInitialize && message.id === clientInitialize.id && 'result' in message) {
        const version = (message.result as { protocolVersion?: unknown }).protocolVersion;
        if (typeof version === 'string') transport.setProtocolVersion(version);
      }
    }
    client.send(message).catch((error: unknown) => log(`could not write to the client: ${String(error)}`));
  };

  const open = async (): Promise<StreamableHTTPClientTransport> => {
    const connection = resolve();
    const transport = new StreamableHTTPClientTransport(new URL(connection.url), {
      requestInit: { headers: { Authorization: `Bearer ${connection.token}` } },
    });
    transport.onmessage = onUpstreamMessage(transport);
    transport.onerror = (error) => {
      if (transport === upstream && !closing) log(`gateway: ${error.message}`);
    };
    await transport.start();
    upstream = transport;
    log(`forwarding to ${connection.url} (from ${connection.source})`);
    return transport;
  };

  const drop = async (transport: StreamableHTTPClientTransport | null) => {
    if (!transport) return;
    if (upstream === transport) upstream = null;
    await transport.close().catch(() => {});
  };

  /** Opens a new connection and repeats the client's handshake on it, without showing it to the client. */
  const reopen = async (): Promise<StreamableHTTPClientTransport> => {
    await drop(upstream);
    const transport = await open();
    if (!clientInitialize) return transport;
    const id = `d365-connect-reinit-${++replaySeq}`;
    const answered = new Promise<JSONRPCMessage>((r) => internal.set(id, r));
    await transport.send({ ...clientInitialize, id });
    const answer = await answered;
    if (!('result' in answer)) throw new Error('the gateway refused the repeated initialize');
    const version = (answer.result as { protocolVersion?: unknown }).protocolVersion;
    if (typeof version === 'string') transport.setProtocolVersion(version);
    if (initializedSent) await transport.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    log('the gateway restarted; reconnected and repeated the handshake');
    return transport;
  };

  const fail = (message: JSONRPCMessage, reason: string) => {
    log(reason);
    if (!isJSONRPCRequest(message)) return;
    client
      .send({ jsonrpc: '2.0', id: message.id, error: { code: GATEWAY_UNREACHABLE, message: `D365 gateway: ${reason}` } })
      .catch(() => {});
  };

  const describe = (error: unknown): string => {
    if (error instanceof ConnectSetupError) return error.message;
    if (error instanceof SdkHttpError && error.status === 401) {
      return 'the gateway refused the token (HTTP 401). Restart the gateway, or check D365_GATEWAY_TOKEN.';
    }
    const cause = (error as { cause?: { code?: string } }).cause?.code;
    if (cause === 'ECONNREFUSED' || cause === 'ECONNRESET') {
      return 'the gateway is not running. Start it with `d365-fno-mcp gateway` and try again.';
    }
    return error instanceof Error ? error.message : String(error);
  };

  const forward = async (message: JSONRPCMessage) => {
    if (closing) return;
    if (isInitializeRequest(message)) {
      // A new handshake starts a new session.
      clientInitialize = message as JSONRPCRequest;
      initializedSent = false;
      await drop(upstream);
    }
    if ('method' in message && message.method === 'notifications/initialized') initializedSent = true;
    let transport: StreamableHTTPClientTransport;
    try {
      transport = upstream ?? (await open());
    } catch (error) {
      fail(message, describe(error));
      return;
    }
    try {
      await transport.send(message);
      return;
    } catch (error) {
      if (!isSessionGone(error) || !clientInitialize || isInitializeRequest(message)) {
        fail(message, describe(error));
        return;
      }
    }
    // The gateway no longer knows the session: reconnect once and resend.
    try {
      const fresh = await reopen();
      await fresh.send(message);
    } catch (error) {
      fail(message, describe(error));
    }
  };

  // Messages are forwarded in arrival order, each started without waiting for the previous answer, except that
  // nothing overtakes a handshake (initialize must reach the gateway before the requests that follow it).
  let handshake: Promise<void> = Promise.resolve();
  client.onmessage = (message: JSONRPCMessage) => {
    if (isInitializeRequest(message)) {
      handshake = handshake.then(() => forward(message));
      return;
    }
    void handshake.then(() => forward(message));
  };

  const close = async () => {
    if (closing) return;
    closing = true;
    const transport = upstream;
    upstream = null;
    if (transport) {
      await transport.terminateSession().catch(() => {});
      await transport.close().catch(() => {});
    }
    await client.close().catch(() => {});
    resolveClosed();
  };
  client.onclose = () => {
    void close();
  };
  client.onerror = (error) => log(`client: ${error.message}`);
  void client.start();
  return { closed, close };
}

/** Runs `connect`: checks the setup once (to fail fast with a clear message), then serves stdio until stdin ends. */
export async function connectCommand(env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const log = (line: string) => process.stderr.write(`[d365-fno connect] ${line}\n`);
  try {
    resolveGatewayConnection(env);
  } catch (error) {
    // Not fatal: the gateway may be started after the agent. Each request then says what is missing.
    log(error instanceof Error ? error.message : String(error));
  }
  const bridge = startBridge({ client: new StdioServerTransport(), resolve: () => resolveGatewayConnection(env), log });
  await bridge.closed;
  return 0;
}
