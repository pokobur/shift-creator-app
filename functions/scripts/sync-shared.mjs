import { cpSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const fnRoot = resolve(here, '..');
const appRoot = resolve(fnRoot, '..');
const sharedDir = resolve(fnRoot, 'src/_shared');

rmSync(sharedDir, { recursive: true, force: true });
mkdirSync(resolve(sharedDir, 'server'), { recursive: true });
mkdirSync(resolve(fnRoot, 'fonts'), { recursive: true });

cpSync(resolve(appRoot, 'src/domain'), resolve(sharedDir, 'domain'), { recursive: true });
cpSync(resolve(appRoot, 'src/core'), resolve(sharedDir, 'core'), { recursive: true });
cpSync(resolve(appRoot, 'src/server/xlsx.ts'), resolve(sharedDir, 'server/xlsx.ts'));
cpSync(resolve(appRoot, 'src/server/pdf.ts'), resolve(sharedDir, 'server/pdf.ts'));
cpSync(resolve(appRoot, 'fonts'), resolve(fnRoot, 'fonts'), { recursive: true });

console.log('Synced shared modules to functions/src/_shared');
