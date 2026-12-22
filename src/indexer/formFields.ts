import type { Database } from './db.js';
import { getObjectHeader, getXrefsTo, labelIdsWithText, labelReferences, prepareCached } from './db.js';
import { FORM_PART, type AxLayoutElement } from './parser.js';

/** Bounds a walk up a chain of tables or EDTs; real ones are at most 6 long. */
const MAX_CHAIN = 20;
/** Controls one text search looks at: a caption such as Name is on thousands of forms, and a list of them helps nobody. */
export const MAX_HITS = 5000;
/**
 * The values of a JSON list. For `column = ?` beside the `column <> ''` that a partial index asks for, SQLite puts the
 * parameter into both, no longer sees that the index applies, and over the gateway's layered views reads whole tables.
 */
const LISTED = 'SELECT value FROM json_each(?)';
/** Shown to nobody: the bar the action pane tabs sit on. */
const UNSEEN_TYPES = new Set(['ActionPane']);

const lower = (text: string): string => text.toLowerCase();

interface LayoutRow {
  id: number;
  object_id: number;
  kind: AxLayoutElement['kind'];
  name: string;
  type: string;
  parent_name: string;
  caption_id: string | null;
  data_table: string;
  data_source: string;
  data_field: string;
  array_index: number;
  data_group: string;
  menu_item_type: string;
  menu_item_name: string;
  configuration_key: string;
  country_region_codes: string;
  hidden: number | null;
}

interface Owner {
  id: number;
  name: string;
  type: string;
  model: string;
}

export interface FormElement {
  name: string;
  type: string;
  parent: string;
  captionId: string;
  table: string;
  field: string;
  arrayIndex: number;
  group: string;
  menuItemType: string;
  menuItemName: string;
  configurationKey: string;
  countryRegionCodes: string;
  hidden: boolean;
  /** The form extension that adds it, or null for a control of the form itself. */
  addedBy: { extension: string; model: string } | null;
}

/** Where a control is on its form. */
export interface FormLocation {
  /** The captions around the control, outermost first, then its own. */
  path: string;
  /** AOT name of the control. */
  control: string;
  addedBy?: { extension: string; model: string };
  /** Set when the control or something around it is switched off in metadata (Visible = No); code can switch it on. */
  hidden?: true;
  /** Set when the form itself is not in this index, so the path starts at an AOT name. */
  incomplete?: true;
  requires?: { configurationKeys?: string[]; countries?: string[] };
}

/** One control found by a search, before its form is read. */
export interface ControlHit {
  form: string;
  control: string;
  /** Lower-case table name and field name, empty for a control that is not bound to a field. */
  table: string;
  field: string;
  arrayIndex: number;
  type: string;
  /** The caption the control sets itself. */
  captionId: string;
  /** Own setting of the control only; see FormLocation.hidden. */
  hidden: boolean;
}

/** Whether the index has the form layout tables: one built before them and served read-only does not get them. */
function hasTables(db: Database): boolean {
  // Not sqlite_master: over the gateway's layered index these are temporary views.
  return prepareCached(db, `SELECT 1 FROM pragma_table_info('ax_form_layout')`).get() !== undefined;
}

/** Captions of tables' fields and field groups, following the chain the client does. One instance serves one lookup. */
class FieldCaptions {
  private readonly fields = new Map<string, string>();
  private readonly owners = new Map<string, readonly Owner[]>();
  private readonly edts = new Map<string, string>();
  private readonly readable: boolean;

  constructor(private readonly db: Database, private readonly text: (labelId: string) => string) {
    this.readable = hasTables(db);
  }

  private property(objectId: number, name: string): string {
    const row = prepareCached(this.db, `SELECT value FROM ax_properties WHERE object_id = ? AND key = ?`).get(objectId, name) as { value: string | null } | undefined;
    return row?.value ?? '';
  }

  private extensionsOf(type: 'Table' | 'Edt', name: string): Owner[] {
    return getXrefsTo(this.db, name, type, undefined, 'extends')
      .filter((xref) => xref.from_type === `${type}Extension`)
      .flatMap((xref) => (getObjectHeader(this.db, xref.from_name, xref.from_type) as Owner | null) ?? []);
  }

  /** What declares the fields of a table or view: its extensions and itself, then the tables it inherits from. */
  private declaring(table: string): readonly Owner[] {
    let owners = this.owners.get(lower(table));
    if (owners) return owners;
    const found: Owner[] = [];
    for (let name = table, steps = 0; name && steps < MAX_CHAIN; steps++) {
      const object = (getObjectHeader(this.db, name, 'Table') ?? getObjectHeader(this.db, name, 'View')) as Owner | null;
      found.push(...this.extensionsOf('Table', name), ...(object ? [object] : []));
      name = object?.type === 'Table' ? this.property(object.id, 'extends') : '';
    }
    owners = found;
    this.owners.set(lower(table), owners);
    return owners;
  }

  private source(owner: Owner, kind: string, name: string): string {
    if (!this.readable) return '';
    const row = prepareCached(this.db, `SELECT value FROM ax_caption_sources WHERE object_id = ? AND kind = ? AND name = ? COLLATE NOCASE`).get(owner.id, kind, name) as
      | { value: string }
      | undefined;
    return row?.value ?? '';
  }

  /** The field as declared by the table, an extension of it or a table it inherits from; null when none does. */
  declaration(table: string, field: string): { owner: Owner; name: string; edt: string; labelId: string } | null {
    for (const owner of this.declaring(table)) {
      const row = prepareCached(this.db, `SELECT name, edt, label_id FROM ax_fields WHERE object_id = ? AND name = ? COLLATE NOCASE`).get(owner.id, field) as
        | { name: string; edt: string | null; label_id: string | null }
        | undefined;
      if (row) return { owner, name: row.name, edt: row.edt ?? '', labelId: row.label_id ?? '' };
    }
    return null;
  }

  /** Whether the table or view itself is in the index. */
  isIndexed(table: string): boolean {
    return this.declaring(table).some((owner) => lower(owner.name) === lower(table));
  }

  /** The caption a field has where a control sets none: a changed label, its own, its EDT's, then its enum's. */
  field(table: string, field: string, element = 0, depth = 0): string {
    const id = `${lower(table)}.${lower(field)}[${element}]`;
    let caption = this.fields.get(id);
    if (caption === undefined) {
      caption = this.readField(table, field, element, depth);
      this.fields.set(id, caption);
    }
    return caption;
  }

  private readField(table: string, field: string, element: number, depth: number): string {
    const declared = this.declaration(table, field);
    // Each further element of an array EDT has a label of its own; without one it shows what the field does.
    const ofElement = element > 1 && declared ? this.edtElement(declared.edt || this.source(declared.owner, 'edt', field), element) : '';
    if (ofElement) return ofElement;
    for (const owner of this.declaring(table)) {
      const changed = owner.type === 'TableExtension' ? this.text(this.source(owner, 'field', field)) : '';
      if (changed) return changed;
    }
    if (!declared) return '';
    const { owner } = declared;
    const own = this.text(declared.labelId) || this.edt(declared.edt || this.source(owner, 'edt', field));
    if (own) return own;
    const bound = depth < MAX_CHAIN ? this.source(owner, 'bound', field).split('.') : [];
    if (bound.length === 2) return this.field(bound[0], bound[1], element, depth + 1);
    return this.enum(this.source(owner, 'enum', field));
  }

  private edtElement(name: string, element: number): string {
    for (let next = name, steps = 0; next && steps < MAX_CHAIN; steps++) {
      const object = getObjectHeader(this.db, next, 'Edt') as Owner | null;
      if (!object) break;
      const caption = this.text(this.source(object, 'element', String(element)));
      if (caption) return caption;
      next = this.property(object.id, 'extends');
    }
    return '';
  }

  private edt(name: string): string {
    if (!name) return '';
    let caption = this.edts.get(lower(name));
    if (caption !== undefined) return caption;
    caption = '';
    for (let next = name, steps = 0; next && !caption && steps < MAX_CHAIN; steps++) {
      const object = getObjectHeader(this.db, next, 'Edt') as Owner | null;
      for (const extension of this.extensionsOf('Edt', next)) caption ||= this.text(this.property(extension.id, 'modified.Label'));
      if (!object) break;
      caption ||= this.text(this.property(object.id, 'label')) || this.enum(this.source(object, 'enum', ''));
      next = this.property(object.id, 'extends');
    }
    this.edts.set(lower(name), caption);
    return caption;
  }

  private enum(name: string): string {
    const object = name ? getObjectHeader(this.db, name, 'Enum') : null;
    return object ? this.text(this.property(Number(object.id), 'label')) : '';
  }

  group(table: string, group: string): string {
    for (const owner of this.declaring(table)) {
      const caption = this.text(this.source(owner, 'group', group));
      if (caption) return caption;
    }
    return '';
  }
}

/** The controls of one form with every extension of it merged in. */
class FormDesign {
  readonly elements = new Map<string, FormElement>();
  private readonly tables = new Map<string, string>();

  constructor(private readonly db: Database, readonly name: string, readonly model: string, readonly indexed: boolean, owners: readonly Owner[]) {
    const parts = owners.map((owner) => ({
      owner,
      rows: prepareCached(db, `SELECT * FROM ax_form_layout WHERE object_id = ? ORDER BY id`).all(owner.id) as unknown as LayoutRow[],
    }));
    for (const { owner, rows } of parts) {
      const roots = prepareCached(db, `SELECT name, table_name FROM ax_datasources WHERE object_id = ?`).all(owner.id) as { name: string; table_name: string | null }[];
      for (const row of roots) if (row.table_name) this.tables.set(lower(row.name), row.table_name);
      for (const row of rows) if (row.kind === 'source') this.tables.set(lower(row.name), row.data_table);
    }
    for (const { owner, rows } of parts) {
      for (const row of rows) {
        // Names are unique on a form; should two extensions still add the same one, the first keeps it.
        if (row.kind !== 'control' || this.elements.has(lower(row.name))) continue;
        this.elements.set(lower(row.name), {
          name: row.name,
          type: row.type,
          parent: row.parent_name,
          captionId: row.caption_id ?? '',
          table: row.data_table || this.tableOf(row.data_source),
          field: row.data_field,
          arrayIndex: row.array_index,
          group: row.data_group,
          menuItemType: row.menu_item_type,
          menuItemName: row.menu_item_name,
          configurationKey: row.configuration_key,
          countryRegionCodes: row.country_region_codes,
          hidden: row.hidden === 1,
          addedBy: owner.type === 'FormExtension' ? { extension: owner.name, model: owner.model } : null,
        });
      }
    }
    // Changes come after every addition: an extension may change a control another extension adds.
    for (const { rows } of parts) {
      for (const row of rows) {
        const element = row.kind === 'change' ? this.elements.get(lower(row.name)) : undefined;
        if (!element) continue;
        if (row.caption_id !== null) element.captionId = row.caption_id;
        if (row.hidden !== null) element.hidden = row.hidden === 1;
      }
    }
  }

  /** The table behind a data source an extension's control names, which the form or another extension declares. */
  tableOf(dataSource: string): string {
    if (!dataSource) return '';
    const known = this.tables.get(lower(dataSource));
    if (known) return known;
    // The data source of a derived table that the form does not declare is named <data source>_<derived table>.
    for (const name of this.tables.keys()) {
      const table = lower(dataSource).startsWith(`${name}_`) ? getObjectHeader(this.db, dataSource.slice(name.length + 1), 'Table') : null;
      if (table) return table.name;
    }
    // Without the form there is only the convention that a data source is named like its table.
    return this.indexed ? '' : dataSource;
  }
}

/** Finds controls by the field they show, the text they show or the menu item they open. One instance serves one lookup. */
export class FormFields {
  readonly captions: FieldCaptions;
  private readonly owners = new Map<number, Owner | null>();
  private readonly designs = new Map<string, FormDesign>();
  private readonly bound = new Map<string, Map<string, ControlHit[]>>();
  private readonly readable: boolean;

  constructor(
    private readonly db: Database,
    private readonly text: (labelId: string) => string,
    private readonly menuItemCaption: (type: string, name: string) => string
  ) {
    this.captions = new FieldCaptions(db, text);
    this.readable = hasTables(db);
  }

  private owner(id: number): Owner | null {
    let owner = this.owners.get(id);
    if (owner === undefined) {
      owner = (prepareCached(this.db, `SELECT id, name, type, model FROM ax_objects WHERE id = ?`).get(id) as Owner | undefined) ?? null;
      this.owners.set(id, owner);
    }
    return owner;
  }

  design(form: string): FormDesign {
    let design = this.designs.get(lower(form));
    if (!design) {
      const object = getObjectHeader(this.db, form, 'Form') as Owner | null;
      const extensions = getXrefsTo(this.db, form, 'Form', undefined, 'extends')
        .filter((xref) => xref.from_type === 'FormExtension')
        .flatMap((xref) => (getObjectHeader(this.db, xref.from_name, 'FormExtension') as Owner | null) ?? [])
        .sort((a, b) => (a.name < b.name ? -1 : 1));
      design = new FormDesign(this.db, object?.name ?? form, object?.model ?? '', object !== null, [...(object ? [object] : []), ...extensions]);
      this.designs.set(lower(form), design);
    }
    return design;
  }

  private hit(row: LayoutRow): ControlHit | null {
    const owner = this.owner(row.object_id);
    if (!owner) return null;
    // An extension is named `<Form>.<suffix>`, in whatever case its author typed the form.
    const form = owner.type === 'FormExtension' ? owner.name.split('.')[0] : owner.name;
    if (row.kind === 'change') {
      const element = this.design(form).elements.get(lower(row.name));
      return element ? { form, control: element.name, table: lower(element.table), field: element.field, arrayIndex: element.arrayIndex, type: element.type, captionId: element.captionId, hidden: element.hidden } : null;
    }
    const table = row.data_table || (row.data_source ? this.design(form).tableOf(row.data_source) : '');
    // An extension may have changed or cleared the caption, or shown the control again.
    const now = this.changedControls().has(`${lower(form)}|${lower(row.name)}`) ? this.design(form).elements.get(lower(row.name)) : undefined;
    return {
      form, control: row.name, table: lower(table), field: row.data_field, arrayIndex: row.array_index, type: row.type,
      captionId: now?.captionId ?? row.caption_id ?? '', hidden: now?.hidden ?? row.hidden === 1,
    };
  }

  private changed: Set<string> | undefined;

  /** The controls some form extension changes, as `form|control` in lower case. */
  private changedControls(): Set<string> {
    if (!this.changed) {
      this.changed = new Set();
      const extensions = prepareCached(this.db, `SELECT id, name FROM ax_objects WHERE type = 'FormExtension'`).all() as { id: number; name: string }[];
      const forms = new Map(extensions.map(({ id, name }) => [id, lower(name.split('.')[0])]));
      const rows = prepareCached(this.db, `SELECT object_id, name FROM ax_form_layout WHERE object_id IN (${LISTED}) AND kind = 'change'`);
      for (const row of rows.all(JSON.stringify([...forms.keys()])) as { object_id: number; name: string }[]) this.changed.add(`${forms.get(row.object_id)}|${lower(row.name)}`);
    }
    return this.changed;
  }

  /** Every control bound to a field of this name, by lower-case table. */
  private boundTo(field: string): Map<string, ControlHit[]> {
    let tables = this.bound.get(lower(field));
    if (!tables) {
      tables = new Map();
      const rows = prepareCached(this.db, `SELECT * FROM ax_form_layout WHERE data_field = ? COLLATE NOCASE AND data_field <> ''`).all(field) as unknown as LayoutRow[];
      for (const row of rows) {
        const hit = this.hit(row);
        if (!hit?.table) continue;
        const list = tables.get(hit.table);
        if (list) list.push(hit);
        else tables.set(hit.table, [hit]);
      }
      this.bound.set(lower(field), tables);
    }
    return tables;
  }

  /** The controls that show a field of a table, also through data sources over the tables derived from it. */
  controlsFor(table: string, field: string): ControlHit[] {
    if (!this.readable) return [];
    const tables = this.boundTo(field);
    const seen = new Set<string>();
    const queue = [lower(table)];
    for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
      if (seen.has(next)) continue;
      seen.add(next);
      for (const xref of getXrefsTo(this.db, next, 'Table', undefined, 'extends')) if (xref.from_type === 'Table') queue.push(lower(xref.from_name));
    }
    return [...seen].flatMap((name) => tables.get(name) ?? []);
  }

  /** The controls that open or show in place what a menu item opens. */
  openersOf(type: string, name: string): ControlHit[] {
    if (!this.readable) return [];
    const rows = prepareCached(this.db, `SELECT * FROM ax_form_layout WHERE menu_item_name = ? COLLATE NOCASE AND menu_item_name <> ''`).all(name) as unknown as LayoutRow[];
    return rows.filter((row) => row.menu_item_type === type).flatMap((row) => this.hit(row) ?? []);
  }

  /** The controls whose caption is `text`, whether the control sets it or the field, data type or enum behind it does. */
  controlsShowing(text: string, language: string | undefined): ControlHit[] {
    if (!this.readable) return [];
    // A label without a translation shows its English text; one with another text in the language is sorted out below.
    const ids = [language ?? 'en-US', 'en-US'].flatMap((shown) => labelIdsWithText(this.db, text, shown));
    // A caption can also be plain text instead of a label.
    const references = [...new Set([...ids.flatMap(labelReferences), text])];
    const hits = new Map<string, ControlHit>();
    const add = (hit: ControlHit | null): void => {
      if (hit && !UNSEEN_TYPES.has(hit.type) && hits.size < MAX_HITS) hits.set(`${lower(hit.form)}|${lower(hit.control)}`, hit);
    };

    const wanted = lower(text);
    for (const field of this.fieldNamesLabelled(references)) {
      if (hits.size >= MAX_HITS) break;
      for (const [table, controls] of this.boundTo(field)) {
        for (const hit of controls) if (!hit.captionId && lower(this.captions.field(table, field, hit.arrayIndex)) === wanted) add(hit);
      }
    }
    const own = prepareCached(this.db, `SELECT * FROM ax_form_layout WHERE caption_id COLLATE NOCASE IN (${LISTED}) AND caption_id <> '' LIMIT ?`);
    for (const row of own.all(JSON.stringify(references), MAX_HITS) as unknown as LayoutRow[]) {
      const hit = this.hit(row);
      if (hit && lower(this.text(hit.captionId)) === wanted) add(hit);
    }
    // A group bound to a field group of the table shows that group's label.
    const grouped = prepareCached(this.db, `SELECT * FROM ax_form_layout WHERE data_group = ? COLLATE NOCASE AND data_group <> ''`);
    for (const group of this.groupNamesLabelled(references)) {
      for (const row of grouped.all(group) as unknown as LayoutRow[]) {
        const hit = this.hit(row);
        if (hit?.table && !hit.captionId && lower(this.captions.group(hit.table, group)) === wanted) add(hit);
      }
    }
    // A button without a caption shows the one of its menu item.
    for (const { type, name } of this.labelledWith(references)) {
      if (!type.startsWith('MenuItem') || lower(this.menuItemCaption(type, name)) !== wanted) continue;
      for (const hit of this.openersOf(type, name)) if (!hit.captionId && !hit.field) add(hit);
    }
    return [...hits.values()];
  }

  /** The objects whose own label is one of these references, or this plain text in any casing. */
  private labelledWith(references: readonly string[]): Owner[] {
    const listed = JSON.stringify(references);
    const rows = [
      ...prepareCached(this.db, `SELECT object_id FROM ax_properties WHERE key = 'label' AND value IN (${LISTED})`).all(listed),
      ...prepareCached(this.db, `SELECT object_id FROM ax_properties WHERE key = 'label' AND value COLLATE NOCASE IN (${LISTED}) AND substr(value, 1, 1) <> '@'`).all(listed),
    ] as { object_id: number }[];
    return [...new Set(rows.map((row) => row.object_id))].flatMap((id) => this.owner(id) ?? []);
  }

  private groupNamesLabelled(references: readonly string[]): Set<string> {
    const sources = prepareCached(this.db, `SELECT kind, name FROM ax_caption_sources WHERE value = ? COLLATE NOCASE`);
    return new Set(
      references.flatMap((reference) => (sources.all(reference) as { kind: string; name: string }[]).filter((row) => row.kind === 'group').map((row) => lower(row.name)))
    );
  }

  /** Names of the fields that can get their caption from one of these label references: their own, their EDT's or their enum's. */
  private fieldNamesLabelled(references: readonly string[]): Set<string> {
    const { db } = this;
    const names = new Map<string, string>();
    const add = (name: string): void => {
      if (name) names.set(lower(name), name);
    };
    const edts: string[] = [];
    const enums: string[] = [];
    const fields = prepareCached(db, `SELECT DISTINCT name FROM ax_fields WHERE label_id IN (${LISTED}) AND label_id <> ''`);
    const plain = prepareCached(db, `SELECT DISTINCT name FROM ax_fields WHERE label_id COLLATE NOCASE IN (${LISTED}) AND substr(label_id, 1, 1) <> '@'`);
    for (const query of [fields, plain]) for (const row of query.all(JSON.stringify(references)) as { name: string }[]) add(row.name);
    const sources = prepareCached(db, `SELECT object_id, kind, name FROM ax_caption_sources WHERE value = ? COLLATE NOCASE`);
    type Source = { object_id: number; kind: string; name: string };
    for (const reference of references) {
      for (const row of sources.all(reference) as Source[]) {
        if (row.kind === 'field') add(row.name);
        else if (row.kind === 'element') edts.push(this.owner(row.object_id)?.name ?? '');
      }
    }
    for (const owner of this.labelledWith(references)) {
      if (owner.type === 'Edt') edts.push(owner.name);
      else if (owner.type === 'Enum') enums.push(owner.name);
    }
    const wanted = new Set(references.map(lower));
    for (const extension of prepareCached(db, `SELECT id, name FROM ax_objects WHERE type = 'EdtExtension'`).all() as { id: number; name: string }[]) {
      const changed = prepareCached(db, `SELECT value FROM ax_properties WHERE object_id = ? AND key = 'modified.Label'`).get(extension.id) as { value: string } | undefined;
      if (changed && wanted.has(lower(changed.value))) edts.push(extension.name.split('.')[0]);
    }
    for (const name of enums) {
      for (const row of sources.all(name) as Source[]) {
        if (row.kind !== 'enum') continue;
        if (row.name) add(row.name);
        else edts.push(this.owner(row.object_id)?.name ?? '');
      }
    }
    const ofEdt = prepareCached(db, `SELECT name FROM ax_fields WHERE object_id = ? AND edt = ? COLLATE NOCASE`);
    const seen = new Set<string>();
    for (let edt = edts.shift(); edt !== undefined; edt = edts.shift()) {
      if (!edt || seen.has(lower(edt))) continue;
      seen.add(lower(edt));
      for (const row of sources.all(edt) as Source[]) if (row.kind === 'edt') add(row.name);
      for (const xref of getXrefsTo(db, edt, 'Edt')) {
        // A derived EDT with a label of its own is sorted out by the caption check that follows.
        if (xref.xref_kind === 'extends' && xref.from_type === 'Edt') edts.push(xref.from_name);
        if (xref.xref_kind !== 'uses') continue;
        const owner = getObjectHeader(db, xref.from_name, xref.from_type);
        if (owner) for (const row of ofEdt.all(owner.id, edt) as { name: string }[]) add(row.name);
      }
    }
    // A view field shows the caption of the field it is bound to, under a name of its own. The loop also reaches the
    // names it adds, for a view over a view.
    for (const name of names.values()) this.addViewFields(name, add);
    return new Set(names.values());
  }

  private viewFields: Map<string, Set<string>> | undefined;

  private addViewFields(field: string, add: (name: string) => void): void {
    if (!this.viewFields) {
      this.viewFields = new Map();
      for (const row of prepareCached(this.db, `SELECT name, value FROM ax_caption_sources WHERE kind = 'bound'`).all() as { name: string; value: string }[]) {
        const source = lower(row.value.slice(row.value.indexOf('.') + 1));
        if (source === lower(row.name)) continue;
        const list = this.viewFields.get(source);
        if (list) list.add(row.name);
        else this.viewFields.set(source, new Set([row.name]));
      }
    }
    for (const name of this.viewFields.get(lower(field)) ?? []) add(name);
  }

  /** What a control shows; empty for a container without a caption. */
  caption(element: FormElement): string {
    const own = this.text(element.captionId);
    if (own) return own;
    if (element.field) return (element.table && this.captions.field(element.table, element.field, element.arrayIndex)) || element.field;
    if (element.group) return element.table ? this.captions.group(element.table, element.group) : '';
    return element.menuItemName ? this.menuItemCaption(element.menuItemType, element.menuItemName) || element.menuItemName : '';
  }

  /** Where a control is, with the form's extensions applied; null when it is not there or, given `showing`, shows another text. */
  locate(form: string, control: string, showing?: string): FormLocation | null {
    const design = this.design(form);
    const element = design.elements.get(lower(control));
    if (!element || (showing !== undefined && lower(this.caption(element)) !== lower(showing))) return null;
    const line = [element];
    let missing = '';
    for (let parent = element.parent; parent; ) {
      const above = design.elements.get(lower(parent));
      if (!above || line.includes(above)) {
        missing = parent;
        break;
      }
      line.unshift(above);
      parent = above.parent;
    }
    const captions = line.filter((part) => part === element || !UNSEEN_TYPES.has(part.type)).map((part) => this.caption(part) || (part === element ? part.name : ''));
    const values = (all: string[]): string[] => [...new Set(all.map((value) => value.trim()).filter(Boolean))];
    const requires = {
      configurationKeys: values(line.map((part) => part.configurationKey)),
      countries: values(line.flatMap((part) => part.countryRegionCodes.split(','))),
    };
    const set = Object.entries(requires).filter(([, list]) => list.length > 0);
    return {
      path: [missing, ...captions].filter(Boolean).join(' > '),
      control: element.name,
      ...(element.addedBy ? { addedBy: element.addedBy } : {}),
      ...(line.some((part) => part.hidden) ? { hidden: true as const } : {}),
      ...(missing || !design.indexed ? { incomplete: true as const } : {}),
      ...(set.length > 0 ? { requires: Object.fromEntries(set) } : {}),
    };
  }

  /** Whether a control shows the other form in place rather than opening it. */
  static embeds(hit: ControlHit): boolean {
    return hit.type === FORM_PART;
  }
}
