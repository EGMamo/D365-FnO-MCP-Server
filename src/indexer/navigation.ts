import type { Database } from './db.js';
import { getMeta, getObjectByName, getObjectHeader, MENUS_VERSION, META_KEYS, prepareCached, resolveLabel } from './db.js';
import { resolveEntryPoints } from '../security/model.js';

/** The menu the client's navigation pane shows; a path that starts here is one a user can click through. */
const MAIN_MENU = 'mainmenu';
const MENU_ITEM_TYPES = ['MenuItemDisplay', 'MenuItemAction', 'MenuItemOutput'] as const;
/** What a menu item can open, in the names the index uses. */
const TARGET_TYPES = ['Form', 'Class', 'SSRSReport'] as const;
/** Bounds the walk; real menus nest 5 levels and list one entry at most 6 times. */
const MAX_PATHS = 100;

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
}

export interface NavigationResult {
  query: string;
  matchedBy: 'name' | 'text' | null;
  matches: NavigationMatch[];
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

/** Every menu with its extensions merged in, read once per lookup (about 9,000 entries on the standard application). */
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

  private itemLabel(type: string, name: string): string {
    // The object first, then its label by object id: see the constructor on joins.
    const item = prepareCached(this.db, `SELECT id FROM ax_objects WHERE type = ? AND name = ? COLLATE NOCASE`).get(type, name) as { id: number } | undefined;
    if (!item) return '';
    const row = prepareCached(this.db, `SELECT value FROM ax_properties WHERE object_id = ? AND key = 'label'`).get(item.id) as
      | { value: string | null }
      | undefined;
    return row?.value ?? '';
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
  notOnMenu: 'No indexed menu lists the matches without paths. They open another way, for example from a button on another form, or from code.',
  notFound: 'Nothing in the index has this name, and no menu entry shows this text. Give the AOT name of a form, menu item, report, class or menu, or a caption from the menu.',
  metadataOnly: 'Paths come from metadata. Security roles, licence and feature settings, and personalisation can hide an entry from a user.',
};

/**
 * Where something is in the client's menus. `query` is an AOT name (form, class, report, menu item or menu) or, when no
 * such object is indexed, text shown in a menu; exact text comes first, then text that starts with it, then text that
 * contains it.
 */
export function findInClient(db: Database, query: string, options: { language?: string; maxResults: number }): NavigationResult {
  const wanted = query.trim();
  const result: NavigationResult = { query: wanted, matchedBy: null, matches: [], matchCount: 0, notes: [] };
  const graph = new MenuGraph(db, options.language);
  if (!graph.complete) result.notes.push(notes.rebuild);

  let matches = byName(db, graph, wanted);
  if (matches.length > 0) result.matchedBy = 'name';
  else {
    matches = byText(db, graph, wanted);
    if (matches.length > 0) result.matchedBy = 'text';
  }
  // Paths first, then the main menu; the sort is stable, so better text matches stay ahead within each group.
  const rank = (match: NavigationMatch): number => (match.pathCount === 0 ? 2 : match.paths.some((p) => p.onMainMenu) ? 0 : 1);
  matches.sort((a, b) => rank(a) - rank(b));
  result.matchCount = matches.length;
  result.matches = matches.slice(0, options.maxResults).map((match) => ({ ...match, paths: match.paths.slice(0, options.maxResults) }));

  if (matches.length === 0) result.notes.push(notes.notFound);
  else {
    if (graph.complete && matches.some((match) => match.pathCount === 0)) result.notes.push(notes.notOnMenu);
    if (matches.some((match) => match.pathCount > 0)) result.notes.push(notes.metadataOnly);
  }
  if (!graph.menus.get(MAIN_MENU)?.indexed && !result.notes.includes(notes.rebuild)) result.notes.push(notes.noMainMenu);
  return result;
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

function byName(db: Database, graph: MenuGraph, name: string): NavigationMatch[] {
  const items = new Map<string, { type: string; name: string }>();
  for (const type of MENU_ITEM_TYPES) {
    // An index of the custom models alone lists standard items in its menu extensions without holding the items.
    if (getObjectHeader(db, name, type) || graph.entriesFor(type, name).length > 0) items.set(key(type, name), { type, name });
  }
  for (const type of TARGET_TYPES) for (const item of resolveEntryPoints(db, type, name)) items.set(key(item.type, item.name), item);
  const matches = [...items.values()].map((item) => itemMatch(db, graph, item.type, item.name));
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

function byText(db: Database, graph: MenuGraph, query: string): NavigationMatch[] {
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
  return [...found.values()].sort((a, b) => a.rank - b.rank || a.caption.localeCompare(b.caption)).map((hit) => hit.match());
}
