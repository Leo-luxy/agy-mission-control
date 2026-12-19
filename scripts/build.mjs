import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, '..');
const distDir = join(rootDir, 'dist');
mkdirSync(distDir, { recursive: true });

await esbuild.build({
  entryPoints: [join(rootDir, 'src', 'server.mjs')],
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'cjs',
  define: {
    'import.meta.url': '""',
  },
  outfile: join(distDir, 'server.cjs'),
});

const uiBundle = await esbuild.build({
  entryPoints: [join(rootDir, 'src', 'ui', 'app.ts')],
  bundle: true,
  platform: 'browser',
  target: 'es2022',
  format: 'esm',
  minify: true,
  charset: 'utf8',
  write: false,
});

const jsCode = uiBundle.outputFiles[0].text;
const cssCode = readFileSync(join(rootDir, 'src', 'ui', 'styles.css'), 'utf-8');
const template = readFileSync(join(rootDir, 'src', 'ui', 'template.html'), 'utf-8');

const finalHtml = template
  .replace('__INLINE_CSS__', () => cssCode)
  .replace('__INLINE_JS__', () => jsCode);

writeFileSync(join(distDir, 'app.html'), finalHtml, 'utf-8');

console.log(
  `[build] mission-control built: server.cjs (${Buffer.byteLength(
    readFileSync(join(distDir, 'server.cjs'))
  )} B), app.html (${Buffer.byteLength(finalHtml, 'utf-8')} B)`
);
