import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Finds the standard SDK (the PackagesLocalDirectory of Microsoft's packages) on a developer machine, for the
 * standard local index. The SDK may move, so it is never remembered: an explicit folder wins, else Visual Studio's
 * metadata configuration (XPPConfig) is read again on every run, and a moved SDK is found once Visual Studio points
 * at its new folder.
 *
 * scripts/bench/sdk-cost.mjs uses this module, and the rules match the Visual Studio extension (XppConfiguration.cs): with several
 * configurations it stops and lists them instead of guessing, and a reference folder that holds the custom metadata
 * folder is refused, because a scan of it would read custom code into the standard index.
 */

/** Where `index-standard` writes its index by default: per user, since every repository on the machine shares it. */
export function defaultStandardIndexPath(home: string = os.homedir()): string {
  return path.join(home, '.d365', 'standard_index.db');
}

/** One Visual Studio metadata configuration, reduced to what locating the SDK needs. Credentials are never read. */
export interface XppConfigSummary {
  /** The file name without .json, e.g. `zelesta-dev__10.0.2790.105`. */
  name: string;
  /** The application version the file name ends with, or null. */
  applicationVersion: string | null;
  /** "Folders for reference metadata" (ReferencePackagesPaths), else FrameworkDirectory. */
  referencePaths: string[];
  /** "Folder for your own custom metadata" (ModelStoreFolder), else DebugSourceFolder. */
  modelStore: string | null;
}

export interface SdkLocation {
  /** The standard packages folder to index. */
  root: string;
  /** The configuration it came from, or null for an explicit folder. */
  config: XppConfigSummary | null;
  /** How it was found, for messages: `from --packages` or `from XPPConfig <name>`. */
  note: string;
}

export interface LocateSdkOptions {
  /** An explicit packages folder; wins over XPPConfig. */
  packagesDir?: string;
  /** The XPPConfig configuration to follow when there are several (name with or without .json, any case). */
  xppConfig?: string;
  /** Custom metadata folders that must never be read (D365_CUSTOM_METADATA_DIR); the XPPConfig model store is added. */
  customDirs?: readonly string[];
}

/** The folder Visual Studio keeps metadata configurations in, or null without LOCALAPPDATA (off Windows). */
export function xppConfigDir(env: NodeJS.ProcessEnv = process.env): string | null {
  return env.LOCALAPPDATA ? path.join(env.LOCALAPPDATA, 'Microsoft', 'Dynamics365', 'XPPConfig') : null;
}

/**
 * The application version in a configuration file name: `<name>__<version>`, which Visual Studio can also write with
 * three underscores. Null when the part after the last separator is not a dotted version.
 */
export function configVersion(fileName: string): string | null {
  const match = /__+(\d+(?:\.\d+)+)$/.exec(fileName);
  return match ? match[1] : null;
}

/** Real path when it resolves, else the absolute path; lower-cased on Windows and macOS, whose file systems ignore case. */
export function canonicalPath(p: string, realpath: (p: string) => string = fs.realpathSync.native): string {
  let out: string;
  try {
    out = realpath(p);
  } catch {
    out = path.resolve(p);
  }
  return process.platform === 'win32' || process.platform === 'darwin' ? out.toLowerCase() : out;
}

/** True when `child` is `parent` or inside it; both canonical. */
export function isInsideOrSame(child: string, parent: string): boolean {
  if (child === parent) return true;
  return child.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep);
}

/** Reads one configuration file. Tolerates a UTF-8 byte order mark. */
export function readXppConfig(file: string): XppConfigSummary {
  const raw = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) as Record<string, unknown>;
  const text = (value: unknown): string | null => (typeof value === 'string' && value.trim() ? value.trim() : null);
  const refs = Array.isArray(raw.ReferencePackagesPaths)
    ? raw.ReferencePackagesPaths.map(text).filter((value): value is string => value !== null)
    : [];
  const framework = text(raw.FrameworkDirectory);
  const name = path.basename(file, '.json');
  return {
    name,
    applicationVersion: configVersion(name),
    referencePaths: refs.length ? refs : framework ? [framework] : [],
    modelStore: text(raw.ModelStoreFolder) ?? text(raw.DebugSourceFolder),
  };
}

function isDirectory(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** Throws when `root` is, holds or sits inside one of the custom folders. */
function refuseCustomOverlap(root: string, customDirs: readonly string[], hint: string): void {
  const canonicalRoot = canonicalPath(root);
  for (const custom of customDirs) {
    const canonicalCustom = canonicalPath(custom);
    if (isInsideOrSame(canonicalRoot, canonicalCustom) || isInsideOrSame(canonicalCustom, canonicalRoot)) {
      throw new Error(
        `${root} overlaps the custom metadata folder ${custom}, so the standard index would read custom code. ${hint}`
      );
    }
  }
}

/**
 * Decides which folder the standard local index reads. Throws with a message that says what to pass instead.
 * `configDir` is a parameter so the choice is testable off Windows.
 */
export function locateStandardSdk(options: LocateSdkOptions, configDir: string | null = xppConfigDir()): SdkLocation {
  const customDirs = (options.customDirs ?? []).filter((dir) => dir.trim() !== '');
  if (options.packagesDir) {
    const root = path.resolve(options.packagesDir);
    if (!isDirectory(root)) throw new Error(`--packages is not a folder: ${root}`);
    refuseCustomOverlap(root, customDirs, 'Pass the standard SDK folder (PackagesLocalDirectory), not your own models.');
    return { root, config: null, note: 'from --packages' };
  }
  if (!configDir || !isDirectory(configDir)) {
    throw new Error(
      'No Visual Studio metadata configuration found (XPPConfig). Pass the SDK folder with --packages "<...>/PackagesLocalDirectory".'
    );
  }
  const files = fs.readdirSync(configDir).filter((file) => file.toLowerCase().endsWith('.json')).sort();
  if (!files.length) throw new Error(`No configuration in ${configDir}. Pass the SDK folder with --packages.`);
  const names = files.map((file) => file.replace(/\.json$/i, ''));
  let chosen: string | undefined;
  if (options.xppConfig) {
    const wanted = options.xppConfig.toLowerCase().replace(/\.json$/, '');
    chosen = files.find((file) => file.toLowerCase().replace(/\.json$/, '') === wanted);
    if (!chosen) throw new Error(`No configuration named ${options.xppConfig}. Found: ${names.join(', ')}`);
  } else if (files.length === 1) {
    chosen = files[0];
  } else {
    throw new Error(`Several metadata configurations; pick one with --xppconfig <name>: ${names.join(', ')}`);
  }
  const config = readXppConfig(path.join(configDir, chosen));
  // A reference folder that is the custom folder or inside it is dropped; one that holds it would pull custom models
  // into the scan, so the run stops and asks for --packages instead.
  const custom = [...customDirs, ...(config.modelStore ? [config.modelStore] : [])].map((dir) => canonicalPath(dir));
  const roots = config.referencePaths.filter((ref) => !custom.some((dir) => isInsideOrSame(canonicalPath(ref), dir)));
  const holding = roots.filter((ref) => custom.some((dir) => isInsideOrSame(dir, canonicalPath(ref))));
  if (holding.length) {
    throw new Error(
      `Reference folder ${holding.join(', ')} contains the custom metadata folder, so a scan would read custom models. ` +
        'Pass the standard SDK folder with --packages.'
    );
  }
  if (!roots.length) throw new Error(`Configuration ${config.name} lists no reference metadata folder. Pass --packages.`);
  if (roots.length > 1) {
    // One index holds one packages folder: a second root would look like deletions of the first one's files.
    throw new Error(
      `Configuration ${config.name} lists ${roots.length} reference folders (${roots.join(', ')}); pick the standard SDK one with --packages.`
    );
  }
  const root = path.resolve(roots[0]);
  if (!isDirectory(root)) {
    throw new Error(
      `Configuration ${config.name} points at a folder that is not there (moved?): ${roots[0]}. ` +
        'Update "Folders for reference metadata" in Visual Studio (Extensions > Dynamics 365 > Configure Metadata), or pass --packages.'
    );
  }
  return { root, config, note: `from XPPConfig ${config.name}` };
}
