/**
 * Writes single index rows for tests, through the same batched writer an index run uses, so a seeded database cannot
 * differ from an indexed one.
 */
import {
  createIndexWriter,
  type Database,
  type FieldInput,
  type LabelInput,
  type MethodInput,
  type ObjectInput,
} from '../../src/indexer/db.js';

export const upsertObject = (db: Database, obj: ObjectInput): number | bigint => createIndexWriter(db).upsertObject(obj);

export const upsertFields = (db: Database, objectId: number | bigint, fields: FieldInput[]): void =>
  createIndexWriter(db).upsertFields(objectId, fields);

export const upsertProperties = (db: Database, objectId: number | bigint, props: Record<string, unknown>): void =>
  createIndexWriter(db).upsertProperties(objectId, props);

export const upsertMethods = (db: Database, objectId: number | bigint, methods: MethodInput[]): void =>
  createIndexWriter(db).upsertMethods(objectId, methods);

export const upsertLabels = (db: Database, labels: LabelInput[], sourceFile = ''): void =>
  createIndexWriter(db).upsertLabels(labels, sourceFile);
