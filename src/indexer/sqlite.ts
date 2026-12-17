import { createRequire } from 'node:module';
import type * as NodeSqlite from 'node:sqlite';

type DatabaseConstructor = typeof NodeSqlite.DatabaseSync;

/** The parts of `node:sqlite` the constructor is picked from; `Database` exists from Node 26.11. */
export interface SqliteModuleShape {
  Database?: DatabaseConstructor;
  DatabaseSync: DatabaseConstructor;
}

/**
 * Node 26.11 renamed `DatabaseSync` to `Database` and deprecated the old name in the documentation (DEP0210).
 * Prefer the new name where the runtime has it, so a later runtime deprecation of `DatabaseSync` never reaches
 * this code, and fall back to `DatabaseSync` on Node 24, which only has that name. Both are the same class.
 */
export function pickDatabaseConstructor(sqlite: SqliteModuleShape): DatabaseConstructor {
  return sqlite.Database ?? sqlite.DatabaseSync;
}

const require = createRequire(import.meta.url);

/**
 * The one place that loads the `node:sqlite` database class. Import this, not `node:sqlite`, for the
 * constructor; type-only imports from `node:sqlite` (`SQLInputValue`, `StatementSync`) are fine.
 */
export const SqliteDatabase: DatabaseConstructor = pickDatabaseConstructor(
  require('node:sqlite') as SqliteModuleShape,
);
export type SqliteDatabase = NodeSqlite.DatabaseSync;

/**
 * The same pick, as a line of CommonJS for code evaluated from a string in a worker thread
 * (`new Worker(source, { eval: true })`), where this module cannot be imported.
 */
export const WORKER_SQLITE_DATABASE_SOURCE =
  "const sqliteModule = require('node:sqlite');\nconst SqliteDatabase = sqliteModule.Database ?? sqliteModule.DatabaseSync;";
