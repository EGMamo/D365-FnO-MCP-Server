import * as parser from './parser.js';
import type * as dbUtils from './db.js';
import { parseLabelFileName } from './scanner.js';
import { extensionBaseName } from '../security/model.js';
import { extractExtensionPoints, type ExtensionPoint } from '../xpp/extensionPoints.js';
import { extractLabelRefs } from '../xpp/labelRefs.js';
import { extractFormMethodSources, extractMethodSources } from '../xpp/scanner.js';
import { extractMethodSourceRows, isSourceType, type MethodSourceRow } from './methodSource.js';

/**
 * The parse half of an index run: AOT XML or a label file in, plain data out. It touches no database, so the
 * index worker threads (src/indexer/parsePool.ts) run it and hand the result to the main thread, the only writer.
 * Everything it returns survives structured cloning.
 */

/** What one object file adds to the index; buildIndex writes each part present, in one savepoint. */
export interface ParsedObject {
  fields?: dbUtils.FieldInput[];
  methods?: dbUtils.MethodInput[];
  properties?: Record<string, unknown>;
  relations?: dbUtils.RelationInput[];
  enumValues?: dbUtils.EnumValueInput[];
  dataSources?: dbUtils.DataSourceInput[];
  formControls?: dbUtils.ControlInput[];
  /** Set for MENU_TYPES only. */
  menuElements?: parser.AxMenuElement[];
  /** Set for forms and form extensions. */
  layout?: parser.AxLayoutElement[];
  /** Set for tables, table extensions, views and EDTs. */
  captionSources?: parser.AxCaptionSource[];
  securityGrants?: dbUtils.SecurityGrantInput[];
  extensionPoints?: ExtensionPoint[];
  /** Set for LABEL_REF_TYPES only. */
  labelRefs?: dbUtils.LabelRefInput[];
  /** Set for the element types with code (ax_method_source), possibly empty. */
  methodSources?: MethodSourceRow[];
  xrefs: dbUtils.XrefInput[];
}

/**
 * One `ax_xref` row per extended object: `extension_of` from a Chain of Command class, `event_handler` from a
 * class with handlers for it. find_references and analyze_impact then list the extension classes.
 */
function extensionXrefs(className: string, points: ExtensionPoint[]): dbUtils.XrefInput[] {
  const seen = new Set<string>();
  const out: dbUtils.XrefInput[] = [];
  for (const p of points) {
    const xrefKind = p.kind === 'coc' ? 'extension_of' : 'event_handler';
    const key = `${xrefKind}|${p.targetType}|${p.targetName.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ fromType: 'Class', fromName: className, toType: p.targetType, toName: p.targetName, xrefKind });
  }
  return out;
}

/** Object types whose method source is scanned for label references; re-read once by an index that predates `ax_label_refs`. */
export const LABEL_REF_TYPES = new Set(['Class', 'Table', 'TableExtension', 'Form', 'DataEntity', 'View', 'Map', 'Query']);

/** Element types whose entries go to ax_menu_elements; re-read once by an index that predates that table. */
export const MENU_TYPES = new Set(['Menu', 'MenuExtension']);

/** Element types with rows in ax_form_layout or ax_caption_sources; re-read once by an index that predates them. */
export const LAYOUT_TYPES = new Set(['Form', 'FormExtension', 'Table', 'TableExtension', 'View', 'Edt']);

/** Element types find_entities_for_table reads; re-read once by an index that predates ENTITIES_VERSION. */
export const ENTITY_TYPES = new Set(['DataEntity', 'DataEntityExtension']);

/** Element types whose method signatures go to ax_methods. */
export const SIGNATURE_TYPES = new Set(['Class', 'Table', 'View', 'Map']);

/** Label references in an object's method source; form methods are named by owner (`DataSource.method`). */
function labelRefsOf(type: string, content: string): dbUtils.LabelRefInput[] {
  if (!content.includes('@')) return [];
  const methods =
    type === 'Form'
      ? extractFormMethodSources(content).map((m) => ({ name: m.qualifiedName, source: m.source }))
      : extractMethodSources(content);
  return extractLabelRefs(methods);
}

function tableRelationRows(owner: string, relations: parser.AxRelation[]): dbUtils.RelationInput[] {
  return relations.map((r) => ({ kind: 'table', owner, ...r }));
}

function entityRelationRows(owner: string, relations: parser.AxRelation[]): dbUtils.RelationInput[] {
  return relations.map((r) => ({ kind: 'entity', owner, ...r }));
}

function entityJoinRows(owner: string, joins: parser.AxDataSourceJoin[]): dbUtils.RelationInput[] {
  return joins.map((j) => ({
    kind: 'datasource',
    owner,
    name: j.dataSource,
    related: j.table,
    constraints: j.constraints,
    extra: {
      parentDataSource: j.parentDataSource,
      parentTable: j.parentTable,
      dataSource: j.dataSource,
      joinMode: j.joinMode,
      relationName: j.relationName,
    },
  }));
}

/** The file of an object, as the scan found it. */
export interface ObjectFileRef {
  type: string;
  name: string;
  package: string;
}

/** Parses one AOT object file. Throws on XML the parser rejects. */
export function parseObjectFile(file: ObjectFileRef, content: string): ParsedObject {
  const out: ParsedObject = { xrefs: [] };
  switch (file.type) {
    case 'Table': {
      const parsed = parser.parseAxTable(content, file.name, file.package);
      out.captionSources = parsed.captionSources;
      out.fields = parsed.fields;
      out.methods = parsed.methods;
      out.properties = {
        label: parsed.label,
        extends: parsed.extends,
        saveDataPerCompany: parsed.saveDataPerCompany,
        indexes: parsed.indexes.join(','),
      };
      out.relations = tableRelationRows(file.name, parsed.relations);
      if (parsed.extends) {
        out.xrefs.push({ fromType: 'Table', fromName: file.name, toType: 'Table', toName: parsed.extends, xrefKind: 'extends' });
      }
      for (const f of parsed.fields) {
        if (f.edt) {
          out.xrefs.push({ fromType: 'Table', fromName: file.name, toType: 'Edt', toName: f.edt, xrefKind: 'uses' });
        }
      }
      break;
    }
    case 'TableExtension': {
      const parsed = parser.parseAxTableExtension(content, file.name, file.package);
      out.captionSources = parsed.captionSources;
      out.fields = parsed.fields;
      out.properties = { indexes: parsed.indexes.join(',') };
      const baseTable = file.name.split('.')[0];
      out.relations = tableRelationRows(baseTable || file.name, parsed.relations);
      if (baseTable && baseTable !== file.name) {
        out.xrefs.push({ fromType: 'TableExtension', fromName: file.name, toType: 'Table', toName: baseTable, xrefKind: 'extends' });
      }
      for (const f of parsed.fields) {
        if (f.edt) {
          out.xrefs.push({ fromType: 'TableExtension', fromName: file.name, toType: 'Edt', toName: f.edt, xrefKind: 'uses' });
        }
      }
      break;
    }
    case 'ViewExtension': {
      out.fields = parser.parseAxViewExtension(content).fields;
      const baseView = file.name.split('.')[0];
      if (baseView && baseView !== file.name) {
        out.xrefs.push({ fromType: 'ViewExtension', fromName: file.name, toType: 'View', toName: baseView, xrefKind: 'extends' });
      }
      break;
    }
    case 'FormExtension':
    case 'EdtExtension':
    case 'EnumExtension':
    case 'DataEntityExtension':
    case 'QueryExtension':
    case 'MenuExtension':
    case 'MenuItemDisplayExtension':
    case 'MenuItemActionExtension':
    case 'MenuItemOutputExtension': {
      if (file.type === 'EnumExtension') {
        out.enumValues = parser.parseAxEnum(content, file.name, file.package).values;
      }
      if (file.type === 'DataEntityExtension') {
        const baseEntity = file.name.split('.')[0] || file.name;
        out.relations = [
          ...entityRelationRows(baseEntity, parser.parseAxDataEntityRelations(content)),
          ...entityJoinRows(baseEntity, parser.parseAxDataEntityJoins(content)),
        ];
        const ext = parser.parseAxDataEntityExtension(content);
        out.fields = ext.fields;
        out.dataSources = ext.dataSources;
        out.properties = { ...ext.propertyModifications, readOnlyDataSources: JSON.stringify(ext.readOnlyDataSources) };
        for (const ds of ext.dataSources) {
          if (ds.table) out.xrefs.push({ fromType: file.type, fromName: file.name, toType: 'Table', toName: ds.table, xrefKind: 'datasource' });
        }
      }
      if (file.type === 'FormExtension') {
        const ext = parser.parseAxFormExtension(content);
        out.formControls = ext.controls.map((c) => ({ name: c.name, type: c.type, parent: c.parent, children: c.children }));
        out.dataSources = ext.dataSources;
        out.layout = ext.layout;
        out.properties = { ...ext.propertyModifications };
        for (const ds of ext.dataSources) {
          if (ds.table) out.xrefs.push({ fromType: file.type, fromName: file.name, toType: 'Table', toName: ds.table, xrefKind: 'datasource' });
        }
      }
      if (file.type === 'MenuExtension') {
        const ext = parser.parseAxMenuExtension(content);
        out.menuElements = ext.elements;
        out.properties = { ...ext.propertyModifications };
      }
      if (file.type === 'EdtExtension') out.properties = { ...parser.parseAxEdtExtension(content).propertyModifications };
      if (file.type === 'QueryExtension') {
        const ext = parser.parseAxQueryExtension(content);
        out.dataSources = ext.dataSources;
        out.fields = ext.fields.map((f) => ({ name: f.name, dataSource: f.dataSource, dataField: f.dataField }));
        out.properties = { ...ext.propertyModifications, ...(ext.ranges ? { addedRanges: String(ext.ranges) } : {}) };
        for (const ds of ext.dataSources) {
          if (ds.table) out.xrefs.push({ fromType: file.type, fromName: file.name, toType: 'Table', toName: ds.table, xrefKind: 'datasource' });
        }
      }
      // Extensions are named Base.Suffix; link them to the object they extend.
      const baseType = file.type.slice(0, -'Extension'.length);
      const baseName = file.name.split('.')[0];
      if (baseName && baseName !== file.name) {
        out.xrefs.push({ fromType: file.type, fromName: file.name, toType: baseType, toName: baseName, xrefKind: 'extends' });
      }
      break;
    }
    case 'SecurityPolicy': {
      const policy = parser.parseAxSecurityPolicy(content);
      out.properties = {
        label: policy.label,
        primaryTable: policy.primaryTable,
        query: policy.query,
        contextType: policy.contextType,
        contextString: policy.contextString,
        operation: policy.operation,
        enabled: policy.enabled,
        constrainedTable: policy.constrainedTable,
        constrainedTables: policy.constrained.map((c) => c.name).join(','),
      };
      const from = { fromType: 'SecurityPolicy', fromName: file.name };
      if (policy.primaryTable) out.xrefs.push({ ...from, toType: 'Table', toName: policy.primaryTable, xrefKind: 'policy_primary_table' });
      if (policy.query) out.xrefs.push({ ...from, toType: 'Query', toName: policy.query, xrefKind: 'policy_query' });
      for (const c of policy.constrained) out.xrefs.push({ ...from, toType: 'Table', toName: c.name, xrefKind: 'policy_constrained_table' });
      break;
    }
    case 'Service': {
      const parsed = parser.parseAxService(content, file.name, file.package);
      out.properties = {
        class: parsed.className,
        externalName: parsed.externalName,
        operations: parsed.operations.map((o) => o.method || o.name).join(','),
      };
      if (parsed.className) {
        out.xrefs.push({ fromType: 'Service', fromName: file.name, toType: 'Class', toName: parsed.className, xrefKind: 'service_class' });
      }
      break;
    }
    case 'ServiceGroup': {
      const parsed = parser.parseAxServiceGroup(content, file.name, file.package);
      for (const service of parsed.services) {
        out.xrefs.push({ fromType: 'ServiceGroup', fromName: file.name, toType: 'Service', toName: service, xrefKind: 'group_service' });
      }
      break;
    }
    case 'View': {
      const parsed = parser.parseAxView(content, file.name, file.package);
      out.captionSources = parsed.captionSources;
      out.fields = parsed.fields;
      out.methods = parsed.methods;
      out.dataSources = parsed.dataSources;
      out.properties = { label: parsed.label };
      for (const ds of parsed.dataSources) {
        if (ds.table) {
          out.xrefs.push({ fromType: 'View', fromName: file.name, toType: 'Table', toName: ds.table, xrefKind: 'datasource' });
        }
      }
      break;
    }
    case 'Map': {
      const parsed = parser.parseAxMap(content, file.name, file.package);
      out.fields = parsed.fields;
      out.methods = parsed.methods;
      out.properties = { label: parsed.label };
      for (const table of parsed.mappings) {
        out.xrefs.push({ fromType: 'Map', fromName: file.name, toType: 'Table', toName: table, xrefKind: 'maps' });
      }
      break;
    }
    case 'Class': {
      const parsed = parser.parseAxClass(content, file.name, file.package);
      out.methods = parsed.methods;
      out.properties = {
        extends: parsed.extends,
        implements: parsed.implements.join(','),
        isAbstract: parsed.isAbstract,
        isFinal: parsed.isFinal,
      };
      if (parsed.extends) {
        out.xrefs.push({ fromType: 'Class', fromName: file.name, toType: 'Class', toName: parsed.extends, xrefKind: 'extends' });
      }
      for (const iface of parsed.implements) {
        out.xrefs.push({ fromType: 'Class', fromName: file.name, toType: 'Class', toName: iface, xrefKind: 'implements' });
      }
      const points = extractExtensionPoints(parsed.declaration, parsed.methodSources);
      out.extensionPoints = points;
      out.xrefs.push(...extensionXrefs(file.name, points));
      break;
    }
    case 'Enum': {
      const parsed = parser.parseAxEnum(content, file.name, file.package);
      out.enumValues = parsed.values;
      out.properties = { label: parsed.label, isExtensible: parsed.isExtensible };
      break;
    }
    case 'Form': {
      const parsed = parser.parseAxForm(content, file.name, file.package);
      out.layout = parsed.layout;
      out.dataSources = parsed.dataSources;
      out.formControls = parsed.controls;
      out.properties = {
        pattern: parsed.pattern,
        patternVersion: parsed.patternVersion,
        caption: parsed.caption,
      };
      for (const ds of parsed.dataSources) {
        if (ds.table) {
          out.xrefs.push({ fromType: 'Form', fromName: file.name, toType: 'Table', toName: ds.table, xrefKind: 'datasource' });
        }
      }
      break;
    }
    case 'Query': {
      const parsed = parser.parseAxQuery(content, file.name, file.package);
      out.dataSources = parsed.dataSources;
      out.properties = { title: parsed.title };
      for (const ds of parsed.dataSources) {
        if (ds.table) {
          out.xrefs.push({ fromType: 'Query', fromName: file.name, toType: 'Table', toName: ds.table, xrefKind: 'datasource' });
        }
      }
      break;
    }
    case 'DataEntity': {
      const parsed = parser.parseAxDataEntity(content, file.name, file.package);
      out.fields = parsed.fields;
      out.dataSources = parsed.dataSources;
      out.properties = {
        publicEntityName: parsed.publicEntityName,
        publicCollectionName: parsed.publicCollectionName,
        stagingTable: parsed.stagingTable,
        primaryKey: parsed.primaryKey,
        isPublic: parsed.isPublic,
        isReadOnly: parsed.isReadOnly,
        isObsolete: parsed.isObsolete,
        dataManagementEnabled: parsed.dataManagementEnabled,
        // JSON, so an entity without any still has the property: a missing one means the row predates it.
        readOnlyDataSources: JSON.stringify(parsed.readOnlyDataSources),
        entityCategory: parsed.entityCategory,
        label: parsed.label,
      };
      out.relations = [
        ...entityRelationRows(file.name, parsed.relations),
        ...entityJoinRows(file.name, parsed.joins),
      ];
      for (const ds of parsed.dataSources) {
        if (ds.table) {
          out.xrefs.push({ fromType: 'DataEntity', fromName: file.name, toType: 'Table', toName: ds.table, xrefKind: 'datasource' });
        }
      }
      break;
    }
    case 'Edt': {
      const parsed = parser.parseAxEdt(content, file.name, file.package);
      out.captionSources = parsed.captionSources;
      out.properties = {
        extends: parsed.extends,
        label: parsed.labelId,
        helpText: parsed.helpText,
        stringSize: parsed.stringSize,
        edtType: parsed.edtType,
      };
      if (parsed.extends) {
        out.xrefs.push({ fromType: 'Edt', fromName: file.name, toType: 'Edt', toName: parsed.extends, xrefKind: 'extends' });
      }
      break;
    }
    case 'SecurityRole':
    case 'SecurityRoleExtension': {
      const parsed = parser.parseAxSecurityRole(content, file.name, file.package);
      out.properties = { label: parsed.label, description: parsed.description };
      const from = { fromType: file.type, fromName: file.name };
      for (const duty of parsed.duties) {
        out.xrefs.push({ ...from, toType: 'SecurityDuty', toName: duty, xrefKind: 'role_duty' });
      }
      for (const priv of parsed.privileges) {
        out.xrefs.push({ ...from, toType: 'SecurityPrivilege', toName: priv, xrefKind: 'role_privilege' });
      }
      for (const role of parsed.subRoles) {
        out.xrefs.push({ ...from, toType: 'SecurityRole', toName: role, xrefKind: 'subrole' });
      }
      if (file.type === 'SecurityRoleExtension') {
        out.xrefs.push({ ...from, toType: 'SecurityRole', toName: extensionBaseName(file.name), xrefKind: 'extends' });
      }
      break;
    }
    case 'SecurityDuty':
    case 'SecurityDutyExtension': {
      const parsed = parser.parseAxSecurityDuty(content, file.name, file.package);
      out.properties = { label: parsed.label, description: parsed.description };
      for (const priv of parsed.privileges) {
        out.xrefs.push({ fromType: file.type, fromName: file.name, toType: 'SecurityPrivilege', toName: priv, xrefKind: 'duty_privilege' });
      }
      if (file.type === 'SecurityDutyExtension') {
        out.xrefs.push({ fromType: file.type, fromName: file.name, toType: 'SecurityDuty', toName: extensionBaseName(file.name), xrefKind: 'extends' });
      }
      break;
    }
    case 'SecurityPrivilege': {
      const parsed = parser.parseAxSecurityPrivilege(content, file.name, file.package);
      out.properties = { label: parsed.label, description: parsed.description };
      out.securityGrants = parsed.grants;
      for (const g of parsed.grants) {
        // Field grants hang off their table or entity grant; only object grants become links.
        if (g.kind === 'field' || g.kind === 'dataentityfield') continue;
        out.xrefs.push({
          fromType: 'SecurityPrivilege',
          fromName: file.name,
          toType: g.objectType,
          toName: g.objectName,
          xrefKind: g.kind === 'dataentity' ? 'entity_permission' : g.kind === 'table' ? 'table_permission' : 'entrypoint',
        });
      }
      break;
    }
    case 'Menu': {
      const parsed = parser.parseAxMenu(content);
      out.menuElements = parsed.elements;
      out.properties = {
        label: parsed.label,
        configurationKey: parsed.configurationKey,
        featureClass: parsed.featureClass,
        countryRegionCodes: parsed.countryRegionCodes,
      };
      break;
    }
    case 'MenuItemDisplay':
    case 'MenuItemAction':
    case 'MenuItemOutput': {
      const parsed = parser.parseAxMenuItem(content, file.type, file.name);
      out.properties = {
        label: parsed.label,
        object: parsed.object,
        objectType: parsed.objectType,
        configurationKey: parsed.configurationKey,
        linkedPermissionObject: parsed.linkedPermissionObject,
      };
      if (parsed.object) {
        out.xrefs.push({ fromType: file.type, fromName: file.name, toType: parsed.objectType, toName: parsed.object, xrefKind: 'menuitem_target' });
      }
      break;
    }
  }

  if (LABEL_REF_TYPES.has(file.type)) out.labelRefs = labelRefsOf(file.type, content);
  if (isSourceType(file.type)) out.methodSources = extractMethodSourceRows(file.type, content);
  return out;
}

/** Labels of one `.label.txt` file, with the language and ids its file name implies. */
export function parseLabelFile(filePath: string, content: string): dbUtils.LabelInput[] {
  const { labelFileId, language } = parseLabelFileName(filePath);
  return parser.parseLabels(content, labelFileId).map((l) => ({ ...l, language }));
}
