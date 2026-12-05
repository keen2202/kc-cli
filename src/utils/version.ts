import { readFileSync } from 'node:fs';

function readVersion(): string {
  try {
    const manifest = new URL('../../package.json', import.meta.url);
    const pkg = JSON.parse(readFileSync(manifest, 'utf-8'));
    return pkg.version;
  } catch {
    return '0.0.0';
  }
}

export const VERSION = readVersion();
