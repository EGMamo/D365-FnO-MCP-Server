import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * CI, the deploy and release workflows and the Docker image pin Node to a minor (for example 26.15), because
 * `node:sqlite` still changes between minors. When one place moves (Dependabot bumps the Dockerfile's base
 * image, say), every other place for that major must move with it, or CI tests a runtime nothing ships.
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (file: string) => fs.readFileSync(path.join(root, file), 'utf8');

interface Pin {
  file: string;
  value: string;
}

function workflowPins(): Pin[] {
  const dir = path.join(root, '.github', 'workflows');
  return fs.readdirSync(dir)
    .filter((name) => /\.ya?ml$/.test(name))
    .flatMap((name) => {
      const file = `.github/workflows/${name}`;
      const text = read(file);
      const pins: Pin[] = [];
      for (const match of text.matchAll(/node-version:\s*['"]?([^'"\s#]+)/g)) {
        if (!match[1].startsWith('${{')) pins.push({ file, value: match[1] });
      }
      // The build matrix: `node: ['26.15']` and `node: '24.24'` under include.
      for (const match of text.matchAll(/^\s+node:\s*\[([^\]]*)\]/gm)) {
        for (const item of match[1].split(',')) pins.push({ file, value: item.trim().replace(/['"]/g, '') });
      }
      for (const match of text.matchAll(/^\s+node:\s*['"]([^'"]+)['"]\s*$/gm)) pins.push({ file, value: match[1] });
      return pins;
    });
}

function dockerPins(): Pin[] {
  return [...read('Dockerfile').matchAll(/^FROM node:([^\s@]+)/gm)].map((match) => ({
    file: 'Dockerfile',
    value: match[1].replace(/-slim$|-alpine$/, ''),
  }));
}

describe('Node runtime pins', () => {
  const pins = [...workflowPins(), ...dockerPins()];

  it('finds the pins it guards', () => {
    expect(pins.some((pin) => pin.file === 'Dockerfile')).toBe(true);
    expect(pins.some((pin) => pin.file.endsWith('ci.yml'))).toBe(true);
    expect(pins.length).toBeGreaterThanOrEqual(8);
  });

  it('pins every Node to a major.minor', () => {
    const loose = pins.filter((pin) => !/^\d+\.\d+$/.test(pin.value));
    expect(loose).toEqual([]);
  });

  it('uses one minor per major everywhere', () => {
    const byMajor = new Map<string, Set<string>>();
    for (const pin of pins) {
      const major = pin.value.split('.')[0];
      byMajor.set(major, (byMajor.get(major) ?? new Set()).add(pin.value));
    }
    const split = [...byMajor].filter(([, values]) => values.size > 1).map(([major, values]) => `${major}: ${[...values].join(', ')}`);
    expect(split, `Move every Node pin for a major together: ${split.join('; ')}`).toEqual([]);
  });

  it('keeps the lowest pinned major at the engines minimum', () => {
    const engines = JSON.parse(read('package.json')).engines.node as string;
    const minimum = Number(/(\d+)/.exec(engines)?.[1]);
    const lowest = Math.min(...pins.map((pin) => Number(pin.value.split('.')[0])));
    expect(lowest).toBe(minimum);
  });
});
