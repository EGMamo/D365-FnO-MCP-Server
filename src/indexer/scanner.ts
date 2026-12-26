import fsp from 'node:fs/promises';
import { globIterate } from 'glob';
import { logger } from '../utils/logger.js';
import { contained } from '../workspace/safety.js';

export interface ScannedFile {
  type: string;
  name: string;
  package: string;
  model: string;
  filePath: string;
  mtime: number;
  /** Bytes, from the same stat as `mtime`; undefined when the stat did not report it. */
  size?: number;
}

const AOT_FOLDERS =
  'Ax{Table,TableExtension,View,ViewExtension,Map,Service,ServiceGroup,Report,Menu,MenuExtension,MenuItemDisplayExtension,MenuItemActionExtension,MenuItemOutputExtension,WorkflowType,WorkflowApproval,WorkflowTask,WorkflowAutomatedTask,WorkflowCategory,AggregateMeasurement,AggregateDimension,KPI,FormExtension,EdtExtension,EnumExtension,DataEntityViewExtension,QueryExtension,QuerySimpleExtension,SecurityPolicy,Class,Enum,Form,Query,DataEntityView,Edt,SecurityRole,SecurityRoleExtension,SecurityDuty,SecurityDutyExtension,SecurityPrivilege,MenuItemDisplay,MenuItemAction,MenuItemOutput}';

/** The folder names above, by their lower-case spelling: the SDK spells some in another case (axsecurityprivilege, AxEDT). */
const CANONICAL_FOLDER = new Map(
  AOT_FOLDERS.slice('Ax{'.length, -1).split(',').map((name) => [`ax${name.toLowerCase()}`, `Ax${name}`])
);

// Map AOT folder names to canonical type names used throughout the codebase
const FOLDER_TO_TYPE: Record<string, string> = {
  AxTable: 'Table',
  AxClass: 'Class',
  AxEnum: 'Enum',
  AxForm: 'Form',
  AxQuery: 'Query',
  AxDataEntityViewExtension: 'DataEntityExtension',
  // Query extensions are saved under AxQuerySimpleExtension.
  AxQuerySimpleExtension: 'QueryExtension',
  AxSecurityPolicy: 'SecurityPolicy',
  AxDataEntityView: 'DataEntity',  // Note: folder is DataEntityView, type is DataEntity
  AxEdt: 'Edt',
  AxSecurityRole: 'SecurityRole',
  AxSecurityRoleExtension: 'SecurityRoleExtension',
  AxSecurityDuty: 'SecurityDuty',
  AxSecurityDutyExtension: 'SecurityDutyExtension',
  AxSecurityPrivilege: 'SecurityPrivilege',
  AxMenuItemDisplay: 'MenuItemDisplay',
  AxMenuItemAction: 'MenuItemAction',
  AxMenuItemOutput: 'MenuItemOutput',
  AxLabelFile: 'Label',
};

export interface ScanOptions {
  /**
   * Skip files whose real path, with every link and junction resolved, is outside `dir`. For a tree the user
   * does not fully control (a checked-out branch, an ISV repository): a link in it must not get a file from
   * elsewhere on the machine read into the index.
   */
  confined?: boolean;
  /**
   * Label languages to yield, as label file names spell them (en-US, de); compared ignoring case. Label files in
   * other languages are skipped. Unset, empty or `['*']` yields every language. Object files are never filtered.
   */
  labelLanguages?: readonly string[];
}

/** The language filter of `labelLanguages`, or null when every language is kept. */
function labelLanguageFilter(languages: readonly string[] | undefined): ((filePath: string) => boolean) | null {
  if (!languages || languages.length === 0 || languages.includes('*')) return null;
  const wanted = new Set(languages.map((language) => language.toLowerCase()));
  return (filePath) => wanted.has(parseLabelFileName(filePath).language.toLowerCase());
}

/**
 * Yields every AOT object and label file under `dir`.
 *
 * AOT files sit at a fixed depth below PackagesLocalDirectory
 * (`<Package>/<Model>/Ax<Type>/<Name>.xml`), so the walk only reads those
 * levels and never descends into `bin/`, `XppMetadata/` or other build output,
 * which holds most of the files on a real install. When `dir` is not a
 * packages root (a single package or model folder, say) nothing matches at
 * that depth and the whole tree is searched instead.
 */
export async function* scanPackagesDir(dir: string, options: ScanOptions = {}): AsyncGenerator<ScannedFile> {
  let realRoot: string | null = null;
  if (options.confined) {
    try {
      realRoot = await fsp.realpath(dir);
    } catch {
      return;
    }
  }
  const keepLabel = labelLanguageFilter(options.labelLanguages);
  let found = 0;
  for await (const file of scanAt(dir, '*/*/', realRoot)) {
    found++;
    if (keepLabel && file.type === 'Label' && !keepLabel(file.filePath)) continue;
    yield file;
  }
  if (found > 0) return;
  for await (const file of scanAt(dir, '**/', realRoot)) {
    if (keepLabel && file.type === 'Label' && !keepLabel(file.filePath)) continue;
    yield file;
  }
}

/** Whether the file's real path stays inside the real root; a link that cannot be resolved does not. */
async function isInside(realRoot: string, filePath: string): Promise<boolean> {
  try {
    return contained(realRoot, await fsp.realpath(filePath));
  } catch {
    return false;
  }
}

async function* scanAt(dir: string, prefix: string, realRoot: string | null): AsyncGenerator<ScannedFile> {
  // The folder goes in as cwd, not into the pattern: a folder name with glob syntax ([x], {a,b}, +(x)) would
  // otherwise be read as a pattern and match nothing, with no error.
  // Letter case is ignored on every platform, as Windows (where the SDK is made) and macOS do by themselves. The
  // standard SDK spells thousands of its folders and files another way: axsecurityprivilege, axsecurityduty, AxEDT,
  // axMap, AxlabelFile, .Label.txt. A case-sensitive walk on Linux leaves all of those out, with no error.
  const files = globIterate([
    `${prefix}${AOT_FOLDERS}/*.xml`,
    `${prefix}AxLabelFile/LabelResources/*/*.label.txt`
  ], { cwd: dir, windowsPathsNoEscape: true, stat: true, withFileTypes: true, nocase: true });

  for await (const file of files) {
    const filePath = file.fullpath();
    const mtime = file.mtimeMs;
    // A match can disappear while glob is walking a packages tree being updated.
    if (mtime === undefined) continue;
    if (realRoot !== null && !(await isInside(realRoot, filePath))) {
      logger.debug('Skipped a file whose real path is outside the scanned folder', { filePath });
      continue;
    }

    // Extract info from path
    // Format: .../PackagesLocalDirectory/PackageName/ModelName/Type/Name.xml
    const parts = filePath.split(/\/|\\/);
    
    let type = '';
    let name = '';
    let pkg = '';
    let model = '';

    if (/\.xml$/i.test(filePath)) {
      const fileName = parts[parts.length - 1];
      const typeDir = parts[parts.length - 2];
      model = parts[parts.length - 3];
      pkg = parts[parts.length - 4];

      name = fileName.replace(/\.xml$/i, '');
      const folder = CANONICAL_FOLDER.get(typeDir.toLowerCase()) ?? typeDir;
      type = FOLDER_TO_TYPE[folder] ?? folder.replace('Ax', '');
    } else if (/\.label\.txt$/i.test(filePath)) {
      // Format: .../PackageName/ModelName/AxLabelFile/LabelResources/<language>/<LabelFileId>.<language>.label.txt
      const fileName = parts[parts.length - 1];
      model = parts[parts.length - 5];
      pkg = parts[parts.length - 6];

      name = fileName.replace(/\.label\.txt$/i, '');
      type = 'Label';
    }

    yield {
      type,
      name,
      package: pkg,
      model,
      filePath,
      mtime,
      size: file.size,
    };
  }
}

/** What decides a type+name collision: the file's package, model and path. */
export type CollisionCandidate = Pick<ScannedFile, 'package' | 'model' | 'filePath'>;

const ordinal = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * The collision rule. When two files declare the same type and name, the index keeps one, chosen independently of the
 * order the folder walk yields them in: the lowest package name wins, then the lowest model name, then the lowest file
 * path. Names compare case-insensitively (as D365 and Windows do), in ordinal (code unit) order rather than a locale's,
 * so every machine agrees; names equal apart from case fall back to a case-sensitive comparison.
 * Negative when `a` wins, positive when `b` wins, 0 only for the same file.
 */
export function compareCollisionCandidates(a: CollisionCandidate, b: CollisionCandidate): number {
  for (const [x, y] of [
    [a.package, b.package],
    [a.model, b.model],
    [a.filePath, b.filePath],
  ] as const) {
    const folded = ordinal(x.toLowerCase(), y.toLowerCase());
    if (folded !== 0) return folded;
  }
  return ordinal(a.package, b.package) || ordinal(a.model, b.model) || ordinal(a.filePath, b.filePath);
}

export interface LabelFileName {
  /** The label file id that `@<LabelFileId>:<LabelId>` references name. */
  labelFileId: string;
  language: string;
}

/** Splits `<LabelFileId>.<language>.label.txt` (for example `SYS.en-US.label.txt`). */
export function parseLabelFileName(filePath: string): LabelFileName {
  const base = (filePath.split(/[\\/]/).pop() ?? '').replace(/\.label\.txt$/i, '');
  const dot = base.indexOf('.');
  if (dot <= 0) return { labelFileId: base, language: 'en-US' };
  return { labelFileId: base.slice(0, dot), language: base.slice(dot + 1) || 'en-US' };
}
