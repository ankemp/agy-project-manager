import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const MAX_BUNDLE_BYTES = 10 * 1024 * 1024;
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

async function buildUi() {
  const entryPoint = path.join(rootDir, 'src/ui/app.js');
  const templatePath = path.join(rootDir, 'src/ui/template.html');
  const cssPath = path.join(rootDir, 'src/ui/styles.css');
  const distDir = path.join(rootDir, 'dist');
  const outPath = path.join(distDir, 'app.html');

  const [bundleResult, template, css] = await Promise.all([
    esbuild.build({
      entryPoints: [entryPoint],
      bundle: true,
      format: 'iife',
      minify: true,
      write: false,
      target: ['es2022'],
    }),
    fs.readFile(templatePath, 'utf8'),
    fs.readFile(cssPath, 'utf8'),
  ]);

  const jsOutput = bundleResult.outputFiles?.[0]?.text ?? '';
  if (!jsOutput) {
    throw new Error('esbuild produced empty JavaScript output');
  }

  const safeCss = css.replace(/<\/style/gi, '<\\/style');
  const safeJs = jsOutput.replace(/<\/script/gi, '<\\/script');

  if (!template.includes('/*__INLINE_CSS__*/') || !template.includes('/*__INLINE_JS__*/')) {
    throw new Error('template.html is missing /*__INLINE_CSS__*/ or /*__INLINE_JS__*/ placeholder');
  }

  const html = template
    .replace('/*__INLINE_CSS__*/', () => safeCss)
    .replace('/*__INLINE_JS__*/', () => safeJs);

  const byteSize = Buffer.byteLength(html, 'utf8');
  if (byteSize === 0 || byteSize >= MAX_BUNDLE_BYTES) {
    throw new Error(`Bundled app.html size (${byteSize} bytes) must be > 0 and < ${MAX_BUNDLE_BYTES} bytes`);
  }

  await fs.mkdir(distDir, { recursive: true });
  await fs.writeFile(outPath, html, 'utf8');
  console.log(`Built ${path.relative(rootDir, outPath)} (${byteSize} bytes)`);
}

buildUi().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
