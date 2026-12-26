import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { parseXml, type XmlElement } from '../workspace/xml.js';

/**
 * Checks that a packages folder holds only standard code before the standard local index reads it, and lists every
 * input package for the index's provenance. Client custom code must never reach this index: it is kept apart from
 * the custom-code local index so either can be rebuilt, shared or deleted alone.
 *
 * A package passes when every model descriptor in it names an allowed publisher (Microsoft by default) and neither
 * the package nor a model starts with one of the team's private object prefixes. A package folder with AOT folders
 * but no descriptor is refused, because nothing says whose code it is. Folders with neither (bin, Plugins, ...) are
 * build output the indexer never reads.
 */

/** Publishers Microsoft's own packages name in their descriptors (compared ignoring case). */
export const MICROSOFT_PUBLISHERS: readonly string[] = ['Microsoft', 'Microsoft Corporation'];

export interface StandardModel {
  name: string;
  publisher: string;
  /** The descriptor's layer number (0 = SYS), or null when it names none. */
  layer: number | null;
}

export interface StandardPackage {
  name: string;
  models: StandardModel[];
}

export interface StandardSdkInventory {
  packages: StandardPackage[];
  /** Folders under the root with no descriptor and no AOT folders: build output, never indexed. */
  ignoredFolders: string[];
}

export interface InspectOptions {
  /** Object-name prefixes of the team's own code (D365_GATEWAY_PRIVATE_PREFIXES). */
  privatePrefixes?: readonly string[];
  /** Publishers allowed besides Microsoft's, e.g. an ISV solution the team licenses. */
  extraPublishers?: readonly string[];
}

function childText(root: XmlElement, name: string): string | null {
  const node = root.children.find((child) => child.name === name && child.children.length === 0);
  const text = node?.text.trim();
  return text ? text : null;
}

function readDescriptor(file: string): StandardModel & { displayName: string | null } {
  const document = parseXml(fs.readFileSync(file), file);
  if (document.root.name !== 'AxModelInfo') throw new Error(`${file} is not a model descriptor (AxModelInfo)`);
  const layer = childText(document.root, 'Layer');
  return {
    name: childText(document.root, 'Name') ?? path.basename(file, path.extname(file)),
    publisher: childText(document.root, 'Publisher') ?? '',
    layer: layer !== null && /^\d+$/.test(layer) ? Number(layer) : null,
    displayName: childText(document.root, 'DisplayName'),
  };
}

function subfolders(dir: string): string[] {
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b, 'en'));
}

/** The model folders of a package that hold AOT folders (`<Package>/<Model>/Ax*`): the ones the indexer reads. */
function codeFolders(packageDir: string): string[] {
  return subfolders(packageDir).filter((model) => {
    try {
      return subfolders(path.join(packageDir, model)).some((name) => /^Ax/i.test(name));
    } catch {
      // An unreadable folder is not indexed either.
      return false;
    }
  });
}

/** Inspects `root` and returns its packages, or throws naming every package that is not standard code. */
export function inspectStandardSdk(root: string, options: InspectOptions = {}): StandardSdkInventory {
  const allowed = new Set([...MICROSOFT_PUBLISHERS, ...(options.extraPublishers ?? [])].map((p) => p.trim().toLowerCase()));
  const prefixes = (options.privatePrefixes ?? []).map((p) => p.trim()).filter(Boolean);
  const isPrivate = (name: string): string | undefined =>
    prefixes.find((prefix) => name.toLowerCase().startsWith(prefix.toLowerCase()));

  const packages: StandardPackage[] = [];
  const ignoredFolders: string[] = [];
  const problems: string[] = [];
  for (const name of subfolders(root)) {
    const packageDir = path.join(root, name);
    const descriptorDir = subfolders(packageDir).find((child) => child.toLowerCase() === 'descriptor');
    const descriptors = descriptorDir
      ? fs.readdirSync(path.join(packageDir, descriptorDir)).filter((file) => /\.xml$/i.test(file)).sort()
      : [];
    const withCode = codeFolders(packageDir);
    if (descriptors.length === 0) {
      if (withCode.length > 0) problems.push(`${name}: has AOT folders but no model descriptor, so its publisher is unknown`);
      else ignoredFolders.push(name);
      continue;
    }
    const prefix = isPrivate(name);
    if (prefix) problems.push(`${name}: package name starts with the private prefix ${prefix}`);
    const models: StandardModel[] = [];
    // Model folder names a descriptor of this package vouches for: its Name, or its DisplayName (the SDK names some
    // folders that way, e.g. "Electronic Reporting Application Suite Integration").
    const vouched = new Set<string>();
    for (const file of descriptors) {
      let model: ReturnType<typeof readDescriptor>;
      try {
        model = readDescriptor(path.join(packageDir, descriptorDir!, file));
      } catch (err) {
        problems.push(`${name}/${file}: unreadable descriptor (${err instanceof Error ? err.message : String(err)})`);
        continue;
      }
      if (!allowed.has(model.publisher.trim().toLowerCase())) {
        problems.push(`${name}/${model.name}: publisher "${model.publisher || '(none)'}" is not Microsoft`);
      }
      const modelPrefix = isPrivate(model.name);
      if (modelPrefix) problems.push(`${name}/${model.name}: model name starts with the private prefix ${modelPrefix}`);
      vouched.add(model.name.toLowerCase());
      if (model.displayName) vouched.add(model.displayName.toLowerCase());
      models.push({ name: model.name, publisher: model.publisher, layer: model.layer });
    }
    // Every folder the indexer would read must belong to a checked model: a valid descriptor must not carry an
    // unchecked model folder beside it into the index.
    for (const folder of withCode) {
      if (!vouched.has(folder.toLowerCase())) problems.push(`${name}/${folder}: has AOT folders but no model descriptor in ${name}/Descriptor names it`);
      const folderPrefix = isPrivate(folder);
      if (folderPrefix) problems.push(`${name}/${folder}: model folder starts with the private prefix ${folderPrefix}`);
    }
    packages.push({ name, models });
  }
  if (problems.length > 0) {
    const shown = problems.slice(0, 20);
    const more = problems.length > shown.length ? ` (and ${problems.length - shown.length} more)` : '';
    throw new Error(
      `${root} does not look like the standard SDK alone; the standard local index never reads custom code. ` +
        `Refused: ${shown.join('; ')}${more}. Point --packages at Microsoft's PackagesLocalDirectory, ` +
        'or name a licensed third-party publisher with --allow-publisher.'
    );
  }
  if (packages.length === 0) throw new Error(`${root} holds no packages with a model descriptor; is it a PackagesLocalDirectory?`);
  return { packages, ignoredFolders };
}

/** The file next to a standard local index that records where its SDK is: kept out of the index, which agents can read. */
export function standardIndexSourceFile(dbPath: string): string {
  return `${dbPath}.source.json`;
}

export const StandardIndexSourceSchema = z
  .object({
    kind: z.literal('standard-local-index'),
    packagesDir: z.string().min(1),
    applicationVersion: z.string().nullable(),
    storeRawXml: z.boolean(),
    labelLanguages: z.array(z.string()),
    builtAt: z.string(),
  })
  .strict();
export type StandardIndexSource = z.infer<typeof StandardIndexSourceSchema>;

/** The source file of a standard local index, or null when there is none (a copied hosted bundle) or it is invalid. */
export function readStandardIndexSource(dbPath: string): StandardIndexSource | null {
  let text: string;
  try {
    text = fs.readFileSync(standardIndexSourceFile(dbPath), 'utf8');
  } catch {
    return null;
  }
  try {
    const parsed = StandardIndexSourceSchema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
