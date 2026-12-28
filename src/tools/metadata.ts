import { McpServer } from '@modelcontextprotocol/server';
import type { Database } from '../indexer/db.js';
import { z } from 'zod';
import * as dbUtils from '../indexer/db.js';
import { getIndexStats } from '../indexer/buildIndex.js';
import { loadObjectXml, sourceFileReadsAllowed } from '../indexer/sourceFiles.js';
import { findUsageRefs, getUsageSnapshotStatus, usageMember } from '../indexer/xrefUsage.js';
import { capLists, capRecord, DEFAULT_MAX_ITEMS, type TruncationInfo } from './bounds.js';
import { entitySemanticSections } from '../indexer/semantic.js';
import { READ_ONLY_TOOL } from './annotations.js';
import type { ArtifactDescription } from '../server/serverStatus.js';
import { analyzeImpact, explainSearchHits } from './impact.js';
import { findExtensions } from '../indexer/extensionPoints.js';
import { jsonText } from './result.js';
import { objectRanks } from '../indexer/objectRank.js';
import { closestMemberNames } from '../indexer/memberHints.js';
import { findInheritedMethod } from './verifyNames.js';
import { NO_SYMBOL_HINT, NO_XREF_HINT } from './missHints.js';
import { kernelTypeNote } from '../xpp/kernelTypes.js';

/** Every object type the indexer stores, for tools that accept any indexed type. */
const INDEXED_OBJECT_TYPES = [
  'Table',
  'TableExtension',
  'View',
  'ViewExtension',
  'Map',
  'Service',
  'ServiceGroup',
  'Report',
  'Menu',
  'MenuExtension',
  'MenuItemDisplayExtension',
  'MenuItemActionExtension',
  'MenuItemOutputExtension',
  'WorkflowType',
  'WorkflowApproval',
  'WorkflowTask',
  'WorkflowAutomatedTask',
  'WorkflowCategory',
  'AggregateMeasurement',
  'AggregateDimension',
  'KPI',

  'FormExtension',
  'EdtExtension',
  'EnumExtension',
  'DataEntityExtension',
  'QueryExtension',
  'Class',
  'Enum',
  'Form',
  'Query',
  'DataEntity',
  'Edt',
  'SecurityRole',
  'SecurityRoleExtension',
  'SecurityDuty',
  'SecurityDutyExtension',
  'SecurityPrivilege',
  'MenuItemDisplay',
  'MenuItemAction',
  'MenuItemOutput',
] as const;
export interface MetadataToolOptions {
  /** False when the deployed index has no corresponding source tree on this host. */
  sourceFilesAvailable?: boolean;
  /** The server's own application version setting, reported by `get_index_stats` when the index records none. */
  configuredApplicationVersion?: string | null;
  /** The bundle a hosted server was activated from; `get_index_stats` reports it, and leaves it out when absent. */
  artifact?: ArtifactDescription | null;
}

/** Element types whose method signatures the index holds (maps and views keep only method source), the ones get_method_signature reads, in the order a name is looked up. */
const SIGNATURE_TYPES = ['Class', 'Table', 'View', 'Map'];

export function registerMetadataTools(server: McpServer, db: Database, options: MetadataToolOptions = {}) {
  server.registerTool(
    'get_usage_snapshot_status',
    {
      description: 'Inspect compiler usage import provenance and completeness. Check this before interpreting empty find_usages results as no usages. Static references are not runtime execution counts.',
      inputSchema: z.object({}),
      annotations: READ_ONLY_TOOL,
    },
    async () => ({ content: [{ type: 'text' as const, text: jsonText(getUsageSnapshotStatus(db)) }] })
  );
  server.registerTool(
    'search_symbols',
    {
      description: 'Search indexed AOT metadata for an object name or term; start here when you half know a name. Prefix full-text over names, types and packages, exact names first, then substring name matching; then objects with a field or method containing it (rows name the member); then the business glossary ("open PO"; rows name the glossaryTerm); last, misspelt or abbreviated names (fuzzy). A dotted query Object.member (CustTable.insert, SalesTable.SalesId) lists the fields and methods of that object and its extensions, member exact or by prefix; add * for a prefix on either part (Cust*.ins*, CustTable.*). type narrows results. Open a match with its typed get_* tool; to page through one type or package use list_objects.',
      inputSchema: z.object({
        query: z
          .string()
          .trim()
          .min(1, 'Enter a name or search term.')
          .max(200, 'Search terms must be 200 characters or fewer.')
          .describe('A non-empty object name or search term, e.g. CustTable or SalesLine.'),
        type: z
          .enum(INDEXED_OBJECT_TYPES)
          .optional()
          .describe('Optional AOT object type filter, e.g. Table or Class.'),
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .default(20)
          .describe('Maximum matching objects to return (1-100; default 20).'),
        explain: z
          .boolean()
          .default(false)
          .describe('When true, each result states why it matched (exact, prefix, substring or token) and why it ranks where it does, plus an advisory score and why (declared references, compiled usages, core package); the order does not change.'),
      }),
      annotations: READ_ONLY_TOOL,
    },
    async ({ query, type, limit, explain }) => {
      const results = dbUtils.searchSymbols(db, query, type, limit);
      // A kernel type the index has no object for: the other hits are members or similar names, not the type itself.
      const asked = query.trim().toLowerCase();
      const kernel = results.some((row) => (row as { name: string }).name.toLowerCase() === asked) ? undefined : kernelTypeNote(query, type);
      const missNote = kernel ?? (results.length === 0 ? NO_SYMBOL_HINT : undefined);
      if (explain) {
        const explained = explainSearchHits(query, results as { name: string; type: string; package: string; id: number; member?: string; memberType?: string; memberMatch?: string; glossaryTerm?: string; fuzzy?: string; distance?: number }[]).map(
          ({ hit, match, explanation }) => ({ ...hit, match, explanation })
        );
        // Advisory: how referenced each object is (src/indexer/objectRank.ts). The order above is unchanged.
        const ranks = objectRanks(db, explained.map((row) => row.id));
        const scored = explained.map((row) => {
          const rank = ranks.get(String(row.id));
          return rank ? { ...row, score: rank.score, why: rank.why } : row;
        });
        const content = [{ type: 'text' as const, text: jsonText(scored) }];
        if (missNote) content.push({ type: 'text' as const, text: missNote });
        return { content };
      }
      const content = [{ type: 'text' as const, text: jsonText(results) }];
      if (missNote) content.push({ type: 'text' as const, text: missNote });
      return { content };
    }
  );

  server.registerTool(
    'get_table_schema',
    {
      description: 'Table, view or map details read from the index (use it instead of reading the XML): fields (mandatory and allow_edit shown only when 1 and 0), properties and the fields table extensions add (extensions). ' +
        'Method signatures and incoming references are large and come only with include. ' +
        'A field\'s default on a new record is not a field property: it is set in the table\'s initValue method, so read that with get_method_source and its wrappers with find_extensions (member initValue). For the values of an enum field use get_enum_values.',
      inputSchema: z.object({
        tableName: z.string(),
        include: z.array(z.enum(TABLE_SCHEMA_EXTRAS)).default([]).describe('Add "methods" (signatures) or "references" (who points at the table).'),
        xrefLimit: z.number().int().min(1).max(500).default(100),
        maxItems: z.number().int().min(1).max(10_000).default(1000).describe('Maximum items returned per list (fields, methods, controls, ...); a clipped list is reported under "truncated".'),
      }),
      annotations: READ_ONLY_TOOL,
    },
    async ({ tableName, include = [], xrefLimit, maxItems = DEFAULT_MAX_ITEMS }) => {
      // A view or a map is selected from like a table, and callers rarely know which of the three a name is.
      const obj = TABLE_LIKE_TYPES.reduce<ReturnType<typeof dbUtils.getObjectByName>>((found, type) => found ?? dbUtils.getObjectByName(db, tableName, type), null);
      if (!obj) {
        const entity = dbUtils.getObjectHeader(db, tableName, 'DataEntity');
        const text = entity ? `${entity.name} is a data entity, not a table: use get_data_entity_details.` : dbUtils.notFoundMessage(db, 'Table', tableName, 'Table');
        return { content: [{ type: 'text', text }] };
      }
      const xrefs = include.includes('references') ? dbUtils.getXrefsTo(db, obj.name, obj.type, xrefLimit) : [];
      const extensions = obj.type === 'Table' ? dbUtils.getTableExtensions(db, obj.name) : [];
      return { content: [{ type: 'text', text: jsonText(tableSchemaView(obj, xrefs, maxItems, extensions, include)) }] };
    }
  );

  server.registerTool(
    'get_class_hierarchy',
    {
      description: 'Class inheritance: the direct subclasses of an indexed class (classes that extend it). For its method bodies use get_method_source; for Chain of Command wrappers use find_extensions.',
      inputSchema: z.object({ className: z.string(), childLimit: z.number().int().min(1).max(500).default(100) }),
      annotations: READ_ONLY_TOOL,
    },
    async ({ className, childLimit }) => {
      const obj = dbUtils.getObjectByName(db, className, 'Class');
      if (!obj) return { content: [{ type: 'text', text: dbUtils.notFoundMessage(db, 'Class', className, 'Class') }] };
      const children = dbUtils.getXrefsTo(db, obj.name, 'Class', childLimit, 'extends');
      return { content: [{ type: 'text', text: jsonText({ class: obj.name, children }) }] };
    }
  );

  server.registerTool(
    'get_method_signature',
    {
      description: 'Signature of a class, table, view or map method: return type, parameters, static/abstract, access; an inherited or extension method names where it is declared (declaredIn); a miss lists the closest. Body or form methods: get_method_source.',
      inputSchema: z.object({ className: z.string(), methodName: z.string() }),
      annotations: READ_ONLY_TOOL,
    },
    async ({ className, methodName }) => {
      const obj = SIGNATURE_TYPES.reduce<ReturnType<typeof dbUtils.getObjectByName>>(
        (found, type) => found ?? dbUtils.getObjectByName(db, className, type),
        null
      );
      if (!obj) return { content: [{ type: 'text', text: dbUtils.notFoundMessage(db, 'Class, table, view or map', className, 'Class') }] };
      const method = obj.methods.find((m) => m.name === methodName) ??
        obj.methods.find((m) => m.name.toLowerCase() === methodName.toLowerCase());
      if (!method) {
        // Not declared on the element itself: a base type or a Chain of Command class may declare it.
        const inherited = findInheritedMethod(db, obj.name, obj.type, methodName);
        if (inherited.found) {
          const { declaredIn, declaredInType, via } = inherited.found;
          const home = dbUtils.getObjectByName(db, declaredIn, declaredInType);
          const signature = home?.methods.find((m) => m.name.toLowerCase() === methodName.toLowerCase());
          if (signature) return { content: [{ type: 'text', text: jsonText({ ...signature, declaredIn, via: via === 'base' ? 'base type' : 'extension class' }) }] };
        }
        const closest = closestMemberNames(obj.methods.map((m) => m.name), methodName);
        const hint = closest.length ? ` Closest: ${closest.join(', ')}.` : ' Omit methodName in get_method_source to list its methods.';
        const kernel = inherited.kernel ? ` ${methodName} is a kernel method every ${obj.type === 'Class' ? 'class' : 'table buffer'} has; it has no indexed signature.` : '';
        const base = inherited.unindexedBase
          ? ` ${obj.name} inherits from ${inherited.unindexedBase}, which is not in this index, so an inherited method cannot be ruled out; ask for ${inherited.unindexedBase}.${methodName}.`
          : '';
        return { content: [{ type: 'text', text: `Method ${methodName} not found in ${obj.type} ${obj.name} or its base types and extension classes.${kernel}${base}${hint}` }] };
      }
      return { content: [{ type: 'text', text: jsonText(method) }] };
    }
  );

  server.registerTool(
    'find_extensions',
    {
      description: 'Chain of Command classes, wrapper methods and event handlers for a class, table, form or entity, read from class source at index time ' +
        '(no compiler XRef needed). kind is coc (an [ExtensionOf] class; a row with targetMember is a method that calls next), pre, post, ' +
        'delegate ([SubscribesTo]), data (DataEventHandler) or form, formDataSource, formDataField, formControl. Use member for one method ' +
        'or delegate, element for a form data source or control.',
      inputSchema: z.object({
        name: z.string().min(1).max(200).describe('The extended object: class, table, form, data entity, view or map.'),
        type: z.enum(['Class', 'Table', 'Form', 'DataEntity', 'View', 'Map']).optional(),
        member: z.string().min(1).max(200).optional().describe('Method or delegate that is wrapped or handled, e.g. insert or validateWrite.'),
        element: z.string().min(1).max(200).optional().describe('Form data source, DataSource.Field, or control name.'),
        limit: z.number().int().min(1).max(500).default(100),
      }),
      annotations: READ_ONLY_TOOL,
    },
    async ({ name, type, member, element, limit }) => ({
      content: [{ type: 'text', text: jsonText(findExtensions(db, { name, type, member, element, limit })) }],
    })
  );

  server.registerTool(
    'find_references',
    {
      description: 'Declared metadata links of an AOT object, one level deep (relations, extends, EDT and data source use, extensions; capped at 500). Use it for what is linked to X. Not compiler call sites: use find_usages; for dependents walked transitively use analyze_impact.',
      inputSchema: z.object({
        name: z.string(),
        type: z.enum(['Table', 'Class', 'Enum', 'Form', 'Edt']).optional(),
        limit: z.number().int().min(1).max(500).default(100),
      }),
      annotations: READ_ONLY_TOOL,
    },
    async ({ name, type, limit }) => {
      let xrefs: dbUtils.Xref[] = [];
      if (type) {
        xrefs = dbUtils.getXrefsTo(db, name, type, limit);
      } else {
        const types = ['Table', 'Class', 'Enum', 'Form', 'Edt'] as const;
        for (const t of types) {
          if (xrefs.length >= limit) break;
          const remaining = limit - xrefs.length;
          xrefs = xrefs.concat(dbUtils.getXrefsTo(db, name, t, remaining));
        }
      }
      return { content: [{ type: 'text', text: jsonText(xrefs.slice(0, limit)) }] };
    }
  );

  server.registerTool(
    'analyze_impact',
    {
      description: 'What breaks if an AOT object changes: every declared dependent walked transitively (extensions, subclasses, data sources, EDT use, ...), grouped by depth with the linking relationship. Bounded by maxDepth and limit; truncated=true means more exist. For one level use find_references; for compiler call sites find_usages.',
      inputSchema: z.object({
        name: z.string(),
        type: z.enum(INDEXED_OBJECT_TYPES),
        maxDepth: z.number().int().min(1).max(4).default(2).describe('How many dependency levels to follow (1-4; default 2).'),
        limit: z.number().int().min(1).max(500).default(200).describe('Maximum dependents to return (1-500; default 200).'),
      }),
      annotations: READ_ONLY_TOOL,
    },
    async ({ name, type, maxDepth = 2, limit = 200 }) => {
      const result = analyzeImpact(db, name, type, maxDepth, limit);
      if (!result) return { content: [{ type: 'text', text: dbUtils.notFoundMessage(db, `Object (${type})`, name, type) }] };
      return { content: [{ type: 'text', text: jsonText(result) }] };
    }
  );

  server.registerTool(
    'find_usages',
    {
      description: 'Compiler call sites of an object, or of one method, field or enum value of it, from the imported DynamicsXrefDB snapshot: who calls or references it, with the line. Pass method, field or enumValue to narrow (one of them); without one, references to the object and all its members are listed, cut at limit. An empty result may mean no snapshot: check get_usage_snapshot_status. For declared metadata links use find_references; for transitive dependents analyze_impact; for reads vs writes of one field find_field_access.',
      inputSchema: z.object({
        name: z.string(),
        type: z.enum(['Table', 'Class', 'Enum', 'Form', 'Query', 'DataEntity', 'Edt']).optional(),
        method: z.string().optional(),
        field: z.string().optional().describe('A field of the table, view, data entity or class: only references to it.'),
        enumValue: z.string().optional().describe('A value of the enum: only references to it.'),
        limit: z.number().int().min(1).max(500).default(100),
      }),
      annotations: READ_ONLY_TOOL,
    },
    async ({ name, type, method, field, enumValue, limit }) => {
      if ([method, field, enumValue].filter((value) => value !== undefined).length > 1) {
        return { content: [{ type: 'text' as const, text: 'Pass only one of method, field and enumValue.' }], isError: true };
      }
      const usages = findUsageRefs(db, name, type, method, limit, usageMember(field, enumValue));
      const content = [{ type: 'text' as const, text: jsonText(usages) }];
      if (Array.isArray(usages) && usages.length === 0) {
        const status = getUsageSnapshotStatus(db) as { status?: string };
        if (status.status !== 'imported') content.push({ type: 'text' as const, text: NO_XREF_HINT });
      }
      return { content };
    }
  );

  server.registerTool(
    'get_enum_values',
    {
      description: 'Enum details: label, whether it is extensible, and each value with its name, integer value and label. Use it to check MyEnum::Value names before writing X++. ' +
        'To find code that reads or compares a field of this enum type, use find_field_access on the table field; for raw XML get_element_xml.',
      inputSchema: z.object({ enumName: z.string(), maxItems: z.number().int().min(1).max(10_000).default(1000).describe('Maximum items returned per list; a clipped list is reported under "truncated".') }),
      annotations: READ_ONLY_TOOL,
    },
    async ({ enumName, maxItems = DEFAULT_MAX_ITEMS }) => {
      const obj = dbUtils.getObjectByName(db, enumName, 'Enum');
      if (!obj) return { content: [{ type: 'text', text: dbUtils.notFoundMessage(db, 'Enum', enumName, 'Enum') }] };
      const result = {
        name: obj.name,
        package: obj.package,
        label: obj.properties.label ?? '',
        isExtensible: obj.properties.isExtensible === 'true',
        values: obj.enumValues,
      };
      return { content: [{ type: 'text', text: jsonText(capLists(result, ['values'], maxItems)) }] };
    }
  );

  server.registerTool(
    'get_edt_details',
    {
      description: 'Extended Data Type details: the type it extends, base type, label, help text and string size. For raw XML use get_element_xml.',
      inputSchema: z.object({ edtName: z.string() }),
      annotations: READ_ONLY_TOOL,
    },
    async ({ edtName }) => {
      const obj = dbUtils.getObjectByName(db, edtName, 'Edt');
      if (!obj) return { content: [{ type: 'text', text: dbUtils.notFoundMessage(db, 'Edt', edtName, 'Edt') }] };
      const result = {
        name: obj.name,
        package: obj.package,
        extends: obj.properties.extends ?? '',
        label: obj.properties.label ?? '',
        helpText: obj.properties.helpText ?? '',
        stringSize: Number(obj.properties.stringSize ?? 0),
        edtType: obj.properties.edtType ?? '',
      };
      return { content: [{ type: 'text', text: jsonText(result) }] };
    }
  );

  server.registerTool(
    'get_form_datasources',
    {
      description: 'Data sources and controls of one indexed form. For a query use get_query_datasources; for form methods get_method_source; raw XML get_element_xml.',
      inputSchema: z.object({ formName: z.string(), maxItems: z.number().int().min(1).max(10_000).default(1000).describe('Maximum items returned per list (fields, methods, controls, ...); a clipped list is reported under "truncated".') }),
      annotations: READ_ONLY_TOOL,
    },
    async ({ formName, maxItems = DEFAULT_MAX_ITEMS }) => {
      const obj = dbUtils.getObjectByName(db, formName, 'Form');
      if (!obj) return { content: [{ type: 'text', text: dbUtils.notFoundMessage(db, 'Form', formName, 'Form') }] };
      const result = {
        name: obj.name,
        package: obj.package,
        pattern: obj.properties.pattern ?? '',
        caption: obj.properties.caption ?? '',
        dataSources: obj.dataSources,
        controls: obj.controls,
      };
      return { content: [{ type: 'text', text: jsonText(capLists(result, ['dataSources', 'controls'], maxItems)) }] };
    }
  );

  server.registerTool(
    'get_query_datasources',
    {
      description: 'Data sources of one indexed query. For a form use get_form_datasources; raw XML get_element_xml.',
      inputSchema: z.object({ queryName: z.string(), maxItems: z.number().int().min(1).max(10_000).default(1000).describe('Maximum items returned per list; a clipped list is reported under "truncated".') }),
      annotations: READ_ONLY_TOOL,
    },
    async ({ queryName, maxItems = DEFAULT_MAX_ITEMS }) => {
      const obj = dbUtils.getObjectByName(db, queryName, 'Query');
      if (!obj) return { content: [{ type: 'text', text: dbUtils.notFoundMessage(db, 'Query', queryName, 'Query') }] };
      const result = {
        name: obj.name,
        package: obj.package,
        title: obj.properties.title ?? '',
        dataSources: obj.dataSources,
      };
      return { content: [{ type: 'text', text: jsonText(capLists(result, ['dataSources'], maxItems)) }] };
    }
  );

  server.registerTool(
    'get_data_entity_details',
    {
      description: 'Shape of one data entity: fields and data sources. Optional: includeRelationships adds direct neighbours, includeBusinessTerms its labels and glossary terms. To walk related entities use get_entity_relationships; for OData exposure, keys and granting roles use check_entity_odata_readiness.',
      inputSchema: z.object({
        entityName: z.string(),
        maxItems: z.number().int().min(1).max(10_000).default(1000).describe('Maximum items returned per list (fields, methods, controls, ...); a clipped list is reported under "truncated".'),
        includeRelationships: z.boolean().default(false).describe('Add a relationships section: direct neighbour entities with kind and join fields.'),
        includeBusinessTerms: z.boolean().default(false).describe('Add a businessTerms section: entity and root table labels and the curated glossary terms that name it.'),
      }),
      annotations: READ_ONLY_TOOL,
    },
    async ({ entityName, maxItems = DEFAULT_MAX_ITEMS, includeRelationships = false, includeBusinessTerms = false }) => {
      const obj = dbUtils.getObjectByName(db, entityName, 'DataEntity');
      if (!obj) return { content: [{ type: 'text', text: dbUtils.notFoundMessage(db, 'DataEntity', entityName, 'DataEntity') }] };
      const result = {
        name: obj.name,
        package: obj.package,
        publicEntityName: obj.properties.publicEntityName ?? '',
        publicCollectionName: obj.properties.publicCollectionName ?? '',
        stagingTable: obj.properties.stagingTable ?? '',
        primaryKey: obj.properties.primaryKey ?? '',
        isPublic: obj.properties.isPublic === 'true',
        // Absent on an index built before these flags were read; an obsolete entity should not be used in new work.
        ...(obj.properties.isObsolete !== undefined
          ? {
              isReadOnly: obj.properties.isReadOnly === 'true',
              isObsolete: obj.properties.isObsolete === 'true',
              dataManagementEnabled: obj.properties.dataManagementEnabled === 'true',
            }
          : {}),
        fields: obj.fields,
        dataSources: obj.dataSources,
        ...(includeRelationships || includeBusinessTerms
          ? entitySemanticSections(db, obj.name, { relationships: includeRelationships, businessTerms: includeBusinessTerms })
          : {}),
      };
      return { content: [{ type: 'text', text: jsonText(capLists(result, ['fields', 'dataSources'], maxItems)) }] };
    }
  );

  server.registerTool(
    'get_element_xml',
    {
      description: 'Raw AOT XML of any indexed object, extensions included (TableExtension, FormExtension, ...), without reading PackagesLocalDirectory. XML is large: prefer the typed get_* tool (get_table_schema, get_method_source, ...) and come here only for what it lacks. Capped at maxChars (default 100000); truncation reports the full length.',
      inputSchema: z.object({
        name: z.string(),
        type: z.enum(INDEXED_OBJECT_TYPES),
        maxChars: z.number().int().min(1000).max(2_000_000).default(100_000).describe('Maximum characters of XML to return.'),
      }),
      annotations: READ_ONLY_TOOL,
    },
    async ({ name, type, maxChars = 100_000 }) => {
      const obj = dbUtils.getObjectByName(db, name, type);
      if (!obj) return { content: [{ type: 'text', text: dbUtils.notFoundMessage(db, `Object (${type})`, name, type) }] };
      const xml = await loadObjectXml(obj);
      if (xml) {
        if (xml.length <= maxChars) return { content: [{ type: 'text', text: xml }] };
        return {
          content: [
            {
              type: 'text',
              text: `${xml.slice(0, maxChars)}\n<!-- TRUNCATED: returned ${maxChars} of ${xml.length} characters; call again with a larger maxChars (max 2000000) -->`,
            },
          ],
        };
      }
      return {
        content: [
          {
            type: 'text',
            // The path is only worth showing (and only safe to echo) for an index built on this machine.
            text: rawXmlDropped(db, obj.type)
              ? `This bundle was built without element XML for ${obj.type} objects (D365_SNAPSHOT_DROP_RAW_XML=1). For its code use get_method_source; for its fields, methods and properties the typed get_* tools.`
              : sourceFileReadsAllowed()
                ? `Raw XML for ${type} ${name} is not stored in the index and the source file could not be read at ${obj.file_path}.`
                : `Raw XML for ${type} ${name} is not stored in the index and its source file is not available on this server.`,
          },
        ],
      };
    }
  );

  server.registerTool(
    'list_objects',
    {
      description: 'Page through indexed objects by type and/or package, with no name matching (e.g. every TableExtension in one package). To find objects by name use search_symbols; for the package names use list_packages.',
      inputSchema: z.object({
        type: z.enum(INDEXED_OBJECT_TYPES).optional(),
        package: z.string().optional(),
        offset: z.number().int().min(0).default(0),
        limit: z.number().int().min(1).max(500).default(50),
      }),
      annotations: READ_ONLY_TOOL,
    },
    async ({ type, package: pkg, offset, limit }) => {
      const results = dbUtils.getAllObjects(db, type, pkg, offset, limit);
      return { content: [{ type: 'text', text: jsonText(results) }] };
    }
  );

  server.registerTool(
    'list_packages',
    {
      description: 'Every indexed package with its object count. Use it to check a package is indexed or to pick a list_objects filter. For models use list_models.',
      inputSchema: z.object({}),
      annotations: READ_ONLY_TOOL,
    },
    async () => {
      const results = dbUtils.listPackages(db);
      return { content: [{ type: 'text', text: jsonText(results) }] };
    }
  );

  server.registerTool(
    'list_models',
    {
      description: 'Every indexed model with its object count. Use it to check a model is indexed. For packages use list_packages.',
      inputSchema: z.object({}),
      annotations: READ_ONLY_TOOL,
    },
    async () => {
      const results = dbUtils.listModels(db);
      return { content: [{ type: 'text', text: jsonText(results) }] };
    }
  );

  server.registerTool(
    'get_index_staleness',
    {
      description: 'List indexed objects whose source file changed on disk or no longer exists (examines up to 1000 rows). A server without source files reports the snapshot build time instead.',
      inputSchema: z.object({
        limit: z.number().int().min(1).max(100).default(100),
        maxScan: z.number().int().min(1).max(5000).default(1000),
      }),
      annotations: READ_ONLY_TOOL,
    },
    async ({ limit, maxScan }) => {
      if (options.sourceFilesAvailable === false) {
        const report = {
          mode: 'snapshot',
          builtAt: dbUtils.getMeta(db, dbUtils.META_KEYS.builtAt),
          message:
            'Source files are not present on this server, so per-file staleness cannot be checked.',
        };
        return { content: [{ type: 'text', text: jsonText(report) }] };
      }
      const stale = await dbUtils.getIndexStaleness(db, limit, maxScan);
      return { content: [{ type: 'text', text: jsonText(stale) }] };
    }
  );

  server.registerTool(
    'get_index_stats',
    {
      description: 'Index health: object counts by type, labels, build time, versions, usage snapshot status (and the served bundle when hosted). Call it before concluding an object does not exist; for changed source files use get_index_staleness.',
      inputSchema: z.object({}),
      annotations: READ_ONLY_TOOL,
    },
    async () => {
      const stats = getIndexStats(db, { configuredApplicationVersion: options.configuredApplicationVersion });
      const body = options.artifact ? { ...stats, artifact: options.artifact } : stats;
      return { content: [{ type: 'text', text: jsonText(body) }] };
    }
  );
}

/** Lists of a table's detail that maxItems caps. */
/** The long lists get_table_schema leaves out unless asked for. */
export const TABLE_SCHEMA_EXTRAS = ['methods', 'references'] as const;
export type TableSchemaExtra = (typeof TABLE_SCHEMA_EXTRAS)[number];

/** What get_table_schema answers for, in the order a name is tried. */
export const TABLE_LIKE_TYPES = ['Table', 'View', 'Map'] as const;
const TABLE_SCHEMA_LISTS = ['fields', 'methods', 'xrefs', 'enumValues', 'dataSources', 'controls'] as const;

/**
 * What get_table_schema returns for an indexed table: the parsed detail without the stored XML, the
 * file timestamp or the index's own row ids, every list and the properties capped at `maxItems`.
 * The XML alone can be megabytes for a large table and is what get_element_xml is for.
 */
/** Whether the bundle left out the element XML of `type` (META_KEYS.rawXmlDropped). */
function rawXmlDropped(db: Database, type: string): boolean {
  try {
    const types = JSON.parse(dbUtils.getMeta(db, dbUtils.META_KEYS.rawXmlDropped) ?? '[]') as unknown;
    return Array.isArray(types) && types.includes(type);
  } catch {
    return false;
  }
}

/**
 * A field as get_table_schema lists it: name and type always, the rest only when it says something. `mandatory` appears
 * (1) on a mandatory field and `allow_edit` (0) on a read-only one; an empty EDT, label or data source is left out.
 * Half of a large table's answer used to be these defaults.
 */
const extensionField = (field: dbUtils.FieldRow) => ({
  name: field.name,
  type: field.type,
  ...(field.edt ? { edt: field.edt } : {}),
  ...(field.label_id ? { label_id: field.label_id } : {}),
  ...(field.mandatory ? { mandatory: 1 } : {}),
  ...(field.allow_edit ? {} : { allow_edit: 0 }),
  ...(field.data_source ? { data_source: field.data_source } : {}),
  ...(field.data_field ? { data_field: field.data_field } : {}),
});

/** A method as one X++ signature line: "static CustTable find(CustAccount _custAccount, boolean _forUpdate)"; public is not written. */
export function methodSignatureLine(method: Pick<dbUtils.MethodRow, 'name' | 'access_modifier' | 'return_type' | 'params' | 'is_static' | 'is_abstract'>): string {
  const access = (method.access_modifier ?? '').toLowerCase();
  const words = [
    ...(access && access !== 'public' ? [access] : []),
    ...(method.is_static ? ['static'] : []),
    ...(method.is_abstract ? ['abstract'] : []),
    method.return_type || 'void',
  ];
  const params = method.params.map((param) => [param.type, param.name].filter(Boolean).join(' ')).join(', ');
  return `${words.join(' ')} ${method.name}(${params})`;
}

/**
 * Table extensions as get_table_schema lists them: name, package, model and the fields each adds. The list and the
 * fields of each extension are capped at `maxItems`; a cut field list is reported on its own extension.
 */
export function tableExtensionsView(
  extensions: dbUtils.TableExtensionDetails[],
  maxItems: number
): { items: Record<string, unknown>[]; truncation?: TruncationInfo } {
  const all = extensions.map((extension) => capLists({ ...extension, fields: extension.fields.map(extensionField) }, ['fields'], maxItems));
  const items = all.slice(0, maxItems);
  return all.length > items.length ? { items, truncation: { returned: items.length, total: all.length } } : { items };
}

export function tableSchemaView(
  obj: dbUtils.ObjectDetails,
  xrefs: dbUtils.Xref[],
  maxItems: number,
  extensions: dbUtils.TableExtensionDetails[] = [],
  include: readonly TableSchemaExtra[] = TABLE_SCHEMA_EXTRAS
): Record<string, unknown> {
  const header: Record<string, unknown> = { ...obj };
  for (const key of ['id', 'raw_xml', 'file_mtime', 'file_size', 'extends_object', 'properties', 'fields', 'methods']) delete header[key];
  // A table has no enum values, data sources or controls; a view lists its data sources.
  for (const key of ['enumValues', 'dataSources', 'controls']) if (Array.isArray(header[key]) && header[key].length === 0) delete header[key];
  // Every row points at this table, so only where it comes from is shown.
  const incoming = xrefs.map((xref) => {
    const copy: Record<string, unknown> = { ...xref };
    for (const key of ['id', 'to_type', 'to_name']) delete copy[key];
    return copy;
  });
  const { properties } = obj;
  const capped = capLists<Record<string, unknown>>(
    { ...header, fields: obj.fields.map(extensionField), methods: obj.methods.map(methodSignatureLine), xrefs: incoming },
    TABLE_SCHEMA_LISTS,
    maxItems
  ) as Record<string, unknown> & { truncated?: Record<string, { returned: number; total: number }> };
  const { kept, truncation } = capRecord(properties, maxItems);
  const truncated = { ...(capped.truncated ?? {}) };
  if (truncation) truncated.properties = truncation;
  const result: Record<string, unknown> = { ...capped, properties: kept };
  // The two long lists: a large table has hundreds of methods, and they are rarely what a schema is asked for.
  if (!include.includes('methods')) {
    delete result.methods;
    delete truncated.methods;
    result.methodCount = obj.methods.length;
  }
  if (!include.includes('references')) {
    delete result.xrefs;
    delete truncated.xrefs;
  }
  const left = TABLE_SCHEMA_EXTRAS.filter((extra) => !include.includes(extra));
  if (left.length > 0) result.notIncluded = `${left.join(' and ')}: pass include ${JSON.stringify(left)}; one method: get_method_signature.`;
  // The fields table extensions add are part of the table a developer sees; a table without extensions has no such list.
  if (extensions.length > 0) {
    const shown = tableExtensionsView(extensions, maxItems);
    result.extensions = shown.items;
    if (shown.truncation) truncated.extensions = shown.truncation;
  }
  if (Object.keys(truncated).length > 0) result.truncated = truncated;
  else delete result.truncated;
  return result;
}
