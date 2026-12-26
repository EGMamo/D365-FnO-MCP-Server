import { z } from 'zod';

/**
 * Performance settings read from the environment by the indexer, the SQLite connections and the tool result
 * wrapper. They are kept apart from `config.ts` so every process (server, `index`, the hybrid gateway, the bench)
 * reads them the same way; the gateway must not import `config.ts`. `configLoader.ts` validates the same schema
 * at startup, so a bad value stops the server instead of being ignored.
 */

const flag = z
  .string()
  .trim()
  .toLowerCase()
  .default('')
  .refine((value) => ['', '0', '1', 'true', 'false', 'yes', 'no', 'on', 'off'].includes(value), 'Use 1 or 0.')
  .transform((value) => ['1', 'true', 'yes', 'on'].includes(value));

/** A flag that is on unless set to 0 (false, no, off). */
const flagDefaultOn = z
  .string()
  .trim()
  .toLowerCase()
  .default('')
  .refine((value) => ['', '0', '1', 'true', 'false', 'yes', 'no', 'on', 'off'].includes(value), 'Use 1 or 0.')
  .transform((value) => !['0', 'false', 'no', 'off'].includes(value));

const integer = (fallback: number, min: number, max: number) =>
  z
    .string()
    .trim()
    .default('')
    .transform((value, ctx) => {
      if (value === '') return fallback;
      const parsed = /^[0-9]+$/.test(value) ? Number(value) : NaN;
      if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
        ctx.addIssue({ code: 'custom', message: `Use a whole number from ${min} to ${max}.` });
        return z.NEVER;
      }
      return parsed;
    });

/** Language codes as label files name them (en-US, de, zh-Hans). `*` alone means every language. */
const languageList = (fallback: string[]) => z
  .string()
  .trim()
  .default('')
  .transform((value, ctx) => {
    if (value === '') return fallback;
    if (value === '*') return ['*'];
    const languages = [...new Set(value.split(/[,\s]+/).filter(Boolean))];
    const bad = languages.filter((language) => !/^[A-Za-z]{2,8}(-[A-Za-z0-9]{1,8})*$/.test(language));
    if (bad.length > 0) {
      ctx.addIssue({ code: 'custom', message: `Not a language code: ${bad.join(', ')}. Use codes such as en-US,de or *.` });
      return z.NEVER;
    }
    return languages.sort();
  });

export const runtimeTuningSchema = z.object({
  /** Page cache per SQLite connection, in MiB (default 64; the 4 GB P0v3 hosted profile). */
  D365_SQLITE_CACHE_MB: integer(64, 2, 4096),
  /** Memory-mapped read window per SQLite connection, in MiB (default 256; 0 turns mmap off). */
  D365_SQLITE_MMAP_MB: integer(256, 0, 65536),
  /** Worker threads that parse AOT XML during an index run. 0 parses on the main thread. Default: CPUs - 1, at most 8. */
  D365_INDEX_WORKERS: z
    .string()
    .trim()
    .default('')
    .transform((value, ctx) => {
      if (value === '') return null;
      const parsed = /^[0-9]+$/.test(value) ? Number(value) : NaN;
      if (!Number.isSafeInteger(parsed) || parsed > 64) {
        ctx.addIssue({ code: 'custom', message: 'Use a whole number from 0 to 64.' });
        return z.NEVER;
      }
      return parsed;
    }),
  /** Label languages that get the trigram substring index (ax_labels_tri). Default en-US; `*` for every language. */
  D365_INDEX_SEARCH_LANGUAGES: languageList(['en-US']),
  /**
   * Label languages an index run reads (default `*`, every language). Other languages' label files are skipped, and
   * rows they left in an existing index are pruned on the next run. Codes match the label file name, ignoring case.
   */
  D365_INDEX_LABEL_LANGUAGES: languageList(['*']),
  /**
   * 1 leaves element XML of the types with code (Class, Table, Form, DataEntity, View, Map, Query) out of a hosted
   * snapshot when the index has its method source rows. Smaller bundle; get_element_xml, and tools that read other
   * parts of that XML, then answer "not stored" for those types. Default: keep it.
   */
  D365_SNAPSHOT_DROP_RAW_XML: flag,
  /**
   * 0 runs every tool of `serve` on the main thread, as before. Default 1: the tools that read for seconds
   * (HEAVY_TOOLS in src/server/heavyLane.ts) run on one worker thread, so other sessions keep answering meanwhile.
   */
  D365_HEAVY_TOOL_WORKER: flagDefaultOn,
  /** Largest JavaScript heap of the heavy tool worker, in MiB (default 256). A call that needs more fails alone. */
  D365_HEAVY_TOOL_WORKER_HEAP_MB: integer(256, 64, 8192),
  /** The heavy tool worker is ended after this many seconds without a call, which frees its memory (default 600; 0 keeps it). */
  D365_HEAVY_TOOL_WORKER_IDLE_SECONDS: integer(600, 0, 86_400),
  /** 1 pretty-prints JSON tool results (two-space indent). Default: compact JSON. */
  D365_PRETTY_JSON: flag,
  /** Largest tool result, in bytes of text, before it is cut with truncation metadata. Default 256 KiB. */
  D365_MAX_RESULT_BYTES: integer(256 * 1024, 4 * 1024, 64 * 1024 * 1024),
});

export type RuntimeTuning = z.infer<typeof runtimeTuningSchema>;

export class RuntimeTuningError extends Error {}

/** Parses the tuning keys of `env`; throws RuntimeTuningError naming every bad key. */
export function parseRuntimeTuning(env: NodeJS.ProcessEnv): RuntimeTuning {
  const parsed = runtimeTuningSchema.safeParse(env);
  if (parsed.success) return parsed.data;
  const issues = parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`);
  throw new RuntimeTuningError(`Invalid tuning setting. ${issues.join(' ')}`);
}

let cached: RuntimeTuning | null = null;

/** The tuning of this process, read from process.env once. */
export function runtimeTuning(): RuntimeTuning {
  cached ??= parseRuntimeTuning(process.env);
  return cached;
}

/** Forgets the cached tuning so the next read sees process.env again. @internal For tests. */
export function resetRuntimeTuning(): void {
  cached = null;
}

/** Index worker threads for a machine with `cpus` cores when D365_INDEX_WORKERS is unset. */
export function defaultIndexWorkers(cpus: number): number {
  return Math.max(0, Math.min(8, cpus - 1));
}
