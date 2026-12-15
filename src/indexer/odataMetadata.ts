import crypto from 'node:crypto';
import { XMLParser } from 'fast-xml-parser';
import type { Database } from './db.js';
import { prepareCached } from './db.js';

/**
 * Optional import of a saved OData `$metadata` document (`GET /data/$metadata`, saved to a file by the
 * operator). The server never calls an environment: `index-odata-metadata` reads the file, and the entity
 * relationship tool uses what it stored to cross-check the relationships derived from AOT metadata.
 *
 * Stored in three additive tables (no change to existing ones, so older bundles stay valid):
 *   ax_odata_entity_types  one row per EntityType: name (the entity's PublicEntityName), entity set, key fields
 *   ax_odata_navigation    one row per NavigationProperty, with its target type and referential constraints
 *   ax_odata_imports       provenance of the single current import (origin file, time, counts, SHA-256)
 */

export function createODataMetadataSchema(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ax_odata_entity_types (
      name TEXT PRIMARY KEY COLLATE NOCASE,
      entity_set TEXT NOT NULL DEFAULT '',
      key_fields TEXT NOT NULL DEFAULT '[]',
      property_count INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_ax_odata_entity_types_set ON ax_odata_entity_types(entity_set COLLATE NOCASE);
    CREATE TABLE IF NOT EXISTS ax_odata_navigation (
      id INTEGER PRIMARY KEY,
      entity_type TEXT NOT NULL COLLATE NOCASE,
      name TEXT NOT NULL,
      target_type TEXT NOT NULL,
      is_collection INTEGER NOT NULL,
      partner TEXT NOT NULL DEFAULT '',
      constraints TEXT NOT NULL DEFAULT '[]'
    );
    CREATE INDEX IF NOT EXISTS idx_ax_odata_navigation_type ON ax_odata_navigation(entity_type COLLATE NOCASE);
    CREATE TABLE IF NOT EXISTS ax_odata_imports (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      origin TEXT NOT NULL,
      imported_at TEXT NOT NULL,
      sha256 TEXT NOT NULL,
      entity_type_count INTEGER NOT NULL,
      navigation_count INTEGER NOT NULL
    );
  `);
}

export interface ODataConstraint {
  property: string;
  referencedProperty: string;
}

export interface ODataNavigation {
  name: string;
  /** Target EntityType name, without the namespace or Collection(). */
  targetType: string;
  isCollection: boolean;
  partner: string;
  constraints: ODataConstraint[];
}

export interface ODataEntityType {
  name: string;
  entitySet: string;
  keyFields: string[];
  propertyCount: number;
  navigation: ODataNavigation[];
}

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  parseAttributeValue: false,
  removeNSPrefix: true,
  isArray: (name) => ['Schema', 'EntityType', 'EntitySet', 'EntityContainer', 'Property', 'NavigationProperty', 'PropertyRef', 'ReferentialConstraint'].includes(name),
});

type Node = Record<string, unknown>;
const nodes = (value: unknown): Node[] => (Array.isArray(value) ? (value as Node[]) : value ? [value as Node] : []);
const attr = (node: Node, name: string): string => {
  const value = node[`@_${name}`];
  return typeof value === 'string' ? value : value === undefined ? '' : String(value);
};

/** `Microsoft.Dynamics.DataEntities.X` or `Collection(Microsoft.Dynamics.DataEntities.X)` -> X, and whether it is a collection. */
function typeName(raw: string): { name: string; isCollection: boolean } {
  const collection = /^Collection\((.+)\)$/.exec(raw.trim());
  const full = collection ? collection[1] : raw.trim();
  return { name: full.slice(full.lastIndexOf('.') + 1), isCollection: !!collection };
}

/** Entity types and their entity sets from a CSDL `$metadata` document. Throws when it is not one. */
export function parseODataMetadata(xml: string): ODataEntityType[] {
  let doc: Node;
  try {
    doc = parser.parse(xml) as Node;
  } catch (err) {
    throw new Error(`Not well-formed XML: ${err instanceof Error ? err.message : String(err)}`);
  }
  const edmx = doc.Edmx as Node | undefined;
  const services = edmx ? nodes(edmx.DataServices) : [];
  const schemas = services.flatMap((s) => nodes(s.Schema));
  if (schemas.length === 0) throw new Error('No edmx:Edmx/edmx:DataServices/Schema found; save the output of GET /data/$metadata.');

  const sets = new Map<string, string>();
  for (const schema of schemas) {
    for (const container of nodes(schema.EntityContainer)) {
      for (const set of nodes(container.EntitySet)) sets.set(typeName(attr(set, 'EntityType')).name.toLowerCase(), attr(set, 'Name'));
    }
  }

  const types: ODataEntityType[] = [];
  for (const schema of schemas) {
    for (const type of nodes(schema.EntityType)) {
      const name = attr(type, 'Name');
      if (!name) continue;
      const keyFields = nodes(type.Key).flatMap((k) => nodes(k.PropertyRef).map((r) => attr(r, 'Name'))).filter(Boolean);
      const navigation = nodes(type.NavigationProperty).map((nav) => {
        const target = typeName(attr(nav, 'Type'));
        return {
          name: attr(nav, 'Name'),
          targetType: target.name,
          isCollection: target.isCollection,
          partner: attr(nav, 'Partner'),
          constraints: nodes(nav.ReferentialConstraint).map((c) => ({ property: attr(c, 'Property'), referencedProperty: attr(c, 'ReferencedProperty') })),
        };
      });
      types.push({ name, entitySet: sets.get(name.toLowerCase()) ?? '', keyFields, propertyCount: nodes(type.Property).length, navigation });
    }
  }
  if (types.length === 0) throw new Error('The document has no EntityType elements.');
  return types;
}

/** Replaces the stored metadata in one transaction and records where it came from. */
export function publishODataMetadata(db: Database, origin: string, xml: string, types: ODataEntityType[]): { entityTypes: number; navigation: number } {
  createODataMetadataSchema(db);
  const sha256 = crypto.createHash('sha256').update(xml).digest('hex');
  let navigation = 0;
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec('DELETE FROM ax_odata_navigation; DELETE FROM ax_odata_entity_types; DELETE FROM ax_odata_imports;');
    const insertType = prepareCached(db, 'INSERT OR REPLACE INTO ax_odata_entity_types (name, entity_set, key_fields, property_count) VALUES (?, ?, ?, ?)');
    const insertNav = prepareCached(db, 
      'INSERT INTO ax_odata_navigation (entity_type, name, target_type, is_collection, partner, constraints) VALUES (?, ?, ?, ?, ?, ?)'
    );
    for (const t of types) {
      insertType.run(t.name, t.entitySet, JSON.stringify(t.keyFields), t.propertyCount);
      for (const n of t.navigation) {
        insertNav.run(t.name, n.name, n.targetType, n.isCollection ? 1 : 0, n.partner, JSON.stringify(n.constraints));
        navigation++;
      }
    }
    prepareCached(db, 'INSERT INTO ax_odata_imports VALUES (1, ?, ?, ?, ?, ?)').run(origin, new Date().toISOString(), sha256, types.length, navigation);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return { entityTypes: types.length, navigation };
}

export interface ODataImport {
  origin: string;
  importedAt: string;
  sha256: string;
  entityTypes: number;
  navigation: number;
}

/** The current import, or null when none was made (or the index predates these tables). */
export function odataImport(db: Database): ODataImport | null {
  try {
    const row = prepareCached(db, 'SELECT origin, imported_at, sha256, entity_type_count, navigation_count FROM ax_odata_imports WHERE id = 1')
      .get() as { origin: string; imported_at: string; sha256: string; entity_type_count: number; navigation_count: number } | undefined;
    return row
      ? { origin: row.origin, importedAt: row.imported_at, sha256: row.sha256, entityTypes: Number(row.entity_type_count), navigation: Number(row.navigation_count) }
      : null;
  } catch {
    return null;
  }
}

/** The stored entity type for a public entity name, with its navigation properties. */
export function odataEntityType(db: Database, publicEntityName: string): ODataEntityType | null {
  if (!publicEntityName) return null;
  try {
    const row = prepareCached(db, 'SELECT name, entity_set, key_fields, property_count FROM ax_odata_entity_types WHERE name = ?').get(publicEntityName) as
      | { name: string; entity_set: string; key_fields: string; property_count: number }
      | undefined;
    if (!row) return null;
    const navigation = (
      prepareCached(db, 'SELECT name, target_type, is_collection, partner, constraints FROM ax_odata_navigation WHERE entity_type = ? ORDER BY id').all(row.name) as {
        name: string;
        target_type: string;
        is_collection: number;
        partner: string;
        constraints: string;
      }[]
    ).map((n) => ({
      name: n.name,
      targetType: n.target_type,
      isCollection: n.is_collection === 1,
      partner: n.partner,
      constraints: JSON.parse(n.constraints) as ODataConstraint[],
    }));
    return { name: row.name, entitySet: row.entity_set, keyFields: JSON.parse(row.key_fields) as string[], propertyCount: Number(row.property_count), navigation };
  } catch {
    return null;
  }
}
