import type { Database } from './db.js';
import { keptPerConnection } from './dataSignature.js';
import { getMeta, getObjectByName, getObjectHeader, LAYOUT_VERSION, MENUS_VERSION, META_KEYS, prepareCached, resolveLabel } from './db.js';
import { resolveEntryPoints } from '../security/model.js';
import { splitArrayIndex } from './parser.js';
import { FormFields, MAX_HITS, type ControlHit, type FormLocation } from './formFields.js';

/** The menu the client's navigation pane shows; a path that starts here is one a user can click through. */
const MAIN_MENU = 'mainmenu';
const MENU_ITEM_TYPES = ['MenuItemDisplay', 'MenuItemAction', 'MenuItemOutput'] as const;
/** What a menu item can open, in the names the index uses. */
const TARGET_TYPES = ['Form', 'Class', 'SSRSReport'] as const;
/** Bounds the walk; real menus nest 5 levels and list one entry at most 6 times. */
const MAX_PATHS = 100;
/** Per form: controls shown for one field, menu paths, and the buttons that open the form. */
const MAX_LOCATIONS = 5;
const MAX_FORM_PATHS = 5;
const MAX_OPENERS = 5;
/** Forms per field when a text matched many fields; asking for the field by name lists them all. */
const TEXT_FORMS = 3;

interface Conditions {
  configurationKey: string;
  featureClass: string;
  countryRegionCodes: string;
}

interface MenuEntry extends Conditions {
  name: string;
  kind: 'item' | 'submenu' | 'reference';
  parent: string;
  labelId: string;
  targetType: string;
  targetName: string;
  hidden: boolean;
  menu: Menu;
  /** The menu extension that adds the entry, or null for one of the menu itself. */
  addedBy: { name: string; model: string } | null;
}

interface Menu extends Conditions {
  name: string;
  labelId: string;
  /** False when only extensions of it are indexed, as in an index of the custom models alone. */
  indexed: boolean;
  entries: Map<string, MenuEntry>;
}

export interface MenuPath {
  /** The captions to click, module first. */
  path: string;
  /** The AOT names behind the captions: the menu, its submenus and the entry. */
  elements: string[];
  /** The menu extension that adds the entry. */
  addedBy?: { extension: string; model: string };
  /** False when the path does not start in the main menu of the client. */
  onMainMenu: boolean;
  /** Set when part of the menu tree is not in this index, so the path starts too low or shows AOT names. */
  incomplete?: true;
  /** Set when an entry on the path is switched off (Visible = No). */
  hidden?: true;
  /** What has to be on for the path to show. */
  requires?: { configurationKeys?: string[]; features?: string[]; countries?: string[] };
}

/** A control on another form that opens a form, or shows it in place. */
export interface FormOpener extends FormLocation {
  form: string;
  /** Set when the form is shown inside the other one, as a fact box or a tab. */
  embedded?: true;
  menuPath?: string;
}

/** A form that shows a field or a text, and the way to it. */
export interface FormMatch {
  form: string;
  model?: string;
  shownAt: FormLocation[];
  /** Set when more controls show it than `shownAt` lists. */
  shownAtCount?: number;
  menuPaths: string[];
  menuPathCount: number;
  /** For a form on no menu. */
  openedFrom?: FormOpener[];
}

/** A table field (`Table.Field`), or a tab, group or button of one form (`Form.Control`). */
export interface FieldMatch {
  type: string;
  name: string;
  label: string;
  model?: string;
  forms: FormMatch[];
  formCount: number;
}

export interface NavigationMatch {
  type: string;
  name: string;
  /** The menu a submenu is in: its name is unique only there. */
  menu?: string;
  label: string;
  /** What the menu item opens. */
  opens?: { type: string; name: string };
  model?: string;
  paths: MenuPath[];
  pathCount: number;
  /** For a form or menu item on no menu: the buttons that open it. */
  openedFrom?: FormOpener[];
}

export interface NavigationResult {
  query: string;
  matchedBy: 'name' | 'text' | null;
  matches: (NavigationMatch | FieldMatch)[];
  matchCount: number;
  notes: string[];
}

const lower = (text: string): string => text.toLowerCase();
const key = (type: string, name: string): string => `${type}|${lower(name)}`;

interface EntryRow {
  owner: string;
  owner_type: string;
  model: string;
  name: string;
  kind: MenuEntry['kind'] | 'change';
  parent_name: string;
  label_id: string;
  target_type: string;
  target_name: string;
  configuration_key: string;
  feature_class: string;
  country_region_codes: string;
  hidden: number | null;
}

/** Properties of a menu an extension can change, by the key they are indexed under. */
const MENU_CHANGES: ReadonlyMap<string, 'labelId' | keyof Conditions> = new Map([
  ['modified.Label', 'labelId'],
  ['modified.ConfigurationKey', 'configurationKey'],
  ['modified.FeatureClass', 'featureClass'],
  ['modified.CountryRegionCodes', 'countryRegionCodes'],
]);

/** Every menu with its extensions merged in (about 9,000 entries on the standard application); see menuGraph. */
class MenuGraph {
  readonly menus = new Map<string, Menu>();
  /**
   * False when the index, or the standard one under the gateway's custom index, was built before menus were read.
   * Menu objects and custom entries can be there all the same, so only the marker tells.
   */
  readonly complete: boolean;
  /** Entries by what they open: a menu item, or a menu for a menu reference. */
  private readonly byTarget = new Map<string, MenuEntry[]>();
  private readonly labels = new Map<string, string>();
  private readonly itemLabels = new Map<string, string>();

  constructor(private readonly db: Database, private readonly language: string | undefined) {
    // One table per statement, joined here: over the gateway's layered views (standard and custom rows as one) SQLite
    // answers a join by reading a whole view, once per call.
    const owners = new Map<number, { name: string; type: string; model: string }>();
    const objects = prepareCached(db, `SELECT id, name, type, model FROM ax_objects WHERE type IN ('Menu', 'MenuExtension')`).all() as {
      id: number;
      name: string;
      type: string;
      model: string;
    }[];
    const readProperties = prepareCached(db, `SELECT key, value FROM ax_properties WHERE object_id = ?`);
    for (const object of objects) {
      owners.set(object.id, object);
      if (object.type !== 'Menu') continue;
      const menu = this.menu(object.name);
      menu.name = object.name;
      menu.indexed = true;
      for (const row of readProperties.all(object.id) as { key: string; value: string | null }[]) {
        const value = row.value ?? '';
        if (row.key === 'label') menu.labelId = value;
        else if (row.key === 'configurationKey' || row.key === 'featureClass' || row.key === 'countryRegionCodes') menu[row.key] = value;
      }
    }
    // What extensions change on the menus themselves, once every menu has its own properties; a later extension wins.
    for (const object of objects.filter((row) => row.type === 'MenuExtension').sort((x, y) => x.id - y.id)) {
      for (const row of readProperties.all(object.id) as { key: string; value: string | null }[]) {
        const field = MENU_CHANGES.get(row.key);
        if (field && row.value) this.menu(object.name.split('.')[0])[field] = row.value;
      }
    }
    this.complete = Number(getMeta(db, META_KEYS.menusVersion) ?? 0) >= MENUS_VERSION;
    // A served index is opened read-only, so an old one does not get the table. Not sqlite_master: over the gateway's
    // layered index it is a temporary view.
    if (prepareCached(db, `SELECT 1 FROM pragma_table_info('ax_menu_elements')`).get() === undefined) return;
    const rows = (prepareCached(db, `SELECT * FROM ax_menu_elements`).all() as unknown as (Omit<EntryRow, 'owner' | 'owner_type' | 'model'> & { id: number; object_id: number })[])
      .flatMap((row) => {
        const owner = owners.get(row.object_id);
        return owner ? [{ ...row, owner: owner.name, owner_type: owner.type, model: owner.model }] : [];
      })
      // The menu itself before its extensions, then file order, whatever order the rows were written in.
      .sort((x, y) => (x.owner_type === y.owner_type ? (x.owner === y.owner ? x.id - y.id : x.owner < y.owner ? -1 : 1) : x.owner_type < y.owner_type ? -1 : 1));
    // Changes come after every addition: an extension may change an entry another extension adds.
    for (const row of rows) if (row.kind !== 'change') this.add(row);
    for (const row of rows) if (row.kind === 'change') this.change(row);
  }

  private menu(name: string): Menu {
    let menu = this.menus.get(lower(name));
    if (!menu) {
      menu = { name, labelId: '', indexed: false, entries: new Map(), configurationKey: '', featureClass: '', countryRegionCodes: '' };
      this.menus.set(lower(name), menu);
    }
    return menu;
  }

  /** The menu a row belongs to: an extension is named `<Menu>.<suffix>`. */
  private menuOf(row: EntryRow): Menu {
    return this.menu(row.owner_type === 'MenuExtension' ? row.owner.split('.')[0] : row.owner);
  }

  private add(row: EntryRow): void {
    const menu = this.menuOf(row);
    const entry: MenuEntry = {
      name: row.name,
      kind: row.kind as MenuEntry['kind'],
      parent: row.parent_name,
      labelId: row.label_id,
      targetType: row.target_type,
      targetName: row.target_name,
      configurationKey: row.configuration_key,
      featureClass: row.feature_class,
      countryRegionCodes: row.country_region_codes,
      hidden: row.hidden === 1,
      menu,
      addedBy: row.owner_type === 'MenuExtension' ? { name: row.owner, model: row.model } : null,
    };
    // Names are unique within a menu; should two extensions still add the same one, the first keeps the name as a parent.
    if (!menu.entries.has(lower(row.name))) menu.entries.set(lower(row.name), entry);
    if (!row.target_name) return;
    const target = key(row.target_type, row.target_name);
    const list = this.byTarget.get(target);
    if (list) list.push(entry);
    else this.byTarget.set(target, [entry]);
  }

  private change(row: EntryRow): void {
    const entry = this.menuOf(row).entries.get(lower(row.name));
    if (!entry) return;
    if (row.label_id) entry.labelId = row.label_id;
    if (row.configuration_key) entry.configurationKey = row.configuration_key;
    if (row.feature_class) entry.featureClass = row.feature_class;
    if (row.country_region_codes) entry.countryRegionCodes = row.country_region_codes;
    if (row.hidden !== null) entry.hidden = row.hidden === 1;
  }

  entriesFor(type: string, name: string): MenuEntry[] {
    return this.byTarget.get(key(type, name)) ?? [];
  }

  *entries(): Generator<MenuEntry> {
    for (const menu of this.menus.values()) yield* menu.entries.values();
  }

  /** The text of a label in the asked language, else in en-US or any; a property that holds plain text is that text. */
  text(labelId: string): string {
    if (!labelId.startsWith('@')) return labelId;
    let value = this.labels.get(labelId);
    if (value === undefined) {
      const found = (this.language ? resolveLabel(this.db, labelId, this.language) : null) ?? resolveLabel(this.db, labelId);
      value = found?.value ?? '';
      this.labels.set(labelId, value);
    }
    return value;
  }

  itemLabel(type: string, name: string): string {
    const id = key(type, name);
    let label = this.itemLabels.get(id);
    if (label === undefined) {
      // The object first, then its label by object id: see the constructor on joins.
      const item = prepareCached(this.db, `SELECT id FROM ax_objects WHERE type = ? AND name = ? COLLATE NOCASE`).get(type, name) as { id: number } | undefined;
      const row = item && (prepareCached(this.db, `SELECT value FROM ax_properties WHERE object_id = ? AND key = 'label'`).get(item.id) as { value: string | null } | undefined);
      label = row?.value ?? '';
      this.itemLabels.set(id, label);
    }
    return label;
  }

  menuCaption(menu: Menu): string {
    return this.text(menu.labelId);
  }

  /** What the client shows for an entry; empty when no label of it is indexed. */
  caption(entry: MenuEntry): string {
    const own = this.text(entry.labelId);
    if (own) return own;
    if (entry.kind === 'reference') {
      const menu = this.menus.get(lower(entry.targetName));
      return menu ? this.menuCaption(menu) : '';
    }
    return entry.targetName ? this.text(this.itemLabel(entry.targetType, entry.targetName)) : '';
  }

  /** Every way down to an entry, from the main menu where there is one, else from the topmost menu that holds it. */
  pathsTo(entry: MenuEntry): MenuPath[] {
    const out: MenuPath[] = [];
    this.climb(entry, [], new Set(), false, out);
    const reachable = out.filter((p) => p.onMainMenu);
    return reachable.length > 0 ? reachable : out;
  }

  menuPaths(menu: Menu): MenuPath[] {
    const references = this.entriesFor('Menu', menu.name);
    if (references.length > 0) return references.flatMap((entry) => this.pathsTo(entry)).slice(0, MAX_PATHS);
    return [this.finish(menu, [], !menu.indexed)];
  }

  /** Adds the submenus above `entry` to `below`, then goes on through each reference to the menu they are in. */
  private climb(entry: MenuEntry, below: MenuEntry[], seen: ReadonlySet<Menu>, incomplete: boolean, out: MenuPath[]): void {
    const { menu } = entry;
    if (out.length >= MAX_PATHS || seen.has(menu)) return;
    const chain = [entry];
    let missing = '';
    for (let parent = entry.parent; parent; ) {
      const above = menu.entries.get(lower(parent));
      if (!above || chain.includes(above)) {
        missing = parent;
        break;
      }
      chain.unshift(above);
      parent = above.parent;
    }
    const line = [...chain, ...below];
    const partial = incomplete || missing !== '' || !menu.indexed;
    const references = lower(menu.name) === MAIN_MENU ? [] : this.entriesFor('Menu', menu.name).filter((ref) => !seen.has(ref.menu) && ref.menu !== menu);
    if (references.length === 0 || missing) {
      out.push(this.finish(menu, line, partial, missing));
      return;
    }
    for (const reference of references) this.climb(reference, line, new Set([...seen, menu]), partial, out);
  }

  private finish(top: Menu, line: readonly MenuEntry[], incomplete: boolean, missing = ''): MenuPath {
    const onMainMenu = lower(top.name) === MAIN_MENU && !missing;
    const captions = line.map((entry) => this.caption(entry) || (entry.kind === 'item' ? entry.targetName : entry.name));
    const elements = line.map((entry) => entry.name);
    if (missing) {
      captions.unshift(missing);
      elements.unshift(missing);
    }
    elements.unshift(top.name);
    // The main menu is the pane itself, not something to click.
    if (!onMainMenu || line.length === 0) captions.unshift(this.menuCaption(top) || top.name);
    // A menu reference stands for the menu it opens, so that menu's own conditions apply as well.
    const gates: Conditions[] = [top, ...line];
    for (const entry of line) {
      const menu = entry.kind === 'reference' ? this.menus.get(lower(entry.targetName)) : undefined;
      if (menu) gates.push(menu);
    }
    const all = (field: keyof Conditions, split = false): string[] => [
      ...new Set(gates.flatMap((gate) => (split ? gate[field].split(',') : [gate[field]])).map((value) => value.trim()).filter(Boolean)),
    ];
    const requires = {
      configurationKeys: all('configurationKey'),
      features: all('featureClass'),
      countries: all('countryRegionCodes', true),
    };
    const set = Object.entries(requires).filter(([, values]) => values.length > 0);
    const added = line.at(-1)?.addedBy;
    return {
      path: captions.join(' > '),
      elements,
      ...(added ? { addedBy: { extension: added.name, model: added.model } } : {}),
      onMainMenu,
      ...(incomplete ? { incomplete: true as const } : {}),
      ...(line.some((entry) => entry.hidden) ? { hidden: true as const } : {}),
      ...(set.length > 0 ? { requires: Object.fromEntries(set) } : {}),
    };
  }
}

const notes = {
  rebuild: 'This index, or the standard index under it, was built by a version that did not read menus, so menu paths are missing. Run the index command again with this version.',
  noMainMenu: 'The main menu is not in this index (it holds custom models only, or its standard part predates menu support), so paths start at the first menu it knows and may show AOT names.',
  notOnMenu: 'No indexed menu lists the matches without paths. openedFrom names the buttons that open them; without it, they are opened from code or not at all.',
  notFound: 'Nothing in the index has this name, and no menu entry or form shows this text. Give the AOT name of a form, menu item, report, class or menu, a field as Table.Field, or the whole caption as it is on screen.',
  noLayout: 'This index, or the standard index under it, was built by a version that did not read form layouts, so fields and buttons are not found. Run the index command again with this version.',
  unknownField: 'The table is in this index, but it declares no such field and no form has a control bound to it. For a system field (RecId, DataAreaId, CreatedDateTime) that means no form shows it.',
  notOnForm: 'No indexed form shows this field through a control bound to it. Code can still show it, for example in a display method.',
  tooMany: `More than ${MAX_HITS} controls show this text, so only part of them was looked at. Ask for the field as Table.Field, or for the form.`,
  metadataOnly: 'Paths come from metadata. Security roles, licence and feature settings, and personalisation can hide an entry from a user.',
};

/**
 * The menus of a connection by language, kept until the index changes. Reading them, and the label of every entry
 * for a search by text, was most of a find_in_client call: 0.1 to 0.2 s each time on a fast disk, seconds on the
 * hosted plan. A graph only reads; what it keeps (label texts) is the same for every call in its language.
 */
const menuGraphs = keptPerConnection(() => new Map<string, MenuGraph>());

function menuGraph(db: Database, language: string | undefined): MenuGraph {
  const graphs = menuGraphs(db);
  const key = (language ?? '').toLowerCase();
  let graph = graphs.get(key);
  if (!graph) {
    graph = new MenuGraph(db, language);
    graphs.set(key, graph);
  }
  return graph;
}

/** Reads one lookup shares: the menus, and the forms it comes across. */
class Lookup {
  readonly graph: MenuGraph;
  readonly fields: FormFields;
  private readonly menuPaths = new Map<string, MenuPath[]>();

  constructor(readonly db: Database, readonly language: string | undefined) {
    this.graph = menuGraph(db, language);
    this.fields = new FormFields(db, (labelId) => this.graph.text(labelId), (type, name) => this.graph.text(this.graph.itemLabel(type, name)));
  }

  private itemsOf(form: string): { type: string; name: string }[] {
    return resolveEntryPoints(this.db, 'Form', form);
  }

  onMenu(form: string): boolean {
    return this.itemsOf(form).some((item) => this.graph.entriesFor(item.type, item.name).length > 0);
  }

  /** The menu paths to a form; ones a user can follow as they are come first. */
  pathsTo(form: string): MenuPath[] {
    let paths = this.menuPaths.get(lower(form));
    if (!paths) {
      const rank = (path: MenuPath): number => (path.hidden ? 2 : 0) + (path.onMainMenu ? 0 : 1);
      paths = this.itemsOf(form)
        .flatMap((item) => this.graph.entriesFor(item.type, item.name))
        .flatMap((entry) => this.graph.pathsTo(entry))
        .slice(0, MAX_PATHS)
        .sort((a, b) => rank(a) - rank(b));
      this.menuPaths.set(lower(form), paths);
    }
    return paths;
  }

  /** The buttons and form parts, on other forms, behind which any of these menu items is. */
  openers(items: readonly { type: string; name: string }[], self: string): FormOpener[] {
    const hits = items.flatMap((item) => this.fields.openersOf(item.type, item.name)).filter((hit) => lower(hit.form) !== lower(self));
    const rank = (hit: ControlHit): number => (hit.hidden ? 4 : 0) + (this.onMenu(hit.form) ? 0 : 2) + (FormFields.embeds(hit) ? 1 : 0);
    const ranked = hits.map((hit) => ({ hit, rank: rank(hit) })).sort((a, b) => a.rank - b.rank || (a.hit.form < b.hit.form ? -1 : a.hit.form > b.hit.form ? 1 : 0));
    const out: FormOpener[] = [];
    for (const { hit } of ranked) {
      if (out.length >= MAX_OPENERS) break;
      const at = this.fields.locate(hit.form, hit.control);
      if (!at) continue;
      const menuPath = this.pathsTo(hit.form)[0]?.path;
      out.push({ form: this.fields.design(hit.form).name, ...at, ...(FormFields.embeds(hit) ? { embedded: true as const } : {}), ...(menuPath ? { menuPath } : {}) });
    }
    return out;
  }

  /** The forms behind these controls, the ones a user most likely means first, with where on each and how to open it. */
  forms(hits: readonly ControlHit[], limit: number, preferred: string, showing?: string): { forms: FormMatch[]; formCount: number } {
    const byForm = new Map<string, ControlHit[]>();
    for (const hit of hits) {
      const list = byForm.get(lower(hit.form));
      if (list) list.push(hit);
      else byForm.set(lower(hit.form), [hit]);
    }
    const ranked = [...byForm.entries()]
      .map(([form, list]) => ({ form, list, rank: (list.every((hit) => hit.hidden) ? 4 : 0) + (form === lower(preferred) ? 0 : this.onMenu(form) ? 1 : 2) }))
      .sort((a, b) => a.rank - b.rank || (a.form < b.form ? -1 : 1));
    const forms: FormMatch[] = [];
    let dropped = 0;
    for (const { form, list } of ranked) {
      if (forms.length >= limit) break;
      const located = list.flatMap((hit) => this.fields.locate(hit.form, hit.control, showing) ?? []).sort((a, b) => Number(!!a.hidden) - Number(!!b.hidden));
      if (located.length === 0) {
        dropped++;
        continue;
      }
      const { name, model } = this.fields.design(form);
      const paths = [...new Set(this.pathsTo(form).map((path) => path.path))];
      const openedFrom = paths.length === 0 ? this.openers(this.itemsOf(form), form) : [];
      forms.push({
        form: name,
        ...(model ? { model } : {}),
        shownAt: located.slice(0, MAX_LOCATIONS),
        ...(located.length > MAX_LOCATIONS ? { shownAtCount: located.length } : {}),
        menuPaths: paths.slice(0, showing === undefined ? MAX_FORM_PATHS : 1),
        menuPathCount: paths.length,
        ...(openedFrom.length > 0 ? { openedFrom } : {}),
      });
    }
    return { forms, formCount: byForm.size - dropped };
  }
}

/**
 * Where something is in the client. `query` is an AOT name (form, class, report, menu item or menu), a table field as
 * `Table.Field` or, when nothing indexed has that name, text on screen: in a menu (the whole text first, then text that
 * starts with it, then text that contains it) or on a form (the whole text only).
 */
export function findInClient(db: Database, query: string, options: { language?: string; maxResults: number }): NavigationResult {
  const wanted = query.trim();
  const { maxResults } = options;
  const result: NavigationResult = { query: wanted, matchedBy: null, matches: [], matchCount: 0, notes: [] };
  const lookup = new Lookup(db, options.language);
  const { graph } = lookup;
  if (!graph.complete) result.notes.push(notes.rebuild);
  // As with menus, rows of the custom index say nothing about the standard one under it, so only the marker tells.
  const layoutRead = Number(getMeta(db, META_KEYS.layoutVersion) ?? 0) >= LAYOUT_VERSION;
  if (!layoutRead) result.notes.push(notes.noLayout);

  const field = byField(lookup, wanted, maxResults);
  if (field) {
    result.matchedBy = 'name';
    result.matches = [field];
    result.matchCount = 1;
    if (field.formCount > 0) result.notes.push(notes.metadataOnly);
    else if (layoutRead) result.notes.push(notes.notOnForm);
    if (field.formCount > 0) addMenuNotes();
    return result;
  }

  // Paths first, then the main menu; the sort is stable, so better text matches stay ahead within each group.
  const rank = (match: NavigationMatch): number => (match.pathCount === 0 ? 2 : match.paths.some((p) => p.onMainMenu) ? 0 : 1);
  const capped = (match: NavigationMatch): NavigationMatch => ({
    ...match,
    paths: match.paths.slice(0, maxResults),
    ...(match.openedFrom ? { openedFrom: match.openedFrom.slice(0, maxResults) } : {}),
  });
  const named = byName(lookup, wanted).sort((a, b) => rank(a) - rank(b));
  if (named.length > 0) {
    result.matchedBy = 'name';
    result.matchCount = named.length;
    result.matches = named.slice(0, maxResults).map(capped);
    if (graph.complete && named.some((match) => match.pathCount === 0)) result.notes.push(notes.notOnMenu);
    if (named.some((match) => match.pathCount > 0)) result.notes.push(notes.metadataOnly);
  } else {
    const menu = byText(db, graph, wanted);
    const hits = lookup.fields.controlsShowing(wanted, options.language);
    if (hits.length >= MAX_HITS) result.notes.push(notes.tooMany);
    const onForms = byFormText(lookup, hits, wanted, maxResults);
    const whole = menu.filter((hit) => hit.rank === 0).map((hit) => hit.match()).sort((a, b) => rank(a) - rank(b));
    const partial = menu.filter((hit) => hit.rank > 0).map((hit) => hit.match()).sort((a, b) => rank(a) - rank(b));
    result.matchCount = whole.length + onForms.length + partial.length;
    if (result.matchCount > 0) result.matchedBy = 'text';
    result.matches = whole.slice(0, maxResults).map(capped);
    for (const render of onForms) {
      if (result.matches.length >= maxResults) break;
      const match = render();
      if (match) result.matches.push(match);
      else result.matchCount--;
    }
    result.matches.push(...partial.slice(0, maxResults - result.matches.length).map(capped));
    result.notes.push(result.matchCount > 0 ? notes.metadataOnly : layoutRead && wanted.includes('.') && lookup.fields.captions.isIndexed(wanted.split('.')[0]) ? notes.unknownField : notes.notFound);
  }
  addMenuNotes();
  return result;

  function addMenuNotes(): void {
    if (!graph.menus.get(MAIN_MENU)?.indexed && !result.notes.includes(notes.rebuild)) result.notes.push(notes.noMainMenu);
  }
}

/** `Table.Field`: a field the table has, or one that no index row declares but a control is bound to (a system field). */
function byField(lookup: Lookup, query: string, maxResults: number): FieldMatch | null {
  const [table, name, ...rest] = query.split('.').map((part) => part.trim());
  const { field, index } = splitArrayIndex(name ?? '');
  if (!table || !field || rest.length > 0) return null;
  const { captions } = lookup.fields;
  const declared = captions.declaration(table, field);
  let hits = lookup.fields.controlsFor(table, field);
  if (!declared && hits.length === 0) return null;
  const owner = declared?.owner.name.split('.')[0] ?? table;
  // An inherited field may be on forms over the table that declares it only.
  if (hits.length === 0 && lower(owner) !== lower(table)) hits = lookup.fields.controlsFor(owner, field);
  // One element of an array field: the controls that show that one.
  if (index > 0) hits = hits.filter((hit) => hit.arrayIndex === index);
  return {
    type: 'Field',
    name: `${getObjectHeader(lookup.db, table, 'Table')?.name ?? getObjectHeader(lookup.db, table, 'View')?.name ?? table}.${declared?.name ?? field}${index > 0 ? `[${index}]` : ''}`,
    label: captions.field(table, field, index),
    ...(declared ? { model: declared.owner.model } : {}),
    ...lookup.forms(hits, maxResults, table),
  };
}

/** The fields, tabs, groups and buttons behind controls that show `text`; each is read from its forms only when it is shown. */
function byFormText(lookup: Lookup, hits: readonly ControlHit[], text: string, maxResults: number): (() => FieldMatch | null)[] {
  const groups = new Map<string, ControlHit[]>();
  for (const hit of hits) {
    const id = lower(hit.field && hit.table ? `${hit.table}.${hit.field}` : `${hit.form}|${hit.control}`);
    const list = groups.get(id);
    if (list) list.push(hit);
    else groups.set(id, [hit]);
  }
  return [...groups.values()]
    .map((hits) => {
      const [first] = hits;
      const field = first.field !== '' && first.table !== '';
      const visible = hits.filter((hit) => !hit.hidden);
      const forms = new Set(visible.map((hit) => lower(hit.form)));
      const rank = (field ? 0 : 1) + (visible.length === 0 ? 8 : 0) + ([...forms].some((form) => lookup.onMenu(form)) ? 0 : 4) + (field && !forms.has(first.table) ? 2 : 0);
      return { hits, first, field, rank, forms: forms.size };
    })
    .sort((a, b) => a.rank - b.rank || b.forms - a.forms || (a.first.form < b.first.form ? -1 : 1))
    .map(({ hits, first, field }) => (): FieldMatch | null => {
      const found = lookup.forms(hits, Math.min(TEXT_FORMS, maxResults), field ? first.table : '', text);
      if (found.forms.length === 0) return null;
      const table = field ? (getObjectHeader(lookup.db, first.table, 'Table') ?? getObjectHeader(lookup.db, first.table, 'View'))?.name ?? first.table : '';
      const model = field ? lookup.fields.captions.declaration(first.table, first.field)?.owner.model : undefined;
      return {
        type: field ? 'Field' : first.type,
        name: field ? `${table}.${first.field}` : `${found.forms[0].form}.${first.control}`,
        label: found.forms[0].shownAt[0].path.split(' > ').at(-1) ?? text,
        ...(model ? { model } : {}),
        ...found,
      };
    });
}

function itemMatch(db: Database, graph: MenuGraph, type: string, name: string): NavigationMatch {
  const item = getObjectByName(db, name, type);
  const paths = graph.entriesFor(type, name).flatMap((entry) => graph.pathsTo(entry)).slice(0, MAX_PATHS);
  const object = item?.properties.object;
  const configurationKey = item?.properties.configurationKey;
  if (configurationKey) {
    for (const path of paths) {
      const keys = path.requires?.configurationKeys ?? [];
      if (!keys.includes(configurationKey)) path.requires = { ...path.requires, configurationKeys: [...keys, configurationKey] };
    }
  }
  return {
    type,
    name: item?.name ?? name,
    label: graph.text(item?.properties.label ?? ''),
    ...(object ? { opens: { type: item.properties.objectType ?? '', name: object } } : {}),
    ...(item?.model ? { model: item.model } : {}),
    paths,
    pathCount: paths.length,
  };
}

function menuMatch(graph: MenuGraph, menu: Menu): NavigationMatch {
  const paths = graph.menuPaths(menu);
  return { type: 'Menu', name: menu.name, label: graph.menuCaption(menu), paths, pathCount: paths.length };
}

function byName(lookup: Lookup, name: string): NavigationMatch[] {
  const { db, graph } = lookup;
  const items = new Map<string, { type: string; name: string }>();
  for (const type of MENU_ITEM_TYPES) {
    // An index of the custom models alone lists standard items in its menu and form extensions without holding the items.
    if (getObjectHeader(db, name, type) || graph.entriesFor(type, name).length > 0 || lookup.fields.openersOf(type, name).length > 0) items.set(key(type, name), { type, name });
  }
  for (const type of TARGET_TYPES) for (const item of resolveEntryPoints(db, type, name)) items.set(key(item.type, item.name), item);
  const matches = [...items.values()].map((item) => {
    const match = itemMatch(db, graph, item.type, item.name);
    const openedFrom = match.pathCount === 0 ? lookup.openers([item], match.opens?.type === 'Form' ? match.opens.name : '') : [];
    return openedFrom.length > 0 ? { ...match, openedFrom } : match;
  });
  const menu = graph.menus.get(lower(name));
  if (menu) matches.push(menuMatch(graph, menu));
  if (matches.length > 0) return matches;
  // The object exists, but no menu item opens it.
  for (const type of ['Form', 'Class', 'Report']) {
    const object = getObjectHeader(db, name, type);
    if (object) return [{ type, name: object.name, label: '', paths: [], pathCount: 0 }];
  }
  return [];
}

/** Menu entries with `query` in their caption; rank 0 is the whole caption. */
function byText(db: Database, graph: MenuGraph, query: string): { rank: number; match: () => NavigationMatch }[] {
  const wanted = query.toLowerCase();
  if (!wanted) return [];
  const found = new Map<string, { rank: number; caption: string; match: () => NavigationMatch }>();
  for (const entry of graph.entries()) {
    const caption = graph.caption(entry);
    const at = caption.toLowerCase().indexOf(wanted);
    if (at < 0) continue;
    const rank = caption.length === query.length ? 0 : at === 0 ? 1 : 2;
    const menu = entry.kind === 'reference' ? graph.menus.get(lower(entry.targetName)) : undefined;
    const id = entry.targetName && entry.kind !== 'submenu' ? key(entry.targetType, entry.targetName) : `submenu|${lower(entry.menu.name)}|${lower(entry.name)}`;
    // Several entries can show the same target under different captions; the best match decides its place.
    const held = found.get(id);
    if (held && held.rank <= rank) continue;
    found.set(id, {
      rank,
      caption,
      match: () => {
        if (menu) return menuMatch(graph, menu);
        if (entry.kind === 'item') return itemMatch(db, graph, entry.targetType, entry.targetName);
        const paths = graph.pathsTo(entry);
        return { type: 'Submenu', name: entry.name, menu: entry.menu.name, label: caption, paths, pathCount: paths.length };
      },
    });
  }
  return [...found.values()].sort((a, b) => a.rank - b.rank || a.caption.localeCompare(b.caption));
}
