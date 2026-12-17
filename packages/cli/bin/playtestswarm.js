#!/usr/bin/env node
// Stable launcher so `npm install` can link the bin before the TypeScript build exists.
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const main = new URL('../dist/src/main.js', import.meta.url);
if (!existsSync(fileURLToPath(main))) {
  process.stderr.write('playtestswarm: not built yet — run `npm run build` in the repository root first.\n');
  process.exit(1);
}
await import(main.href);
