// Build a content-addressed runtime without source-tree symlinks.
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { lstat, mkdir, readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const source = await realpath(process.env.T3_SOURCE || '');
if (!process.env.T3_REFERENCE) throw Error('T3_SOURCE and T3_REFERENCE required');
await promisify(execFile)(process.execPath, [path.join(here, 'build.mjs')], { env: process.env });
const require = createRequire(path.join(source, 'apps/server/package.json'));
const playwright = path.dirname(await realpath(require.resolve('playwright-core/package.json')));
const ws = path.join(source, 'node_modules/.pnpm/ws@8.22.0_bufferutil@4.1.0_utf-8-validate@6.0.6/node_modules/ws');
const packages = [playwright, ws];
for (const [dir, name, version, license] of [[playwright, 'playwright-core', '1.64.1', 'Apache-2.0'], [ws, 'ws', '8.22.0', 'MIT']]) {
  const pkg = JSON.parse(await readFile(path.join(dir, 'package.json')));
  if (pkg.name !== name || pkg.version !== version || pkg.license !== license) throw Error(`unexpected dependency ${name}`);
}
const digest = data => createHash('sha256').update(data).digest('hex');
async function files(dir, prefix = '') {
  const result = [];
  for (const item of (await readdir(path.join(dir, prefix), { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
    const relative = path.join(prefix, item.name);
    if (item.isSymbolicLink()) throw Error(`symlink refused: ${path.join(dir, relative)}`);
    if (item.isDirectory()) result.push(...await files(dir, relative));
    else if (item.isFile()) result.push(relative);
    else throw Error(`non-regular input: ${relative}`);
  }
  return result;
}
const packageHashes = {};
for (const dir of packages) for (const file of await files(dir)) packageHashes[`${path.basename(dir)}/${file}`] = digest(await readFile(path.join(dir, file)));
const pinPath = path.join(here, 'runtime-dependency-hashes.json');
if (process.env.INIT_RUNTIME_DEPENDENCIES === '1') await writeFile(pinPath, JSON.stringify(packageHashes, null, 2) + '\n', { flag: 'wx' });
const pinned = JSON.parse(await readFile(pinPath, 'utf8'));
if (JSON.stringify(packageHashes) !== JSON.stringify(pinned)) throw Error('runtime dependency file set or SHA mismatch');
const outputName = process.env.T3_RUNTIME_NAME || 'runtime';
if (!/^runtime(?:-[a-z0-9-]+)?$/.test(outputName)) throw Error('T3_RUNTIME_NAME must be runtime or runtime-<name>');
const runtime = path.join(here, outputName);
// Never delete or silently overwrite an existing runtime.
await mkdir(runtime);
const put = async (relative, bytes, mode = 0o644) => {
  const dst = path.join(runtime, relative);
  await mkdir(path.dirname(dst), { recursive: true });
  await writeFile(dst, bytes, { flag: 'wx', mode });
};
await put('host.mjs', await readFile(path.join(here, 'host.mjs')));
await put('policy.mjs', await readFile(path.join(here, 'policy.mjs')));
await put('upstream.mjs', await readFile(path.join(here, 'build/upstream.mjs')));
await put('licenses/T3-MIT', await readFile(path.join(here, 'LICENSE-T3')));
for (const name of ['chromium-guard', 'attest-browser.mjs', 'chromium-witness.py', 'chromium-policy.json']) {
  const src = path.join(here, '../sandbox', name);
  if (!(await lstat(src)).isFile()) throw Error(`missing regular sandbox artifact ${name}`);
  const bytes = await readFile(src);
  const required = { 'attest-browser.mjs': '65cb07cb4b74017493306afdb82801620344ed15a444aa3bce8b2366c0070086', 'chromium-policy.json': 'b444f5d5b975d0af7701724375690f4f18a8f55ff2deb8cc03ddc7d28ec6751b' };
  if (required[name] && digest(bytes) !== required[name]) throw Error(`unreviewed sandbox artifact: ${name}`);
  await put(name, bytes, name === 'chromium-guard' ? 0o755 : 0o644);
}
for (const dir of packages) for (const file of await files(dir)) await put(path.join('node_modules', path.basename(dir), file), await readFile(path.join(dir, file)));
const closure = JSON.parse(await readFile(path.join(here, 'build/closure.json')));
const packageRoots = new Set(Object.keys(closure.dependencies).map(name => {
  const prefix = name.match(/^(node_modules\/\.pnpm\/[^/]+\/node_modules\/(?:@[^/]+\/)?[^/]+)/);
  if (!prefix) throw Error(`unknown package path ${name}`);
  return prefix[1];
}));
const inventory = [];
for (const root of [...packageRoots].sort()) {
  const dir = path.join(source, root);
  const pkg = JSON.parse(await readFile(path.join(dir, 'package.json')));
  if (!pkg.license || typeof pkg.license !== 'string') throw Error(`missing package license: ${root}`);
  const licenses = (await readdir(dir)).filter(name => /^(license|notice|copying)(\.|$)/i.test(name));
  if (!licenses.some(name => /^(license|copying)(\.|$)/i.test(name))) throw Error(`missing license text: ${root}`);
  for (const name of licenses) await put(`licenses/bundled/${encodeURIComponent(pkg.name)}@${pkg.version}/${name}`, await readFile(path.join(dir, name)));
  inventory.push({ name: pkg.name, version: pkg.version, license: pkg.license });
}
await put('licenses/bundled-inventory.json', JSON.stringify(inventory, null, 2) + '\n');
const manifestFiles = {};
for (const file of await files(runtime)) manifestFiles[file] = digest(await readFile(path.join(runtime, file)));
const manifest = JSON.stringify({ version: 1, upstream: '0fbd32628b41e1de98f14b2ac178b50409cabc91', files: manifestFiles }, null, 2) + '\n';
await put('manifest.json', manifest);
console.log(`HUB_T3_BROWSER_MANIFEST_SHA256=${digest(manifest)}`);
