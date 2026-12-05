import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import type { Principal } from '@agent-hub/domain';
import { createSqliteThreadToolPolicy } from '@agent-hub/storage-sqlite';
import { openSqliteStore } from '@agent-hub/storage-sqlite';
import { asLoginId, asUserId } from '@agent-hub/domain';
import { installThreadToolPolicyRoutes } from './thread-tool-policy-routes.ts';

async function setup() {
  const db = openSqliteStore(':memory:');
  const user = { id: asUserId('alice'), email: 'alice@example.test', displayName: 'Alice', role: 'owner' as const, passwordHash: null, emailVerifiedAt: 1, disabledAt: null, deletedAt: null, createdAt: 1, teamId: null, clusterAdmin: true };
  await db.users.save(user);
  await db.logins.save({ id: asLoginId('login'), userId: user.id, tokenHash: 'hash', method: 'password', userAgent: null, ip: null, createdAt: 1, lastSeenAt: 1, expiresAt: Date.now()+60000 });
  return { db, actor: { user, loginId: asLoginId('login') } satisfies Principal };
}

test('policy defaults, personal restriction and cluster administrator control persist independently', async () => {
  const setupResult = await setup(), db = setupResult.db;
  const store = createSqliteThreadToolPolicy(db.db);
  let actor: Principal = { ...setupResult.actor, user: { ...setupResult.actor.user, clusterAdmin: false } };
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
  assert.equal(createSqliteThreadToolPolicy(db.db).getGlobal(), false);
  assert.equal(createSqliteThreadToolPolicy(db.db).getPersonal('alice'), 'inherit');
  db.close();
});

test('streamed PATCH keeps authenticated account when body-limit replaces raw request', async () => {
  const setupResult = await setup(), db = setupResult.db;
  const store = createSqliteThreadToolPolicy(db.db);
  const actor = setupResult.actor;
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

test('streamed body cannot commit after account, login or administrator is revoked', async t => {
  const { db, actor } = await setup(); t.after(() => db.close());
  const store = createSqliteThreadToolPolicy(db.db), app = new Hono();
  let authenticated!: () => void;
  installThreadToolPolicyRoutes(app, store, () => { authenticated(); return actor; });
  const streamed = async (path: string, json: string, revoke: () => void) => {
    let release!: () => void, started!: () => void;
    const ready = new Promise<void>(r => { started = r; });
    const guarded = new Promise<void>(r => { authenticated = r; });
    const gate = new Promise<void>(r => { release = r; });
    const body = new ReadableStream({ async start(controller) { started(); await gate; controller.enqueue(new TextEncoder().encode(json)); controller.close(); } });
    const request = new Request(`http://localhost${path}`, { method: 'PATCH', headers: { 'x-hub-expected-account': 'alice', 'content-type': 'application/json' }, body, duplex: 'half' } as RequestInit);
    const pending = app.fetch(request); await ready; await guarded; revoke(); release();
    const response = await pending; assert.equal(response.headers.get('cache-control'), 'no-store'); return response;
  };
  const admin = '/api/admin/thread-tool-policy', me = '/api/me/thread-tool-policy';
  assert.equal((await streamed(admin, '{"enabled":false}', () => { db.db.prepare('UPDATE users SET hub_admin=0 WHERE id=?').run('alice'); })).status, 403);
  assert.equal(store.getGlobal(), true);
  db.db.prepare('UPDATE users SET hub_admin=1 WHERE id=?').run('alice');
  assert.equal((await streamed(me, '{"personal":"disabled"}', () => { db.db.prepare('UPDATE users SET disabled_at=1 WHERE id=?').run('alice'); })).status, 403);
  assert.equal(store.getPersonal('alice'), 'inherit');
  db.db.prepare('UPDATE users SET disabled_at=NULL WHERE id=?').run('alice');
  assert.equal((await streamed(me, '{"personal":"disabled"}', () => { db.db.prepare('DELETE FROM logins WHERE id=?').run('login'); })).status, 403);
  assert.equal(store.getPersonal('alice'), 'inherit');
});
