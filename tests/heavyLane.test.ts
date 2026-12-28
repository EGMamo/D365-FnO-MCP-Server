/**
 * The heavy tool lane of `serve` (src/server/heavyLane.ts): calls run one at a time on a worker, a call past its
 * deadline is answered with an error and a running one stopped with its worker, and a lane whose worker does not
 * start hands its tools back to the main thread. The last tests run the real worker thread over a small index.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CallToolResult, McpServer } from '@modelcontextprotocol/server';
import {
  HEAVY_TOOLS,
  HeavyLaneUnavailableError,
  HeavyToolLane,
  registerWithHeavyLane,
  WARM_UP_REQUEST,
  type HeavyLaneReply,
  type HeavyLaneRequest,
  type LaneWorker,
} from '../src/server/heavyLane.js';
import { registerIndexTools, type IndexToolSettings } from '../src/server/indexTools.js';
import { openDb, openDbReadOnly, rebuildFts, rebuildLabelsFts } from '../src/indexer/db.js';
import { parseRuntimeTuning } from '../src/runtimeTuning.js';
import { logger } from '../src/utils/logger.js';
import { fakeToolServer, type ToolResult } from './helpers/toolHarness.js';
import { upsertLabels, upsertMethods, upsertObject } from './helpers/seedRows.js';

const text = (value: string): CallToolResult => ({ content: [{ type: 'text', text: value }] });

/** A worker the test answers by hand. */
class FakeWorker implements LaneWorker {
  readonly requests: HeavyLaneRequest[] = [];
  terminated = false;
  private readonly listeners = { message: [] as ((m: HeavyLaneReply) => void)[], error: [] as ((e: unknown) => void)[], exit: [] as ((c: number) => void)[] };

  postMessage(message: HeavyLaneRequest): void {
    this.requests.push(message);
  }
  /** Resolves when the test lets the thread end (`ended`), as a thread inside a SQLite statement does. */
  terminate(): Promise<unknown> {
    this.terminated = true;
    return this.autoEnd ? Promise.resolve(1) : new Promise((resolve) => { this.ended = () => resolve(1); });
  }
  autoEnd = false;
  ended: () => void = () => undefined;
  on(event: 'message' | 'error' | 'exit', listener: never): unknown {
    (this.listeners[event] as unknown[]).push(listener);
    return this;
  }
  reply(message: HeavyLaneReply): void {
    for (const listener of this.listeners.message) listener(message);
  }
  ready(tools: readonly string[] = HEAVY_TOOLS): void {
    this.reply({ type: 'ready', tools: [...tools] });
  }
  answer(value: string): void {
    this.reply({ type: 'result', id: this.requests.at(-1)!.id, result: text(value) });
  }
  fail(error: unknown): void {
    for (const listener of this.listeners.error) listener(error);
  }
}

function fakeLane(options: Partial<ConstructorParameters<typeof HeavyToolLane>[0]> = {}) {
  const workers: FakeWorker[] = [];
  const lane = new HeavyToolLane({
    callTimeoutMs: 1_000,
    startWorker: () => {
      const worker = new FakeWorker();
      workers.push(worker);
      return worker;
    },
    ...options,
  });
  return { lane, workers };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('HeavyToolLane', () => {
  it('starts its worker with the first call and runs calls one at a time, in arrival order', async () => {
    const { lane, workers } = fakeLane();
    expect(workers).toHaveLength(0);
    const first = lane.run('search_code', { query: 'a' });
    const second = lane.run('search_labels', { query: 'b' });
    expect(workers).toHaveLength(1);
    // Nothing is sent before the worker has opened the index.
    expect(workers[0].requests).toHaveLength(0);
    workers[0].ready();
    expect(workers[0].requests.map((r) => r.name)).toEqual(['search_code']);
    workers[0].answer('one');
    await expect(first).resolves.toEqual(text('one'));
    expect(workers[0].requests.map((r) => r.name)).toEqual(['search_code', 'search_labels']);
    expect(workers[0].requests[1].args).toEqual({ query: 'b' });
    workers[0].answer('two');
    await expect(second).resolves.toEqual(text('two'));
    expect(lane.stats()).toMatchObject({ available: true, workerRunning: true, waiting: 0, completed: 2, workerStarts: 1 });
  });

  it('passes a tool failure on as an error and keeps the worker', async () => {
    const { lane, workers } = fakeLane();
    const call = lane.run('search_code', {});
    workers[0].ready();
    workers[0].reply({ type: 'error', id: workers[0].requests[0].id, message: 'bad pattern' });
    await expect(call).rejects.toThrow('bad pattern');
    const next = lane.run('search_code', {});
    workers[0].answer('fine');
    await expect(next).resolves.toEqual(text('fine'));
    expect(workers).toHaveLength(1);
  });

  it('stops a call that runs past its deadline by ending the worker, then answers the next call from a new one', async () => {
    const { lane, workers } = fakeLane();
    const slow = lane.run('search_code', { query: 'slow' });
    const stopped = expect(slow).rejects.toThrow('search_code was stopped after 1 s');
    workers[0].ready();
    vi.advanceTimersByTime(500);
    const waiting = lane.run('diff_roles', {});
    vi.advanceTimersByTime(500);
    await stopped;
    expect(workers[0].terminated).toBe(true);
    // The next worker starts once the old thread has ended, not next to it.
    expect(workers).toHaveLength(1);
    workers[0].ended();
    await vi.advanceTimersByTimeAsync(0);
    expect(workers).toHaveLength(2);
    // An answer of the ended worker that was already on its way is ignored.
    workers[0].answer('late');
    workers[1].ready();
    expect(workers[1].requests.map((r) => r.name)).toEqual(['diff_roles']);
    workers[1].answer('roles');
    await expect(waiting).resolves.toEqual(text('roles'));
    expect(lane.stats()).toMatchObject({ timedOut: 1, workerStarts: 2 });
  });

  it('answers a call that never got its turn without touching the running one', async () => {
    const { lane, workers } = fakeLane();
    const running = lane.run('search_code', {});
    workers[0].ready();
    vi.advanceTimersByTime(600);
    const waiting = lane.run('diff_roles', {});
    const refused = expect(waiting).rejects.toThrow('diff_roles waited 1 s behind other long-running calls');
    workers[0].answer('done');
    await expect(running).resolves.toEqual(text('done'));
    // diff_roles is running now; a third call waits behind it past its own deadline.
    const third = lane.run('search_labels', {});
    const thirdRefused = expect(third).rejects.toThrow('search_labels waited 1 s');
    vi.advanceTimersByTime(1_000);
    await refused.catch(() => undefined);
    await thirdRefused;
    expect(workers[0].requests.map((r) => r.name)).toEqual(['search_code', 'diff_roles']);
  });

  it('drops a call whose caller went away: a waiting one quietly, a running one with its worker', async () => {
    const { lane, workers } = fakeLane();
    const gone = new AbortController();
    const waitingGone = new AbortController();
    const running = lane.run('search_code', {}, gone.signal);
    const waiting = lane.run('diff_roles', {}, waitingGone.signal);
    const last = lane.run('search_labels', {});
    workers[0].ready();
    const waitingCancelled = expect(waiting).rejects.toThrow('diff_roles was cancelled');
    const runningCancelled = expect(running).rejects.toThrow('search_code was cancelled');
    waitingGone.abort();
    await waitingCancelled;
    expect(workers[0].terminated).toBe(false);
    gone.abort();
    await runningCancelled;
    expect(workers[0].terminated).toBe(true);
    workers[0].ended();
    await vi.advanceTimersByTimeAsync(0);
    workers[1].ready();
    expect(workers[1].requests.map((r) => r.name)).toEqual(['search_labels']);
    workers[1].answer('labels');
    await expect(last).resolves.toEqual(text('labels'));
    await expect(lane.run('search_code', {}, gone.signal)).rejects.toThrow('cancelled');
  });

  it('fails only the running call when the worker dies, and starts a new worker for the next', async () => {
    const { lane, workers } = fakeLane();
    const call = lane.run('analyze_sod_conflicts', {});
    workers[0].ready();
    const failed = expect(call).rejects.toThrow(/analyze_sod_conflicts needed more memory .* \(Worker terminated due to reaching memory limit\)/);
    workers[0].fail(new Error('Worker terminated due to reaching memory limit'));
    await failed;
    expect(lane.available).toBe(true);
    const next = lane.run('analyze_sod_conflicts', {});
    workers[1].ready();
    workers[1].answer('ok');
    await expect(next).resolves.toEqual(text('ok'));
  });

  it('gives up after two workers in a row fail to start, and says so to waiting and later calls', async () => {
    let starts = 0;
    const lane = new HeavyToolLane({
      callTimeoutMs: 1_000,
      startWorker: () => {
        starts++;
        throw new Error('no threads');
      },
    });
    await expect(lane.run('search_code', {})).rejects.toBeInstanceOf(HeavyLaneUnavailableError);
    expect(starts).toBe(2);
    expect(lane.available).toBe(false);
    await expect(lane.run('search_code', {})).rejects.toBeInstanceOf(HeavyLaneUnavailableError);
    expect(starts).toBe(2);
  });

  it('counts a worker that dies before it is ready as a failed start, and one good start clears the count', async () => {
    const { lane, workers } = fakeLane();
    const call = lane.run('search_code', {});
    workers[0].fail(new Error('boom'));
    expect(workers).toHaveLength(2);
    workers[1].ready();
    workers[1].answer('ok');
    await expect(call).resolves.toEqual(text('ok'));
    const next = lane.run('search_code', {});
    const failed = expect(next).rejects.toThrow('boom again');
    workers[1].fail(new Error('boom again'));
    await failed;
    expect(lane.available).toBe(true);
  });

  it('ends an idle worker after idleStopMs and starts one again on demand', async () => {
    const { lane, workers } = fakeLane({ idleStopMs: 5_000 });
    const call = lane.run('search_code', {});
    workers[0].ready();
    workers[0].answer('a');
    await call;
    vi.advanceTimersByTime(4_000);
    const again = lane.run('search_code', {});
    workers[0].answer('b');
    await again;
    vi.advanceTimersByTime(4_999);
    expect(workers[0].terminated).toBe(false);
    vi.advanceTimersByTime(1);
    expect(workers[0].terminated).toBe(true);
    expect(lane.stats().workerRunning).toBe(false);
    const later = lane.run('search_code', {});
    workers[0].ended();
    await vi.advanceTimersByTimeAsync(0);
    workers[1].ready();
    workers[1].answer('c');
    await expect(later).resolves.toEqual(text('c'));
  });

  it('hands a tool the worker does not have back to the main thread', async () => {
    const { lane, workers } = fakeLane();
    const call = lane.run('search_code', {});
    workers[0].ready(['diff_roles']);
    await expect(call).rejects.toBeInstanceOf(HeavyLaneUnavailableError);
  });

  it('fails what is waiting and ends the worker on close', async () => {
    const { lane, workers } = fakeLane();
    const running = lane.run('search_code', {});
    const waiting = lane.run('diff_roles', {});
    workers[0].ready();
    const failures = Promise.all([expect(running).rejects.toThrow('shutting down'), expect(waiting).rejects.toThrow('shutting down')]);
    workers[0].autoEnd = true;
    await lane.close();
    await failures;
    expect(workers[0].terminated).toBe(true);
    expect(lane.available).toBe(false);
  });
});

describe('registerWithHeavyLane', () => {
  type Callback = (...args: unknown[]) => Promise<CallToolResult>;
  const register = (lane: HeavyToolLane | null) => {
    const callbacks = new Map<string, Callback>();
    const server = { registerTool: (name: string, _config: unknown, callback: Callback) => void callbacks.set(name, callback) } as unknown as McpServer;
    const own = vi.fn(async (args: unknown) => text(`main:${JSON.stringify(args)}`));
    registerWithHeavyLane(server, lane, ['search_code', 'get_index_stats'], () => {
      server.registerTool('search_code', {}, own as never);
      server.registerTool('get_table_schema', {}, own as never);
      server.registerTool('get_index_stats', {}, (async () => text('main:stats')) as never);
    });
    return { callbacks, own, server };
  };

  it('sends the named tools to the lane with their arguments and the request signal, and leaves the others', async () => {
    const { lane, workers } = fakeLane();
    const { callbacks, own } = register(lane);
    const controller = new AbortController();
    const heavy = callbacks.get('search_code')!({ query: 'x' }, { mcpReq: { signal: controller.signal } });
    workers[0].ready(['search_code', 'get_index_stats']);
    expect(workers[0].requests[0]).toMatchObject({ name: 'search_code', args: { query: 'x' } });
    workers[0].answer('lane');
    await expect(heavy).resolves.toEqual(text('lane'));
    expect(own).not.toHaveBeenCalled();
    await expect(callbacks.get('get_table_schema')!({ tableName: 'T' }, {})).resolves.toEqual(text('main:{"tableName":"T"}'));
    // A tool without an input schema is called with the context alone.
    const stats = callbacks.get('get_index_stats')!({});
    expect(workers[0].requests[1]).toMatchObject({ name: 'get_index_stats', args: {} });
    workers[0].answer('lane stats');
    await expect(stats).resolves.toEqual(text('lane stats'));
    const cancelled = callbacks.get('search_code')!({ query: 'y' }, { mcpReq: { signal: controller.signal } });
    const rejected = expect(cancelled).rejects.toThrow('cancelled');
    controller.abort();
    await rejected;
  });

  it('runs the tool itself when the lane cannot answer, and passes its other errors on', async () => {
    const lane = new HeavyToolLane({ callTimeoutMs: 1_000, startWorker: () => { throw new Error('no threads'); } });
    const { callbacks, own } = register(lane);
    await expect(callbacks.get('search_code')!({ query: 'x' }, {})).resolves.toEqual(text('main:{"query":"x"}'));
    await expect(callbacks.get('search_code')!({ query: 'z' }, {})).resolves.toEqual(text('main:{"query":"z"}'));
    expect(own).toHaveBeenCalledTimes(2);

    const working = fakeLane();
    const second = register(working.lane);
    const call = second.callbacks.get('search_code')!({ query: 'x' }, {});
    const failed = expect(call).rejects.toThrow('bad pattern');
    working.workers[0].ready();
    working.workers[0].reply({ type: 'error', id: working.workers[0].requests[0].id, message: 'bad pattern' });
    await failed;
    expect(second.own).not.toHaveBeenCalled();
  });

  it('patches nothing without a lane, and nothing once it returned', async () => {
    const { callbacks, server } = register(null);
    await expect(callbacks.get('search_code')!({ query: 'x' }, {})).resolves.toEqual(text('main:{"query":"x"}'));
    // A tool registered after the wrapper returned is not sent to the lane, whatever its name.
    const { lane, workers } = fakeLane();
    registerWithHeavyLane(server, lane, ['search_code'], () => undefined);
    server.registerTool('search_code', {}, (async () => text('later')) as never);
    await expect(callbacks.get('search_code')!({}, {})).resolves.toEqual(text('later'));
    expect(workers).toHaveLength(0);
  });
});

describe('heavy tool settings', () => {
  it('is on by default with a 256 MiB heap and a 10 minute idle stop, and reads its three settings', () => {
    expect(parseRuntimeTuning({})).toMatchObject({
      D365_HEAVY_TOOL_WORKER: true, D365_HEAVY_TOOL_WORKER_HEAP_MB: 256, D365_HEAVY_TOOL_WORKER_IDLE_SECONDS: 600,
    });
    expect(parseRuntimeTuning({ D365_HEAVY_TOOL_WORKER: '0', D365_HEAVY_TOOL_WORKER_HEAP_MB: '512', D365_HEAVY_TOOL_WORKER_IDLE_SECONDS: '0' })).toMatchObject({
      D365_HEAVY_TOOL_WORKER: false, D365_HEAVY_TOOL_WORKER_HEAP_MB: 512, D365_HEAVY_TOOL_WORKER_IDLE_SECONDS: 0,
    });
    expect(parseRuntimeTuning({ D365_HEAVY_TOOL_WORKER: 'off' }).D365_HEAVY_TOOL_WORKER).toBe(false);
    expect(() => parseRuntimeTuning({ D365_HEAVY_TOOL_WORKER: 'maybe' })).toThrow('D365_HEAVY_TOOL_WORKER');
    expect(() => parseRuntimeTuning({ D365_HEAVY_TOOL_WORKER_HEAP_MB: '8' })).toThrow('D365_HEAVY_TOOL_WORKER_HEAP_MB');
  });

  it('names only tools the server registers', () => {
    const surface = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '__surface__', 'tool-surface.json'), 'utf8')) as { server: Record<string, unknown> };
    for (const name of HEAVY_TOOLS) expect(Object.keys(surface.server)).toContain(name);
    expect(new Set(HEAVY_TOOLS).size).toBe(HEAVY_TOOLS.length);
  });
});

describe('the heavy tool worker thread', () => {
  const settings: IndexToolSettings = {
    configuredApplicationVersion: null,
    artifact: null,
    fileTargets: { customMetadataDir: '', targetModel: '', targetPackage: '', writableModels: [], workspaceDir: '', targetSolution: '', targetProject: '' },
  };
  let root: string;
  let dbPath: string;
  let lane: HeavyToolLane | null = null;

  beforeEach(() => {
    vi.useRealTimers();
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'd365-heavy-lane-'));
    dbPath = path.join(root, 'index.db');
    const db = openDb(dbPath);
    const classId = upsertObject(db, {
      type: 'Class', name: 'LaneInvoicePoster', package: 'Package', model: 'Model', file_path: path.join(root, 'LaneInvoicePoster.xml'),
      raw_xml: '<AxClass><Name>LaneInvoicePoster</Name><SourceCode><Methods><Method><Name>post</Name><Source><![CDATA[public void post()\n{\n    ttsbegin;\n    info("@LANE:Posted");\n    ttscommit;\n}]]></Source></Method></Methods></SourceCode></AxClass>',
      file_mtime: 1,
    });
    upsertMethods(db, classId, [{ name: 'post', returnType: 'void' }]);
    upsertLabels(db, [{ labelId: 'LANE:Posted', value: 'The lane invoice was posted' }]);
    rebuildFts(db);
    rebuildLabelsFts(db);
    db.close();
  });

  afterEach(async () => {
    await lane?.close();
    lane = null;
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('answers every heavy tool exactly as the main thread does, from its own connection', async () => {
    lane = new HeavyToolLane({ workerData: { indexDbPath: dbPath, knowledgeDir: null, settings, tools: HEAVY_TOOLS }, callTimeoutMs: 60_000 });
    const db = openDbReadOnly(dbPath);
    try {
      const handlers = new Map<string, (args: Record<string, unknown>) => Promise<ToolResult>>();
      registerIndexTools(fakeToolServer(handlers), db, settings, []);
      const calls: [string, Record<string, unknown>][] = [
        ['search_code', { query: 'ttsbegin', limit: 20 }],
        ['search_labels', { query: 'lane invoice', limit: 20 }],
        ['find_message_source', { text: 'The lane invoice was posted', limit: 10, usageLimit: 10 }],
        ['find_field_access', { table: 'CustTable', field: 'AccountNum', access: 'any', maxObjects: 25 }],
        ['find_in_client', { query: 'LaneInvoicePoster', maxResults: 25 }],
        ['diff_roles', { roleA: 'NoSuchRoleA', roleB: 'NoSuchRoleB', maxItems: 50 }],
      ];
      for (const [name, args] of calls) {
        const own = await handlers.get(name)!(args).then((result) => ({ result }), (error: Error) => ({ error: error.message }));
        const fromLane = await lane.run(name, args).then((result) => ({ result }), (error: Error) => ({ error: error.message }));
        expect(fromLane, name).toEqual(own);
      }
      const found = await lane.run('search_code', { query: 'ttsbegin', limit: 20 });
      expect(JSON.stringify(found)).toContain('LaneInvoicePoster');
      expect(lane.stats()).toMatchObject({ workerStarts: 1, completed: calls.length + 1 });
    } finally {
      db.close();
    }
  }, 60_000);

  it('warms up when started ahead of the first call, and answers calls afterwards', async () => {
    lane = new HeavyToolLane({ workerData: { indexDbPath: dbPath, knowledgeDir: null, settings, tools: HEAVY_TOOLS }, callTimeoutMs: 60_000 });
    const info = vi.spyOn(logger, 'info');
    lane.warm();
    const found = await lane.run('search_code', { query: 'ttsbegin', limit: 20 });
    expect(JSON.stringify(found)).toContain('LaneInvoicePoster');
    await vi.waitFor(() => expect(info.mock.calls.some(([message]) => message === 'Heavy tool worker warmed up')).toBe(true), { timeout: 30_000 });
    const steps = info.mock.calls.find(([message]) => message === 'Heavy tool worker warmed up')![1] as { steps: Record<string, unknown> };
    // Every step ran: a number of milliseconds each, not an error text.
    expect(Object.keys(steps.steps)).toEqual(['find_in_client', 'get_entity_relationships', 'entities', 'analyze_sod_conflicts', 'verify_xpp_names']);
    for (const took of Object.values(steps.steps)) expect(took).toEqual(expect.any(Number));
    expect(lane.stats()).toMatchObject({ workerStarts: 1, completed: 1 });
    info.mockRestore();
  }, 60_000);

  it('hands its tools back when the index cannot be opened', async () => {
    lane = new HeavyToolLane({
      workerData: { indexDbPath: path.join(root, 'missing.db'), knowledgeDir: null, settings, tools: HEAVY_TOOLS },
      callTimeoutMs: 60_000,
    });
    await expect(lane.run('search_code', { query: 'x' })).rejects.toBeInstanceOf(HeavyLaneUnavailableError);
    expect(lane.available).toBe(false);
  }, 60_000);

  describe('warm-up', () => {
    it('sends a new worker the warm-up once nothing waits, and real calls go first', async () => {
      const workers: FakeWorker[] = [];
      const lane = new HeavyToolLane({ callTimeoutMs: 5_000, startWorker: () => { const w = new FakeWorker(); w.autoEnd = true; workers.push(w); return w; } });
      lane.warm();
      expect(workers).toHaveLength(1);
      workers[0].ready([...HEAVY_TOOLS, WARM_UP_REQUEST]);
      expect(workers[0].requests.map((r) => r.name)).toEqual([WARM_UP_REQUEST]);
      // A call that arrives during the warm-up waits for it and is not counted with it.
      const answer = lane.run('search_code', {});
      expect(workers[0].requests).toHaveLength(1);
      workers[0].answer('{"find_in_client":3}');
      expect(workers[0].requests.map((r) => r.name)).toEqual([WARM_UP_REQUEST, 'search_code']);
      workers[0].answer('found');
      await expect(answer).resolves.toEqual(text('found'));
      expect(lane.stats()).toMatchObject({ completed: 1, workerStarts: 1 });
      // Not again for the same worker.
      expect(workers[0].requests).toHaveLength(2);
      await lane.close();
    });

    it('answers a waiting call before the warm-up, and skips it for a worker that has none', async () => {
      const workers: FakeWorker[] = [];
      const lane = new HeavyToolLane({ callTimeoutMs: 5_000, startWorker: () => { const w = new FakeWorker(); w.autoEnd = true; workers.push(w); return w; } });
      const answer = lane.run('search_code', {});
      workers[0].ready([...HEAVY_TOOLS, WARM_UP_REQUEST]);
      expect(workers[0].requests.map((r) => r.name)).toEqual(['search_code']);
      workers[0].answer('found');
      await answer;
      expect(workers[0].requests.map((r) => r.name)).toEqual(['search_code', WARM_UP_REQUEST]);
      await lane.close();

      const plain = new HeavyToolLane({ callTimeoutMs: 5_000, startWorker: () => { const w = new FakeWorker(); w.autoEnd = true; workers.push(w); return w; } });
      plain.warm();
      workers[1].ready();
      expect(workers[1].requests).toEqual([]);
      await plain.close();
    });
  });
});