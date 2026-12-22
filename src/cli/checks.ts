import fs from 'fs';

export interface CheckResult {
  name: string;
  status: 'pass' | 'warn' | 'fail';
  message: string;
}

export async function checkCustomMetadataDir(dir: string): Promise<CheckResult> {
  const name = 'gateway-custom-dir';
  try {
    fs.accessSync(dir, fs.constants.R_OK | fs.constants.X_OK);
    fs.readdirSync(dir);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code ?? 'unknown error';
    return { name, status: 'fail', message: `Custom metadata directory "${dir}" is not readable (${code}).` };
  }
  // The same walk the local index makes; the first hit is enough to show the layout is right.
  const { scanPackagesDir } = await import('../indexer/scanner.js');
  for await (const file of scanPackagesDir(dir)) {
    return {
      name,
      status: 'pass',
      message: `Readable: ${dir}; found ${file.type} ${file.name} in ${file.package}/${file.model}`,
    };
  }
  return {
    name,
    status: 'warn',
    message: `No D365 metadata XML found under "${dir}" (expected <Package>/<Model>/Ax<Type>/*.xml); the local index would be empty.`,
  };
}
