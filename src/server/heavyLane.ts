import { Worker, type ResourceLimits } from 'node:worker_threads';
import type { McpServer, CallToolResult } from '@modelcontextprotocol/server';
import { logger } from '../utils/logger.js';
import type { IndexToolSettings } from './indexTools.js';

/**
 * The heavy tool lane of `serve`.
 *
 * Node's SQLite driver is synchronous, so a tool that reads for seconds holds the one thread that also answers every
 * other session. The tools below are the ones that took over a second on the hosted server with the standard
 * application indexed (measured 2026-12-26, one B1 core: 1.2 to 8 s each, while a cheap call takes 0.1 s). `serve` runs
 * them on one worker thread with its own read-only connection; every other tool stays on the main thread. The
 * operating system shares the core between the two threads, so cheap calls keep answering while a heavy one runs.
 *
 * One worker, not a pool: heavy calls wait for each other in arrival order, which bounds the extra memory to one
 * JavaScript heap and one connection. A tool runs either here or on the main thread, never both, so what a tool
 * keeps in memory between calls (the menu model of find_in_client, the security graph) exists once.
 *
 * A call that is still waiting or running at its deadline is answered with an error, and a running one is stopped
 * by ending the worker, which the main thread cannot do to itself. The worker ends when the SQLite statement it is in
 * returns (node:sqlite has no interrupt), and the next heavy call then starts a new one.
 */
export const HEAVY_TOOLS: readonly string[] = Object.freeze([
  'analyze_sod_conflicts',
  'diff_roles',
  'find_field_access',
  'find_in_client',
  'find_message_source',
  'get_entity_relationships',
  'search_code',
  'search_labels',
  // Each name the index lacks costs a search for close names: 1.2 s for 10 wrong names on the hosted plan (2026-12-28).
  'verify_xpp_names',
]);

/**
 * The request the lane sends a new worker once nothing waits for it: the worker reads what its tools keep per
 * connection (menus, entities by table, role duties, name lists), so the first real call of each does not. A call
 * that arrives meanwhile waits for it, a few seconds at most.
 */
export const WARM_UP_REQUEST = '__warm_up__';

/** What the worker is started with (heavyLaneWorker.ts reads it from workerData). */
export interface HeavyLaneWorkerData {
  indexDbPath: string;
  knowledgeDir: string | null;
  settings: IndexToolSettings;
  /** The tools the worker must be able to answer; it reports the ones it has. */
  tools: readonly string[];
}

/** Messages of the worker. */
export type HeavyLaneReply =
  | { type: 'ready'; tools: string[] }
  | { type: 'result'; id: number; result: CallToolResult }
  | { type: 'error'; id: number; message: string };

/** The message that asks the worker for one call. */
export interface HeavyLaneRequest {
  id: number;
  name: string;
  args: unknown;
}

/** The part of a worker thread the lane uses; tests pass their own. */
export interface LaneWorker {
  postMessage(message: HeavyLaneRequest): void;
  terminate(): Promise<unknown>;
  on(event: 'message', listener: (message: HeavyLaneReply) => void): unknown;
  on(event: 'error', listener: (error: unknown) => void): unknown;
  on(event: 'exit', listener: (code: number) => void): unknown;
}

export interface HeavyLaneOptions {
  /** Starts a worker. Default: heavyLaneWorker.js next to this module, with `workerData`. */
  startWorker?: () => LaneWorker;
  workerData?: HeavyLaneWorkerData;
  /** How long a call may wait and run before it is answered with an error and stopped. */
  callTimeoutMs: number;
  /** The worker is ended after this long without a call, which gives its memory back. 0 keeps it. */
  idleStopMs?: number;
  /** Largest JavaScript heap of the worker, in MiB; a call that needs more ends the worker, not the server. */
  maxHeapMb?: number;
}

interface PendingCall {
  id: number;
  name: string;
  args: unknown;
  resolve: (result: CallToolResult) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
  signal?: AbortSignal;
  onAbort?: () => void;
  startedAt: number | null;
}

/** Failed starts in a row after which the lane gives up and its tools run on the main thread again. */
const MAX_START_FAILURES = 2;

/** The worker entry next to this module: compiled JavaScript, or TypeScript through tsx when run from source. */
function workerEntry(): { url: URL; execArgv?: string[] } {
  const fromSource = import.meta.url.endsWith('.ts');
  return fromSource
    ? { url: new URL('./heavyLaneWorker.ts', import.meta.url), execArgv: ['--import', 'tsx'] }
    : { url: new URL('./heavyLaneWorker.js', import.meta.url) };
}

function startThread(data: HeavyLaneWorkerData, maxHeapMb: number | undefined): LaneWorker {
  const { url, execArgv } = workerEntry();
  const resourceLimits: ResourceLimits | undefined = maxHeapMb ? { maxOldGenerationSizeMb: maxHeapMb } : undefined;
  return new Worker(url, {
    workerData: data,
    ...(execArgv ? { execArgv } : {}),
    ...(resourceLimits ? { resourceLimits } : {}),
  }) as unknown as LaneWorker;
}

export interface HeavyLaneStats {
  /** False once the lane gave up starting a worker; its tools then run on the main thread. */
  available: boolean;
  workerRunning: boolean;
  waiting: number;
  completed: number;
  timedOut: number;
  workerStarts: number;
}

/** Runs tool calls one at a time on a worker thread. See the notes on HEAVY_TOOLS. */
export class HeavyToolLane {
  private worker: LaneWorker | null = null;
  private ready = false;
  private workerTools: Set<string> | null = null;
  private readonly queue: PendingCall[] = [];
  private current: PendingCall | null = null;
  private nextId = 1;
  private startFailures = 0;
  private disabled = false;
  private closed = false;
  private idleTimer: NodeJS.Timeout | null = null;
  private stopping: Promise<void> | null = null;
  private readonly counts = { completed: 0, timedOut: 0, workerStarts: 0 };
  /** Whether the running worker was sent WARM_UP_REQUEST. */
  private warmed = false;

  constructor(private readonly options: HeavyLaneOptions) {}

  /** False when calls should run on the main thread instead: the lane is closed or could not start its worker. */
  get available(): boolean {
    return !this.disabled && !this.closed;
  }

  stats(): HeavyLaneStats {
    return { available: this.available, workerRunning: this.worker !== null, waiting: this.queue.length, ...this.counts };
  }

  /**
   * Answers one call from the worker. Rejects when the call fails there, is not answered within the deadline, or
   * `signal` aborts first (the caller went away); a running call is then stopped with its worker.
   */
  run(name: string, args: unknown, signal?: AbortSignal): Promise<CallToolResult> {
    if (!this.available) return Promise.reject(new HeavyLaneUnavailableError());
    if (signal?.aborted) return Promise.reject(new Error(`${name} was cancelled.`));
    return new Promise<CallToolResult>((resolve, reject) => {
      const call: PendingCall = {
        id: this.nextId++,
        name,
        args,
        resolve,
        reject,
        startedAt: null,
        signal,
        timer: setTimeout(() => {
          this.counts.timedOut++;
          logger.warn('Heavy tool call stopped at its deadline', {
            tool: name,
            timeoutMs: this.options.callTimeoutMs,
            state: call.startedAt === null ? 'waiting' : 'running',
          });
          this.abandon(call, new Error(
            call.startedAt === null
              ? `${name} waited ${seconds(this.options.callTimeoutMs)} s behind other long-running calls and was not started. Try again shortly.`
              : `${name} was stopped after ${seconds(this.options.callTimeoutMs)} s. Narrow the request (a filter, an object name or a smaller limit) and try again.`
          ));
        }, this.options.callTimeoutMs),
      };
      call.timer.unref?.();
      if (signal) {
        call.onAbort = () => {
          logger.info('Heavy tool call dropped: its caller went away', { tool: name, state: call.startedAt === null ? 'waiting' : 'running' });
          this.abandon(call, new Error(`${name} was cancelled.`));
        };
        signal.addEventListener('abort', call.onAbort, { once: true });
      }
      this.queue.push(call);
      this.pump();
    });
  }

  /** Starts the worker ahead of the first call, so its warm-up is over by then. Used once the index is open. */
  warm(): void {
    if (!this.available || this.worker || this.stopping) return;
    this.startWorker();
  }

  /** Ends the worker and fails what is waiting. The lane answers no further calls. */
  async close(): Promise<void> {
    this.closed = true;
    const error = new Error('The server is shutting down.');
    for (const call of [...(this.current ? [this.current] : []), ...this.queue.splice(0)]) this.settle(call, () => call.reject(error));
    this.current = null;
    await this.stopWorker();
  }

  private settle(call: PendingCall, finish: () => void): void {
    clearTimeout(call.timer);
    if (call.signal && call.onAbort) call.signal.removeEventListener('abort', call.onAbort);
    finish();
  }

  /** Fails a call that is waiting or running. A running call takes its worker with it: that is what stops the read. */
  private abandon(call: PendingCall, error: Error): void {
    if (this.current === call) {
      this.current = null;
      this.settle(call, () => call.reject(error));
      void this.stopWorker();
      this.pump();
      return;
    }
    const index = this.queue.indexOf(call);
    if (index < 0) return;
    this.queue.splice(index, 1);
    this.settle(call, () => call.reject(error));
  }

  /**
   * Ends the worker. The thread ends once the SQLite statement it is in returns (the driver cannot interrupt one),
   * so until then no new worker is started: two would hold two heaps and share the core.
   */
  private stopWorker(): Promise<void> {
    const worker = this.worker;
    this.worker = null;
    this.ready = false;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    if (!worker) return this.stopping ?? Promise.resolve();
    const stopped: Promise<void> = worker.terminate().then(() => undefined, () => undefined).then(() => {
      if (this.stopping === stopped) this.stopping = null;
      this.pump();
    });
    this.stopping = stopped;
    return stopped;
  }

  private pump(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    if (this.closed || this.current || this.stopping) return;
    if (this.queue.length === 0) {
      if (this.worker && this.ready && !this.warmed && this.workerTools?.has(WARM_UP_REQUEST)) {
        this.warmed = true;
        const startedAt = Date.now();
        // Nobody waits for the answer; a failure only leaves the cost with the first call of each tool.
        const call: PendingCall = {
          id: this.nextId++,
          name: WARM_UP_REQUEST,
          args: {},
          startedAt,
          resolve: (result) => logger.info('Heavy tool worker warmed up', { durationMs: Date.now() - startedAt, steps: warmUpSteps(result) }),
          reject: (error) => logger.warn('Heavy tool worker warm-up failed; the first calls pay for it instead', { error: error.message }),
          timer: setTimeout(() => this.abandon(call, new Error('not finished at the call deadline')), this.options.callTimeoutMs),
        };
        call.timer.unref?.();
        this.current = call;
        this.worker.postMessage({ id: call.id, name: call.name, args: call.args });
        return;
      }
      const idleStopMs = this.options.idleStopMs ?? 0;
      if (this.worker && idleStopMs > 0) {
        this.idleTimer = setTimeout(() => {
          logger.info('Heavy tool worker stopped after idling', { idleMs: idleStopMs });
          void this.stopWorker();
        }, idleStopMs);
        this.idleTimer.unref?.();
      }
      return;
    }
    if (this.disabled) {
      const error = new HeavyLaneUnavailableError();
      for (const call of this.queue.splice(0)) this.settle(call, () => call.reject(error));
      return;
    }
    if (!this.worker) {
      this.startWorker();
      return;
    }
    if (!this.ready) return;
    const call = this.queue.shift() as PendingCall;
    if (this.workerTools && !this.workerTools.has(call.name)) {
      this.settle(call, () => call.reject(new HeavyLaneUnavailableError()));
      this.pump();
      return;
    }
    this.current = call;
    call.startedAt = Date.now();
    this.worker.postMessage({ id: call.id, name: call.name, args: call.args });
  }

  private startWorker(): void {
    let worker: LaneWorker;
    try {
      worker = this.options.startWorker
        ? this.options.startWorker()
        : startThread(this.options.workerData as HeavyLaneWorkerData, this.options.maxHeapMb);
    } catch (error) {
      this.workerFailed(null, `could not start: ${text(error)}`);
      return;
    }
    this.worker = worker;
    this.warmed = false;
    this.counts.workerStarts++;
    worker.on('message', (message) => {
      if (this.worker !== worker) return;
      if (message.type === 'ready') {
        this.ready = true;
        this.startFailures = 0;
        this.workerTools = new Set(message.tools);
        this.pump();
        return;
      }
      const call = this.current;
      if (!call || call.id !== message.id) return;
      this.current = null;
      if (call.name !== WARM_UP_REQUEST) this.counts.completed++;
      if (message.type === 'result') this.settle(call, () => call.resolve(message.result));
      else this.settle(call, () => call.reject(new Error(message.message)));
      this.pump();
    });
    worker.on('error', (error) => this.workerFailed(worker, text(error)));
    worker.on('exit', (code) => this.workerFailed(worker, `exited with code ${code}`));
  }

  /** A worker that ends by itself fails its running call; one that never got ready counts as a failed start. */
  private workerFailed(worker: LaneWorker | null, reason: string): void {
    if (worker !== this.worker) return;
    const wasReady = this.ready;
    this.worker = null;
    this.ready = false;
    if (this.closed) return;
    logger.error('Heavy tool worker stopped', { reason, duringCall: this.current?.name ?? null });
    if (!wasReady && ++this.startFailures >= MAX_START_FAILURES) {
      this.disabled = true;
      logger.error('Heavy tools run on the main thread from now on: their worker does not start', { reason });
    }
    const call = this.current;
    this.current = null;
    if (call) {
      this.settle(call, () => call.reject(new Error(
        `${call.name} needed more memory than its worker is given, or its worker stopped (${reason}). Narrow the request and try again.`
      )));
    }
    this.pump();
  }
}

/** The lane cannot answer: the caller runs the tool on the main thread. */
export class HeavyLaneUnavailableError extends Error {
  constructor() {
    super('The heavy tool worker is not available.');
  }
}

/** The per-step times the worker answers its warm-up with, for the log. */
function warmUpSteps(result: CallToolResult): unknown {
  const first = result.content?.[0];
  try {
    return first?.type === 'text' ? JSON.parse(first.text) : null;
  } catch {
    return null;
  }
}

const seconds = (ms: number): number => Math.round(ms / 1000);
const text = (error: unknown): string => (error instanceof Error ? error.message : String(error));

type ToolCallback = (...args: unknown[]) => CallToolResult | Promise<CallToolResult>;

/** The abort signal of the request a tool callback was called for, when the SDK passed one. */
function requestSignal(context: unknown): AbortSignal | undefined {
  const ctx = context as { signal?: unknown; mcpReq?: { signal?: unknown } } | undefined;
  const signal = ctx?.mcpReq?.signal ?? ctx?.signal;
  return signal instanceof AbortSignal ? signal : undefined;
}

/**
 * Runs `register` with `server.registerTool` patched so the tools named in `tools` are answered by `lane` instead of
 * their own callback. The callback stays as the fallback for a lane that cannot answer (HeavyLaneUnavailableError).
 * With no lane nothing is patched. Use it innermost, around the registrations the worker repeats: the wrappers that
 * depend on the caller (knowledge filter, result budget) then run on the main thread, on the worker's answer.
 */
export function registerWithHeavyLane(server: McpServer, lane: HeavyToolLane | null, tools: readonly string[], register: () => void): void {
  if (!lane) {
    register();
    return;
  }
  const names = new Set(tools);
  const original = server.registerTool.bind(server) as (...args: unknown[]) => unknown;
  const patched = (...args: unknown[]) => {
    const name = args[0];
    const last = args.length - 1;
    const callback = args[last];
    if (typeof name === 'string' && names.has(name) && typeof callback === 'function') {
      args[last] = async (...callArgs: unknown[]) => {
        if (!lane.available) return (callback as ToolCallback)(...callArgs);
        // Tools with an input schema receive (args, ctx); tools without one receive (ctx).
        const toolArgs = callArgs.length > 1 ? callArgs[0] : {};
        try {
          return await lane.run(name, toolArgs, requestSignal(callArgs[callArgs.length - 1]));
        } catch (error) {
          if (error instanceof HeavyLaneUnavailableError) return (callback as ToolCallback)(...callArgs);
          throw error;
        }
      };
    }
    return original(...args);
  };
  (server as unknown as { registerTool: typeof patched }).registerTool = patched;
  try {
    register();
  } finally {
    (server as unknown as { registerTool: typeof original }).registerTool = original;
  }
}
