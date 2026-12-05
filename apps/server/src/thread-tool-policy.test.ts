import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import type { Principal } from '@agent-hub/domain';
import { createSqliteThreadToolPolicy } from '@agent-hub/storage-sqlite';
import { installThreadToolPolicyRoutes } from './thread-tool-policy-routes.ts';

test('policy defaults, personal restriction and cluster administrator control persist independently', async () => {
  const db = new DatabaseSync(':memory:');
  const store = createSqliteThreadToolPolicy(db);
  let actor = { user: { id: 'alice', clusterAdmin: false, disabledAt: null, deletedAt: null } } as Principal;
  const app = new Hono();
  installThreadToolPolicyRoutes(app, store, () => actor);
  const request = (path: string, method = 'GET', body?: unknown, account = 'alice') => app.request(path, {
    method, headers: { 'x-hub-expected-account': account, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  const me = '/api/me/thread-tool-policy', admin = '/api/admin/thread-tool-policy';
  let response = await request(me);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await response.json(), { personal: 'inherit', globalEnabled: true, effective: true });
  assert.equal((await request(admin)).status, 403);
  assert.equal((await request(me, 'PATCH', { personal: 'disabled', userId: 'bob' })).status, 400);
  assert.equal((await request(me, 'PATCH', { personal: 'disabled' }, 'bob')).status, 403);
  assert.deepEqual(await (await request(me, 'PATCH', { personal: 'disabled' })).json(), { personal: 'disabled', globalEnabled: true, effective: false });
  actor = { ...actor, user: { ...actor.user, clusterAdmin: true } };
  assert.deepEqual(await (await request(admin, 'PATCH', { enabled: false })).json(), { enabled: false });
  assert.deepEqual(await (await request(me, 'PATCH', { personal: 'inherit' })).json(), { personal: 'inherit', globalEnabled: false, effective: false });
  assert.equal(createSqliteThreadToolPolicy(db).getGlobal(), false);
  assert.equal(createSqliteThreadToolPolicy(db).getPersonal('alice'), 'inherit');
  db.close();
});

test('streamed PATCH keeps authenticated account when body-limit replaces raw request', async () => {
  const db = new DatabaseSync(':memory:');
  const store = createSqliteThreadToolPolicy(db);
  const actor = { user: { id: 'alice', clusterAdmin: false, disabledAt: null, deletedAt: null } } as Principal;
  const app = new Hono();
  const identities = new WeakMap<Request, Principal>();
  app.use('*', async (c, next) => { identities.set(c.req.raw, actor); await next(); });
  installThreadToolPolicyRoutes(app, store, c => identities.get(c.req.raw) ?? null);
  const body = new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode('{"personal":"disabled"}')); controller.close(); } });
  const request = new Request('http://localhost/api/me/thread-tool-policy', { method: 'PATCH', headers: { 'x-hub-expected-account': 'alice', 'content-type': 'application/json' }, body, duplex: 'half' } as RequestInit);
  const response = await app.fetch(request);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { personal: 'disabled', globalEnabled: true, effective: false });
  assert.equal(store.getPersonal('alice'), 'disabled');
  db.close();
});
