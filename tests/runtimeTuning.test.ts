import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '../src/configLoader.js';
import { defaultIndexWorkers, parseRuntimeTuning, RuntimeTuningError } from '../src/runtimeTuning.js';

describe('runtime tuning', () => {
  it('defaults to the P0v3 profile: 64 MiB cache, 256 MiB mmap, en-US trigram, compact JSON, 256 KiB results', () => {
    expect(parseRuntimeTuning({})).toEqual({
      D365_SQLITE_CACHE_MB: 64,
      D365_SQLITE_MMAP_MB: 256,
      D365_INDEX_WORKERS: null,
      D365_INDEX_SEARCH_LANGUAGES: ['en-US'],
      D365_INDEX_LABEL_LANGUAGES: ['*'],
      D365_SNAPSHOT_DROP_RAW_XML: false,
      D365_HEAVY_TOOL_WORKER: true,
      D365_HEAVY_TOOL_WORKER_HEAP_MB: 256,
      D365_HEAVY_TOOL_WORKER_IDLE_SECONDS: 600,
      D365_PRETTY_JSON: false,
      D365_MAX_RESULT_BYTES: 256 * 1024,
    });
  });

  it('reads every setting', () => {
    const tuning = parseRuntimeTuning({
      D365_SQLITE_CACHE_MB: '32',
      D365_SQLITE_MMAP_MB: '0',
      D365_INDEX_WORKERS: '0',
      D365_INDEX_SEARCH_LANGUAGES: 'en-US, de,en-US',
      D365_PRETTY_JSON: 'true',
      D365_MAX_RESULT_BYTES: '65536',
    });
    expect(tuning).toMatchObject({
      D365_SQLITE_CACHE_MB: 32,
      D365_SQLITE_MMAP_MB: 0,
      D365_INDEX_WORKERS: 0,
      D365_INDEX_SEARCH_LANGUAGES: ['de', 'en-US'],
      D365_PRETTY_JSON: true,
      D365_MAX_RESULT_BYTES: 65536,
    });
    expect(parseRuntimeTuning({ D365_INDEX_SEARCH_LANGUAGES: '*' }).D365_INDEX_SEARCH_LANGUAGES).toEqual(['*']);
    expect(parseRuntimeTuning({ D365_INDEX_LABEL_LANGUAGES: 'en-US, en-GB,de nl,ar' }).D365_INDEX_LABEL_LANGUAGES).toEqual([
      'ar',
      'de',
      'en-GB',
      'en-US',
      'nl',
    ]);
    expect(() => parseRuntimeTuning({ D365_INDEX_LABEL_LANGUAGES: 'en-US;x' })).toThrow(RuntimeTuningError);
  });

  it('rejects a bad value instead of ignoring it, also through loadConfig', () => {
    for (const env of [
      { D365_SQLITE_CACHE_MB: 'lots' },
      { D365_SQLITE_MMAP_MB: '-1' },
      { D365_INDEX_WORKERS: '100' },
      { D365_INDEX_SEARCH_LANGUAGES: "en-US;DROP TABLE x'" },
      { D365_PRETTY_JSON: 'maybe' },
      { D365_MAX_RESULT_BYTES: '10' },
    ]) {
      expect(() => parseRuntimeTuning(env), JSON.stringify(env)).toThrow(RuntimeTuningError);
      expect(() => loadConfig({ MCP_API_KEY: 'a'.repeat(40), ...env }), JSON.stringify(env)).toThrow(ConfigError);
    }
  });

  it('uses one worker per spare core, at most 8', () => {
    expect([1, 2, 4, 12, 64].map(defaultIndexWorkers)).toEqual([0, 1, 3, 8, 8]);
  });
});
