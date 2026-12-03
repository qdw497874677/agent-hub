// Standalone build; run from the repository root with installed workspace dependencies.
import { readFile, writeFile } from 'node:fs/promises';
import { compile } from '@tailwindcss/node';
import { build } from 'esbuild';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
const require = createRequire(import.meta.url);
const dir = dirname(fileURLToPath(import.meta.url));
const tailwind = join(dirname(require.resolve('tailwindcss')), '../index.css');
const source = (await Promise.all(['ServerBrowserSurface.tsx', 'entry.tsx'].map(file => readFile(join(dir, file), 'utf8')))).join('\n');
const candidates = [...new Set(source.match(/[A-Za-z0-9_:./%\[\]-]+/g) ?? [])];
const compiler = await compile(await readFile(tailwind, 'utf8'), {base: dir});
const css = compiler.build(candidates) + `\n:host{--color-background:#fff;--color-border:#d7dbe0;--color-muted-foreground:#606976;--color-primary:#276bea;color:#1f2933;font-family:system-ui,sans-serif} button,input,select{font:inherit} button{border:1px solid #bbc3ce;border-radius:5px;padding:6px 10px;background:#fff;color:#202b38;min-height:36px}button:disabled{opacity:.5} input,select{border:1px solid #bbc3ce;border-radius:5px;padding:7px}`;
const result = await build({ entryPoints: [join(dir, 'entry.tsx')], bundle: true, platform: 'browser', format: 'esm', target: 'es2022', outfile: join(dir, 'module.js'), metafile: true, write: false, plugins: [{name:'inline-css', setup(build) { build.onResolve({filter:/viewer\.css\?inline$/}, () => ({path:'viewer',namespace:'viewer-css'})); build.onLoad({filter:/.*/,namespace:'viewer-css'}, () => ({contents:css,loader:'text'})); }}] });

// Use bytes actually present in the output, not the whole dependency tree. Tailwind
// generates the inlined stylesheet outside esbuild, so account for it separately.
const output = Object.values(result.metafile.outputs)[0];
if (!output || result.outputFiles.length !== 1 || output.imports.some(item => item.external)) throw new Error('Expected one self-contained viewer bundle');
async function packageAt(file) {
  let current = dirname(resolve(file));
  while (true) {
    try {
      const pkg = JSON.parse(await readFile(join(current, 'package.json'), 'utf8'));
      if (!pkg.name || !pkg.version || !pkg.license) throw new Error(`Incomplete package metadata: ${current}`);
      return { directory: current, name: pkg.name, version: pkg.version, license: pkg.license };
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    const parent = dirname(current);
    if (parent === current) throw new Error(`No package metadata for ${file}`);
    current = parent;
  }
}
const packages = new Map();
for (const [input, contribution] of Object.entries(output.inputs)) {
  if (!contribution.bytesInOutput || !input.includes('node_modules/')) continue;
  const pkg = await packageAt(input);
  packages.set(`${pkg.name}@${pkg.version}`, pkg);
}
const tailwindPkg = await packageAt(tailwind);
packages.set(`${tailwindPkg.name}@${tailwindPkg.version}`, tailwindPkg);
const notices = [`T3 Code (adapted source), pinned commit 0fbd32628b41e1de98f14b2ac178b50409cabc91\n${(await readFile(join(dir, 'LICENSE'), 'utf8')).trim()}`];
for (const pkg of [...packages.values()].sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version))) {
  // Refuse unknown terms rather than silently distributing without review.
  if (pkg.license !== 'MIT') throw new Error(`Review required for ${pkg.name}@${pkg.version}: ${pkg.license}`);
  const license = await readFile(join(pkg.directory, 'LICENSE'), 'utf8');
  let notice = '';
  try { notice = `\n\n${(await readFile(join(pkg.directory, 'NOTICE'), 'utf8')).trim()}`; }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  notices.push(`${pkg.name}@${pkg.version} (${pkg.license})${pkg.name === 'tailwindcss' ? ' — generated stylesheet' : ''}\n${license.trim()}${notice}`);
}
const text = notices.join('\n\n---\n\n');
if (text.includes('*/')) throw new Error('License text cannot be safely embedded in a JS comment');
await writeFile(join(dir, 'module.js'), `/*!\nBundled software notices; retained for distribution.\n\n${text}\n*/\n${result.outputFiles[0].text}`);
console.log('Built integrations/t3-browser/viewer/module.js (no additional assets)');
console.log('Bundled package licenses:');
for (const pkg of [...packages.values()].sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version))) console.log(`  ${pkg.name}@${pkg.version}: ${pkg.license}${pkg.name === 'tailwindcss' ? ' (generated CSS)' : ''}`);
