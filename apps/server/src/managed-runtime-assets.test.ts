import assert from 'node:assert/strict';
import test from 'node:test';
import { Hono } from 'hono';
import { asLoginId, asTeamId, asUserId, err, ok, unavailable, type AuditEntry, type Login, type Principal, type User, type WorkerStatus } from '@agent-hub/domain';
import { installManagedRuntimeAssetCachePolicy, installManagedRuntimeAssetRoutes, type ManagedRuntimeAssetsOptions } from './managed-runtime-assets.ts';

const catalog = '/api/admin/runtime-assets';
const path = (worker = 'owner-worker') => `/api/workers/${worker}/runtime-assets`;
const approved = { requestId: 'same-request', releaseId: 'opencode-2.4.2' };
const admin: User = { id: asUserId('one'), email: 'one@example.test', displayName: 'One', role: 'owner', passwordHash: null,
  emailVerifiedAt: 1, disabledAt: null, deletedAt: null, createdAt: 1, teamId: asTeamId('team'), clusterAdmin: true };
const member: User = { ...admin, role: 'member', clusterAdmin: false };
const loginId = asLoginId('active-login');
const login: Login = {
  id: loginId, userId: admin.id, tokenHash: 'not-a-real-token', createdAt: 1, expiresAt: 500,
  method: 'password', userAgent: null, ip: null, lastSeenAt: 1
};

function setup() {
  const observed: AuditEntry[] = [];
  const calls: string[] = [];
  let principal: Principal | null = { user: admin, loginId };
  let user: User | null = admin;
  let active = true;
  let denyAudit = false;
  let install: ManagedRuntimeAssetsOptions['install'] = async (_worker, input) => ok({ installed: [], operation: { id: input.requestId, releaseId: input.releaseId, state: 'installing' } });
  const ids = ['owner-worker', 'other-worker', 'embedded'];
  const opts: ManagedRuntimeAssetsOptions = {
    users: { byId: async () => user },
    logins: { forUser: async () => active ? [login] : [] },
    access: {
      context: async () => ({ hubTeamId: 'team', settings: { membersCanAddMachines: true } }),
      worker: async (id) => ({ kind: 'worker', id: id ?? 'embedded', teamId: 'team', local: id === null, createdBy: id === 'owner-worker' ? admin.id : 'someone-else' })
    },
    workers: { list: async () => ids.map((workerId): WorkerStatus => ({ workerId, label: workerId, origin: workerId === 'embedded' ? 'local' : 'remote', state: 'online', sessionCount: 0 })) },
    audit: { append: async (note) => { if (denyAudit) throw new Error('private audit backend'); observed.push(note); } },
    now: () => 100,
    status: async (workerId) => { calls.push(`get:${workerId}`); return ok({ installed: [], operation: null }); },
    install: (workerId, input) => { calls.push(`post:${workerId}`); return install(workerId, input); }
  };
  const app = new Hono();
  installManagedRuntimeAssetCachePolicy(app);
  installManagedRuntimeAssetRoutes(app, opts, () => principal);
  const post = (input: unknown = approved, worker?: string) => app.request(path(worker), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input) });
  return { app, post, observed, calls, setPrincipal: (p: Principal | null) => { principal = p; }, setUser: (u: User | null) => { user = u; },
    revoke: () => { active = false; }, disableAudit: () => { denyAudit = true; }, installUsing: (f: ManagedRuntimeAssetsOptions['install']) => { install = f; } };
}

test('managed runtime catalog requires a fresh human cluster admin; machine scope is independent', async () => {
  const h = setup();
  const response = await h.app.request(catalog);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const body = await response.json() as { releases: { id: string; installable: boolean; activation: string }[] };
  assert.deepEqual(body.releases.map((release) => [release.id, release.installable, release.activation]), [
    ['opencode-2.4.2', true, 'unsupported'], ['opencode-2.4.2-omo-slim-3.0.8', false, 'unsupported']
  ]);
  h.setUser(member);
  assert.equal((await h.app.request(catalog)).status, 403);
  assert.equal((await h.app.request(path('other-worker'))).status, 403);
  assert.equal((await h.app.request(path('embedded'))).status, 403);
  assert.equal((await h.app.request(path())).status, 200);
  assert.deepEqual(h.calls, ['get:owner-worker']);
  h.setPrincipal({ user: admin, loginId, via: { tokenId: 'test-token', kind: 'personal', name: 'test', permissions: [] } });
  assert.equal((await h.post()).status, 403);
  h.setPrincipal({ user: admin, loginId });
  h.revoke();
  assert.equal((await h.post()).status, 403);
  assert.deepEqual(h.calls, ['get:owner-worker']);
});

test('only a pinned approved release dispatches; audit request precedes the matching accepted receipt', async () => {
  const h = setup();
  assert.equal((await h.post({ ...approved, url: 'https://example.test/' })).status, 400);
  assert.equal((await h.post({ ...approved, releaseId: 'opencode-2.4.2-omo-slim-3.0.8' })).status, 400);
  assert.equal((await h.post({ ...approved, requestId: 'x'.repeat(2000) })).status, 400);
  assert.equal(h.observed.length, 0);
  assert.equal(h.calls.length, 0);
  h.installUsing(async (worker, input) => {
    assert.equal(worker, 'owner-worker');
    assert.deepEqual(input, approved);
    assert.deepEqual(h.observed.map((a) => a.action), ['runtime.asset.install_requested']);
    return ok({ installed: [], operation: { id: input.requestId, releaseId: input.releaseId, state: 'installing' } });
  });
  const response = await h.post();
  assert.equal(response.status, 202);
  assert.deepEqual(h.observed.map((a) => [a.action, a.target, JSON.parse(a.detail)]), [
    ['runtime.asset.install_requested', 'owner-worker', approved],
    ['runtime.asset.install_observed', 'owner-worker', { ...approved, state: 'installing' }]
  ]);
});

test('lost or mismatched receipts are not success; revocation before response is checked', async () => {
  const h = setup();
  h.installUsing(async (_worker, input) => ok({ installed: [], operation: { id: 'different-request', releaseId: input.releaseId, state: 'installing' } }));
  assert.equal((await h.post()).status, 503);
  h.installUsing(async () => err(unavailable('/private/worker/state')));
  const uncertain = await h.post();
  assert.equal(uncertain.status, 503);
  assert.doesNotMatch(await uncertain.text(), /\/private/);
  h.installUsing(async (_worker, input) => {
    h.revoke();
    return ok({ installed: [], operation: { id: input.requestId, releaseId: input.releaseId, state: 'installing' } });
  });
  assert.equal((await h.post()).status, 403);
  assert.equal(h.calls.length, 3);
  assert.deepEqual(h.observed.filter((a) => a.action === 'runtime.asset.install_observed').map((a) => JSON.parse(a.detail).state), ['unknown', 'unknown', 'installing']);
});

test('missing audit fails closed before dispatch, and disabled routes do not return SPA data', async () => {
  const h = setup();
  h.disableAudit();
  assert.equal((await h.post()).status, 503);
  assert.deepEqual(h.calls, []);
  const off = new Hono();
  installManagedRuntimeAssetCachePolicy(off);
  installManagedRuntimeAssetRoutes(off, undefined, () => null);
  for (const url of [catalog, path()]) {
    const response = await off.request(url);
    assert.equal(response.status, 404);
    assert.equal(response.headers.get('cache-control'), 'no-store');
  }
});
