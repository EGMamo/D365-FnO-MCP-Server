/**
 * Deterministic synthetic PackagesLocalDirectory for the A1 benchmark.
 *
 * Each "unit" has two parts:
 *   - the probe objects: the parser test fixtures (tests/fixtures) renamed so every `Sample*` name becomes
 *     `Bench<n>*`: a table, class, form, data entity, EDT, enum, query, display menu item, privilege, duty, role and
 *     role extension that reference each other the way the fixtures do. The tool calls query these. Every class also
 *     reads and writes a field of the shared hot table `Bench0Table`, so `find_field_access` on it has work
 *     proportional to the corpus.
 *   - the real-shaped objects: the Microsoft-authored files in tests/fixtures/real/fasttrack (MIT, see its NOTICE.md),
 *     each object renamed with a per-unit suffix. They give the corpus the size and shape of real metadata: real
 *     method bodies, real property sets, files of 0.3 to 30 KB. The fixtures alone average 0.6 KB a file, about eight
 *     times smaller than real metadata, which made the bundle and index figures far too small.
 *
 * By default a unit holds each real file once (70 objects in the type mix of those three models). With `profile`, the
 * inventory `npm run bench:sdk` writes for a real SDK, the unit follows that SDK's type mix and average file size
 * instead (classes, tables and forms are padded with more real methods to reach it), so the corpus can be calibrated
 * against a real install without copying any of it.
 *
 * Labels are spread over label files of LABELS_PER_FILE rows in five languages; values are drawn from a small
 * vocabulary so substring searches match a realistic share.
 *
 * The same options always produce byte-identical files, so two runs (or a base and a head build)
 * index the same corpus.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const FIXTURES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../tests/fixtures');
const REAL = path.join(FIXTURES, 'real', 'fasttrack');

/** Fixture file -> AOT folder. AxClassLegacySample, AxEnumImplicitSample and AxTableSingleField would collide by name. */
const TEMPLATES = [
  ['AxTableSample.xml', 'AxTable'],
  ['AxClassSample.xml', 'AxClass'],
  ['AxFormSample.xml', 'AxForm'],
  ['AxDataEntityViewSample.xml', 'AxDataEntityView'],
  ['AxEdtSample.xml', 'AxEdt'],
  ['AxEnumSample.xml', 'AxEnum'],
  ['AxQuerySample.xml', 'AxQuery'],
  ['AxMenuItemDisplaySample.xml', 'AxMenuItemDisplay'],
  ['AxSecurityPrivilegeSample.xml', 'AxSecurityPrivilege'],
  ['AxSecurityDutySample.xml', 'AxSecurityDuty'],
  ['AxSecurityRoleSample.xml', 'AxSecurityRole'],
  ['AxSecurityRoleExtensionSample.xml', 'AxSecurityRoleExtension'],
];

/** Probe objects per unit (the fixtures above). */
export const PROBE_OBJECTS_PER_UNIT = TEMPLATES.length;

/** AOT folders of the real corpus the indexer reads, and the object type it stores each under. */
const REAL_FOLDERS = {
  AxClass: 'Class',
  AxDataEntityView: 'DataEntity',
  AxEdt: 'Edt',
  AxEnum: 'Enum',
  AxForm: 'Form',
  AxFormExtension: 'FormExtension',
  AxMenuExtension: 'MenuExtension',
  AxMenuItemAction: 'MenuItemAction',
  AxMenuItemDisplay: 'MenuItemDisplay',
  AxSecurityDuty: 'SecurityDuty',
  AxSecurityPrivilege: 'SecurityPrivilege',
  AxSecurityRole: 'SecurityRole',
  AxSecurityRoleExtension: 'SecurityRoleExtension',
  AxTable: 'Table',
};
/** The fixture folders, for a profile type the real corpus has no file of (Query). */
const FIXTURE_FOLDERS = Object.fromEntries(TEMPLATES.map(([file, folder]) => [folder, file]));
const FOLDER_OF_TYPE = Object.fromEntries([
  ...Object.entries(REAL_FOLDERS).map(([folder, type]) => [type, folder]),
  ['Query', 'AxQuery'],
]);
/** Folders whose files have a `<Methods>` list that padding can grow. */
const PADDABLE = new Set(['AxClass', 'AxTable', 'AxForm']);
/** The fixture-only folders, for the inventory by type. */
const FOLDER_TYPES_EXTRA = { AxQuery: 'Query' };
export const LANGUAGES = ['en-US', 'de', 'fr', 'es', 'nl'];
export const LABELS_PER_FILE = 2000;
/** Units per package: about 1,600 objects each, the average of a real install (280k files in about 170 packages). */
const UNITS_PER_PACKAGE = 20;

const WORDS = [
  'customer', 'vendor', 'account', 'invoice', 'journal', 'posting', 'ledger', 'payment', 'warehouse', 'item',
  'sales', 'purchase', 'order', 'line', 'amount', 'currency', 'tax', 'dimension', 'project', 'worker',
  'batch', 'number', 'sequence', 'release', 'product', 'inventory', 'location', 'budget', 'approval', 'workflow',
  'balance', 'settlement', 'discount', 'charge', 'shipment', 'receipt', 'quality', 'asset', 'depreciation', 'bank',
];

/** Small seeded PRNG (mulberry32): the corpus must not depend on Math.random. */
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Writes `Bench0Table.AccountNum` and reads `Amount` from the class, so field-access scans find hits. */
function withFieldAccess(classXml) {
  const method = `      <Method>
        <Name>touchHotTable</Name>
        <Source><![CDATA[
    public void touchHotTable(str _account)
    {
        Bench0Table hot;
        hot.AccountNum = _account;
        info(strFmt('%1', hot.Amount));
    }
]]></Source>
      </Method>
    </Methods>`;
  return classXml.replace('    </Methods>', method);
}

function unitFiles(templates, unit) {
  const token = `Bench${unit}`;
  return templates.map(([file, folder, xml]) => {
    let content = xml.replace(/Sample(?=[A-Z])/g, token);
    if (folder === 'AxClass') content = withFieldAccess(content);
    const name = content.match(/<Name>([^<]+)<\/Name>/)[1];
    return { folder, name, content };
  });
}

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Every file of an indexed type in the real corpus, in a fixed order. */
export function loadRealTemplates(root = REAL) {
  const out = [];
  for (const pkg of fs.readdirSync(root).sort()) {
    const pkgDir = path.join(root, pkg);
    if (!fs.statSync(pkgDir).isDirectory()) continue;
    for (const model of fs.readdirSync(pkgDir).sort()) {
      for (const folder of Object.keys(REAL_FOLDERS)) {
        const dir = path.join(pkgDir, model, folder);
        if (!fs.existsSync(dir)) continue;
        for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.xml')).sort()) {
          const xml = fs.readFileSync(path.join(dir, file), 'utf8');
          out.push({ folder, type: REAL_FOLDERS[folder], name: xml.match(/<Name>([^<]+)<\/Name>/)[1], xml });
        }
      }
    }
  }
  if (out.length === 0) throw new Error(`No real metadata under ${root}.`);
  return out;
}

/**
 * Renames every object of the real corpus inside `xml` by appending `suffix`, so copies in different units are distinct
 * objects that still reference each other, static calls (`Name::method`) included. Label references (`@CETM:Name`) and
 * member names are left alone: a name is only replaced where it is not part of a longer identifier, a label id or a
 * dotted member.
 */
function renamer(names) {
  const sorted = [...new Set(names)].sort((a, b) => b.length - a.length || (a < b ? -1 : 1));
  // Not after a word character, `@` (a label file id) or `.` (a member); not before a word character or a single `:`
  // (a label id). `Name::member` (a static call or enum value) is renamed.
  const pattern = new RegExp(`(?<![\\w@.])(${sorted.map(escapeRegExp).join('|')})(?!\\w)(?!:(?!:))`, 'g');
  // `suffix` is a string, or a function of the referenced name (so a reference can point at a copy that exists).
  return (xml, suffix) => xml.replace(pattern, (_, name) => name + (typeof suffix === 'function' ? suffix(name) : suffix));
}

/** Copies per unit of each real name, the smallest over the types that share it (a form and its menu item may). */
function copiesByName(plan) {
  const perType = new Map();
  for (const { template, copy } of plan.slots) {
    if (!template) continue;
    const key = `${template.type}\0${template.name}`;
    perType.set(key, Math.max(perType.get(key) ?? 0, copy + 1));
  }
  const out = new Map();
  for (const [key, count] of perType) {
    const name = key.split('\0')[1];
    out.set(name, Math.min(out.get(name) ?? Infinity, count));
  }
  return out;
}

/** Every `<Method>` block of the real classes, renamed by the caller; padding draws from them in order. */
function methodPool(real) {
  const pool = [];
  for (const t of real) {
    if (t.folder !== 'AxClass') continue;
    for (const m of t.xml.matchAll(/[ \t]*<Method>[\s\S]*?<\/Method>\r?\n/g)) pool.push(m[0]);
  }
  return pool;
}

/** Grows the first `<Methods>` list of `xml` with real methods until the file is at least `target` bytes. */
function padTo(xml, target, pool, unit) {
  let size = Buffer.byteLength(xml);
  const at = xml.indexOf('</Methods>');
  if (size >= target || at < 0 || pool.length === 0) return xml;
  const lineStart = xml.lastIndexOf('\n', at) + 1;
  const added = [];
  for (let k = 0; size < target; k++) {
    const method = pool[(unit + k) % pool.length].replace(/<Name>[^<]*<\/Name>/, `<Name>benchPad${k}</Name>`);
    added.push(method);
    size += Buffer.byteLength(method);
  }
  return xml.slice(0, lineStart) + added.join('') + xml.slice(lineStart);
}

/**
 * What one unit holds besides its probe objects: a list of { template, copy } (a template may appear more than once)
 * and, per folder, the average file size to pad to. Without a profile: every real file once, no padding.
 */
export function planUnit(real, profile, fixtures) {
  if (!profile) return { slots: real.map((template) => ({ template, copy: 0 })), targets: {}, unsupported: [] };
  const byType = Object.entries(profile.byType ?? {}).filter(([type, v]) => type !== 'Label' && v.files > 0);
  const total = byType.reduce((sum, [, v]) => sum + v.files, 0);
  if (total === 0) throw new Error('The profile lists no object files.');
  // A unit of about 200 objects, so a type with 0.5% of the files still gets one.
  const size = profile.unitObjects ?? 200;
  const slots = [];
  const targets = {};
  const unsupported = [];
  for (const [type, v] of byType.sort(([a], [b]) => (a < b ? -1 : 1))) {
    const folder = FOLDER_OF_TYPE[type];
    const pool = real.filter((t) => t.type === type);
    const fixture = folder && FIXTURE_FOLDERS[folder] ? fixtures.find(([, f]) => f === folder) : null;
    if (pool.length === 0 && !fixture) {
      unsupported.push(type);
      continue;
    }
    const count = Math.max(1, Math.round((v.files / total) * size));
    for (let k = 0; k < count; k++) {
      if (pool.length) slots.push({ template: pool[k % pool.length], copy: Math.floor(k / pool.length) });
      else slots.push({ fixture, copy: k });
    }
    targets[folder] = v.bytes / v.files;
  }
  return { slots, targets, unsupported };
}

/** See `probe.real` in generateCorpus. Exported for tests. */
export function realProbes(plan) {
  const templates = plan.slots.filter((s) => s.template && s.copy === 0).map((s) => s.template);
  const ofType = (type) => templates.filter((t) => t.type === type);
  const out = {};
  const table = ofType('Table')[0];
  if (table) out.Table = table.name;
  const menuItems = ofType('MenuItemDisplay');
  const privileges = ofType('SecurityPrivilege');
  // find_security_path only returns paths that end at a role, so the form needs the whole chain in the plan:
  // menu item, privilege, then a role (or role extension) granting the privilege directly or through a duty.
  const roles = [...ofType('SecurityRole'), ...ofType('SecurityRoleExtension')];
  const duties = ofType('SecurityDuty');
  const refers = (obj, name) => obj.xml.includes(`<Name>${name}</Name>`);
  const granted = (priv) => roles.some((r) => refers(r, priv))
    || duties.some((d) => refers(d, priv) && roles.some((r) => refers(r, d.name)));
  const securedBy = (form) => menuItems.some((m) => m.xml.includes(`<Object>${form}</Object>`)
    && privileges.some((p) => refers(p, m.name) && granted(p.name)));
  const form = ofType('Form').find((f) => securedBy(f.name));
  if (form) out.Form = form.name;
  const classes = ofType('Class');
  const base = classes.find((c) => classes.some((o) => o !== c && new RegExp(`\\bextends\\s+${c.name}\\b`).test(o.xml)));
  if (base) out.Class = base.name;
  return out;
}

/**
 * The real-shaped objects of one unit. `tally` holds the files and bytes the unit already has per folder (its probe
 * objects): a file is padded only by what brings the folder's running average up to the profile's, so large real
 * files are not padded further and the average lands on the target rather than above it.
 */
function fillerFiles(plan, rename, pool, unit, tally) {
  return plan.slots.map(({ template, fixture, copy }) => {
    const suffix = `_B${unit}${copy ? `x${copy}` : ''}`;
    if (fixture) {
      // References point at the unit's probe objects (Bench<unit>Table exists); only the object's own name is made
      // unique, so the copy keeps a working relationship to a real table.
      const [, folder, xml] = fixture;
      const bench = xml.replace(/Sample(?=[A-Z])/g, `Bench${unit}`);
      const own = bench.match(/<Name>([^<]+)<\/Name>/)[1];
      const name = own.replace(`Bench${unit}`, `Fill${unit}x${copy}`);
      return { folder, name, content: bench.replace(`<Name>${own}</Name>`, `<Name>${name}</Name>`) };
    }
    // A reference goes to the same copy of its target when the unit has that copy, else to copy 0, which always exists:
    // a profile can plan four copies of a table but one of the EDT it uses. The object's own name keeps its own suffix.
    const refSuffix = (name) => {
      const k = copy < (plan.copies.get(name) ?? 1) ? copy : 0;
      return `_B${unit}${k ? `x${k}` : ''}`;
    };
    let content = rename(template.xml, refSuffix);
    const ownRef = template.name + refSuffix(template.name);
    if (ownRef !== template.name + suffix) {
      content = content.replace(`<Name>${ownRef}</Name>`, `<Name>${template.name}${suffix}</Name>`);
    }
    const target = plan.targets[template.folder];
    const t = (tally[template.folder] ??= { files: 0, bytes: 0 });
    if (target && PADDABLE.has(template.folder)) {
      const want = target * (t.files + 1) - t.bytes;
      content = padTo(content, want, pool, unit + copy);
    }
    t.files++;
    t.bytes += Buffer.byteLength(content);
    return { folder: template.folder, name: template.name + suffix, content };
  });
}

function labelValue(next, index) {
  const n = 2 + Math.floor(next() * 4);
  const words = [];
  for (let w = 0; w < n; w++) words.push(WORDS[Math.floor(next() * WORDS.length)]);
  words[0] = words[0][0].toUpperCase() + words[0].slice(1);
  return `${words.join(' ')} ${index}`;
}

/** Average bytes of one label row as labelFileContent writes it unpadded, its share of comment lines included. */
export const GENERATED_LABEL_ROW_BYTES = 51;

/**
 * The label file text for one (file, language); `revision` changes the values, for the one-file-change scenario.
 * `rowBytes`, when larger than the unpadded rows, lengthens each value with more words so the file averages about that
 * many bytes per label (comment lines counted in), as real label files do: their translations run longer.
 */
export function labelFileContent(fileIndex, language, count, revision = 0, rowBytes = 0) {
  const next = rng(fileIndex * 7919 + LANGUAGES.indexOf(language) * 104729 + revision * 15485863 + 1);
  const lines = [];
  let written = 0;
  for (let i = 0; i < count; i++) {
    const id = `BL${fileIndex}_${i}`;
    let value = `${labelValue(next, i)}${revision ? ` r${revision}` : ''}`;
    const comment = i % 4 === 0 ? ` ;Developer comment for ${id}` : null;
    const size = () => id.length + value.length + 2 + (comment ? comment.length + 1 : 0);
    // Pad toward the running target so short and long rows even out to the average.
    while (rowBytes && written + size() < rowBytes * (i + 1) - 4) value += ` ${WORDS[Math.floor(next() * WORDS.length)]}`;
    written += size();
    lines.push(`${id}=${value}`);
    if (comment) lines.push(comment);
  }
  return `${lines.join('\n')}\n`;
}

function packageOf(unit) {
  return `BenchPkg${Math.floor(unit / UNITS_PER_PACKAGE)}`;
}

/**
 * Generates the corpus into `root` (which must be empty or missing). Returns what the scenarios and
 * tool calls need: counts, a mid-corpus unit to query, and the file to change.
 */
export function generateCorpus(root, { objects, labels = null, profile = null }) {
  fs.mkdirSync(root, { recursive: true });
  if (fs.readdirSync(root).length > 0) throw new Error(`Corpus directory ${root} is not empty.`);
  const templates = TEMPLATES.map(([file, folder]) => [file, folder, fs.readFileSync(path.join(FIXTURES, file), 'utf8')]);
  const real = loadRealTemplates();
  const plan = planUnit(real, profile, templates);
  plan.copies = copiesByName(plan);
  const rename = renamer(real.map((t) => t.name));
  const pool = methodPool(real).map((m) => rename(m, '_Pad'));
  const perUnit = PROBE_OBJECTS_PER_UNIT + plan.slots.length;
  const units = Math.max(1, Math.ceil(objects / perUnit));
  // A fixed mtime keeps the corpus identical between runs; the change scenarios move it forward.
  const mtime = new Date('2026-01-01T00:00:00Z');
  const madeDirs = new Set();
  const write = (file, content) => {
    const dir = path.dirname(file);
    if (!madeDirs.has(dir)) {
      fs.mkdirSync(dir, { recursive: true });
      madeDirs.add(dir);
    }
    fs.writeFileSync(file, content);
    fs.utimesSync(file, mtime, mtime);
  };

  let objectFiles = 0;
  let objectBytes = 0;
  const byType = {};
  for (let unit = 0; unit < units; unit++) {
    const pkg = packageOf(unit);
    const probes = unitFiles(templates, unit);
    const tally = {};
    for (const { folder, content } of probes) {
      const t = (tally[folder] ??= { files: 0, bytes: 0 });
      t.files++;
      t.bytes += Buffer.byteLength(content);
    }
    for (const { folder, name, content } of [...probes, ...fillerFiles(plan, rename, pool, unit, tally)]) {
      write(path.join(root, pkg, pkg, folder, `${name}.xml`), content);
      const bytes = Buffer.byteLength(content);
      const type = REAL_FOLDERS[folder] ?? FOLDER_TYPES_EXTRA[folder];
      const t = (byType[type] ??= { files: 0, bytes: 0 });
      t.files++;
      t.bytes += bytes;
      objectFiles++;
      objectBytes += bytes;
    }
  }

  // With a profile and no label count, labels follow the profile: the same label bytes per byte of the object types
  // generated here (types without a template, such as SSRS reports, are not counted), in rows of the profile's average
  // size when it knows its row count.
  const generatedBytes = profile ? Object.entries(profile.byType).filter(([t]) => byType[t]).reduce((sum, [, v]) => sum + v.bytes, 0) : 0;
  const rowBytes = profile?.labelRows ? profile.labelBytes / profile.labelRows : 0;
  if (labels === null || labels === undefined) {
    if (!profile || !generatedBytes) throw new Error('generateCorpus needs a label count, or a profile to derive it from.');
    const labelBytes = profile.labelBytes * (objectBytes / generatedBytes);
    labels = Math.max(5, Math.round(labelBytes / (rowBytes || GENERATED_LABEL_ROW_BYTES)));
  }
  const perLanguage = Math.max(1, Math.ceil(labels / LANGUAGES.length));
  const labelFiles = Math.max(1, Math.ceil(perLanguage / LABELS_PER_FILE));
  let labelRows = 0;
  let labelBytes = 0;
  const labelPaths = [];
  for (let f = 0; f < labelFiles; f++) {
    const pkg = packageOf(f % units);
    const count = Math.min(LABELS_PER_FILE, perLanguage - f * LABELS_PER_FILE);
    for (const language of LANGUAGES) {
      const file = path.join(root, pkg, pkg, 'AxLabelFile', 'LabelResources', language, `BenchLabels${f}.${language}.label.txt`);
      const content = labelFileContent(f, language, count, 0, rowBytes);
      write(file, content);
      labelRows += count;
      labelBytes += Buffer.byteLength(content);
      if (language === 'en-US') labelPaths.push({ file, fileIndex: f, count, rowBytes });
    }
  }

  const mid = Math.floor(units / 2);
  return {
    root,
    units,
    objectFiles,
    labelFiles: labelFiles * LANGUAGES.length,
    labelRows,
    labelBytes,
    objectsPerUnit: perUnit,
    objectBytes,
    /** Files and bytes by indexed type, the shape `npm run bench:sdk` reports for a real SDK. */
    byType,
    profileUnsupported: plan.unsupported,
    packages: Math.ceil(units / UNITS_PER_PACKAGE),
    /** Names the tool calls query: a mid-corpus unit, so no call hits the first or last rows only. */
    probe: {
      unit: mid,
      table: `Bench${mid}Table`,
      form: `Bench${mid}Form`,
      entity: `Bench${mid}Entity`,
      role: `Bench${mid}ClerkRole`,
      package: packageOf(mid),
      hotTable: 'Bench0Table',
      /**
       * Real-shaped objects every unit holds (names without the `_B<unit>` suffix) that the hit-path probes query, each
       * chosen so the probe has something to find in this corpus: a table, a form that a menu item and a privilege in
       * the same unit secure, and a class another class in the unit extends. A type the plan cannot supply this way is
       * missing, and its probe is left out.
       */
      real: realProbes(plan),
      /** Tables in a full package, so list_objects pages stay inside it. */
      tablesPerPackage: ((byType.Table?.files ?? 0) / units) * UNITS_PER_PACKAGE,
    },
    changeTargets: {
      label: labelPaths[Math.floor(labelPaths.length / 2)],
      object: path.join(root, packageOf(mid), packageOf(mid), 'AxTable', `Bench${mid}Table.xml`),
    },
  };
}

/** Rewrites one label file with new values and one extra label, and moves its mtime forward. */
export function changeLabelFile({ file, fileIndex, count, rowBytes = 0 }, revision) {
  fs.writeFileSync(file, labelFileContent(fileIndex, 'en-US', count + 1, revision, rowBytes));
  const t = new Date(Date.UTC(2026, 1, 1) + revision * 1000);
  fs.utimesSync(file, t, t);
}

/** Adds a field to one table file and moves its mtime forward. */
export function changeObjectFile(file, revision) {
  const xml = fs.readFileSync(file, 'utf8');
  const field = `    <AxTableField i:type="AxTableFieldString">\n      <Name>BenchAdded${revision}</Name>\n    </AxTableField>\n  </Fields>`;
  fs.writeFileSync(file, xml.replace('  </Fields>', field));
  const t = new Date(Date.UTC(2026, 1, 1) + revision * 1000);
  fs.utimesSync(file, t, t);
}
