import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import { asLoginId, seedAccount } from '@agent-hub/domain';
import { inMemoryAccounts } from '@agent-hub/domain/testing';
import { createSqliteThreadDrafts } from '@agent-hub/storage-sqlite';
import { installAuth } from './auth.ts';
import { installThreadDraftRoutes } from './thread-draft-routes.ts';

const body = (text: string) => ({ text, projectId: null, workerId: null, workspaceId: null, agentId: null, model: null, options: {}, attachmentIds: [] });

test('private HTTP drafts across two clients, auth, CSRF, conflict and bounds', async () => {
  const accounts = inMemoryAccounts(() => 1_000_000);
  await seedAccount(accounts, { email: 'a@example.test', password: 'a password long', role: 'owner', displayName: 'a' });
  await seedAccount(accounts, { email: 'b@example.test', password: 'a password long', role: 'member', displayName: 'b' });
  const a = (await accounts.users.byEmail('a@example.test'))!;
  const b = (await accounts.users.byEmail('b@example.test'))!;
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys=ON; CREATE TABLE users(id TEXT PRIMARY KEY)');
  db.prepare('INSERT INTO users VALUES (?)').run(a.id);
  db.prepare('INSERT INTO users VALUES (?)').run(b.id);
  const store = createSqliteThreadDrafts(db);
  const app = new Hono();
  app.use('/api/me/thread-drafts', async (c, next) => { c.header('Cache-Control', 'no-store'); await next(); });
  app.use('/api/me/thread-drafts/*', async (c, next) => { c.header('Cache-Control', 'no-store'); await next(); });
  const { principalOf } = installAuth(app, { accounts });
  installThreadDraftRoutes(app, store, principalOf);
  function client() {
    const jar = new Map<string, string>();
    return async (path: string, method = 'GET', data?: unknown, csrf = true) => {
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      if (jar.size) headers.cookie = [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
      if (csrf && jar.has('hub_csrf')) headers['x-hub-csrf'] = jar.get('hub_csrf')!;
      const res = await app.request(`http://hub${path}`, { method, headers, ...(data === undefined ? {} : { body: JSON.stringify(data) }) });
      for (const cookie of res.headers.getSetCookie()) {
        const [name, value] = cookie.split(';')[0]!.split('=');
        if (!value || /Max-Age=0/.test(cookie)) jar.delete(name!); else jar.set(name!, value);
      }
      return { status: res.status, cache: res.headers.get('cache-control'), body: await res.json() as any };
    };
  }
  const one = client(), two = client(), other = client(), anonymous = client();
  const list = '/api/me/thread-drafts', path = `${list}/id`;
  const login = (c: ReturnType<typeof client>, email: string) => c('/api/auth/login', 'POST', { email, password: 'a password long' });
  assert.equal((await anonymous(path)).status, 401);
  assert.equal((await anonymous(path)).cache, 'no-store');
  await login(one, 'a@example.test'); await login(two, 'a@example.test'); await login(other, 'b@example.test');
  assert.equal((await one(path)).status, 404);
  assert.equal((await one(path, 'PUT', { baseRevision: 0, body: body('first') }, false)).status, 403);
  assert.equal((await one(path, 'PUT', { baseRevision: 0, body: body('first') })).body.draft.revision, 1);
  assert.equal((await other(path)).status, 404);
  assert.deepEqual((await other(list)).body.drafts, []);
  assert.equal((await other(path, 'PUT', { baseRevision: 0, body: body('other private') })).status, 200);
  assert.equal((await one(path)).body.draft.body.text, 'first');
  assert.equal((await other(path)).body.draft.body.text, 'other private');
  assert.equal((await two(path, 'PUT', { baseRevision: 1, body: body('remote') })).body.draft.revision, 2);
  const conflict = await one(path, 'PUT', { baseRevision: 1, body: body('local') });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.draft.body.text, 'remote');
  assert.equal(conflict.body.alternative.body.text, 'local');
  assert.deepEqual((await one(path, 'PUT', { baseRevision: 1, body: body('local') })).body, conflict.body);
  assert.equal((await two(path)).body.draft.alternatives.length, 1);
  for (const malformed of [{ baseRevision: -1, body: body('x') }, { baseRevision: 0, body: { ...body('x'), userId: b.id } }, { baseRevision: 0, body: { ...body('x'), options: { a: 1 } } }, { baseRevision: 0, body: body('x'), userId: b.id }]) {
    assert.equal((await one(path, 'PUT', malformed)).status, 400);
  }
  assert.equal((await one(path, 'PUT', { baseRevision: 2, body: body('x'.repeat(140000)) })).status, 413);
  assert.equal((await one(path, 'PUT', { baseRevision: 2, body: body('x'.repeat(65536)) })).body.error.code, 'limit');
  assert.equal((await one(path)).body.draft.body.text, 'remote');
  assert.equal((await one('/api/auth/logout', 'POST')).status, 200);
  assert.equal((await one(path)).status, 401);
  assert.equal((await two(path)).status, 200);
  db.close();
});

test('token principal cannot use private drafts', async () => {
  const accounts = inMemoryAccounts(() => 1_000_000);
  await seedAccount(accounts, { email: 'a@example.test', password: 'a password long', role: 'owner', displayName: 'a' });
  const user = (await accounts.users.byEmail('a@example.test'))!;
  const db = new DatabaseSync(':memory:'); db.exec('CREATE TABLE users(id TEXT PRIMARY KEY)');
  const store = createSqliteThreadDrafts(db), app = new Hono();
  installThreadDraftRoutes(app, store, () => ({ user, loginId: asLoginId('login'), via: { tokenId: 't', name: 'token', kind: 'personal', permissions: [] } }));
  for (const [path, method] of [['/api/me/thread-drafts', 'GET'], ['/api/me/thread-drafts/id', 'GET'], ['/api/me/thread-drafts/id', 'PUT']]) {
    const res = await app.request(path!, { method });
    assert.equal(res.status, 401); assert.equal(res.headers.get('cache-control'), 'no-store');
  }
  assert.deepEqual(store.list(user.id), []);
  db.close();
});
