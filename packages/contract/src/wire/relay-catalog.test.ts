import { test } from 'node:test';
import assert from 'node:assert/strict';
import { serverToWorkerSchema } from './worker.ts';

test('relay catalog is keyless, hub-only, unique and round-trips', () => {
  const descriptor = { slug: 'other', name: 'Other', protocol: 'anthropic', models: [{ id: 'same' }] };
  const provider = { slug: 'main', name: 'Main', protocol: 'openai-chat', baseUrl: '/provider-relay/abcdefghijklmnop', apiKey: 'secret', models: [{ id: 'same' }], via: 'hub', relayCatalog: [descriptor] };
  const frame = { kind: 'start_session', sessionId: 's', taskId: null, agentId: 'opencode', workspaceRoot: '/tmp', origin: { kind: 'derive' }, resume: null, options: {}, startAttemptId: 'a', provider };
  assert.deepEqual(serverToWorkerSchema.parse(frame), frame);
  for (const bad of [
    { ...provider, via: 'direct' },
    { ...provider, relayCatalog: [{ ...descriptor, apiKey: 'leak' }] },
    { ...provider, relayCatalog: [{ ...descriptor, baseUrl: 'https://evil' }] },
    { ...provider, relayCatalog: [{ ...descriptor, models: [{ id: 'same', extra: { apiKey: 'leak' } }] }] },
    { ...provider, relayCatalog: [descriptor, descriptor] },
    { ...provider, relayCatalog: [{ ...descriptor, slug: 'main' }] },
    { ...provider, relayCatalog: [{ ...descriptor, slug: '../x' }] }
  ]) assert.equal(serverToWorkerSchema.safeParse({ ...frame, provider: bad }).success, false);
  const { relayCatalog: _, ...legacy } = provider;
  assert.equal(serverToWorkerSchema.safeParse({ ...frame, provider: legacy }).success, true);
});
