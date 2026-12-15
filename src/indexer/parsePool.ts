import fs from 'node:fs/promises';
import os from 'node:os';
import { Worker } from 'node:worker_threads';
import { logger } from '../utils/logger.js';
import { defaultIndexWorkers, runtimeTuning } from '../runtimeTuning.js';
import type { LabelInput } from './db.js';
import { parseLabelFile, parseObjectFile, type ParsedObject } from './parseFile.js';

/** One file to read and parse. */
export interface ParseJob {
  filePath: string;
  /** `Label` for a label file, else the AOT object type. */
  type: string;
  name: string;
  package: string;
}

/** A parsed file, or why it could not be read or parsed (typed, so the writer marks just that file failed). */
export type ParseOutcome =
  | { ok: true; content?: string; parsed?: ParsedObject; labels?: LabelInput[] }
  | { ok: false; error: string };

/**
 * Reads and parses one file. `wantContent` returns the text too (for ax_objects.raw_xml); a label file never needs
 * it. Never throws: a failure is an outcome.
 */
export async function runParseJob(job: ParseJob, wantContent: boolean): Promise<ParseOutcome> {
  let content: string;
  try {
    content = await fs.readFile(job.filePath, 'utf-8');
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  try {
    if (job.type === 'Label') return { ok: true, labels: parseLabelFile(job.filePath, content) };
    return { ok: true, parsed: parseObjectFile(job, content), ...(wantContent ? { content } : {}) };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export interface ParsePool {
  /** Reads and parses a file; outcomes may settle in any order, the caller writes them in its own order. */
  parse(job: ParseJob): Promise<ParseOutcome>;
  /** Worker threads this pool may start. */
  readonly maxWorkers: number;
  /** Worker threads started so far (0 until a run has many files to parse). */
  readonly startedWorkers: number;
  close(): Promise<void>;
}

export interface ParsePoolOptions {
  /** Worker threads; default D365_INDEX_WORKERS, else CPUs - 1 (at most 8). 0 parses on the main thread. */
  workers?: number;
  /** Whether outcomes carry the file text (ax_objects.raw_xml). */
  storeRawXml: boolean;
  /** Files parsed on the main thread before the workers start; a small or incremental run never starts them. */
  startAfter?: number;
}

/** Files parsed in-thread before the pool starts its workers: starting them costs more than parsing a few files. */
export const WORKER_START_THRESHOLD = 256;

/** Jobs sent to one worker at a time, so its reads overlap its parsing. */
const IN_FLIGHT_PER_WORKER = 4;

interface Pending {
  job: ParseJob;
  resolve: (outcome: ParseOutcome) => void;
}

interface PoolWorker {
  worker: Worker;
  inFlight: Map<number, Pending>;
}

/** The worker entry next to this module: compiled JavaScript, or TypeScript through tsx when run from source. */
function workerEntry(): { url: URL; execArgv?: string[] } {
  const fromSource = import.meta.url.endsWith('.ts');
  return fromSource
    ? { url: new URL('./parseWorker.ts', import.meta.url), execArgv: ['--import', 'tsx'] }
    : { url: new URL('./parseWorker.js', import.meta.url) };
}

export function createParsePool(options: ParsePoolOptions): ParsePool {
  const maxWorkers = options.workers ?? runtimeTuning().D365_INDEX_WORKERS ?? defaultIndexWorkers(os.availableParallelism());
  const startAfter = options.startAfter ?? WORKER_START_THRESHOLD;
  const wantContent = options.storeRawXml;
  const workers: PoolWorker[] = [];
  const waiting: Pending[] = [];
  let seen = 0;
  let nextId = 0;
  let started = false;
  let closed = false;

  const inline = (pending: Pending) => {
    void runParseJob(pending.job, wantContent).then(pending.resolve);
  };

  const dispatch = () => {
    while (waiting.length > 0) {
      if (workers.length === 0) {
        inline(waiting.shift()!);
        continue;
      }
      const target = workers.reduce((best, w) => (w.inFlight.size < best.inFlight.size ? w : best));
      if (target.inFlight.size >= IN_FLIGHT_PER_WORKER) return;
      const pending = waiting.shift()!;
      const id = nextId++;
      target.inFlight.set(id, pending);
      // A busy worker keeps the process alive until it answers; an idle one does not.
      target.worker.ref();
      target.worker.postMessage({ id, job: pending.job, wantContent });
    }
  };

  /** A worker that fails hands its files back: they are parsed on the main thread, none is lost. */
  const retire = (entry: PoolWorker, reason: string) => {
    const index = workers.indexOf(entry);
    if (index < 0) return;
    workers.splice(index, 1);
    if (!closed) logger.warn('Index worker stopped; its files are parsed on the main thread', { reason });
    for (const pending of entry.inFlight.values()) inline(pending);
    entry.inFlight.clear();
    void entry.worker.terminate();
    dispatch();
  };

  const start = () => {
    started = true;
    const { url, execArgv } = workerEntry();
    for (let i = 0; i < maxWorkers; i++) {
      let entry: PoolWorker;
      try {
        entry = { worker: new Worker(url, execArgv ? { execArgv } : {}), inFlight: new Map() };
      } catch (err) {
        logger.warn('Could not start an index worker; parsing on the main thread', { error: String(err) });
        break;
      }
      entry.worker.on('message', (message: { id: number; outcome: ParseOutcome }) => {
        const pending = entry.inFlight.get(message.id);
        if (!pending) return;
        entry.inFlight.delete(message.id);
        if (entry.inFlight.size === 0) entry.worker.unref();
        pending.resolve(message.outcome);
        dispatch();
      });
      entry.worker.on('error', (err) => retire(entry, err instanceof Error ? err.message : String(err)));
      entry.worker.on('exit', (code) => retire(entry, `exit ${code}`));
      // An idle worker must not keep the process alive.
      entry.worker.unref();
      workers.push(entry);
    }
  };

  return {
    maxWorkers,
    get startedWorkers() {
      return workers.length;
    },
    parse(job) {
      return new Promise<ParseOutcome>((resolve) => {
        const pending = { job, resolve };
        seen++;
        if (closed || maxWorkers === 0 || (!started && seen <= startAfter)) {
          inline(pending);
          return;
        }
        if (!started) start();
        waiting.push(pending);
        dispatch();
      });
    },
    async close() {
      closed = true;
      // Whatever is still queued is parsed here; nothing is dropped.
      while (waiting.length > 0) inline(waiting.shift()!);
      const all = workers.splice(0);
      for (const entry of all) for (const pending of entry.inFlight.values()) inline(pending);
      await Promise.all(all.map((entry) => entry.worker.terminate()));
    },
  };
}
