/**
 * Deterministic synthetic PackagesLocalDirectory for the A1 benchmark.
 *
 * Each "unit" is the parser test fixtures (tests/fixtures) renamed so every `Sample*` name becomes
 * `Bench<n>*`: a table, class, form, data entity, EDT, enum, query, display menu item, privilege,
 * duty, role and role extension that reference each other the way the fixtures do. Every class also
 * reads and writes a field of the shared hot table `Bench0Table`, so `find_field_access` on it has
 * work proportional to the corpus. Labels are spread over label files of LABELS_PER_FILE rows in five
 * languages; values are drawn from a small vocabulary so substring searches match a realistic share.
 *
 * The same options always produce byte-identical files, so two runs (or a base and a head build)
 * index the same corpus.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const FIXTURES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../tests/fixtures');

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

export const OBJECTS_PER_UNIT = TEMPLATES.length;
export const LANGUAGES = ['en-US', 'de', 'fr', 'es', 'nl'];
export const LABELS_PER_FILE = 2000;
/** Units per package; a real install has a few hundred packages of very uneven size. */
const UNITS_PER_PACKAGE = 250;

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

function labelValue(next, index) {
  const n = 2 + Math.floor(next() * 4);
  const words = [];
  for (let w = 0; w < n; w++) words.push(WORDS[Math.floor(next() * WORDS.length)]);
  words[0] = words[0][0].toUpperCase() + words[0].slice(1);
  return `${words.join(' ')} ${index}`;
}

/** The label file text for one (file, language); `revision` changes the values, for the one-file-change scenario. */
export function labelFileContent(fileIndex, language, count, revision = 0) {
  const next = rng(fileIndex * 7919 + LANGUAGES.indexOf(language) * 104729 + revision * 15485863 + 1);
  const lines = [];
  for (let i = 0; i < count; i++) {
    const id = `BL${fileIndex}_${i}`;
    lines.push(`${id}=${labelValue(next, i)}${revision ? ` r${revision}` : ''}`);
    if (i % 4 === 0) lines.push(` ;Developer comment for ${id}`);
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
export function generateCorpus(root, { objects, labels }) {
  fs.mkdirSync(root, { recursive: true });
  if (fs.readdirSync(root).length > 0) throw new Error(`Corpus directory ${root} is not empty.`);
  const templates = TEMPLATES.map(([file, folder]) => [file, folder, fs.readFileSync(path.join(FIXTURES, file), 'utf8')]);
  const units = Math.max(1, Math.ceil(objects / OBJECTS_PER_UNIT));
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
  for (let unit = 0; unit < units; unit++) {
    const pkg = packageOf(unit);
    for (const { folder, name, content } of unitFiles(templates, unit)) {
      write(path.join(root, pkg, pkg, folder, `${name}.xml`), content);
      objectFiles++;
    }
  }

  const perLanguage = Math.max(1, Math.ceil(labels / LANGUAGES.length));
  const labelFiles = Math.max(1, Math.ceil(perLanguage / LABELS_PER_FILE));
  let labelRows = 0;
  const labelPaths = [];
  for (let f = 0; f < labelFiles; f++) {
    const pkg = packageOf(f % units);
    const count = Math.min(LABELS_PER_FILE, perLanguage - f * LABELS_PER_FILE);
    for (const language of LANGUAGES) {
      const file = path.join(root, pkg, pkg, 'AxLabelFile', 'LabelResources', language, `BenchLabels${f}.${language}.label.txt`);
      write(file, labelFileContent(f, language, count));
      labelRows += count;
      if (language === 'en-US') labelPaths.push({ file, fileIndex: f, count });
    }
  }

  const mid = Math.floor(units / 2);
  return {
    root,
    units,
    objectFiles,
    labelFiles: labelFiles * LANGUAGES.length,
    labelRows,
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
    },
    changeTargets: {
      label: labelPaths[Math.floor(labelPaths.length / 2)],
      object: path.join(root, packageOf(mid), packageOf(mid), 'AxTable', `Bench${mid}Table.xml`),
    },
  };
}

/** Rewrites one label file with new values and one extra label, and moves its mtime forward. */
export function changeLabelFile({ file, fileIndex, count }, revision) {
  fs.writeFileSync(file, labelFileContent(fileIndex, 'en-US', count + 1, revision));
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
