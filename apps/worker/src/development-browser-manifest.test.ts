import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyDevelopmentBrowserManifest } from './development-browser-manifest.ts';

test('runtime manifest is pinned, complete, and rejects tampering and links', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ahb-manifest-'));
  const digest = (value: string): string => createHash('sha256').update(value).digest('hex');
  try {
    await mkdir(join(dir, 'node_modules/playwright-core'), { recursive: true });
    const paths = ['host.mjs', 'upstream.mjs', 'chromium-guard', 'chromium-witness.py', 'chromium-policy.json', 'attest-browser.mjs', 'node_modules/playwright-core/index.mjs'];
    const files: Record<string, string> = {};
    for (const path of paths) {
      const contents = ['chromium-guard', 'chromium-witness.py', 'chromium-policy.json', 'attest-browser.mjs'].includes(path)
        ? await readFile(fileURLToPath(new URL(`../../../integrations/t3-browser/sandbox/${path}`, import.meta.url)), 'utf8') : path;
      await writeFile(join(dir, path), contents); files[path] = digest(contents);
    }
    await chmod(join(dir, 'chromium-guard'), 0o700);
    const manifest = JSON.stringify({ version: 1, upstream: '0fbd32628b41e1de98f14b2ac178b50409cabc91', files });
    await writeFile(join(dir, 'manifest.json'), manifest);
    assert.equal(await verifyDevelopmentBrowserManifest(dir, digest(manifest)), true);
    assert.equal(await verifyDevelopmentBrowserManifest(dir, '0'.repeat(64)), false);
    await writeFile(join(dir, 'host.mjs'), 'tampered');
    assert.equal(await verifyDevelopmentBrowserManifest(dir, digest(manifest)), false);
    await writeFile(join(dir, 'host.mjs'), 'host.mjs');
    await symlink('/etc/passwd', join(dir, 'extra'));
    assert.equal(await verifyDevelopmentBrowserManifest(dir, digest(manifest)), false);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
