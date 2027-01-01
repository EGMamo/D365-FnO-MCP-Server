import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { KeyRegistryConflictError, KeyRegistryError, parseRegistryDocument, type RegistryStore } from './keyRegistry.js';

/** The longest registry file read; a real one holds a few hundred bytes per key. */
const MAX_BYTES = 1024 * 1024;

/**
 * The key registry in a file, for Docker or a server on one machine. The version is the file's modification time
 * and size; a write goes to a temporary file in the same folder and is renamed into place, owner-only, so a reader
 * never sees half a document.
 */
export function createFileRegistryStore(file: string): RegistryStore {
  const target = path.resolve(file);

  const versionOf = (stat: import('node:fs').Stats): string => [stat.mtimeMs, stat.size, stat.ino].join(':');
  const currentVersion = async (): Promise<string | null> => {
    try {
      const stat = await fs.stat(target);
      return versionOf(stat);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw new KeyRegistryError(`The key registry file cannot be read (${(error as NodeJS.ErrnoException).code ?? 'unknown error'}).`);
    }
  };

  return {
    kind: 'file',
    async read(signal) {
      const handle = await fs.open(target, 'r').catch((error) => {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw new KeyRegistryError('The key registry file cannot be read.');
      });
      if (!handle) return { document: null, version: null };
      try {
        const stat = await handle.stat();
        if (stat.size > MAX_BYTES) throw new KeyRegistryError('The key registry file is larger than 1 MiB.');
        const document = parseRegistryDocument(await handle.readFile({ encoding: 'utf8', signal }));
        return { document, version: versionOf(stat) };
      } finally {
        await handle.close();
      }
    },
    async write(document, expected, signal) {
      if (await currentVersion() !== expected) throw new KeyRegistryConflictError();
      await fs.mkdir(path.dirname(target), { recursive: true });
      const staging = `${target}.${randomBytes(4).toString('hex')}.tmp`;
      try {
        await fs.writeFile(staging, `${JSON.stringify(document, null, 2)}\n`, { mode: 0o600, flag: 'wx', signal });
        // This version belongs to these bytes even if another writer immediately replaces the target.
        const written = versionOf(await fs.stat(staging));
        // The lock covers the version check and rename across processes and registry instances.
        // Never remove another writer's lock on conflict, timeout or suspected process death.
        const lock = target + '.lock';
        await fs.mkdir(lock, { mode: 0o700 }).catch((error) => {
          if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new KeyRegistryConflictError();
          throw error;
        });
        try {
          if (await currentVersion() !== expected) throw new KeyRegistryConflictError();
          signal?.throwIfAborted();
          await fs.rename(staging, target);
          return written;
        } finally {
          await fs.rmdir(lock);
        }
      } finally {
        await fs.rm(staging, { force: true });
      }
    },
  };
}
