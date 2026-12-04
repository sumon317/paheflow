import { build } from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const outFile = path.join(rootDir, 'dist', 'server', 'server.mjs');

fs.mkdirSync(path.dirname(outFile), { recursive: true });

await build({
  entryPoints: [path.join(rootDir, 'server.ts')],
  outfile: outFile,
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  external: ['vite', 'node:sqlite'],
  banner: {
    js: "import { createRequire as __paheflowCreateRequire } from 'node:module'; const require = __paheflowCreateRequire(import.meta.url);",
  },
});

console.log(`Bundled PaheFlow server -> ${outFile}`);
