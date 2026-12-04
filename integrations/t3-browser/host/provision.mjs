// Offline, fixed-destination installation. Never replace or remove an existing tree.
import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';

const dir = dirname(fileURLToPath(import.meta.url));
const root = join(dir, 'runtime-c0d430bb6db317c4');
const archiveHash = 'cb7c0041f7df9243093a0e70ee951f3e3d98eeb5841f83e8c0e7c4b3a403940e';
const manifestHash = 'c0d430bb6db317c4b4f8d28642cc9b34de9a59459271f3116b317dac2bb2a3f3';
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
if (await realpath(dir) !== dir) throw new Error('Host directory must not traverse symlinks');
const archivePath = join(dir, 'packaged-runtime.json.gz');
const archiveInfo = await lstat(archivePath);
if (!archiveInfo.isFile() || archiveInfo.size > 10_000_000) throw new Error('Invalid packaged runtime archive');
const archive = await readFile(archivePath);
if (hash(archive) !== archiveHash) throw new Error('Packaged runtime archive digest mismatch');
const data = JSON.parse(gunzipSync(archive, { maxOutputLength: 32_000_000 }).toString('utf8'));
if (data?.version !== 1 || !Array.isArray(data.files) || data.files.length > 30_000) throw new Error('Invalid packaged runtime');
const files = new Map();
for (const entry of data.files) {
  if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== 'string' || typeof entry[1] !== 'string' || !/^[A-Za-z0-9@%_.+/-]+$/.test(entry[0]) || entry[0].split('/').some(part => !part || part === '.' || part === '..') || files.has(entry[0])) throw new Error('Invalid packaged runtime entry');
  const bytes = Buffer.from(entry[1], 'base64');
  if (bytes.toString('base64') !== entry[1]) throw new Error('Invalid packaged runtime encoding');
  files.set(entry[0], bytes);
}
const manifestBytes = files.get('manifest.json');
if (!manifestBytes || hash(manifestBytes) !== manifestHash) throw new Error('Packaged runtime manifest digest mismatch');
const manifest = JSON.parse(manifestBytes.toString('utf8'));
if (manifest.version !== 1 || manifest.upstream !== '0fbd32628b41e1de98f14b2ac178b50409cabc91' || !manifest.files || typeof manifest.files !== 'object' || Array.isArray(manifest.files) || Object.keys(manifest.files).length !== files.size - 1) throw new Error('Invalid packaged runtime manifest');
for (const [name, bytes] of files) if (name !== 'manifest.json' && (bytes.length > 256_000_000 || hash(bytes) !== manifest.files[name])) throw new Error(`Packaged runtime file mismatch: ${name}`);

async function verifyExisting() {
  if (!(await lstat(root)).isDirectory() || await realpath(root) !== root) throw new Error('Runtime is not a real directory');
  const seen = new Set();
  let count = 0;
  async function visit(dirPath) {
    for (const name of await readdir(dirPath)) {
      if (++count > 50_000) throw new Error('Runtime has too many entries');
      const path = join(dirPath, name), info = await lstat(path);
      if (info.isDirectory()) { await visit(path); continue; }
      const key = relative(root, path).split(sep).join('/');
      const expected = files.get(key);
      if (!info.isFile() || !expected || info.size !== expected.length || hash(await readFile(path)) !== hash(expected) || (key === 'chromium-guard' && !(info.mode & 0o111))) throw new Error(`Runtime mismatch: ${key}`);
      seen.add(key);
    }
  }
  await visit(root);
  if (seen.size !== files.size) throw new Error('Runtime is incomplete');
}

let created = false;
try { await mkdir(root, { mode: 0o755 }); created = true; }
catch (error) { if (error.code !== 'EEXIST') throw error; }
if (created) {
  // An interrupted installation remains incomplete and will fail verification on
  // the next build. Deliberately do not delete or replace it automatically.
  for (const [name, bytes] of files) {
    const path = join(root, name);
    await mkdir(dirname(path), { recursive: true, mode: 0o755 });
    await writeFile(path, bytes, { flag: 'wx', mode: name === 'chromium-guard' ? 0o755 : 0o644 });
  }
}
await verifyExisting();
console.log(`Verified packaged browser runtime at ${root}`);
