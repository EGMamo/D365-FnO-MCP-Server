/**
 * The security walks read a whole level of roles, duties or privileges per query, chunked under SQLite's bound
 * parameter limit (SECURITY_IN_CHUNK). These graphs are wider than one chunk, so every walk crosses a chunk boundary.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openDb, type Database } from '../src/indexer/db.js';
import { expandRole, findSecurityPaths, parentRoles, SECURITY_IN_CHUNK } from '../src/security/model.js';

const WIDTH = SECURITY_IN_CHUNK * 2 + 37;
let db: Database;

beforeAll(() => {
  db = openDb(':memory:');
  const obj = db.prepare(`INSERT INTO ax_objects (type, name, package, file_path) VALUES (?, ?, 'P', ?)`);
  const xref = db.prepare(`INSERT INTO ax_xref (from_type, from_name, to_type, to_name, xref_kind) VALUES (?, ?, ?, ?, ?)`);
  db.exec('BEGIN');
  obj.run('SecurityRole', 'RootRole', 'RootRole');
  obj.run('MenuItemDisplay', 'WideMenu', 'WideMenu');
  for (let i = 0; i < WIDTH; i++) {
    obj.run('SecurityRole', `SubRole${i}`, `SubRole${i}`);
    obj.run('SecurityDuty', `Duty${i}`, `Duty${i}`);
    obj.run('SecurityPrivilege', `Priv${i}`, `Priv${i}`);
    // Spelled in another case in the xrefs: names match case-insensitively, as in the AOT.
    xref.run('SecurityRole', 'RootRole', 'SecurityRole', `subrole${i}`, 'subrole');
    xref.run('SecurityRole', `SubRole${i}`, 'SecurityDuty', `DUTY${i}`, 'role_duty');
    xref.run('SecurityDuty', `Duty${i}`, 'SecurityPrivilege', `Priv${i}`, 'duty_privilege');
    xref.run('SecurityPrivilege', `Priv${i}`, 'MenuItemDisplay', 'WideMenu', 'entrypoint');
  }
  db.exec('COMMIT');
});

afterAll(() => db.close());

describe('batched security walks wider than one IN chunk', () => {
  it('flattens a role with more sub-roles than one chunk holds', () => {
    const effective = expandRole(db, 'RootRole');
    expect(effective.subRoles).toHaveLength(WIDTH);
    expect(effective.duties).toHaveLength(WIDTH);
    expect(effective.privileges.size).toBe(WIDTH);
    expect(effective.privileges.get(`Priv${WIDTH - 1}`)).toEqual([`duty:Duty${WIDTH - 1}`]);
    expect(effective.missing).toEqual([]);
  });

  it('finds every path to an entry point granted by more privileges than one chunk holds', () => {
    const paths = findSecurityPaths(db, { type: 'MenuItemDisplay', name: 'WideMenu' });
    // Each privilege: its sub-role directly, and RootRole through it.
    expect(paths).toHaveLength(WIDTH * 2);
    expect(paths.filter((p) => p.role === 'RootRole')).toHaveLength(WIDTH);
    expect(paths[0]).toMatchObject({ privilege: 'Priv0', duty: 'Duty0', role: 'SubRole0' });
    expect(paths[1]).toMatchObject({ privilege: 'Priv0', duty: 'Duty0', role: 'RootRole', viaSubRole: 'SubRole0' });
  });

  it('walks parent roles up from any sub-role', () => {
    expect(parentRoles(db, `subrole${WIDTH - 1}`)).toEqual(['RootRole']);
  });
});
