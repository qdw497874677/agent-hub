import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import { asLoginId, seedAccount } from '@agent-hub/domain';
import { inMemoryAccounts } from '@agent-hub/domain/testing';
import { createSqliteModelFavorites, MODEL_FAVORITES_LIMIT } from '@agent-hub/storage-sqlite';
import { installAuth } from './auth.ts';
import { installModelFavoritesRoutes } from './model-favorites-routes.ts';

test('account favorites across clients: isolation, CSRF, logout, validation and capacity', async () => {
  const accounts = inMemoryAccounts(() => 1_000_000);
  await seedAccount(accounts, { email: 'a@example.test', password: 'a password long', role: 'owner', displayName: 'a' });
  await seedAccount(accounts, { email: 'b@example.test', password: 'a password long', role: 'member', displayName: 'b' });
  const a = (await accounts.users.byEmail('a@example.test'))!;
  const b = (await accounts.users.byEmail('b@example.test'))!;
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON; CREATE TABLE users (id TEXT PRIMARY KEY)');
  db.prepare('INSERT INTO users VALUES (?)').run(a.id);
  db.prepare('INSERT INTO users VALUES (?)').run(b.id);
  const store = createSqliteModelFavorites(db);
  const app = new Hono();
  app.use('/api/me/model-favorites', async (c, next) => { c.header('Cache-Control', 'no-store'); await next(); });
  const { principalOf } = installAuth(app, { accounts });
  installModelFavoritesRoutes(app, store, principalOf);
  function client() {
    const jar = new Map<string, string>();
    return async (path: string, method = 'GET', body?: unknown, csrf = true) => {
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      if (jar.size) headers.cookie = [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
      if (csrf && jar.has('hub_csrf')) headers['x-hub-csrf'] = jar.get('hub_csrf')!;
      const res = await app.request(`http://hub${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      for (const cookie of res.headers.getSetCookie()) {
        const [name, value] = cookie.split(';')[0]!.split('=');
        if (!value || /Max-Age=0/.test(cookie)) jar.delete(name!); else jar.set(name!, value);
      }
      return { status: res.status, cache: res.headers.get('cache-control'), body: await res.json() as any };
    };
  }
  const first = client(), second = client(), other = client(), anonymous = client();
  const path = '/api/me/model-favorites';
  const login = (c: ReturnType<typeof client>, email: string) => c('/api/auth/login', 'POST', { email, password: 'a password long' });
  assert.equal((await anonymous(path)).status, 401);
  assert.equal((await anonymous(path)).cache, 'no-store');
  assert.equal((await login(first, 'a@example.test')).status, 200);
  assert.equal((await login(second, 'a@example.test')).status, 200);
  assert.equal((await login(other, 'b@example.test')).status, 200);
  const x = { agentId: 'opencode', modelId: 'anthropic/claude-3.7', favorite: true };
  const y = { agentId: 'other', modelId: x.modelId, favorite: true };
  assert.equal((await first(path, 'PUT', x, false)).status, 403);
  await Promise.all([first(path, 'PUT', x), second(path, 'PUT', y), other(path, 'PUT', x)]);
  assert.deepEqual((await first(path)).body.favorites, [{ agentId: x.agentId, modelId: x.modelId }, { agentId: y.agentId, modelId: y.modelId }]);
  assert.deepEqual((await other(path)).body.favorites, [{ agentId: x.agentId, modelId: x.modelId }]);
  await Promise.all([first(path, 'PUT', x), second(path, 'PUT', x)]);
  await Promise.all([first(path, 'PUT', { ...x, favorite: false }), second(path, 'PUT', { ...x, favorite: false })]);
  assert.deepEqual((await second(path)).body.favorites, [{ agentId: y.agentId, modelId: y.modelId }]);
  for (const malformed of [null, {}, { ...x, accountId: b.id }, { ...x, favorite: 1 }, { ...x, modelId: '' }, { ...x, modelId: ' a' }, { ...x, modelId: 'x\ny' }, { ...x, modelId: 'x'.repeat(513) }]) {
    const res = await first(path, 'PUT', malformed);
    assert.equal(res.status, 400);
    assert.equal(res.cache, 'no-store');
  }
  for (let i = 1; i < MODEL_FAVORITES_LIMIT; i++) assert.equal(store.set(a.id, { agentId: 'a', modelId: `m${i}` }, true).ok, true);
  assert.equal((await first(path, 'PUT', x)).status, 409);
  assert.equal((await first(path, 'PUT', y)).status, 200);
  assert.equal((await first('/api/auth/logout', 'POST')).status, 200);
  assert.equal((await first(path)).status, 401);
  assert.equal((await second(path)).status, 200);
  db.close();
});

test('token principal is rejected even if an enclosing authenticator supplies it', async () => {
  const accounts = inMemoryAccounts(() => 1_000_000);
  await seedAccount(accounts, { email: 'a@example.test', password: 'a password long', role: 'owner', displayName: 'a' });
  const user = (await accounts.users.byEmail('a@example.test'))!;
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE users (id TEXT PRIMARY KEY)');
  const store = createSqliteModelFavorites(db);
  const app = new Hono();
  installModelFavoritesRoutes(app, store, () => ({ user, loginId: asLoginId('login'), via: { tokenId: 't', name: 'token', kind: 'personal', permissions: [] } }));
  const get = await app.request('/api/me/model-favorites');
  assert.equal(get.status, 401);
  assert.equal(get.headers.get('cache-control'), 'no-store');
  const put = await app.request('/api/me/model-favorites', { method: 'PUT', body: JSON.stringify({ agentId: 'a', modelId: 'm', favorite: true }) });
  assert.equal(put.status, 401);
  assert.deepEqual(store.list(user.id), []);
  db.close();
});
