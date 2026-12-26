/**
 * B1: what form, data entity, EDT and query extensions add, extensible data security policies, and privilege table
 * and field grants. The XML follows the element names Visual Studio writes (checked against public extension files);
 * the child element names under DirectAccessPermissions and an entity permission's Fields were not available in any
 * sample, so the parser reads those children by structure (Name + Grant) and the fixture uses a placeholder tag.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildIndex } from '../src/indexer/buildIndex.js';
import { getObjectByName, getSecurityGrants, getXrefsFrom, getXrefsTo, openDb, type Database } from '../src/indexer/db.js';
import { findSecurityPaths } from '../src/security/model.js';

const NS = 'xmlns:i="http://www.w3.org/2001/XMLSchema-instance"';
const FILES: [string, string, string][] = [
  ['AxFormExtension', 'CustTable.Contoso', `<?xml version="1.0" encoding="utf-8"?><AxFormExtension ${NS} xmlns="Microsoft.Dynamics.AX.Metadata.V6"><Name>CustTable.Contoso</Name><ControlModifications /><Controls><AxFormExtensionControl xmlns=""><Name>FormExtensionControl1</Name><FormControl xmlns="" i:type="AxFormTabPageControl"><Name>ContosoTab</Name><Type>TabPage</Type><Controls><AxFormControl xmlns="" i:type="AxFormCheckBoxControl"><Name>ContosoFlag</Name><Type>CheckBox</Type><DataField>ContosoFlag</DataField><DataSource>ContosoSetup</DataSource></AxFormControl></Controls></FormControl><Parent>TabHeader</Parent></AxFormExtensionControl></Controls><DataSourceModifications /><DataSources><AxFormDataSource xmlns=""><Name>ContosoSetup</Name><Table>ContosoSetup</Table></AxFormDataSource></DataSources><PropertyModifications><AxPropertyModification><Name>Caption</Name><Value>@Contoso:Customers</Value></AxPropertyModification></PropertyModifications></AxFormExtension>`],
  ['AxDataEntityViewExtension', 'CustCustomerV3Entity.Contoso', `<?xml version="1.0" encoding="utf-8"?><AxDataEntityViewExtension ${NS}><Name>CustCustomerV3Entity.Contoso</Name><DataSources /><Fields><AxDataEntityViewField xmlns="" i:type="AxDataEntityViewMappedField"><Name>ContosoLoyaltyTier</Name><DataField>ContosoLoyaltyTier</DataField><DataSource>CustTable</DataSource></AxDataEntityViewField></Fields><PropertyModifications /></AxDataEntityViewExtension>`],
  ['AxViewExtension', 'CustOpenView.Contoso', `<?xml version="1.0" encoding="utf-8"?><AxViewExtension ${NS}><Name>CustOpenView.Contoso</Name><DataSources /><FieldGroupExtensions /><FieldGroups /><FieldModifications /><Fields><AxViewField xmlns="" i:type="AxViewFieldBound"><Name>ContosoRegion</Name><DataField>ContosoRegion</DataField><DataSource>CustTable</DataSource></AxViewField></Fields><Mappings /><PropertyModifications /><Ranges /></AxViewExtension>`],
  ['AxEdtExtension', 'AccountNum.Contoso', `<?xml version="1.0" encoding="utf-8"?><AxEdtExtension ${NS}><Name>AccountNum.Contoso</Name><ArrayElements /><PropertyModifications><AxPropertyModification><Name>StringSize</Name><Value>40</Value></AxPropertyModification></PropertyModifications></AxEdtExtension>`],
  ['AxQuerySimpleExtension', 'VendOpenInvoices.Contoso', `<?xml version="1.0" encoding="utf-8"?><AxQuerySimpleExtension ${NS}><Name>VendOpenInvoices.Contoso</Name><DataSources /><Fields><AxQueryExtensionQueryDataSourceField><Parent>VendTransOpen</Parent><QueryDataSourceField><Name>ContosoDueFlag</Name><Field>ContosoDueFlag</Field></QueryDataSourceField></AxQueryExtensionQueryDataSourceField></Fields><PropertyModifications /><Ranges /></AxQuerySimpleExtension>`],
  ['AxSecurityPolicy', 'ContosoCustGroupPolicy', `<?xml version="1.0" encoding="utf-8"?><AxSecurityPolicy ${NS}><Name>ContosoCustGroupPolicy</Name><ConstrainedTable>Yes</ConstrainedTable><ContextString>ContosoXds</ContextString><ContextType>RoleProperty</ContextType><Operation>AllOperations</Operation><PrimaryTable>CustGroup</PrimaryTable><Query>ContosoCustGroupQuery</Query><ConstrainedTables><AxSecurityPolicyConstrainedEntity xmlns="" i:type="AxSecurityPolicyConstrainedExpression"><Constrained>Yes</Constrained><Name>CustTable</Name><ConstrainedTables /><Value>(CustTable.CustGroup == CustGroup.CustGroup)</Value></AxSecurityPolicyConstrainedEntity></ConstrainedTables></AxSecurityPolicy>`],
  ['AxSecurityPrivilege', 'ContosoCustMaintain', `<?xml version="1.0" encoding="utf-8"?><AxSecurityPrivilege ${NS}><Name>ContosoCustMaintain</Name><DataEntityPermissions><AxSecurityDataEntityPermission><Grant><Read>Allow</Read></Grant><Name>CustCustomerV3Entity</Name><Fields><PlaceholderFieldPermission><Name>CreditMax</Name><Grant><Read>Allow</Read></Grant></PlaceholderFieldPermission></Fields></AxSecurityDataEntityPermission></DataEntityPermissions><DirectAccessPermissions><PlaceholderTablePermission><Name>CustTable</Name><Grant><Read>Allow</Read><Update>Allow</Update></Grant><Fields><PlaceholderFieldPermission><Name>CreditMax</Name><Grant><Read>Allow</Read></Grant></PlaceholderFieldPermission></Fields></PlaceholderTablePermission></DirectAccessPermissions><EntryPoints><AxSecurityEntryPointReference><Name>CustTable</Name><Grant><Read>Allow</Read></Grant><ObjectName>CustTable</ObjectName><ObjectType>MenuItemDisplay</ObjectType></AxSecurityEntryPointReference></EntryPoints></AxSecurityPrivilege>`],
];

let root: string;
let db: Database;

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'extension-coverage-'));
  for (const [folder, name, xml] of FILES) {
    const dir = path.join(root, 'ContosoPkg', 'ContosoPkg', folder);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${name}.xml`), xml);
  }
  db = openDb(':memory:');
  const stats = await buildIndex(db, root, true);
  expect(stats.errors).toBe(0);
});

afterAll(() => {
  db.close();
  fs.rmSync(root, { recursive: true, force: true });
});

const objectRow = (name: string, type: string) =>
  db.prepare(`SELECT extends_object FROM ax_objects WHERE name = ? AND type = ?`).get(name, type) as { extends_object: string | null };

describe('B1 extension coverage', () => {
  it('records the extended object of every extension', () => {
    expect(objectRow('CustTable.Contoso', 'FormExtension').extends_object).toBe('CustTable');
    expect(objectRow('AccountNum.Contoso', 'EdtExtension').extends_object).toBe('AccountNum');
    expect(objectRow('CustOpenView.Contoso', 'ViewExtension').extends_object).toBe('CustOpenView');
    expect(objectRow('VendOpenInvoices.Contoso', 'QueryExtension').extends_object).toBe('VendOpenInvoices');
    expect(objectRow('ContosoCustGroupPolicy', 'SecurityPolicy').extends_object).toBeNull();
  });

  it('indexes the fields a view extension adds, and ties it to its view', () => {
    const extension = getObjectByName(db, 'CustOpenView.Contoso', 'ViewExtension')!;
    expect(extension.fields.map((f) => [f.name, f.type])).toEqual([['ContosoRegion', 'FieldBound']]);
    expect(getXrefsFrom(db, 'CustOpenView.Contoso', 'ViewExtension').map((x) => [x.to_type, x.to_name, x.xref_kind])).toContainEqual(['View', 'CustOpenView', 'extends']);
  });

  it('indexes the controls a form extension adds, under their base parent, plus its data sources and property changes', () => {
    const form = getObjectByName(db, 'CustTable.Contoso', 'FormExtension')!;
    expect(form.controls.map((c) => [c.name, c.type, c.parent_name])).toEqual([
      // Control types are stored as base forms store them (the i:type of the control).
      ['ContosoTab', 'AxFormTabPageControl', 'TabHeader'],
      ['ContosoFlag', 'AxFormCheckBoxControl', 'ContosoTab'],
    ]);
    expect(form.dataSources).toEqual([{ name: 'ContosoSetup', table_name: 'ContosoSetup' }]);
    expect(form.properties['modified.Caption']).toBe('@Contoso:Customers');
    expect(getXrefsFrom(db, 'CustTable.Contoso', 'FormExtension', 'datasource').map((x) => x.to_name)).toEqual(['ContosoSetup']);
  });

  it('indexes the fields a data entity extension adds and the properties an EDT extension changes', () => {
    const entity = getObjectByName(db, 'CustCustomerV3Entity.Contoso', 'DataEntityExtension')!;
    expect(entity.fields.map((f) => [f.name, f.data_source, f.data_field])).toEqual([['ContosoLoyaltyTier', 'CustTable', 'ContosoLoyaltyTier']]);
    expect(getObjectByName(db, 'AccountNum.Contoso', 'EdtExtension')!.properties['modified.StringSize']).toBe('40');
  });

  it('scans query extensions from AxQuerySimpleExtension and indexes the fields they add', () => {
    const query = getObjectByName(db, 'VendOpenInvoices.Contoso', 'QueryExtension')!;
    expect(query.fields.map((f) => [f.name, f.data_source, f.data_field])).toEqual([['ContosoDueFlag', 'VendTransOpen', 'ContosoDueFlag']]);
    expect(getXrefsTo(db, 'VendOpenInvoices', 'Query', undefined, 'extends').map((x) => x.from_name)).toEqual(['VendOpenInvoices.Contoso']);
  });

  it('indexes extensible data security policies with their primary, constrained tables and query', () => {
    const policy = getObjectByName(db, 'ContosoCustGroupPolicy', 'SecurityPolicy')!;
    expect(policy.properties).toMatchObject({ primaryTable: 'CustGroup', query: 'ContosoCustGroupQuery', contextType: 'RoleProperty', constrainedTables: 'CustTable' });
    expect(getXrefsFrom(db, 'ContosoCustGroupPolicy', 'SecurityPolicy').map((x) => [x.xref_kind, x.to_type, x.to_name]).sort()).toEqual([
      ['policy_constrained_table', 'Table', 'CustTable'],
      ['policy_primary_table', 'Table', 'CustGroup'],
      ['policy_query', 'Query', 'ContosoCustGroupQuery'],
    ]);
  });

  it('indexes table, table field and entity field grants of a privilege without turning them into entry points', () => {
    const grants = getSecurityGrants(db, 'ContosoCustMaintain').map((g) => [g.kind, g.target_type, g.target_name, g.child_name, g.grants]);
    expect(grants).toEqual(expect.arrayContaining([
      ['table', 'Table', 'CustTable', '', 'Read,Update'],
      ['field', 'Table', 'CustTable', 'CreditMax', 'Read'],
      ['dataentityfield', 'DataEntity', 'CustCustomerV3Entity', 'CreditMax', 'Read'],
    ]));
    expect(getXrefsFrom(db, 'ContosoCustMaintain', 'SecurityPrivilege', 'table_permission').map((x) => x.to_name)).toEqual(['CustTable']);
    // The entry point is still the menu item alone: a table grant is no entry point for find_security_path.
    expect(getXrefsTo(db, 'CustTable', 'MenuItemDisplay', undefined, 'entrypoint').map((x) => x.from_name)).toEqual(['ContosoCustMaintain']);
    expect(getXrefsTo(db, 'CustTable', 'Table', undefined, 'entrypoint')).toEqual([]);
    expect(findSecurityPaths(db, { type: 'Table', name: 'CustTable' })).toEqual([]);
  });

  it('fills extends_object once from the names of rows indexed before the column existed', () => {
    const file = path.join(root, 'old.db');
    const old = openDb(file);
    old.exec(`INSERT INTO ax_objects (type, name, package, file_path) VALUES ('TableExtension', 'CustTable.Old', 'P', 'x'), ('Table', 'Plain', 'P', 'y')`);
    old.exec(`ALTER TABLE ax_objects DROP COLUMN extends_object`);
    old.close();
    const reopened = openDb(file);
    try {
      expect(reopened.prepare(`SELECT name, extends_object FROM ax_objects ORDER BY name`).all().map((r) => ({ ...r }))).toEqual([
        { name: 'CustTable.Old', extends_object: 'CustTable' },
        { name: 'Plain', extends_object: null },
      ]);
    } finally {
      reopened.close();
    }
  });
});
