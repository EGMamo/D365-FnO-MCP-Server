import { createMcpHandler, isLegacyRequest, type AuthInfo, type McpHttpHandler, type McpServer, type Server as McpLowLevelServer } from '@modelcontextprotocol/server';
import { NodeStreamableHTTPServerTransport, toNodeHandler, toWebRequest } from '@modelcontextprotocol/node';
import express, { type Express, type NextFunction, type Request, type Response, type Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { createHash, randomUUID, timingSafeEqual } from 'crypto';
import { createServer, type Server } from 'http';
import { logger } from '../utils/logger.js';
import { INDEX_VERSION_HEADER, readDeclaredClientVersion } from '../indexer/appVersion.js';
import { digestKey, type ApiKeyEntry, type RegistryKeys } from './apiKeys.js';
import { createTrustedProxyMatcher, effectiveClientIp } from './clientAddress.js';
import type { StatusProvider } from './serverStatus.js';

/** `McpServer` (the hosted server) or the SDK's low-level `Server` (the gateway); both serve either protocol era. */
export type ConnectableServer = McpServer | McpLowLevelServer;

export type ServerFactory = (context?: SessionContext) => ConnectableServer;

/**
 * What the transport knows about the caller when it asks for a server.
 *
 * A 2025-era client gets one server per session (`scope: 'session'`), built at `initialize` and kept until the
 * session ends. A 2026-07-28 client has no session: it gets a fresh server for every request
 * (`scope: 'request'`), so whatever must outlive one request is looked up by `callerKey`.
 */
export interface SessionContext {
  /**
   * D365 application version the client declared for its own
   * PackagesLocalDirectory, used to warn about SDK drift at session start.
   */
  clientSdkVersion?: string | null;
  /** How long the server serves: one 2025-era session, or one 2026-era request. Absent means a session. */
  scope?: 'session' | 'request';
  /** SHA-256 of the API key the request presented: names the caller across requests without holding the key. */
  callerKey?: string;
}

export interface HttpTransportOptions {
  port: number;
  /** Interface to bind; empty or undefined binds every interface. */
  host?: string;
  /** Accepted fixed API keys (settings). At least one is required unless `registryKeys` is given. */
  apiKeys: ApiKeyEntry[];
  /**
   * Developer keys from the key registry, read on every request. A session opened with one of them is closed when
   * the key disappears from the registry (revoked here or on another replica).
   */
  registryKeys?: RegistryKeys;
  version: string;
  /** Single-user loopback gateway: charge the operational quota only to authenticated requests. */
  gatewayQuota?: boolean;
  rateLimitMaxRequests: number;
  rateLimitWindowMs: number;
  requestTimeoutMs: number;
  /** Number of trusted reverse-proxy hops. 0 = do not trust X-Forwarded-For. */
  trustProxyHops?: number;
  /** Explicit direct/intermediate proxy IP addresses or CIDR ranges. Required when proxy trust is enabled. */
  trustedProxyCidrs?: readonly string[];
  maxConcurrentSessions?: number;
  /**
   * Most sessions one API key may hold at once, so a single client cannot take
   * every slot from the others. Omitted or 0 means only the global cap applies.
   */
  maxSessionsPerApiKey?: number;
  sessionIdleTimeoutMs?: number;
  sessionSweepIntervalMs?: number;
  /**
   * Most requests of 2026-era clients that may be open at once, event streams (subscriptions/listen) included.
   * Those clients have no session, so the session caps above never count them; without this a single key could
   * hold any number of streams open. Further requests get 503. Default 200.
   */
  maxOpenRequests?: number;
  /** The same per API key; further requests of that key get 429. 0 applies only the total. Default 32. */
  maxOpenRequestsPerApiKey?: number;
  /**
   * Opt-in, for a single-user loopback listener (the gateway): when the session cap is reached, an `initialize` closes
   * the least recently used session of the SAME API key that has no request or event stream open and has been idle at
   * least this long, instead of being refused. For clients that never end their sessions (headless runs). Omitted or 0
   * keeps the default: refuse with 503 until the idle sweep frees a slot. The cap itself still bounds memory.
   */
  evictIdleSessionsAtCapAfterMs?: number;
  /**
   * Routes mounted at `/admin`, before API-key authentication and the JSON body parser: they authenticate the
   * caller themselves (the admin key) and parse their own bodies. Key administration uses it.
   */
  admin?: AdminRoutes;
  /**
   * Readiness gate. While it reports not ready, `/health` answers 503 and
   * authenticated requests are refused with 503, so a platform probe routes no
   * traffic to this replica. Omitted means always ready. `/status`, when there
   * is one, is the exception: it answers while not ready, saying so.
   */
  readiness?: ReadinessProbe;
  /**
   * Host header values (`host:port`, compared case-insensitively) the server
   * answers to. Any other request gets 403 before rate limiting and auth,
   * `/health` and `/live` included, which stops DNS rebinding against a
   * loopback listener. Omitted means no Host check.
   */
  allowedHosts?: readonly string[];
  /**
   * Tells authenticated callers what this server is serving: mounts `GET /status` and sends the indexed
   * application version in the `x-d365-index-version` response header. Omitted, neither exists (the gateway
   * runs this way).
   */
  status?: StatusProvider;
}

export interface ReadinessProbe {
  isReady(): boolean;
}

export interface AdminRoutes {
  router: Router;
}

interface JsonRpcErrorBody {
  jsonrpc: '2.0';
  id: string | number | null;
  error: { code: number; message: string };
}

interface SessionEntry {
  transport: NodeStreamableHTTPServerTransport;
  server: ConnectableServer;
  lastActivity: number;
  /** False while the initialize handshake is still in flight (slot reserved). */
  initialized: boolean;
  /** Name of the API key that opened the session; other keys may not use it. */
  apiKeyName: string;
  /** SHA-256 of the key that opened the session. Owns the session: a key's *name* may collide across
   * the fixed `MCP_API_KEYS` list and the registry, but its digest cannot. */
  apiKeyDigest: string;
  /** Digest of the registry key that opened the session (memory only), or null for a fixed key. */
  registryDigest: string | null;
  /** Requests of this session whose response is still open, event streams included; such a session is never evicted. */
  openRequests: number;
}

const SESSION_SWEEP_INTERVAL_MS = 60_000;
/**
 * Largest request body read, in bytes. The largest declared tool input is 2,000,000 characters of XML
 * (convert_security_customizations); in JSON a quote, a backslash or a line break takes two bytes and a non-Latin
 * letter up to three, so the body of a call the tool accepts can be several times that. Read only after the API key
 * is checked.
 */
export const MAX_BODY_BYTES = 8 * 1024 * 1024;
const DEFAULT_MAX_OPEN_REQUESTS = 200;
const DEFAULT_MAX_OPEN_REQUESTS_PER_API_KEY = 32;
/** Seconds a 2026-era client is asked to wait when too many of its requests are open; a request usually ends within one. */
const OPEN_REQUEST_RETRY_AFTER_SECONDS = 2;

function jsonRpcError(code: number, message: string, id: string | number | null = null): JsonRpcErrorBody {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

/** Constant-time string comparison that does not leak length via early exit. */
function safeEqual(a: string, b: string): boolean {
  const hashA = createHash('sha256').update(Buffer.from(a, 'utf-8')).digest();
  const hashB = createHash('sha256').update(Buffer.from(b, 'utf-8')).digest();
  return timingSafeEqual(hashA, hashB);
}

/**
 * Finds the key entry matching `presented`. Every entry is compared, with no
 * early exit, so the response time does not depend on which key matched.
 */
function authenticate(presented: string, keys: readonly ApiKeyEntry[]): ApiKeyEntry | undefined {
  let match: ApiKeyEntry | undefined;
  for (const entry of keys) {
    if (safeEqual(presented, entry.key)) match = entry;
  }
  return match;
}

/** What the 401 says when no key was sent at all. */
const NO_KEY_MESSAGE = 'Unauthorized: no API key was sent. Send it as the X-API-Key header or as Authorization: Bearer <key>.';
/** What the 401 says for a key that is not (or no longer) accepted. */
const UNKNOWN_KEY_MESSAGE =
  'Unauthorized: the API key was not recognized. It may have been revoked; ask your operator for a new key.';

/** Seconds a client is asked to wait before it tries a full server again. */
const SESSION_RETRY_AFTER_SECONDS = 30;

/** Extract a presented API key from `X-API-Key` or `Authorization: Bearer ...`. */
function extractApiKey(req: Request): string | undefined {
  const header = req.headers['x-api-key'];
  if (typeof header === 'string' && header.length > 0) return header;

  const auth = req.headers.authorization;
  if (typeof auth === 'string' && /^Bearer\s+/i.test(auth)) {
    const value = auth.replace(/^Bearer\s+/i, '').trim();
    if (value.length > 0) return value;
  }
  return undefined;
}

/** Longest tool or method name copied into a log line; a caller chooses these. */
const LOGGED_NAME_MAX = 100;

/** The JSON-RPC method of a request body and, for a tool call, the tool: names only, never arguments. */
export function describeRpc(body: unknown): { rpcMethod?: string; tool?: string } {
  const message: unknown = Array.isArray(body) ? body[0] : body;
  if (typeof message !== 'object' || message === null) return {};
  const { method, params } = message as { method?: unknown; params?: unknown };
  if (typeof method !== 'string') return {};
  const rpcMethod = method.slice(0, LOGGED_NAME_MAX);
  const tool = method === 'tools/call' && typeof params === 'object' && params !== null ? (params as { name?: unknown }).name : undefined;
  return typeof tool === 'string' ? { rpcMethod, tool: tool.slice(0, LOGGED_NAME_MAX) } : { rpcMethod };
}

/**
 * Build the Express application exposing the MCP Streamable HTTP transport.
 * Exported separately from `startHttpServer` so tests can drive it directly.
 */
export function createHttpApp(createMcpServer: ServerFactory, options: HttpTransportOptions): Express {
  if (options.apiKeys.length === 0 && !options.registryKeys) {
    throw new Error('The HTTP transport requires at least one API key.');
  }
  const app = express();
  const sessions = new Map<string, SessionEntry>();
  const trustProxyHops = options.trustProxyHops ?? 0;
  const isTrustedProxy = createTrustedProxyMatcher(options.trustedProxyCidrs ?? []);
  const maxConcurrentSessions = options.maxConcurrentSessions ?? 100;
  const maxSessionsPerApiKey = options.maxSessionsPerApiKey ?? 0;
  const sessionIdleTimeoutMs = options.sessionIdleTimeoutMs ?? 30 * 60 * 1000;
  const sessionSweepIntervalMs = options.sessionSweepIntervalMs ?? SESSION_SWEEP_INTERVAL_MS;
  const evictIdleAfterMs = options.evictIdleSessionsAtCapAfterMs ?? 0;
  const maxOpenRequests = options.maxOpenRequests ?? DEFAULT_MAX_OPEN_REQUESTS;
  const maxOpenRequestsPerApiKey = options.maxOpenRequestsPerApiKey ?? DEFAULT_MAX_OPEN_REQUESTS_PER_API_KEY;
  const idleMinutes = Math.max(1, Math.round(sessionIdleTimeoutMs / 60_000));
  const serverBusy = `Server busy: the maximum number of concurrent sessions is open. Retry shortly; idle sessions end after ${idleMinutes} minutes.`;
  const keyAtCap = `Too many sessions: this API key already holds its maximum number of sessions. Close one you no longer use, or wait: idle sessions end after ${idleMinutes} minutes.`;

  /**
   * Resolve the client IP. `req.ip` is only trustworthy when a known number of
   * reverse proxies sit in front of us; otherwise a client can forge
   * `X-Forwarded-For` and rotate its rate-limit key at will. Even with trusted
   * hops configured, the direct socket peer must match the operator's explicit
   * proxy allowlist; every other client is keyed on its socket address.
   */
  const clientIp = (req: Request): string =>
    effectiveClientIp(trustProxyHops, isTrustedProxy, req.socket.remoteAddress, req.ip);

  app.disable('x-powered-by');
  if (trustProxyHops > 0) {
    app.set('trust proxy', (address: string, index: number) => index < trustProxyHops && isTrustedProxy(address));
    let nextProxyWarning = 0;
    app.use((req: Request, _res: Response, next: NextFunction) => {
      const peer = req.socket.remoteAddress;
      if ((req.headers['x-forwarded-for'] || req.headers['x-forwarded-proto']) && Date.now() >= nextProxyWarning && !isTrustedProxy(peer)) {
        nextProxyWarning = Date.now() + 60_000;
        logger.warn('Ignored forwarding headers from an unlisted peer', { peer });
      }
      next();
    });
  }

  // ── Host allowlist ────────────────────────────────────────────────────────
  // First in the chain, so a rebinding page is refused before its body is
  // parsed, before it spends rate-limit budget and before auth runs.
  if (options.allowedHosts) {
    const allowedHosts = new Set(options.allowedHosts.map((host) => host.toLowerCase()));
    app.use((req: Request, res: Response, next: NextFunction) => {
      const host = req.headers.host?.toLowerCase();
      if (host !== undefined && allowedHosts.has(host)) return next();
      logger.warn('Request refused: Host header not allowed', { ip: clientIp(req), path: req.path, host });
      res.status(403).json(jsonRpcError(-32000, 'Forbidden: Host header not allowed'));
    });
  }

  // ── Rate limiting ─────────────────────────────────────────────────────────
  // Before the body parser, so a malformed or oversized body (which the parser
  // turns into an error that skips every later middleware) still spends budget.
  app.use(
    rateLimit({
      windowMs: options.rateLimitWindowMs,
      max: options.gatewayQuota ? options.rateLimitMaxRequests * 10 : options.rateLimitMaxRequests,
      standardHeaders: !options.gatewayQuota,
      legacyHeaders: false,
      skip: (req) => req.path === '/health' || req.path === '/live',
      // Key on the client IP alone. The rate limiter runs before authentication,
      // so a client-controlled credential header must not be part of the bucket key;
      // a per-key throttle would belong behind verified auth.
      keyGenerator: (req: Request) => clientIp(req),
      handler: (req, res) => {
        logger.warn('Rate limit exceeded', { ip: clientIp(req), path: req.path });
        const reset = (req as Request & { rateLimit?: { resetTime?: Date } }).rateLimit?.resetTime;
        const seconds = Math.max(1, Math.ceil(((reset?.getTime() ?? Date.now() + options.rateLimitWindowMs) - Date.now()) / 1000));
        res.status(429).json(jsonRpcError(-32029, `Too many requests from this address. Retry in ${seconds} seconds.`));
      },
    }),
  );

  // ── Admin routes ──────────────────────────────────────────────────────────
  // Before the JSON parser and API-key auth: they parse their own (small) bodies and check the admin key.
  if (options.admin) app.use('/admin', options.admin.router);

  const isReady = () => options.readiness?.isReady() ?? true;

  // ── Health checks (unauthenticated) ───────────────────────────────────────
  // `/health` is readiness: 200 only once the index is open. `/live` is liveness.
  app.get('/health', (_req: Request, res: Response) => {
    if (!isReady()) {
      res.status(503).set('Retry-After', '10').json({ status: 'starting', version: options.version });
      return;
    }
    res.json({ status: 'ok', version: options.version });
  });
  app.get('/live', (_req: Request, res: Response) => {
    res.json({ status: 'alive', version: options.version });
  });

  // ── API key auth ──────────────────────────────────────────────────────────
  app.use((req: Request, res: Response, next: NextFunction) => {
    const presented = extractApiKey(req);
    let name: string | undefined;
    let registryDigest: string | null = null;
    if (presented) {
      name = authenticate(presented, options.apiKeys)?.name;
      if (name === undefined && options.registryKeys) {
        // A lookup by digest: the digest of a 256-bit random key tells a timing observer nothing it could use.
        const digest = digestKey(presented);
        name = options.registryKeys.developerKeys().get(digest);
        if (name !== undefined) registryDigest = digest;
      }
    }
    if (name === undefined) {
      logger.warn('Unauthorized request', { ip: clientIp(req), method: req.method, path: req.path, keySent: presented !== undefined });
      res.status(401).json({ error: presented ? UNKNOWN_KEY_MESSAGE : NO_KEY_MESSAGE });
      return;
    }
    // Only the key's name is recorded anywhere; the key itself is never logged.
    // The digest binds the session and the per-key cap: names are unique within the fixed list and within
    // the registry, but not across the two, so a name would let a colliding key adopt another key's session.
    res.locals.apiKeyName = name;
    res.locals.apiKeyDigest = digestKey(presented as string);
    res.locals.registryDigest = registryDigest;
    logger.info('Request', { method: req.method, path: req.path, ip: clientIp(req), apiKey: name });
    // How long the answer took, and for which tool: without it a slow call cannot be told from a slow client.
    // The time runs from here to the end of the response, so it includes waiting behind other calls; a stream a
    // client keeps open (GET /mcp) is logged when it closes.
    const startedAt = Date.now();
    const path = req.path;
    res.once('close', () => {
      logger.info('Request done', {
        method: req.method,
        path,
        apiKey: name,
        status: res.statusCode,
        durationMs: Date.now() - startedAt,
        ...describeRpc(req.body),
      });
    });
    next();
  });

  if (options.gatewayQuota) {
    app.use(rateLimit({
      windowMs: options.rateLimitWindowMs,
      max: options.rateLimitMaxRequests,
      keyGenerator: (_req, res) => res.locals.apiKeyDigest as string,
      standardHeaders: true,
      legacyHeaders: false,
      handler: (_req, res) => {
        res.status(429).json(jsonRpcError(-32029, 'Too many requests for this key. Retry later.'));
      },
    }));
  }

  // Bound the cost of buffering before express.json starts reading, across both protocol generations.
  const parseBody = express.json({ limit: MAX_BODY_BYTES });
  const readers = new Map<string, number>();
  let reading = 0;
  app.use((req: Request, res: Response, next: NextFunction) => {
    if (!req.is('application/json')) return next();
    const digest = res.locals.apiKeyDigest as string;
    const held = readers.get(digest) ?? 0;
    if (reading >= 8 || held >= 2) {
      res.status(reading >= 8 ? 503 : 429).set('Retry-After', '1').set('Connection', 'close')
        .json(jsonRpcError(-32000, 'Too many concurrent uploads. Retry shortly.'));
      return;
    }
    reading++;
    readers.set(digest, held + 1);
    let active = true;
    const release = () => {
      if (!active) return false;
      active = false;
      clearTimeout(timer);
      res.off('close', release);
      req.off('aborted', release);
      reading--;
      const left = (readers.get(digest) ?? 1) - 1;
      if (left) readers.set(digest, left);
      else readers.delete(digest);
      return true;
    };
    const timer = setTimeout(() => {
      if (!release()) return;
      res.status(408).set('Connection', 'close').json(jsonRpcError(-32000, 'Request body timed out'));
      req.destroy();
    }, Math.min(30_000, options.requestTimeoutMs));
    timer.unref();
    res.once('close', release);
    req.once('aborted', release);
    parseBody(req, res, (error?: unknown) => {
      if (release()) next(error);
    });
  });

  // ── What this server is serving ───────────────────────────────────────────
  // After authentication, so an unauthenticated caller learns nothing; before the readiness gate, so it answers
  // while the server is starting. Nothing here may fail a request: the version is only a header.
  if (options.status) {
    const status = options.status;
    app.use((_req: Request, res: Response, next: NextFunction) => {
      try {
        const version = isReady() ? status.indexVersion() : null;
        // The provider normalises the version, so only digits and dots can pass; anything else is left out.
        if (version !== null && /^[0-9]+(\.[0-9]+){3}$/.test(version)) res.setHeader(INDEX_VERSION_HEADER, version);
      } catch {
        // An unknown version is no reason to refuse a request.
      }
      next();
    });
    app.get('/status', (_req: Request, res: Response) => {
      try {
        res.set('Cache-Control', 'no-store').json(
          status.describe({
            ready: isReady(),
            keyName: res.locals.apiKeyName as string,
            sessions: { active: sessions.size, max: maxConcurrentSessions, maxPerKey: maxSessionsPerApiKey },
          })
        );
      } catch (err) {
        // Not `message`: the logger's own message field would overwrite it and the reason would be lost.
        logger.error('Status unavailable', { error: String(err) });
        res.status(500).json({ error: 'status unavailable' });
      }
    });
  }

  // ── Readiness gate ────────────────────────────────────────────────────────
  app.use((_req: Request, res: Response, next: NextFunction) => {
    if (isReady()) return next();
    res.status(503).set('Retry-After', '10').json(jsonRpcError(-32000, 'Server is starting: the index is not ready'));
  });

  // ── JSON-RPC envelope validation ──────────────────────────────────────────
  app.use((req: Request, res: Response, next: NextFunction) => {
    if (req.method !== 'POST') return next();
    const body: unknown = req.body;
    const messages = Array.isArray(body) ? body : [body];
    const valid =
      messages.length > 0 &&
      messages.every((m) => {
        if (typeof m !== 'object' || m === null) return false;
        const rec = m as Record<string, unknown>;
        if (rec.jsonrpc !== '2.0') return false;
        // Requests and notifications carry a method.
        if (typeof rec.method === 'string') return true;
        // Responses to server-initiated requests carry an id + result/error.
        return 'id' in rec && ('result' in rec || 'error' in rec);
      });

    if (!valid) {
      const id =
        !Array.isArray(body) && typeof body === 'object' && body !== null
          ? ((body as Record<string, unknown>).id as string | number | null | undefined) ?? null
          : null;
      res.status(400).json(jsonRpcError(-32600, 'Invalid Request: missing "jsonrpc" or "method"', id));
      return;
    }
    return next();
  });

  // ── Per-request response timeout ──────────────────────────────────────────
  // This guard is response-only: it fails the HTTP request with 504 when nothing
  // has been sent in time. It cannot cancel work already in flight — the MCP SDK's
  // `transport.handleRequest` takes no AbortSignal, and synchronous SQLite
  // queries are not cancellable from Node once started.
  app.use((req: Request, res: Response, next: NextFunction) => {
    const timer = setTimeout(() => {
      if (!res.headersSent) {
        logger.error('Request timed out', {
          path: req.path,
          ip: clientIp(req),
          timeoutMs: options.requestTimeoutMs,
        });
        res.status(504).json(jsonRpcError(-32000, 'Request timed out'));
      }
    }, options.requestTimeoutMs);
    timer.unref?.();
    res.on('close', () => clearTimeout(timer));
    next();
  });

  const closeSession = (sid: string, entry: SessionEntry, reason: string): void => {
    sessions.delete(sid);
    logger.info('Closing session', { sessionId: sid, reason, active: sessions.size });
    void Promise.resolve(entry.transport.close()).catch((err: unknown) => {
      logger.error('Failed to close session transport', { sessionId: sid, message: String(err) });
    });
    void Promise.resolve(entry.server.close()).catch((err: unknown) => {
      logger.error('Failed to close session server', { sessionId: sid, message: String(err) });
    });
  };

  /**
   * At the cap, with eviction on: closes the least recently used session of `apiKeyDigest` that is initialized, has
   * nothing open and has been idle at least `evictIdleAfterMs`. Returns whether a slot was freed.
   */
  const evictIdleSession = (apiKeyDigest: string): boolean => {
    if (evictIdleAfterMs <= 0) return false;
    const now = Date.now();
    let oldest: [string, SessionEntry] | null = null;
    for (const candidate of sessions) {
      const entry = candidate[1];
      if (entry.apiKeyDigest !== apiKeyDigest || !entry.initialized || entry.openRequests > 0) continue;
      if (now - entry.lastActivity < evictIdleAfterMs) continue;
      if (!oldest || entry.lastActivity < oldest[1].lastActivity) oldest = candidate;
    }
    if (!oldest) return false;
    closeSession(oldest[0], oldest[1], 'evicted: least recently used idle session at the cap');
    return true;
  };

  // ── Idle session sweep ────────────────────────────────────────────────────
  const sweep = setInterval(() => {
    const now = Date.now();
    for (const [sid, entry] of sessions) {
      if (now - entry.lastActivity <= sessionIdleTimeoutMs) continue;
      closeSession(sid, entry, 'idle');
    }
  }, sessionSweepIntervalMs);
  sweep.unref?.();
  app.locals.sessionSweep = sweep;
  app.locals.sessions = sessions;
  /** 2026-era exchanges still open (a subscriptions/listen stream can stay open for hours), by registry key digest. */
  const modernExchanges = new Map<Response, string>();
  /** Every 2026-era exchange still open, by the digest of the key that sent it: what the open-request caps count. */
  const openModernRequests = new Map<Response, string>();
  app.locals.openModernRequests = openModernRequests;
  // ── Revocation ────────────────────────────────────────────────────────────
  // A registry key that is gone ends every session it opened, open event stream included, and every 2026-era
  // exchange it still has open.
  const stopWatchingKeys = options.registryKeys?.onChange(() => {
    const current = options.registryKeys?.developerKeys();
    if (!current) return;
    for (const [sid, entry] of [...sessions]) {
      if (entry.registryDigest !== null && !current.has(entry.registryDigest)) closeSession(sid, entry, 'key revoked');
    }
    for (const [res, digest] of [...modernExchanges]) {
      if (current.has(digest)) continue;
      modernExchanges.delete(res);
      logger.info('Closing a 2026-era MCP stream', { reason: 'key revoked' });
      res.destroy();
    }
  });
  app.locals.stopWatchingKeys = stopWatchingKeys;

  /** Closes every session and every 2026-era exchange in flight; graceful shutdown uses it to end SSE streams. */
  app.locals.closeAllSessions = (): void => {
    for (const [sid, entry] of [...sessions]) closeSession(sid, entry, 'shutdown');
    void (app.locals.modernHandler as McpHttpHandler | undefined)?.close().catch((err: unknown) => {
      logger.error('Failed to close the MCP request handler', { message: String(err) });
    });
  };

  // ── 2026-07-28 clients ────────────────────────────────────────────────────
  // A request that carries the per-request protocol envelope is served statelessly: the SDK builds a server for
  // it, answers, and closes the server again. Everything 2025-era (initialize, session requests, GET streams,
  // DELETE) stays on the session transport below. Authentication, rate limiting, the readiness gate and the
  // response timeout above apply to both. The caller reaches the factory through authInfo, which the SDK passes
  // through untouched.
  const modern = createMcpHandler(
    ({ authInfo }) => {
      const extra = (authInfo?.extra ?? {}) as { callerKey?: string; clientSdkVersion?: string | null };
      return createMcpServer({ scope: 'request', callerKey: extra.callerKey, clientSdkVersion: extra.clientSdkVersion ?? null });
    },
    {
      // Sessionful 2025 traffic never reaches it; routing below sends only envelope-carrying requests here.
      legacy: 'reject',
      onerror: (error) => logger.warn('MCP request failed', { message: error.message }),
    }
  );
  const serveModern = toNodeHandler(modern, {
    onerror: (error) => logger.error('MCP request could not be served', { message: error.message }),
  });
  app.locals.modernHandler = modern;

  /** True for a POST that carries the 2026-07-28 per-request envelope; everything else is 2025-era. */
  const isModernRequest = async (req: Request): Promise<boolean> => {
    if (req.method !== 'POST') return false;
    return !(await isLegacyRequest(await toWebRequest(req, req.body), req.body));
  };

  /** First JSON-RPC message method in the body, if any. */
  const firstMethod = (body: unknown): string | undefined => {
    const msg = Array.isArray(body) ? body[0] : body;
    if (typeof msg !== 'object' || msg === null) return undefined;
    const method = (msg as Record<string, unknown>).method;
    return typeof method === 'string' ? method : undefined;
  };

  const firstId = (body: unknown): string | number | null => {
    const msg = Array.isArray(body) ? body[0] : body;
    if (typeof msg !== 'object' || msg === null) return null;
    const id = (msg as Record<string, unknown>).id;
    return typeof id === 'string' || typeof id === 'number' ? id : null;
  };

  // ── MCP endpoint ──────────────────────────────────────────────────────────
  const handleMcp = async (req: Request, res: Response, next: NextFunction) => {
    try {
      const sessionId = req.headers['mcp-session-id'] as string | undefined;

      if (sessionId) {
        const existing = sessions.get(sessionId);
        if (!existing) {
          res.status(404).json({ error: 'Session not found. Please reconnect.' });
          return;
        }
        if (existing.apiKeyDigest !== (res.locals.apiKeyDigest as string)) {
          logger.warn('Session used with a different API key', {
            sessionId,
            sessionKey: existing.apiKeyName,
            presentedKey: res.locals.apiKeyName as string,
          });
          res.status(403).json({ error: 'Session belongs to a different API key' });
          return;
        }
        existing.lastActivity = Date.now();
        // Counted until the response closes, so an open event stream keeps the session from being evicted.
        existing.openRequests++;
        res.once('close', () => {
          existing.openRequests--;
          existing.lastActivity = Date.now();
        });
        await existing.transport.handleRequest(req, res, req.body);
        existing.lastActivity = Date.now();
        return;
      }

      if (await isModernRequest(req)) {
        const apiKeyDigest = res.locals.apiKeyDigest as string;
        // No session to count, so open requests are: checked and reserved in one synchronous step, before a server is built.
        if (openModernRequests.size >= maxOpenRequests) {
          logger.warn('Open request limit reached', { open: openModernRequests.size, max: maxOpenRequests });
          res
            .status(503)
            .set('Retry-After', String(OPEN_REQUEST_RETRY_AFTER_SECONDS))
            .json(jsonRpcError(-32000, 'Server busy: the maximum number of open requests is reached. Retry shortly.', firstId(req.body)));
          return;
        }
        if (maxOpenRequestsPerApiKey > 0) {
          let held = 0;
          for (const digest of openModernRequests.values()) if (digest === apiKeyDigest) held++;
          if (held >= maxOpenRequestsPerApiKey) {
            logger.warn('Per-key open request limit reached', { apiKey: res.locals.apiKeyName as string, open: held, max: maxOpenRequestsPerApiKey });
            res
              .status(429)
              .set('Retry-After', String(OPEN_REQUEST_RETRY_AFTER_SECONDS))
              .json(
                jsonRpcError(
                  -32000,
                  'Too many open requests: this API key already has its maximum number of requests and event streams open. Wait for one to finish or close a stream.',
                  firstId(req.body)
                )
              );
            return;
          }
        }
        openModernRequests.set(res, apiKeyDigest);
        res.once('close', () => openModernRequests.delete(res));
        // The digest, never the key: the SDK hands authInfo to the server factory and its handlers.
        const auth: AuthInfo = {
          token: apiKeyDigest,
          clientId: res.locals.apiKeyName as string,
          scopes: [],
          extra: { callerKey: apiKeyDigest, clientSdkVersion: readDeclaredClientVersion(req.headers) },
        };
        (req as Request & { auth?: AuthInfo }).auth = auth;
        const registryDigest = res.locals.registryDigest as string | null;
        if (registryDigest !== null) {
          modernExchanges.set(res, registryDigest);
          res.once('close', () => modernExchanges.delete(res));
        }
        await serveModern(req, res, req.body);
        return;
      }

      // Without a session ID the only legal request is `initialize`. Anything else
      // must be rejected *before* we allocate a transport + McpServer, otherwise an
      // unauthenticated-shaped request stream would leak one server per request.
      if (req.method !== 'POST' || firstMethod(req.body) !== 'initialize') {
        res
          .status(400)
          .json(jsonRpcError(-32600, 'Bad Request: mcp-session-id header required for non-initialize requests', firstId(req.body)));
        return;
      }

      const apiKeyName = res.locals.apiKeyName as string;
      const apiKeyDigest = res.locals.apiKeyDigest as string;
      // Pre-check the cap before allocating any transport or McpServer. The
      // post-reservation check below still guards the tiny race window.
      if (sessions.size >= maxConcurrentSessions && !evictIdleSession(apiKeyDigest)) {
        logger.warn('Session limit reached', { active: sessions.size, max: maxConcurrentSessions });
        res.status(503).set('Retry-After', String(SESSION_RETRY_AFTER_SECONDS)).json(jsonRpcError(-32000, serverBusy));
        return;
      }

      // Counts reserved slots too, and runs synchronously up to the reservation
      // below, so concurrent initializations cannot overshoot the per-key cap.
      if (maxSessionsPerApiKey > 0) {
        let held = 0;
        for (const s of sessions.values()) if (s.apiKeyDigest === apiKeyDigest) held++;
        if (held >= maxSessionsPerApiKey && !evictIdleSession(apiKeyDigest)) {
          logger.warn('Per-key session limit reached', { apiKey: apiKeyName, active: held, max: maxSessionsPerApiKey });
          res.status(429).set('Retry-After', String(SESSION_RETRY_AFTER_SECONDS)).json(jsonRpcError(-32000, keyAtCap, firstId(req.body)));
          return;
        }
      }

      const newSessionId = randomUUID();
      const transport = new NodeStreamableHTTPServerTransport({
        sessionIdGenerator: () => newSessionId,
        onsessioninitialized: (sid: string) => {
          const entry = sessions.get(sid);
          if (entry) entry.initialized = true;
          logger.info('Session initialized', { sessionId: sid, apiKey: apiKeyName, active: sessions.size });
        },
      });

      const mcpServer = createMcpServer({ clientSdkVersion: readDeclaredClientVersion(req.headers) });
      const entry: SessionEntry = {
        transport,
        server: mcpServer,
        lastActivity: Date.now(),
        initialized: false,
        apiKeyName,
        apiKeyDigest,
        registryDigest: (res.locals.registryDigest as string | null | undefined) ?? null,
        openRequests: 0,
      };

      // Reserve the slot synchronously so concurrent initializations cannot all
      // observe a stale `sessions.size` and blow past the cap.
      sessions.set(newSessionId, entry);
      if (sessions.size > maxConcurrentSessions && !evictIdleSession(apiKeyDigest)) {
        sessions.delete(newSessionId);
        logger.warn('Session limit reached', { active: sessions.size, max: maxConcurrentSessions });
        res.status(503).set('Retry-After', String(SESSION_RETRY_AFTER_SECONDS)).json(jsonRpcError(-32000, serverBusy));
        return;
      }

      transport.onclose = () => {
        if (sessions.delete(newSessionId)) {
          logger.info('Session closed', { sessionId: newSessionId, apiKey: apiKeyName, active: sessions.size });
        }
      };

      let handshakeOk = false;
      try {
        await mcpServer.connect(transport);
        await transport.handleRequest(req, res, req.body);
        handshakeOk = sessions.get(newSessionId)?.initialized ?? false;
        entry.lastActivity = Date.now();
      } finally {
        // If `onsessioninitialized` never fired (client disconnect, transport error,
        // rejected handshake) the reservation must be released along with the server.
        if (!handshakeOk && sessions.get(newSessionId) === entry) {
          closeSession(newSessionId, entry, 'initialize did not complete');
        }
      }
    } catch (err) {
      if (res.headersSent) {
        logger.error('Request failed after response started', { message: String(err) });
        return;
      }
      next(err);
    }
  };

  app.all('/mcp', handleMcp);

  app.use((_req: Request, res: Response) => {
    res.status(404).json({ error: 'Not Found. MCP endpoint is at /mcp' });
  });

  // ── Error handler (also converts body-parser failures) ────────────────────
  app.use((err: Error & { type?: string; status?: number }, _req: Request, res: Response, _next: NextFunction) => {
    if (res.headersSent) return;
    if (err?.type === 'entity.too.large') {
      logger.warn('Request body too large');
      res.status(413).json(jsonRpcError(-32600, `Request body too large: the limit is ${MAX_BODY_BYTES / (1024 * 1024)} MB.`));
      return;
    }
    if (err?.type === 'entity.parse.failed') {
      res.status(400).json(jsonRpcError(-32700, 'Parse error'));
      return;
    }
    // Any other client error from the body parser (unsupported charset or
    // content encoding, aborted upload) keeps its own 4xx status: it is the
    // caller's fault, so it must not surface as a 500 or page on-call.
    if (typeof err?.status === 'number' && err.status >= 400 && err.status < 500) {
      logger.warn('Request body rejected', { type: err.type, status: err.status });
      res.status(err.status).json(jsonRpcError(-32600, `Invalid Request: ${err.message}`));
      return;
    }
    logger.error('Unhandled request error', { message: err?.message });
    res.status(500).json(jsonRpcError(-32603, 'Internal error'));
  });

  return app;
}

export interface RunningHttpServer {
  server: Server;
  /** Resolves only after binding succeeds; rejects when the listener cannot start. */
  listening: Promise<void>;
  /** Closes every MCP session so their SSE streams end before the listener closes. */
  closeAllSessions: () => void;
  /**
   * Tells 2026-era clients that the tool list changed, on the subscription streams they opened
   * (subscriptions/listen). A 2025-era session is told by its own server instead.
   */
  notifyToolsChanged: () => void;
}

/** Start the MCP Streamable HTTP transport server. */
export function startHttpServer(
  createMcpServer: ServerFactory,
  options: HttpTransportOptions,
): RunningHttpServer {
  const app = createHttpApp(createMcpServer, options);
  const httpServer = createServer(app);

  const logListening = () => {
    const address = httpServer.address();
    if (!address || typeof address === 'string') {
      logger.error('HTTP listener did not report a TCP address');
      return;
    }
    const port = address.port;
    logger.info('MCP HTTP transport listening', {
      port,
      host: options.host || 'all interfaces',
      endpoint: `http://localhost:${port}/mcp`,
      health: `http://localhost:${port}/health`,
      ready: options.readiness?.isReady() ?? true,
      trustProxyHops: options.trustProxyHops ?? 0,
      apiKeys: options.apiKeys.length,
      keyRegistry: options.registryKeys !== undefined,
    });
  };
  httpServer.on('close', () => {
    clearInterval(app.locals.sessionSweep as NodeJS.Timeout);
    (app.locals.stopWatchingKeys as (() => void) | undefined)?.();
  });

  httpServer.on('error', (err: Error) => {
    logger.error('HTTP server error', { message: err.message });
  });

  const listening = new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => {
      httpServer.off('listening', onListening);
      httpServer.off('error', onError);
      clearInterval(app.locals.sessionSweep as NodeJS.Timeout);
      reject(error);
    };
    const onListening = () => {
      httpServer.off('error', onError);
      logListening();
      resolve();
    };
    httpServer.once('error', onError);
    httpServer.once('listening', onListening);
    try {
      httpServer.listen(options.port, options.host);
    } catch (error) {
      onError(error as Error);
    }
  });

  const modern = app.locals.modernHandler as McpHttpHandler;
  return {
    server: httpServer,
    listening,
    closeAllSessions: app.locals.closeAllSessions as () => void,
    notifyToolsChanged: () => modern.notify.toolsChanged(),
  };
}
