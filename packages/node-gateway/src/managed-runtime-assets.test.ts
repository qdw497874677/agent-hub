import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { gzipSync } from 'node:zlib';
import { createManagedRuntimeAssets } from './managed-runtime-assets.ts';

const releaseId = 'opencode-2.4.2';
const packageName = '@opencode/cli-linux-x64';
const url = 'https://registry.npmjs.org/@opencode/cli-linux-x64/-/cli-linux-x64-2.4.2.tgz';

function tar(name = 'package/bin/opencode', type = '0'): Buffer {
  const data = Buffer.from('not an executable: synthetic test payload');
  const header = Buffer.alloc(512);
  const text = (offset: number, length: number, value: string) => header.write(value, offset, length, 'ascii');
  const number = (offset: number, length: number, value: number) => text(offset, length, value.toString(8).padStart(length - 1, '0') + '\0');
  text(0, 100, name); number(100, 8, 0o755); number(108, 8, 0); number(116, 8, 0);
  number(124, 12, data.length); number(136, 12, 0); header.fill(32, 148, 156); text(156, 1, type); text(257, 6, 'ustar\0');
  number(148, 8, header.reduce((a, b) => a + b, 0));
  return gzipSync(Buffer.concat([header, data, Buffer.alloc(512 - data.length), Buffer.alloc(1024)]));
}
function fixture(bytes = tar()) {
  const root = mkdtempSync(join(tmpdir(), 'managed-runtime-test-'));
  const artifact = { packageName, url, entry: 'package/bin/opencode', integrity: `sha512-${createHash('sha512').update(bytes).digest('base64')}` };
  return { root, artifact, bytes, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}
async function settled(service: ReturnType<typeof createManagedRuntimeAssets>) {
  for (let i = 0; i < 200; i++) {
    const state = service.status();
    if (state.operation?.state !== 'installing') return state;
    await delay(5);
  }
  throw new Error('operation did not settle');
}

test('ACK, idempotence, receipt verification and no activation', async () => {
  const f = fixture(); let calls = 0;
  try {
    const service = createManagedRuntimeAssets({ root: f.root, artifactFor: (id) => id === releaseId ? f.artifact : null,
      fetch: async (input, init) => { calls++; assert.equal(input, url); assert.equal(init?.redirect, 'error'); return new Response(f.bytes); } });
    assert.equal(service.begin({ requestId: 'one', releaseId }).operation?.state, 'installing');
    assert.equal(service.begin({ requestId: 'one', releaseId }).operation?.state, 'installing');
    assert.throws(() => service.begin({ requestId: 'two', releaseId }), /managed runtime request could not be completed/);
    assert.deepEqual((await settled(service)).installed, [releaseId]);
    assert.equal(calls, 1);
    assert.equal(service.begin({ requestId: 'one', releaseId }).operation?.state, 'installed');
    const next = createManagedRuntimeAssets({ root: f.root, artifactFor: () => f.artifact });
    assert.deepEqual(next.status().installed, [releaseId]);
    assert.deepEqual(readdirSync(f.root).sort(), ['operation.json', 'requests', 'versions']);
    const bin = join(f.root, 'versions', readdirSync(join(f.root, 'versions'))[0]!, 'opencode');
    assert.equal(readFileSync(bin, 'utf8'), 'not an executable: synthetic test payload');
    writeFileSync(bin, 'corrupted');
    assert.deepEqual(next.status().installed, []);
  } finally { f.cleanup(); }
});

test('reject unsupported catalog and URLs before creating root', () => {
  const f = fixture(); const root = join(f.root, 'new');
  try {
    for (const artifact of [null, { ...f.artifact, packageName: 'evil' }, { ...f.artifact, url: 'https://example.org/x' }, { ...f.artifact, entry: '../opencode' }]) {
      const service = createManagedRuntimeAssets({ root, artifactFor: () => artifact });
      assert.throws(() => service.begin({ requestId: 'r', releaseId }), /managed runtime request could not be completed/);
    }
    const service = createManagedRuntimeAssets({ root, artifactFor: () => f.artifact });
    assert.throws(() => service.begin({ requestId: 'r', releaseId: 'opencode-2.4.2-omo-slim-3.0.8' }), /managed runtime request could not be completed/);
    assert.throws(() => service.begin({ requestId: '../x', releaseId }), /managed runtime request could not be completed/);
    assert.deepEqual(readdirSync(f.root), []);
  } finally { f.cleanup(); }
});

test('corruption fails closed, request never silently replays, explicit retry succeeds', async () => {
  const f = fixture(); let calls = 0;
  try {
    const service = createManagedRuntimeAssets({ root: f.root, artifactFor: () => f.artifact,
      fetch: async () => { calls++; return new Response(calls === 1 ? tar('package/bin/opencode', '2') : f.bytes); } });
    service.begin({ requestId: 'failed', releaseId });
    assert.equal((await settled(service)).operation?.state, 'failed');
    service.begin({ requestId: 'failed', releaseId });
    assert.equal(calls, 1);
    service.begin({ requestId: 'retry', releaseId });
    assert.deepEqual((await settled(service)).installed, [releaseId]);
    assert.equal(calls, 2);
    assert.equal(service.begin({ requestId: 'failed', releaseId }).operation?.state, 'failed');
    assert.equal(service.status().operation?.id, 'retry');
  } finally { f.cleanup(); }
});

test('verified but malicious links and traversal are rejected, and transit corruption is rejected', async () => {
  for (const bytes of [tar('package/bin/opencode', '2'), tar('package/../escape'), tar('package/bin/opencode', '1')]) {
    const f = fixture(bytes);
    try {
      const service = createManagedRuntimeAssets({ root: f.root, artifactFor: () => f.artifact, fetch: async () => new Response(bytes) });
      service.begin({ requestId: 'bad', releaseId });
      assert.equal((await settled(service)).operation?.state, 'failed');
      assert.deepEqual(service.status().installed, []);
    } finally { f.cleanup(); }
  }
  const f = fixture();
  try {
    const other = gzipSync(Buffer.concat([Buffer.from('different bytes')]));
    const service = createManagedRuntimeAssets({ root: f.root, artifactFor: () => f.artifact, fetch: async () => new Response(other) });
    service.begin({ requestId: 'bad', releaseId });
    assert.equal((await settled(service)).operation?.state, 'failed');
    assert.deepEqual(service.status().installed, []);
  } finally { f.cleanup(); }
});

test('valid but different archive fails SRI and redirected response fails', async () => {
  const f = fixture();
  try {
    const changed = Buffer.from(f.bytes); changed[4] = 1; // Gzip mtime does not affect extracted bytes.
    let calls = 0;
    const service = createManagedRuntimeAssets({ root: f.root, artifactFor: () => f.artifact,
      fetch: async () => { calls++; if (calls === 1) return new Response(changed); return Response.redirect('https://example.org/'); } });
    service.begin({ requestId: 'integrity', releaseId });
    assert.equal((await settled(service)).operation?.state, 'failed');
    service.begin({ requestId: 'redirect', releaseId });
    assert.equal((await settled(service)).operation?.state, 'failed');
    assert.deepEqual(service.status().installed, []);
  } finally { f.cleanup(); }
});

test('dead owner is accounted interrupted; retry requires reconciliation', () => {
  const f = fixture();
  try {
    mkdirSync(join(f.root, 'lock')); mkdirSync(join(f.root, 'requests')); mkdirSync(join(f.root, 'versions'));
    writeFileSync(join(f.root, 'lock', 'owner.json'), JSON.stringify({ pid: 2147483647, start: '1', operation: { id: 'old', releaseId, state: 'installing' }, stage: '.stage-00000000-0000-4000-8000-000000000000' }));
    writeFileSync(join(f.root, 'operation.json'), JSON.stringify({ id: 'old', releaseId, state: 'installing' }));
    const service = createManagedRuntimeAssets({ root: f.root, artifactFor: () => f.artifact });
    assert.equal(service.status().operation?.state, 'interrupted');
    assert.throws(() => service.begin({ requestId: 'new', releaseId }), /managed runtime request could not be completed/);
    assert.equal(service.begin({ requestId: 'old', releaseId }).operation?.state, 'interrupted');
  } finally { f.cleanup(); }
});

test('status failure before ACK leaves lock held and does not schedule the task', async () => {
  const f = fixture(); let reads = 0, calls = 0;
  try {
    const service = createManagedRuntimeAssets({ root: f.root, artifactFor: () => { if (++reads === 2) throw new Error('catalog unavailable'); return f.artifact; },
      fetch: async () => { calls++; return new Response(f.bytes); } });
    assert.throws(() => service.begin({ requestId: 'r', releaseId }), /managed runtime request could not be completed/);
    await delay(10);
    assert.equal(calls, 0);
    assert.equal(service.status().operation?.state, 'interrupted');
    assert.equal(service.begin({ requestId: 'r', releaseId }).operation?.state, 'interrupted');
    assert.throws(() => service.begin({ requestId: 'next', releaseId }), /managed runtime request could not be completed/);
    assert.equal(existsSync(join(f.root, 'lock')), true);
  } finally { f.cleanup(); }
});

test('persistence failure after publication remains interrupted and keeps lock', async () => {
  const f = fixture(); let respond!: (response: Response) => void;
  try {
    const service = createManagedRuntimeAssets({ root: f.root, artifactFor: () => f.artifact,
      fetch: async () => await new Promise<Response>((resolve) => { respond = resolve; }) });
    service.begin({ requestId: 'r', releaseId });
    await delay(5);
    rmSync(join(f.root, 'operation.json'));
    mkdirSync(join(f.root, 'operation.json'));
    respond(new Response(f.bytes));
    const state = await settled(service);
    assert.equal(state.operation?.state, 'interrupted');
    assert.deepEqual(state.installed, [releaseId]);
    assert.equal(existsSync(join(f.root, 'lock')), true);
    assert.throws(() => service.begin({ requestId: 'retry', releaseId }), /managed runtime request could not be completed/);
  } finally { f.cleanup(); }
});

test('restart accounts owner even if initial operation persistence never completed', () => {
  const f = fixture();
  try {
    mkdirSync(join(f.root, 'lock')); mkdirSync(join(f.root, 'requests')); mkdirSync(join(f.root, 'versions'));
    const stage = '.stage-00000000-0000-4000-8000-000000000000';
    mkdirSync(join(f.root, stage)); writeFileSync(join(f.root, stage, 'opencode'), 'partial');
    writeFileSync(join(f.root, 'lock', 'owner.json'), JSON.stringify({ pid: 2147483647, start: '1', operation: { id: 'old', releaseId, state: 'installing' }, stage }));
    const service = createManagedRuntimeAssets({ root: f.root, artifactFor: () => f.artifact });
    assert.equal(service.status().operation?.state, 'interrupted');
    assert.equal(existsSync(join(f.root, stage)), false);
    assert.throws(() => service.begin({ requestId: 'new', releaseId }), /managed runtime request could not be completed/);
  } finally { f.cleanup(); }
});
