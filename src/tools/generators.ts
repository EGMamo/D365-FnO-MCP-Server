import { McpServer } from '@modelcontextprotocol/server';
import type { Database } from '../indexer/db.js';
import { z } from 'zod';
import {
  extractParamNames,
  resolveClass,
  resolveEdt,
  resolveLabel,
  validateCoCTarget,
  validateMethodSignature,
  validateNaming,
  validateTableFieldEdts,
} from '../validation/grounding.js';
import * as dbUtils from '../indexer/db.js';
import { READ_ONLY_TOOL } from './annotations.js';
import { axClassFile, withGeneratedFiles, xppClassText, type XppClassParts } from './generatedFiles.js';
import { jsonText } from './result.js';
import { kernelKind } from '../xpp/kernelTypes.js';

export type ToolResult = {
  content: { type: 'text'; text: string }[];
  isError?: boolean;
};

export function ok(text: string): ToolResult {
  return { content: [{ type: 'text', text }] };
}

/** One generated class: its X++ listing as the text, and its AxClass file in the files item. */
export function okClass(parts: XppClassParts): ToolResult {
  return withGeneratedFiles(ok(xppClassText(parts)), [axClassFile(parts)]);
}

export function fail(lines: string | string[]): ToolResult {
  const text = Array.isArray(lines) ? lines.join('\n') : lines;
  return { content: [{ type: 'text', text }], isError: true };
}

export function xmlEscape(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function xmlCommentSafe(value: string): string {
  // Angle brackets are escaped and every '-' is padded, so neither '--' nor '-->'
  // can ever be formed inside the generated comment.
  return value
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/-/g, '- ')
    .replace(/[\r\n]+/g, ' ');
}

export interface TableExtensionFieldSpec {
  name: string;
  edt: string;
  label?: string;
  mandatory?: boolean;
  allowEdit?: boolean;
}

export interface TableExtensionIndexSpec {
  name: string;
  fields: string[];
  allowDuplicates?: boolean;
}

export interface TableExtensionProperties {
  labelId?: string;
  saveDataPerCompany?: boolean;
}

export interface TableExtensionSpec {
  targetTable: string;
  extensionName: string;
  fields?: TableExtensionFieldSpec[];
  indexes?: TableExtensionIndexSpec[];
  properties?: TableExtensionProperties;
}

/**
 * Pure generator for AxTableExtension XML. Performs all grounding/validation and
 * returns a ToolResult whose text is either the XML or the failure message.
 */
export function generateTableExtensionXml(
  db: Database,
  { targetTable, extensionName, fields, indexes, properties }: TableExtensionSpec
): ToolResult {
    const naming = validateNaming(extensionName);
    if (!naming.ok) return fail(`Invalid extension name: ${naming.error}`);

    const table = dbUtils.getObjectByName(db, targetTable, 'Table');
    if (!table) {
      return fail(
        `Grounding failed: target table '${targetTable}' was not found in the index. Cannot generate a table extension for a non-existent table.`
      );
    }

    const fieldList = fields ?? [];
    const seenNames = new Map<string, string>();
    const duplicates: string[] = [];
    for (const f of fieldList) {
      const key = f.name.toLowerCase();
      if (seenNames.has(key)) duplicates.push(f.name);
      else seenNames.set(key, f.name);
    }
    if (duplicates.length > 0) {
      return fail(
        `Grounding failed: duplicate field name(s) ${duplicates
          .map((n) => `'${n}'`)
          .join(', ')} were requested more than once in this extension.`
      );
    }

    const fieldCheck = validateTableFieldEdts(db, fieldList);
    if (!fieldCheck.ok) return fail(['Grounding failed:', ...fieldCheck.errors]);

    const existingFields = new Set([
      ...(table.fields as { name: string }[]).map((f) => f.name.toLowerCase()),
      ...dbUtils.getTableExtensionFieldNames(db, table.name).map((n) => n.toLowerCase()),
    ]);
    const collisions = fieldList.filter((f) => existingFields.has(f.name.toLowerCase()));
    if (collisions.length > 0) {
      return fail(
        `Grounding failed: field(s) ${collisions
          .map((f) => `'${f.name}'`)
          .join(', ')} already exist on table '${targetTable}'.`
      );
    }

    const labelErrors: string[] = [];
    for (const f of fieldList) {
      if (f.label && f.label.startsWith('@') && !resolveLabel(db, f.label)) {
        labelErrors.push(`Field '${f.name}': label '${f.label}' was not found in the label index.`);
      }
    }
    if (labelErrors.length > 0) return fail(['Grounding failed:', ...labelErrors]);

    const idxList = indexes ?? [];
    const knownAfterExtension = new Set([
      ...existingFields,
      ...fieldList.map((f) => f.name.toLowerCase()),
    ]);
    const idxErrors: string[] = [];
    for (const idx of idxList) {
      const idxNaming = validateNaming(idx.name);
      if (!idxNaming.ok) idxErrors.push(`Index '${idx.name}': ${idxNaming.error}`);
      if (!idx.fields || idx.fields.length === 0) {
        idxErrors.push(`Index '${idx.name}': at least one field is required.`);
      }
      for (const fn of idx.fields ?? []) {
        if (!knownAfterExtension.has(fn.toLowerCase())) {
          idxErrors.push(
            `Index '${idx.name}': field '${fn}' does not exist on '${targetTable}' and is not added by this extension.`
          );
        }
      }
    }
    if (idxErrors.length > 0) return fail(['Grounding failed:', ...idxErrors]);

    const VALID_FIELD_TYPES = new Set([
      'String', 'Int', 'Int64', 'Real', 'Date', 'Time', 'UtcDateTime', 'Enum', 'Guid',
      'Container', 'Memo', 'Blob', 'Boolean',
    ]);
    const edtWarnings: string[] = [];
    const fieldXml = fieldList
      .map((f) => {
        const edt = resolveEdt(db, f.edt);
        const rawType = (edt?.properties?.edtType || '').trim();
        let edtType = rawType;
        if (!edtType || edtType === 'Unknown' || !VALID_FIELD_TYPES.has(edtType)) {
          edtWarnings.push(
            `Field '${f.name}': EDT '${f.edt}' has an unresolved base type${rawType ? ` ('${rawType}')` : ''}; defaulted to String. Verify before deployment.`
          );
          edtType = 'String';
        }
        return [
          `    <AxTableField xmlns=""  i:type="AxTableField${edtType}">`,
          `      <Name>${xmlEscape(f.name)}</Name>`,
          f.label ? `      <Label>${xmlEscape(f.label)}</Label>` : '',
          f.mandatory === true ? `      <Mandatory>Yes</Mandatory>` : '',
          f.allowEdit === false ? `      <AllowEdit>No</AllowEdit>` : '',
          `      <ExtendedDataType>${xmlEscape(f.edt)}</ExtendedDataType>`,
          `    </AxTableField>`,
        ]
          .filter(Boolean)
          .join('\n');
      })
      .join('\n');

    const indexXml = idxList
      .map((idx) => {
        const idxFields = idx.fields
          .map(
            (fn) =>
              `        <AxTableIndexField>\n          <DataField>${xmlEscape(fn)}</DataField>\n        </AxTableIndexField>`
          )
          .join('\n');
        return [
          `    <AxTableIndex>`,
          `      <Name>${xmlEscape(idx.name)}</Name>`,
          `      <AllowDuplicates>${idx.allowDuplicates ? 'Yes' : 'No'}</AllowDuplicates>`,
          `      <Fields>`,
          idxFields,
          `      </Fields>`,
          `    </AxTableIndex>`,
        ].join('\n');
      })
      .join('\n');

    const xml = [
      `<?xml version="1.0" encoding="utf-8"?>`,
      ...edtWarnings.map((w) => `<!-- WARNING: ${xmlCommentSafe(w)} -->`),
      `<AxTableExtension xmlns:i="http://www.w3.org/2001/XMLSchema-instance">`,
      `  <Name>${xmlEscape(targetTable)}.${xmlEscape(extensionName)}</Name>`,
      properties?.labelId ? `  <LabelId>${xmlEscape(properties.labelId)}</LabelId>` : '',
      properties?.saveDataPerCompany !== undefined
        ? `  <SaveDataPerCompany>${properties.saveDataPerCompany ? 'Yes' : 'No'}</SaveDataPerCompany>`
        : '',
      `  <Fields>`,
      fieldXml,
      `  </Fields>`,
      `  <FullTextIndexes />`,
      `  <Indexes>`,
      indexXml,
      `  </Indexes>`,
      `  <Mappings />`,
      `  <Relations />`,
      `</AxTableExtension>`,
    ]
      .filter((line) => line !== '')
      .join('\n');

    return ok(xml);
}

const DATA_EVENTS = ['Inserting', 'Inserted', 'Updating', 'Updated', 'Deleting', 'Deleted'] as const;

const FORM_EVENTS = {
  form: ['Initialized', 'PostRun', 'Closing', 'Closed'],
  datasource: ['Initialized', 'Activated', 'Written', 'Writing', 'Deleted', 'Deleting'],
  control: ['Clicked', 'Modified'],
} as const satisfies Record<string, readonly string[]>;

function lowerFirst(value: string): string {
  return value.charAt(0).toLowerCase() + value.slice(1);
}

export function registerGeneratorTools(server: McpServer, db: Database) {
  server.registerTool(
    'create_coc_extension',
    {
      description: 'Draft a Chain of Command [ExtensionOf] class wrapping existing methods of an indexed class, table or form with next() calls; each method must exist and not be private. Nothing is written. Check signatures (get_method_source) and existing wrappers (find_extensions) first. Empty extension: create_class_extension; events: create_event_handler.',
      inputSchema: z.object({
        targetClass: z.string(),
        extensionName: z.string(),
        methods: z.array(
          z.object({
            name: z.string(),
            params: z.string().optional(),
            returnType: z.string().optional(),
          })
        ).max(200),
      }),
      annotations: READ_ONLY_TOOL,
    },
    async ({ targetClass, extensionName, methods }) => {
      const naming = validateNaming(extensionName);
      if (!naming.ok) return fail(`Invalid extension name: ${naming.error}`);

      const target = validateCoCTarget(db, targetClass);
      if (!target.ok || !target.object) return fail(`Grounding failed: ${target.error}`);

      if (!methods || methods.length === 0) {
        return fail('Grounding failed: at least one method must be supplied for a Chain of Command extension.');
      }

      const nameErrors = methods
        .map((m) => ({ m, r: validateNaming(m.name) }))
        .filter((x) => !x.r.ok)
        .map((x) => `Method '${x.m.name}': ${x.r.error}`);
      if (nameErrors.length > 0) return fail(['Grounding failed:', ...nameErrors]);

      const seenMethodNames = new Map<string, string>();
      const duplicateMethods: string[] = [];
      for (const m of methods) {
        const key = m.name.toLowerCase();
        if (seenMethodNames.has(key)) duplicateMethods.push(m.name);
        else seenMethodNames.set(key, m.name);
      }
      if (duplicateMethods.length > 0) {
        return fail(
          `Grounding failed: duplicate method name(s) ${duplicateMethods
            .map((n) => `'${n}'`)
            .join(', ')} were requested more than once; the generated class would not compile.`
        );
      }

      const obj = target.object;
      const wrapperKind = obj.type === 'Table' ? 'tableStr' : obj.type === 'Form' ? 'formStr' : 'classStr';

      const signatureErrors: string[] = [];
      const resolved = methods.map((m) => {
        const existing = validateMethodSignature(db, targetClass, m.name);
        if (!existing) {
          signatureErrors.push(
            `Method '${m.name}' does not exist on ${obj.type} ${obj.name} or any of its base classes. Chain of Command can only wrap existing methods; 'next ${m.name}(...)' would not compile.`
          );
          return null;
        }

        const indexedParams = Array.isArray(existing.params)
          ? (existing.params as { name?: string; type?: string }[])
          : [];
        const indexedReturn = existing.return_type || 'void';
        const accessModifier = (existing.access_modifier || 'public').toLowerCase();

        if (accessModifier === 'private') {
          signatureErrors.push(
            `Method '${m.name}': ${existing.declaring_object ?? obj.name}.${existing.name} is private. Chain of Command can only wrap public or protected methods.`
          );
          return null;
        }

        if (m.params !== undefined) {
          const supplied = extractParamNames(m.params);
          if (supplied.length !== indexedParams.length) {
            signatureErrors.push(
              `Method '${m.name}': supplied ${supplied.length} parameter(s) but ${existing.declaring_object ?? obj.name}.${existing.name} declares ${indexedParams.length}.`
            );
            return null;
          }
        }
        if (m.returnType && m.returnType.toLowerCase() !== indexedReturn.toLowerCase()) {
          signatureErrors.push(
            `Method '${m.name}': supplied return type '${m.returnType}' does not match the indexed return type '${indexedReturn}'.`
          );
          return null;
        }

        // Prefer the indexed signature over caller input so the wrapper always matches the base.
        const params = indexedParams
          .map((p) => `${p.type ? `${p.type} ` : ''}${p.name ?? ''}`.trim())
          .filter(Boolean)
          .join(', ');
        return { name: existing.name, params, returnType: indexedReturn, accessModifier, existing };
      });
      if (signatureErrors.length > 0) return fail(['Grounding failed:', ...signatureErrors]);

      const wrappers = resolved
        .map((r) => {
          const m = r as NonNullable<typeof r>;
          const declaredOn = m.existing.declaring_object ?? obj.name;
          const inheritedNote = declaredOn.toLowerCase() === obj.name.toLowerCase() ? '' : ` inherited from ${declaredOn}`;
          const isStatic = m.existing.is_static === 1;
          const staticPrefix = isStatic ? 'static ' : '';
          const marker = `        // Wraps ${obj.name}.${m.existing.name}${inheritedNote} (${m.accessModifier} ${staticPrefix}${m.returnType})`;
          const args = extractParamNames(m.params).join(', ');
          // Static Chain of Command still forwards through `next methodName(args);`.
          const nextCall = `next ${m.name}(${args});`;
          const body =
            m.returnType === 'void'
              ? [`        ${nextCall}`]
              : [`        ${m.returnType} ret = ${nextCall}`, '', '        return ret;'];
          return {
            name: m.name,
            lines: [marker, `    ${m.accessModifier} ${staticPrefix}${m.returnType} ${m.name}(${m.params})`, '    {', ...body, '    }'],
          };
        });

      const inherits = [
        obj.properties?.extends ? `extends ${obj.properties.extends}` : '',
        obj.properties?.implements ? `implements ${obj.properties.implements}` : '',
      ]
        .filter(Boolean)
        .join(' ');

      return okClass({
        name: extensionName,
        declaration: [
          `// Generated by D365 FnO MCP Server`,
          `// Target: ${obj.type} ${obj.name} (package ${obj.package})`,
          inherits ? `// Target declaration: ${obj.name} ${inherits}` : `// Target declaration: ${obj.name}`,
          `[ExtensionOf(${wrapperKind}(${obj.name}))]`,
          `final class ${extensionName}`,
        ],
        methods: wrappers,
      });
    }
  );

  server.registerTool(
    'create_table_extension',
    {
      description: 'Draft AxTableExtension XML adding fields, indexes and properties to an indexed table; each field EDT must exist in the index. Nothing is written. Check the table (get_table_schema) and EDTs (get_edt_details) first. To save it use write_table_extension (write tools only); for methods create_coc_extension.',
      inputSchema: z.object({
        targetTable: z.string(),
        extensionName: z.string(),
        fields: z
          .array(
            z.object({
              name: z.string(),
              edt: z.string().min(1),
              label: z.string().optional(),
              mandatory: z.boolean().optional(),
              allowEdit: z.boolean().optional(),
            })
          )
          .optional(),
        indexes: z
          .array(
            z.object({
              name: z.string(),
              fields: z.array(z.string()).max(1000),
              allowDuplicates: z.boolean().optional(),
            })
          )
          .optional(),
        properties: z
          .object({
            labelId: z.string().optional(),
            saveDataPerCompany: z.boolean().optional(),
          })
          .optional(),
      }),
      annotations: READ_ONLY_TOOL,
    },
    async ({ targetTable, extensionName, fields, indexes, properties }) => {
      const result = generateTableExtensionXml(db, { targetTable, extensionName, fields, indexes, properties });
      if (result.isError) return result;
      // The element (and file) name is Table.Extension, as Visual Studio names table extensions.
      const elementName = /<Name>([^<]+)<\/Name>/.exec(result.content[0].text)?.[1] ?? `${targetTable}.${extensionName}`;
      return withGeneratedFiles(result, [
        { aotType: 'AxTableExtension', name: elementName, content: result.content[0].text },
      ]);
    }
  );

  server.registerTool(
    'create_event_handler',
    {
      description: 'Create an X++ event handler class, grounded against the index. kind "data" subscribes to a table data event (Inserting, Inserted, Updating, Updated, Deleting, Deleted); kind "pre" or "post" subscribes to an existing Class or Table method (the method must exist in the index). For form events use create_form_event_handler.',
      inputSchema: z.object({
        handlerClass: z.string(),
        kind: z.enum(['data', 'pre', 'post']),
        targetType: z.enum(['Table', 'Class']),
        targetName: z.string(),
        event: z.enum(DATA_EVENTS).optional().describe('Required when kind is "data".'),
        methodName: z.string().optional().describe('Required when kind is "pre" or "post".'),
      }),
      annotations: READ_ONLY_TOOL,
    },
    async ({ handlerClass, kind, targetType, targetName, event, methodName }) => {
      const naming = validateNaming(handlerClass);
      if (!naming.ok) return fail(`Invalid handler class name: ${naming.error}`);

      const target = dbUtils.getObjectByName(db, targetName, targetType);
      if (!target) return fail(`Grounding failed: ${dbUtils.notFoundMessage(db, targetType, targetName, targetType)}`);
      const wrapper = targetType === 'Table' ? 'tableStr' : 'classStr';
      const header = [`// Generated by D365 FnO MCP Server`, `// Target: ${targetType} ${target.name} (package ${target.package})`];

      if (kind === 'data') {
        if (targetType !== 'Table') return fail('Data events are only available on tables; use kind "pre" or "post" for class methods.');
        if (!event) return fail(`kind "data" requires event: one of ${DATA_EVENTS.join(', ')}.`);
        return okClass({
          name: handlerClass,
          declaration: [...header, `class ${handlerClass}`],
          methods: [{
            name: `${target.name}_${event}`,
            lines: [
              `    [DataEventHandler(${wrapper}(${target.name}), DataEventType::${event})]`,
              `    public static void ${target.name}_${event}(Common _sender, DataEventArgs _eventArgs)`,
              `    {`,
              `        ${target.name} ${lowerFirst(target.name)} = _sender as ${target.name};`,
              `    }`,
            ],
          }],
        });
      }

      if (!methodName) return fail(`kind "${kind}" requires methodName: an existing method of ${target.name}.`);
      const method =
        target.methods.find((m) => m.name === methodName) ??
        target.methods.find((m) => m.name.toLowerCase() === methodName.toLowerCase());
      if (!method) {
        const known = target.methods.map((m) => m.name).slice(0, 15);
        return fail([
          `Grounding failed: method '${methodName}' was not found on ${targetType} ${target.name}.`,
          known.length ? `Indexed methods include: ${known.join(', ')}.` : 'No methods are indexed for this object.',
        ]);
      }
      const attr = kind === 'pre' ? 'PreHandlerFor' : 'PostHandlerFor';
      const label = kind === 'pre' ? 'Pre' : 'Post';
      return okClass({
        name: handlerClass,
        declaration: [...header, `class ${handlerClass}`],
        methods: [{
          name: `${target.name}_${label}_${method.name}`,
          lines: [
            `    [${attr}(${wrapper}(${target.name}), methodStr(${target.name}, ${method.name}))]`,
            `    public static void ${target.name}_${label}_${method.name}(XppPrePostArgs _args)`,
            `    {`,
            `    }`,
          ],
        }],
      });
    }
  );

  server.registerTool(
    'create_form_event_handler',
    {
      description: 'Create an X++ form event handler class, grounded against the index: a form event (Initialized, PostRun, Closing, Closed), a form data source event (Initialized, Activated, Written, Writing, Deleted, Deleting) or a form control event (Clicked, Modified). The form, data source or control must exist in the indexed form.',
      inputSchema: z.object({
        handlerClass: z.string(),
        formName: z.string(),
        scope: z.enum(['form', 'datasource', 'control']),
        event: z.string(),
        elementName: z.string().optional().describe('Data source or control name; required unless scope is "form".'),
      }),
      annotations: READ_ONLY_TOOL,
    },
    async ({ handlerClass, formName, scope, event, elementName }) => {
      const naming = validateNaming(handlerClass);
      if (!naming.ok) return fail(`Invalid handler class name: ${naming.error}`);

      const allowed = FORM_EVENTS[scope];
      const eventName = allowed.find((e) => e.toLowerCase() === event.toLowerCase());
      if (!eventName) return fail(`Unsupported ${scope} event '${event}'. Supported: ${allowed.join(', ')}.`);

      const form = dbUtils.getObjectByName(db, formName, 'Form');
      if (!form) return fail(`Grounding failed: ${dbUtils.notFoundMessage(db, 'Form', formName, 'Form')}`);
      const header = [`// Generated by D365 FnO MCP Server`, `// Target: Form ${form.name} (package ${form.package})`];

      if (scope === 'form') {
        return okClass({
          name: handlerClass,
          declaration: [...header, `class ${handlerClass}`],
          methods: [{
            name: `${form.name}_${eventName}`,
            lines: [
              `    [FormEventHandler(formStr(${form.name}), FormEventType::${eventName})]`,
              `    public static void ${form.name}_${eventName}(xFormRun sender, FormEventArgs e)`,
              `    {`,
              `    }`,
            ],
          }],
        });
      }

      if (!elementName) return fail(`scope "${scope}" requires elementName: a ${scope === 'datasource' ? 'data source' : 'control'} of ${form.name}.`);
      const pool: { name: string }[] = scope === 'datasource' ? form.dataSources : form.controls;
      const element = pool.find((x) => x.name.toLowerCase() === elementName.toLowerCase());
      if (!element) {
        const known = pool.map((x) => x.name).slice(0, 20);
        return fail([
          `Grounding failed: ${scope === 'datasource' ? 'data source' : 'control'} '${elementName}' was not found on form ${form.name}.`,
          known.length ? `Indexed ${scope === 'datasource' ? 'data sources' : 'controls'} include: ${known.join(', ')}.` : 'None are indexed for this form.',
        ]);
      }
      const decl =
        scope === 'datasource'
          ? [`    [FormDataSourceEventHandler(formDataSourceStr(${form.name}, ${element.name}), FormDataSourceEventType::${eventName})]`, `    public static void ${element.name}_${eventName}(FormDataSource sender, FormDataSourceEventArgs e)`]
          : [`    [FormControlEventHandler(formControlStr(${form.name}, ${element.name}), FormControlEventType::${eventName})]`, `    public static void ${element.name}_${eventName}(FormControl sender, FormControlEventArgs e)`];
      return okClass({
        name: handlerClass,
        declaration: [...header, `class ${handlerClass}`],
        methods: [{ name: `${element.name}_${eventName}`, lines: [...decl, `    {`, `    }`] }],
      });
    }
  );

  server.registerTool(
    'create_class_extension',
    {
      description: 'Draft an empty [ExtensionOf] class for an indexed class, table or form, to add your own methods to. Nothing is written. To wrap named methods with next() use create_coc_extension; to subscribe to events use create_event_handler or create_form_event_handler.',
      inputSchema: z.object({ targetClass: z.string(), extensionName: z.string() }),
      annotations: READ_ONLY_TOOL,
    },
    async ({ targetClass, extensionName }) => {
      const naming = validateNaming(extensionName);
      if (!naming.ok) return fail(`Invalid extension name: ${naming.error}`);

      const target = validateCoCTarget(db, targetClass);
      if (!target.ok || !target.object) return fail(`Grounding failed: ${target.error}`);

      const obj = target.object;
      const wrapperKind = obj.type === 'Table' ? 'tableStr' : obj.type === 'Form' ? 'formStr' : 'classStr';
      return okClass({
        name: extensionName,
        declaration: [
          `// Generated by D365 FnO MCP Server`,
          `// Target: ${obj.type} ${obj.name} (package ${obj.package})`,
          `[ExtensionOf(${wrapperKind}(${obj.name}))]`,
          `final class ${extensionName}`,
        ],
      });
    }
  );

  server.registerTool(
    'generate_xpp_class',
    {
      description: 'Draft a new plain X++ class (optional extends, implements, abstract, summary); the base class and interfaces must exist in the index. Nothing is written. Check the name is free with search_symbols. Batch job: create_sys_operation (legacy RunBase: create_runbase_batch); extending a class: create_coc_extension.',
      inputSchema: z.object({
        className: z.string(),
        extends: z.string().optional(),
        implements: z.array(z.string()).max(50).optional(),
        isAbstract: z.boolean().optional(),
        description: z.string().optional(),
      }),
      annotations: READ_ONLY_TOOL,
    },
    async ({ className, extends: ext, implements: impl, isAbstract, description }) => {
      const naming = validateNaming(className);
      if (!naming.ok) return fail(`Invalid class name: ${naming.error}`);

      const errors: string[] = [];
      // A kernel class (Object, FormRun) is a real parent that no index has.
      if (ext && !resolveClass(db, ext) && kernelKind(ext) !== 'class') {
        errors.push(`Parent class '${ext}' was not found in the index as a Class.`);
      }
      for (const iface of impl ?? []) {
        if (!resolveClass(db, iface)) {
          errors.push(`Interface '${iface}' was not found in the index as a Class.`);
        }
      }
      if (errors.length > 0) return fail(['Grounding failed:', ...errors]);

      let decl = `${isAbstract ? 'abstract ' : ''}class ${className}`;
      if (ext) decl += ` extends ${ext}`;
      if (impl && impl.length) decl += ` implements ${impl.join(', ')}`;

      return okClass({
        name: className,
        declaration: ['/// <summary>', `/// ${description || 'Generated class'}`, '/// </summary>', decl],
      });
    }
  );

  server.registerTool(
    'create_runbase_batch',
    {
      description: 'Draft a legacy RunBaseBatch class (pack/unpack, run, main). Nothing is written and the name is not checked: run search_symbols first. Prefer create_sys_operation for new batch jobs; use this only where the code base requires RunBaseBatch.',
      inputSchema: z.object({ className: z.string(), description: z.string(), menuItemName: z.string().optional() }),
      annotations: READ_ONLY_TOOL,
    },
    async ({ className, description, menuItemName }) => {
      const naming = validateNaming(className);
      if (!naming.ok) return fail(`Invalid class name: ${naming.error}`);
      if (menuItemName) {
        const miNaming = validateNaming(menuItemName);
        if (!miNaming.ok) return fail(`Invalid menu item name: ${miNaming.error}`);
      }

      return okClass({
        name: className,
        declaration: [
          `/// <summary>`,
          `/// ${description}`,
          `/// </summary>`,
          ...(menuItemName ? [`// Menu item: ${menuItemName}`] : []),
          `class ${className} extends RunBaseBatch`,
        ],
        members: [`    #define.CurrentVersion(1)`],
        methods: [
          { name: 'pack', lines: [`    public container pack()`, `    {`, `        return [#CurrentVersion];`, `    }`] },
          {
            name: 'unpack',
            lines: [
              `    public boolean unpack(container _packedClass)`,
              `    {`,
              `        int version = conPeek(_packedClass, 1);`,
              `        return version == #CurrentVersion;`,
              `    }`,
            ],
          },
          { name: 'run', lines: [`    public void run()`, `    {`, `    }`] },
          {
            name: 'main',
            lines: [
              `    public static void main(Args _args)`,
              `    {`,
              `        ${className} batch = new ${className}();`,
              ``,
              `        if (batch.prompt())`,
              `        {`,
              `            batch.runOperation();`,
              `        }`,
              `    }`,
            ],
          },
        ],
      });
    }
  );

  server.registerTool(
    'create_sys_operation',
    {
      description: 'Draft the SysOperation classes for a batch or service operation: <baseName>Contract, Service, Controller and UIBuilder. The recommended pattern for new batch jobs (create_runbase_batch is the legacy one). Nothing is written and names are not checked: run search_symbols on baseName first.',
      inputSchema: z.object({ baseName: z.string(), description: z.string(), menuItemName: z.string().optional() }),
      annotations: READ_ONLY_TOOL,
    },
    async ({ baseName, description, menuItemName }) => {
      const naming = validateNaming(baseName);
      if (!naming.ok) return fail(`Invalid base name: ${naming.error}`);
      for (const suffix of ['Contract', 'Service', 'Controller', 'UIBuilder']) {
        const derived = validateNaming(`${baseName}${suffix}`);
        if (!derived.ok) return fail(`Invalid generated class name: ${derived.error}`);
      }
      if (menuItemName) {
        const miNaming = validateNaming(menuItemName);
        if (!miNaming.ok) return fail(`Invalid menu item name: ${miNaming.error}`);
      }

      const classes: Record<'contract' | 'service' | 'controller' | 'uiBuilder', XppClassParts> = {
        contract: { name: `${baseName}Contract`, declaration: [`[DataContractAttribute]`, `class ${baseName}Contract`] },
        service: {
          name: `${baseName}Service`,
          declaration: [`class ${baseName}Service`],
          methods: [{ name: 'process', lines: [`    public void process(${baseName}Contract _contract)`, `    {`, `    }`] }],
        },
        controller: {
          name: `${baseName}Controller`,
          declaration: [`class ${baseName}Controller extends SysOperationServiceController`],
          methods: [{
            name: 'main',
            lines: [
              `    public static void main(Args _args)`,
              `    {`,
              `        ${baseName}Controller controller = new ${baseName}Controller();`,
              `        controller.startOperation();`,
              `    }`,
            ],
          }],
        },
        uiBuilder: {
          name: `${baseName}UIBuilder`,
          declaration: [`class ${baseName}UIBuilder extends SysOperationAutomaticUIBuilder`],
          methods: [{ name: 'build', lines: [`    public void build()`, `    {`, `        super();`, `    }`] }],
        },
      };
      const result = {
        description,
        menuItemName: menuItemName ?? null,
        contract: xppClassText(classes.contract),
        service: xppClassText(classes.service),
        controller: xppClassText(classes.controller),
        uiBuilder: xppClassText(classes.uiBuilder),
      };
      return withGeneratedFiles(ok(jsonText(result)), Object.values(classes).map(axClassFile));
    }
  );
}
