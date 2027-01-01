import { PrivateFileError, readPrivateFile } from '../utils/ownerOnly.js';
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

/** The command that starts the gateway, as the package running `connect` names it. */
export type GatewayBin = 'd365-fno-mcp' | 'd365-fno-mcp-server';

function readToken(file: string, bin: GatewayBin): string {
  let token: string;
  try {
    token = readPrivateFile(file).trim();
  } catch (error) {
    if (error instanceof PrivateFileError) {
      throw new ConnectSetupError(
        `cannot use the gateway token file ${file}. ${error.message}. ` +
        'Verify that the file has no links, belongs to your account and is private. Check its parent directories too.'
      );
    }
    const code = (error as NodeJS.ErrnoException).code ?? 'unknown error';
    const advice = code === 'ENOENT'
      ? `Start the gateway once (${bin} gateway) so it creates it, or set D365_GATEWAY_TOKEN.`
      : 'Check the token path and your access to the file and its parent directories. ' +
        'Use the same private D365_LOCAL_INDEX_DB_PATH as the gateway, or set D365_GATEWAY_TOKEN.';
    throw new ConnectSetupError(`cannot read the gateway token file ${file} (${code}). ${advice}`);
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
export function resolveGatewayConnection(
  env: NodeJS.ProcessEnv = process.env,
  cwd = process.cwd(),
  bin: GatewayBin = 'd365-fno-mcp'
): GatewayConnection {
  const envToken = env.D365_GATEWAY_TOKEN?.trim() || null;
  const localTokenFile = (): string => {
    const dbPath = env.D365_LOCAL_INDEX_DB_PATH?.trim() || path.join('.d365', 'custom_index.db');
    return path.join(path.dirname(path.resolve(cwd, dbPath)), 'gateway-token');
  };
  const explicitUrl = env.D365_GATEWAY_URL?.trim();
  if (explicitUrl) {
    const url = checkedUrl(explicitUrl, 'D365_GATEWAY_URL');
    return { url, token: envToken ?? readToken(localTokenFile(), bin), source: 'D365_GATEWAY_URL' };
  }
  const state = readGatewayState(env);
  if (state && processIsAlive(state.pid)) {
    const endpoint = new URL(checkedUrl(state.url, 'the gateway state file URL'));
    if (!LOOPBACK_HOSTS.has(endpoint.hostname) || endpoint.pathname !== '/mcp' || endpoint.username || endpoint.password) {
      throw new ConnectSetupError('Use D365_GATEWAY_URL to explicitly select a non-local endpoint');
    }
    return {
      url: checkedUrl(state.url, 'the gateway state file URL'),
      token: envToken ?? readToken(state.tokenFile, bin),
      source: 'the running gateway',
    };
  }
  const portText = env.D365_GATEWAY_PORT?.trim();
  const port = portText ? Number(portText) : DEFAULT_PORT;
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new ConnectSetupError('D365_GATEWAY_PORT must be a port number');
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    token: envToken ?? readToken(localTokenFile(), bin),
    source: 'the default gateway address',
  };
}

export interface BridgeOptions {
  /** Named in the "start the gateway" error; defaults to the developer package's command. */
  bin?: GatewayBin;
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

/** The request never reached a gateway (nothing listens, or the connection dropped): safe to reconnect for the next one. */
function isConnectionFailure(error: unknown): boolean {
  const code = (error as { cause?: { code?: string } }).cause?.code;
  return code === 'ECONNREFUSED' || code === 'ECONNRESET' || code === 'EHOSTUNREACH' || code === 'UND_ERR_SOCKET';
}

/** A dropped connection: the request may or may not have reached the gateway. */
function isDroppedConnection(error: unknown): boolean {
  const code = (error as { cause?: { code?: string } }).cause?.code;
  return code === 'ECONNRESET' || code === 'UND_ERR_SOCKET';
}

/** The longest a replaced connection stays open for answers still on their way. */
const DISCARDED_CLOSE_AFTER_MS = 60_000;

/** How long closing waits for the gateway to end the session before it closes the connection anyway. */
const TERMINATE_TIMEOUT_MS = 2_000;

/**
 * Forwards messages between `client` and the gateway. The upstream connection opens on the first message.
 * When the gateway restarts, its sessions are gone (HTTP 404): the bridge then repeats the client's own
 * `initialize` on a new connection, hidden from the client, and sends the message again once; the same when the
 * old address refuses the connection (a gateway restarted on another port), since the request was never delivered,
 * and after a dropped connection for requests that are harmless to repeat (read-only tool calls, lists, reads).
 * Requests that fail together share one reconnect. Any other failed connection (dropped, wrong token) is discarded,
 * so the next request resolves the gateway again and repeats the handshake first; the failed request itself is
 * answered with a JSON-RPC error and not sent again, because it may or may not have run.
 */
export function startBridge(options: BridgeOptions): Bridge {
  const { client, resolve } = options;
  const bin = options.bin ?? 'd365-fno-mcp';
  const log = options.log ?? ((line: string) => process.stderr.write(`[d365-fno connect] ${line}\n`));
  let upstream: StreamableHTTPClientTransport | null = null;
  /** The reconnect in progress, shared by every request that needs a connection meanwhile. */
  let connecting: Promise<StreamableHTTPClientTransport> | null = null;
  let clientInitialize: JSONRPCRequest | null = null;
  /** Bumped by every client initialize; a reconnect begun under an older handshake must not install its connection. */
  let generation = 0;
  let initializedSent = false;
  let replaySeq = 0;
  const internal = new Map<string | number, (message: JSONRPCMessage) => void>();
  /** Ids of the client's tools/list requests, to learn which tools only read (their answers say so). */
  const toolListRequests = new Set<string | number>();
  const readOnlyTools = new Set<string>();
  let closing = false;
  let resolveClosed!: () => void;
  const closed = new Promise<void>((r) => (resolveClosed = r));

  const onUpstreamMessage = (transport: StreamableHTTPClientTransport) => (message: JSONRPCMessage) => {
    if ('id' in message && message.id !== undefined && !('method' in message)) {
      // An answer counts only if the request with that id was last sent on this connection: a late answer from a
      // connection the request was retried away from, or for an id the client has since reused, is dropped.
      const owned = owner.get(message.id) === transport;
      settle(transport, message.id);
      // Answers to the hidden handshake arrive before the transport becomes the current one.
      const waiter = internal.get(message.id);
      if (waiter) {
        internal.delete(message.id);
        if (owned) waiter(message);
        return;
      }
      if (!owned) {
        log(`dropped a stale answer for request ${String(message.id)}`);
        return;
      }
    }
    // Answers from a connection that was replaced still go to the client: a parallel request that succeeded on it
    // before the switch is not sent again, so its answer is the only one. Only the current connection's handshake
    // sets the protocol version.
    if ('id' in message && message.id !== undefined && toolListRequests.delete(message.id) && 'result' in message) {
      const tools = (message.result as { tools?: { name?: unknown; annotations?: { readOnlyHint?: unknown } }[] }).tools ?? [];
      for (const tool of tools) {
        if (typeof tool.name !== 'string') continue;
        if (tool.annotations?.readOnlyHint === true) readOnlyTools.add(tool.name);
        else readOnlyTools.delete(tool.name);
      }
    }
    if (transport === upstream && clientInitialize && 'id' in message && message.id === clientInitialize.id && 'result' in message) {
      const version = (message.result as { protocolVersion?: unknown }).protocolVersion;
      if (typeof version === 'string') transport.setProtocolVersion(version);
    }
    client.send(message).catch((error: unknown) => log(`could not write to the client: ${String(error)}`));
  };

  /** A new connection to the gateway as resolved now; not yet the current one. */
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
    log(`forwarding to ${connection.url} (from ${connection.source})`);
    return transport;
  };

  // Closing a transport aborts every request still open on it, including an answer still streaming after send()
  // returned. So a discarded connection is closed only once no request sent on it waits for its answer.
  const pending = new Map<StreamableHTTPClientTransport, Set<string | number>>();
  /** The connection each outstanding request id was last sent on; only that connection's answer is forwarded. */
  const owner = new Map<string | number, StreamableHTTPClientTransport>();
  const discarded = new WeakSet<StreamableHTTPClientTransport>();
  const closeIfIdle = (transport: StreamableHTTPClientTransport) => {
    if (discarded.has(transport) && !pending.get(transport)?.size) {
      pending.delete(transport);
      void transport.close().catch(() => {});
    }
  };
  const settle = (transport: StreamableHTTPClientTransport, id: string | number) => {
    pending.get(transport)?.delete(id);
    if (owner.get(id) === transport) owner.delete(id);
    closeIfIdle(transport);
  };
  const sendOn = async (transport: StreamableHTTPClientTransport, message: JSONRPCMessage): Promise<void> => {
    const id = isJSONRPCRequest(message) ? message.id : undefined;
    if (id !== undefined) {
      if (!pending.has(transport)) pending.set(transport, new Set());
      pending.get(transport)!.add(id);
      owner.set(id, transport);
    }
    try {
      await transport.send(message);
    } catch (error) {
      if (id !== undefined) settle(transport, id);
      throw error;
    }
  };

  /** Drops `transport` if it is still the current connection; a newer one is left alone. */
  const discard = (transport: StreamableHTTPClientTransport) => {
    if (upstream === transport) upstream = null;
    discarded.add(transport);
    closeIfIdle(transport);
    // An answer that never comes (the gateway died mid-stream) must not keep the connection forever.
    setTimeout(() => {
      for (const id of pending.get(transport) ?? []) if (owner.get(id) === transport) owner.delete(id);
      pending.delete(transport);
      void transport.close().catch(() => {});
    }, DISCARDED_CLOSE_AFTER_MS).unref();
  };

  /** Repeats the client's handshake on `transport`, hidden from the client. Throws if the gateway refuses it. */
  const replay = async (transport: StreamableHTTPClientTransport): Promise<void> => {
    if (!clientInitialize) return;
    const id = `d365-connect-reinit-${++replaySeq}`;
    const answered = new Promise<JSONRPCMessage>((r) => internal.set(id, r));
    try {
      await sendOn(transport, { ...clientInitialize, id });
    } catch (error) {
      internal.delete(id);
      throw error;
    }
    const answer = await answered;
    if (!('result' in answer)) throw new Error('the gateway refused the repeated initialize');
    const version = (answer.result as { protocolVersion?: unknown }).protocolVersion;
    if (typeof version === 'string') transport.setProtocolVersion(version);
    if (initializedSent) await sendOn(transport, { jsonrpc: '2.0', method: 'notifications/initialized' });
  };

  /**
   * The current connection, or a new one: resolved again and, after the client's handshake, initialized the same way.
   * A connection becomes current only once its handshake succeeded, so a failed attempt leaves nothing behind.
   */
  const connection = (): Promise<StreamableHTTPClientTransport> => {
    if (upstream) return Promise.resolve(upstream);
    connecting ??= (async () => {
      const startedIn = generation;
      const transport = await open();
      try {
        await replay(transport);
      } catch (error) {
        discard(transport);
        throw error;
      }
      if (startedIn !== generation) {
        // The client started a new handshake meanwhile; its connection wins.
        discard(transport);
        if (upstream) return upstream;
        throw new Error('the client restarted its handshake; send the request again');
      }
      if (clientInitialize) log('reconnected to the gateway and repeated the handshake');
      upstream = transport;
      return transport;
    })().finally(() => {
      connecting = null;
    });
    return connecting;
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
    if (isConnectionFailure(error)) return `the gateway is not running. Start it with \`${bin} gateway\` and try again.`;
    return error instanceof Error ? error.message : String(error);
  };

  /**
   * Whether running `message` twice is harmless: anything but a tool call, and a call of a tool the gateway
   * marks read-only. Only such a request is sent again after a dropped connection, where it may already have run.
   */
  const repeatable = (message: JSONRPCMessage): boolean => {
    if (!('method' in message) || message.method !== 'tools/call') return true;
    const name = (message.params as { name?: unknown } | undefined)?.name;
    return typeof name === 'string' && readOnlyTools.has(name);
  };

  const forward = async (message: JSONRPCMessage) => {
    if (closing) return;
    if (isJSONRPCRequest(message)) {
      if (message.method === 'tools/list') toolListRequests.add(message.id);
      else toolListRequests.delete(message.id);
    }
    let transport: StreamableHTTPClientTransport;
    try {
      if (isInitializeRequest(message)) {
        // A new handshake starts a new session, sent as the client wrote it.
        clientInitialize = message as JSONRPCRequest;
        initializedSent = false;
        generation++;
        if (upstream) discard(upstream);
        await connecting?.catch(() => {});
        transport = await open();
        upstream = transport;
      } else {
        if ('method' in message && message.method === 'notifications/initialized') initializedSent = true;
        transport = await connection();
      }
    } catch (error) {
      fail(message, describe(error));
      return;
    }
    try {
      await sendOn(transport, message);
      return;
    } catch (error) {
      // A refused connection means the request was never delivered, so it is as safe to send again as a lost session.
      const retryable =
        isSessionGone(error) ||
        (error as { cause?: { code?: string } }).cause?.code === 'ECONNREFUSED' ||
        (isDroppedConnection(error) && repeatable(message));
      if (!retryable || isInitializeRequest(message) || (isSessionGone(error) && !clientInitialize)) {
        // Refused, dropped or a rotated token: the next request starts over with a freshly resolved gateway.
        if (isConnectionFailure(error) || isDroppedConnection(error) || (error instanceof SdkHttpError && error.status === 401) || isSessionGone(error)) {
          discard(transport);
        }
        fail(message, describe(error));
        return;
      }
      // The gateway did not run the request (no such session, nothing listened), or running it again is harmless:
      // reconnect (shared) and send again once.
      discard(transport);
    }
    try {
      const fresh = await connection();
      await sendOn(fresh, message);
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
      // An unanswered DELETE must not keep the process alive.
      let timer: NodeJS.Timeout | undefined;
      const deadline = new Promise<void>((r) => {
        timer = setTimeout(r, TERMINATE_TIMEOUT_MS);
        timer.unref();
      });
      await Promise.race([transport.terminateSession().catch(() => {}), deadline]);
      clearTimeout(timer);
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
export async function connectCommand(env: NodeJS.ProcessEnv = process.env, bin: GatewayBin = 'd365-fno-mcp'): Promise<number> {
  const log = (line: string) => process.stderr.write(`[d365-fno connect] ${line}\n`);
  try {
    resolveGatewayConnection(env, process.cwd(), bin);
  } catch (error) {
    // Not fatal: the gateway may be started after the agent. Each request then says what is missing.
    log(error instanceof Error ? error.message : String(error));
  }
  const bridge = startBridge({
    client: new StdioServerTransport(),
    resolve: () => resolveGatewayConnection(env, process.cwd(), bin),
    log,
    bin,
  });
  await bridge.closed;
  return 0;
}
