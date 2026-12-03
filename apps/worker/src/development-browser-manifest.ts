import { createHash } from 'node:crypto';
import { lstat, readdir, readFile, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const upstream = '0fbd32628b41e1de98f14b2ac178b50409cabc91';
const hash = (data: Buffer): string => createHash('sha256').update(data).digest('hex');
const trustedSandbox = join(dirname(fileURLToPath(import.meta.url)), '../../../integrations/t3-browser/sandbox');

/** Verify the complete release tree against an independently configured digest.
 * The administrator must keep this tree and the configured digest immutable. */
export async function verifyDevelopmentBrowserManifest(root: string, trustedDigest: string): Promise<boolean> {
  try {
    if (!isAbsolute(root) || !/^[0-9a-f]{64}$/.test(trustedDigest) || await realpath(root) !== root) return false;
    if (!(await lstat(root)).isDirectory()) return false;
    const manifestFile = join(root, 'manifest.json');
    const manifestInfo = await lstat(manifestFile);
    if (!manifestInfo.isFile() || manifestInfo.size > 4_000_000) return false;
    const bytes = await readFile(manifestFile);
    if (hash(bytes) !== trustedDigest) return false;
    const manifest: unknown = JSON.parse(bytes.toString('utf8'));
    if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) return false;
    const data = manifest as Record<string, unknown>;
    if (data.version !== 1 || data.upstream !== upstream || !data.files || typeof data.files !== 'object' || Array.isArray(data.files)) return false;
    const files = data.files as Record<string, unknown>;
    const expected = Object.keys(files);
    if (expected.length > 30_000 || !expected.includes('host.mjs') || !expected.includes('upstream.mjs') || !expected.includes('chromium-guard') || !expected.includes('chromium-witness.py') || !expected.includes('chromium-policy.json') || !expected.includes('attest-browser.mjs') || !expected.some((file) => file.startsWith('node_modules/playwright-core/'))) return false;
    for (const file of expected) {
      if (file === 'manifest.json' || file.startsWith('/') || file.split('/').some((part) => !part || part === '.' || part === '..') || typeof files[file] !== 'string' || !/^[0-9a-f]{64}$/.test(files[file] as string)) return false;
    }
    for (const file of ['chromium-guard', 'chromium-witness.py', 'chromium-policy.json', 'attest-browser.mjs']) {
      if (hash(await readFile(join(trustedSandbox, file))) !== files[file]) return false;
    }
    const seen = new Set<string>();
    let count = 0;
    async function visit(dir: string): Promise<boolean> {
      for (const entry of await readdir(dir)) {
        if (++count > 50_000) return false;
        const path = join(dir, entry);
        const name = relative(root, path).split(sep).join('/');
        const info = await lstat(path);
        if (info.isDirectory()) { if (!await visit(path)) return false; continue; }
        if (!info.isFile()) return false;
        if (name === 'manifest.json') continue;
        if (!Object.hasOwn(files, name) || info.size > 256_000_000 || hash(await readFile(path)) !== files[name]) return false;
        if (name === 'chromium-guard' && (info.mode & 0o111) === 0) return false;
        seen.add(name);
      }
      return true;
    }
    return await visit(root) && seen.size === expected.length;
  } catch { return false; }
}
