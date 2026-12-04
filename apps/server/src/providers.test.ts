import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import { randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import { createProvider, ok, systemSubject, type Principal, type ProviderModel, type WorkerCommand } from '@agent-hub/domain';
import { createSqliteProviders } from '@agent-hub/storage-sqlite';
import { createProviderRelay } from '@agent-hub/node-gateway';
import { serve } from '@hono/node-server';
import { RELAY_PATH, createProviderWiring } from './providers.ts';

const SECRET = 'sk-real-upstream-key';

/** 假上游：记下收到的头，回一段 SSE。 */
async function fakeUpstream() {
  const seen: { url: string; headers: IncomingHttpHeaders; body: string }[] = [];
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => (body += chunk));
    request.on('end', () => {
      seen.push({ url: request.url ?? '', headers: request.headers, body });
      if (request.url?.endsWith('/models')) {
        response.writeHead(200, { 'content-type': 'application/json' });
        return response.end(JSON.stringify({ data: [{ id: 'm-1' }] }));
      }
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write('data: {"a":1}\n\n');
      setTimeout(() => response.end('data: [DONE]\n\n'), 20);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  return { url: `http://127.0.0.1:${address.port}/v1`, seen, close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }) };
}

async function setup(routing: 'direct' | 'hub', upstream: string, pushes: string[] = []) {
  const providers = createSqliteProviders(new DatabaseSync(':memory:'), randomBytes(32));
  const deps = { providers, audit: null, now: () => Date.now() };
  const created = await createProvider(deps, systemSubject('test'), { scope: 'hub', slug: 'gw', name: 'GW', protocol: 'openai-chat', baseUrl: upstream, models: [{ id: 'm-1' }], routing, enabled: true, apiKey: SECRET });
  assert.ok(created.ok);
  assert.equal(JSON.stringify(created.value).includes(SECRET), false);
  assert.equal('apiKey' in created.value, false);
  const host = new Map<string, string>([['s1', 'w1']]);
  const wiring = createProviderWiring({
    deps,
    projectTeam: async () => null,
    userTeam: async () => null,
    hostOf: (sessionId) => host.get(sessionId) ?? null,
    testFromWorker: async () => ok({ ok: true, status: 200, message: 'ok', models: [] }),
    updateProvider: (sessionId) => { pushes.push(sessionId); return true; },
    log: () => undefined
  });
  const app = new Hono();
  app.all(`${RELAY_PATH}/:handle/*`, (c) => wiring.relay(c));
  return { wiring, app, host, providers, provider: created.value };
}

const start = (model: string): Extract<WorkerCommand, { kind: 'start_session' }> => ({
  kind: 'start_session',
  sessionId: 's1' as never,
  workerId: 'w1',
  taskId: 't1' as never,
  agentId: 'pi',
  workspaceRoot: '/tmp',
  origin: { kind: 'fresh' } as never,
  resume: null,
  options: { model }
});

test('不选 hub 模型：指令原样放行', async () => {
  const { wiring } = await setup('direct', 'http://127.0.0.1:9/v1');
  const result = await wiring.grantFor(start('cliproxy/x'));
  assert.ok(result.ok);
  assert.equal(result.value.kind === 'start_session' && result.value.provider, undefined);
});

test('direct：只给选中的提供商，带真 key（交给 worker 中继）', async () => {
  const { wiring } = await setup('direct', 'http://127.0.0.1:9/v1');
  const result = await wiring.grantFor(start('hub-gw/m-1'));
  assert.ok(result.ok && result.value.kind === 'start_session');
  assert.equal(result.value.provider?.via, 'direct');
  assert.equal(result.value.provider?.apiKey, SECRET);
  assert.equal(wiring.activeHandles(), 0);
});

test('没有的提供商 / 停用：启动失败，不静默换模型', async () => {
  const { wiring, providers, provider } = await setup('direct', 'http://127.0.0.1:9/v1');
  assert.equal((await wiring.grantFor(start('hub-nope/m-1'))).ok, false);
  await providers.save({ ...provider, enabled: false });
  assert.equal((await wiring.grantFor(start('hub-gw/m-1'))).ok, false);
});

test('模型来源替换只保留所选授权；校验失败保留原授权', async () => {
  const upstream = await fakeUpstream();
  try {
    const pushes: string[] = [];
    const { wiring, app, providers, provider } = await setup('hub', upstream.url, pushes);
    const grant = async () => {
      const result = await wiring.grantFor(start('hub-gw/m-1'));
      assert.ok(result.ok && result.value.kind === 'start_session' && result.value.provider);
      return result.value.provider;
    };
    const call = async (g: Awaited<ReturnType<typeof grant>>) => {
      const response = await app.request(`${g.baseUrl}/models`, { headers: { authorization: `Bearer ${g.apiKey}` } });
      await response.text();
      return response.status;
    };
    const first = await grant();
    assert.equal(await call(first), 200);
    assert.equal((await wiring.grantFor(start('hub-missing/m'))).ok, false);
    const noKey = await createProvider(wiring.deps, systemSubject('test'), { scope: 'hub', slug: 'nokey', name: 'No key', protocol: 'openai-chat', baseUrl: upstream.url, models: [{ id: 'm' }], routing: 'direct', enabled: true });
    assert.ok(noKey.ok);
    assert.equal((await wiring.grantFor(start('hub-nokey/m'))).ok, false);
    assert.equal(await call(first), 200);
    const second = await grant();
    assert.equal(await call(first), 404);
    assert.equal(await call(second), 200);
    assert.ok((await wiring.grantFor(start('native/model'))).ok);
    assert.equal(await call(second), 404);

    const third = await grant();
    await providers.save({ ...provider, routing: 'direct' });
    assert.equal((await grant()).via, 'direct');
    assert.equal(await call(third), 404);
    assert.ok((await wiring.updateManaged(systemSubject('test'), provider.id, { ...provider, routing: 'direct' })).ok);
    assert.deepEqual(pushes, ['s1']);
    assert.equal((await wiring.grantFor(start('hub-missing/m'))).ok, false);
    assert.ok((await wiring.updateManaged(systemSubject('test'), provider.id, { ...provider, routing: 'direct' })).ok);
    assert.deepEqual(pushes, ['s1', 's1']);
    await providers.save({ ...provider, routing: 'hub' });
    const fourth = await grant();
    assert.ok((await wiring.updateManaged(systemSubject('test'), provider.id, { ...provider, routing: 'hub' })).ok);
    assert.deepEqual(pushes, ['s1', 's1']);
    assert.ok((await wiring.grantFor(start('native/model'))).ok);
    assert.equal(await call(fourth), 404);
    assert.ok((await wiring.updateManaged(systemSubject('test'), provider.id, { ...provider, routing: 'direct' })).ok);
    assert.deepEqual(pushes, ['s1', 's1']);
    assert.equal(wiring.activeHandles(), 0);
  } finally {
    await upstream.close();
  }
});

test('via hub：真 key 不下发；中转剥掉来路凭据、注入真 key、SSE 透传、记用量', async () => {
  const upstream = await fakeUpstream();
  try {
    const { wiring, app, providers, provider } = await setup('hub', upstream.url);
    const result = await wiring.grantFor(start('hub-gw/m-1'));
    assert.ok(result.ok && result.value.kind === 'start_session');
    const grant = result.value.provider!;
    assert.equal(grant.via, 'hub');
    assert.ok(grant.baseUrl.startsWith(`${RELAY_PATH}/`));
    assert.notEqual(grant.apiKey, SECRET);
    assert.ok(!JSON.stringify(result.value).includes(SECRET));

    const response = await app.fetch(new Request(`http://hub${grant.baseUrl}/chat/completions`, { method: 'POST', headers: { authorization: `Bearer ${grant.apiKey}`, 'content-type': 'application/json', cookie: 'x=1' }, body: '{"model":"m-1"}' }));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'text/event-stream');
    assert.match(await response.text(), /\[DONE\]/);
    const last = upstream.seen.at(-1)!;
    assert.equal(last.url, '/v1/chat/completions');
    assert.equal(last.headers.authorization, `Bearer ${SECRET}`);
    assert.equal(last.headers.cookie, undefined);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const usage = await providers.usage(provider.id);
    assert.equal(usage.requests, 1);
    assert.equal(usage.sessions, 1);
  } finally {
    await upstream.close();
  }
});

test('via hub：每个请求复查——令牌错、会话换了机器、提供商停用、会话结束都拒绝', async () => {
  const upstream = await fakeUpstream();
  try {
    const { wiring, app, host, providers, provider } = await setup('hub', upstream.url);
    const result = await wiring.grantFor(start('hub-gw/m-1'));
    assert.ok(result.ok && result.value.kind === 'start_session');
    const grant = result.value.provider!;
    const call = async (token = grant.apiKey) => {
      const response = await app.fetch(new Request(`http://hub${grant.baseUrl}/models`, { headers: { authorization: `Bearer ${token}` } }));
      await response.text();
      return response;
    };
    assert.equal((await call('wrong')).status, 401);
    host.set('s1', 'w2');
    assert.equal((await call()).status, 403);
    host.set('s1', 'w1');
    await providers.save({ ...provider, enabled: false });
    assert.equal((await call()).status, 403);
    await providers.save({ ...provider, enabled: true });
    assert.equal((await call()).status, 200);
    wiring.revoke('s1');
    assert.equal((await call()).status, 404);
    // 路径穿越：不许到达上游
    const hits = upstream.seen.length;
    const again = await wiring.grantFor(start('hub-gw/m-1'));
    assert.ok(again.ok && again.value.kind === 'start_session');
    const bad = await app.fetch(new Request(`http://hub${again.value.provider!.baseUrl}/%2e%2e/x`, { headers: { authorization: `Bearer ${again.value.provider!.apiKey}` } }));
        assert.ok([400, 404].includes(bad.status));
    assert.equal(upstream.seen.length, hits);
  } finally {
    await upstream.close();
  }
});

test('两种模式端到端：agent → worker 本机中继 →（hub 中转）→ 上游，agent 从不见真 key', async () => {
  const upstream = await fakeUpstream();
  const { wiring, app } = await setup('hub', upstream.url);
  const hub = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' });
  await new Promise((resolve) => hub.once('listening', resolve));
  const hubUrl = `http://127.0.0.1:${(hub.address() as { port: number }).port}`;
  const relay = createProviderRelay();
  try {
    const granted = await wiring.grantFor(start('hub-gw/m-1'));
    assert.ok(granted.ok && granted.value.kind === 'start_session');
    const grant = granted.value.provider!;
    for (const mode of ['hub', 'direct'] as const) {
      const upstreamOf = mode === 'hub' ? { baseUrl: hubUrl + grant.baseUrl, apiKey: grant.apiKey } : { baseUrl: upstream.url, apiKey: SECRET };
      const session = await relay.open(`agent-${mode}`, { ...upstreamOf, protocol: 'openai-chat' });
      assert.ok(session.baseUrl.startsWith('http://127.0.0.1:'));
      const response = await fetch(`${session.baseUrl}/chat/completions`, { method: 'POST', headers: { authorization: `Bearer ${session.token}`, 'content-type': 'application/json' }, body: '{"model":"m-1","stream":true}' });
      assert.equal(response.status, 200, mode);
      assert.match(await response.text(), /\[DONE\]/);
      assert.equal(upstream.seen.at(-1)!.headers.authorization, `Bearer ${SECRET}`);
    }
  } finally {
    await relay.stop();
    (hub as unknown as { closeAllConnections(): void }).closeAllConnections();
    hub.close();
    await upstream.close();
  }
});

test('HTTP 创建、更新、换密钥、列表都不回明文；无 key 或模型对不上不能下发；中转授权仍在', async () => {
  const KEY = 'sk-test-placeholder-not-real';
  const providers = createSqliteProviders(new DatabaseSync(':memory:'), randomBytes(32));
  const deps = { providers, audit: null, now: () => 1 };
  const wiring = createProviderWiring({
    deps,
    projectTeam: async () => null,
    userTeam: async () => null,
    hostOf: () => 'w1',
    testFromWorker: async () => ok({ ok: true, status: 200, message: 'ok', models: [] }),
    log: () => undefined
  });
  const app = new Hono();
  wiring.install(app, () => systemSubject('test'));
  const body = {
    slug: 'cn-glm-flash',
    name: 'GLM',
    protocol: 'openai-chat',
    baseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4',
    models: ['glm-5.3-flash'],
    routing: 'direct',
    scope: 'hub',
    apiKey: KEY
  };
  const created = await app.request('/api/providers', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const createdText = await created.text();
  assert.equal(created.status, 201);
  assert.equal(createdText.includes(KEY), false);
  assert.equal(createdText.includes('"apiKey"'), false);
  const saved = JSON.parse(createdText) as { id: string; hasKey: boolean };
  assert.equal(saved.hasKey, true);
  const updated = await app.request(`/api/providers/${saved.id}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...body, models: [{ id: 'glm-5.3-flash' }] })
  });
  const updatedText = await updated.text();
  assert.equal(updated.status, 200);
  assert.equal(updatedText.includes(KEY), false);
  const rotated = await app.request(`/api/providers/${saved.id}/key`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ apiKey: KEY }) });
  assert.equal((await rotated.text()).includes(KEY), false);
  const listed = await (await app.request('/api/providers')).text();
  assert.equal(listed.includes(KEY), false);
  assert.match(listed, /"hasKey":true/);
  const granted = await wiring.grantFor(start('hub-cn-glm-flash/glm-5.3-flash'));
  assert.ok(granted.ok && granted.value.kind === 'start_session' && granted.value.provider?.via === 'direct');
  assert.equal((await wiring.checkModel(systemSubject('test'), 'hub-cn-glm-flash/other-model', 't1')).ok, false);
  assert.equal((await wiring.checkModel(systemSubject('test'), 'hub-missing/glm-5.3-flash', 't1')).ok, false);
  const bare = await createProvider(deps, systemSubject('test'), { scope: 'hub', slug: 'nokey', name: 'No', protocol: 'openai-chat', baseUrl: 'https://example.com/v1', models: [{ id: 'm' }], routing: 'direct', enabled: true });
  assert.ok(bare.ok && bare.value.hasKey === false);
  assert.equal((await wiring.grantFor({ ...start('hub-nokey/m'), sessionId: 's-nokey' as never })).ok, false);
});

test('换提供商要新开会话；同一提供商里换模型可以', async () => {
  const { wiring } = await setup('direct', 'http://127.0.0.1:9/v1');
  assert.equal(wiring.optionAllowed('hub-gw/m-1', 'model', 'hub-gw/m-2').ok, true);
  assert.equal(wiring.optionAllowed('hub-gw/m-1', 'model', 'cliproxy/x').ok, false);
  assert.equal(wiring.optionAllowed('cliproxy/x', 'model', 'hub-gw/m-1').ok, false);
  assert.equal(wiring.optionAllowed('a/b', 'model', 'c/d').ok, true);
  assert.equal(wiring.optionAllowed('hub-gw/m-1', 'thinking', 'high').ok, true);
});

test('catalog relay fences switches, checks exact provider/model and rechecks authorization', async () => {
  const upstream = await fakeUpstream();
  try {
    const db = new DatabaseSync(':memory:');
    const providers = createSqliteProviders(db, randomBytes(32));
    const deps = { providers, audit: null, now: () => Date.now() };
    const create = async (slug: string, routing: 'hub' | 'direct' = 'hub') => {
      const result = await createProvider(deps, systemSubject('test'), { scope: 'hub', slug, name: slug, protocol: 'openai-chat', baseUrl: upstream.url, models: [{ id: 'same' }, { id: 'other' }], routing, enabled: true, apiKey: SECRET });
      assert.ok(result.ok); return result.value;
    };
    const first = await create('first');
    const second = await create('second');
    await create('direct', 'direct');
    const principal = { user: { id: 'u1', email: 'u@example.com', displayName: 'U', role: 'owner', passwordHash: null, emailVerifiedAt: 1, disabledAt: null, createdAt: 1, teamId: 'team-one', clusterAdmin: true, deletedAt: null }, loginId: 'l1' } as Principal;
    let model = 'hub-first/same';
    let supported = true;
    let projectTeamId: string | null = 'team-one';
    let actor: typeof principal | null = principal;
    let taskId: string | null = 't1';
    let clock = 100;
    const context = () => actor ? { principal: { ...actor, grantsAt: ++clock }, taskId, originProjectId: 'p1', projectTeamId, currentModel: model, supported } : null;
    const wiring = createProviderWiring({ deps, projectTeam: async () => null, userTeam: async () => null, hostOf: () => 'w1', testFromWorker: async () => ok({ ok: true, status: 200, message: 'ok', models: [] }), log: () => undefined, hotRelaySupported: () => true, hotRelayStart: async () => context(), hotRelayContext: async () => context() });
    const app = new Hono();
    app.all(`${RELAY_PATH}/:handle/*`, (c) => wiring.relay(c));
    const result = await wiring.grantFor(start(model));
    assert.ok(result.ok && result.value.kind === 'start_session' && result.value.provider);
    const grant = result.value.provider as typeof result.value.provider & { relayCatalog: { slug: string }[] };
    assert.deepEqual(grant.relayCatalog.map((p) => p.slug), ['second']);
    assert.equal(JSON.stringify(grant.relayCatalog).includes(SECRET), false);
    const call = async (slug: string, body: unknown = { model: 'same' }, path = '/chat/completions', method = 'POST') => {
      const response = await app.request(`${grant.baseUrl}/catalog/${slug}${path}`, { method, headers: { authorization: `Bearer ${grant.apiKey}`, 'content-type': 'application/json' }, ...(method === 'POST' ? { body: JSON.stringify(body) } : {}) });
      await response.text(); return response.status;
    };
    assert.equal(await call('first'), 200);
    assert.ok(clock > 103); // each auth read has a different grantsAt
    assert.equal(await call('second'), 403);
    assert.equal(await call('first', { model: 'other' }), 403);
    assert.equal(await call('first', {}, '/models', 'GET'), 400);
    assert.equal(await call('first', { model: 'same' }, '/other/chat/completions'), 400);
    assert.deepEqual(await wiring.hotRelayModels('s1', 'w1', model), ['hub-first/same', 'hub-first/other', 'hub-second/same', 'hub-second/other']);
    const token = await wiring.prepareHotRelay('s1', 'w1', model, 'hub-second/same');
    assert.ok(token);
    assert.equal(await call('first'), 403);
    assert.equal(await call('second'), 403);
    assert.equal(wiring.commitHotRelay('s1', 'w1', 'wrong'), false);
    assert.equal(wiring.commitHotRelay('s1', 'w1', token), false);
    assert.equal(await wiring.revalidateHotRelay('s1', 'w1', token), true);
    assert.equal(wiring.commitHotRelay('s1', 'w1', token), true);
    assert.equal(wiring.commitHotRelay('s1', 'w1', token), true);
    assert.equal(await call('second'), 403); // durable state has not settled
    model = 'hub-second/same';
    assert.equal(await call('first'), 403);
    assert.equal(await call('second'), 200);
    const sameProvider = await wiring.prepareHotRelay('s1', 'w1', model, 'hub-second/other');
    assert.ok(sameProvider);
    assert.equal(await call('second'), 403);
    assert.equal(await wiring.revalidateHotRelay('s1', 'w1', sameProvider), true);
    assert.equal(wiring.commitHotRelay('s1', 'w1', sameProvider), true);
    model = 'hub-second/other';
    assert.equal(await call('second', { model: 'other' }), 200);
    model = 'hub-first/same'; // unconfirmed cross-provider receipt cannot activate
    assert.equal(await call('first'), 403);
    model = 'hub-second/other';
    await providers.save({ ...second, enabled: false });
    assert.equal(await call('second', { model: 'other' }), 403);
    await providers.save(second);
    await providers.setWorkerRouting('w1', 'direct');
    assert.equal(await call('second', { model: 'other' }), 403);
    await providers.setWorkerRouting('w1', 'hub');
    actor = null;
    assert.equal(await call('second', { model: 'other' }), 403);
    assert.equal((await wiring.grantFor(start(model))).ok, false);
    actor = principal;
    supported = false;
    assert.equal(await call('second', { model: 'other' }), 403);
    supported = true;
    const originalReveal = providers.revealKey.bind(providers);
    // Revocation between the initial provider check and final context must fail closed.
    providers.revealKey = async (id) => { actor = { ...principal, user: { ...principal.user, role: 'viewer', clusterAdmin: false } }; return originalReveal(id); };
    assert.equal(await call('second', { model: 'other' }), 403);
    providers.revealKey = async (id) => { actor = { ...principal, user: { ...principal.user, id: 'other' as typeof principal.user.id } }; return originalReveal(id); };
    actor = principal;
    assert.equal(await call('second', { model: 'other' }), 403);
    providers.revealKey = async (id) => { supported = false; return originalReveal(id); };
    actor = principal;
    assert.equal(await call('second', { model: 'other' }), 403);
    supported = true;
    providers.revealKey = async (id) => { await providers.save({ ...second, enabled: false }); return originalReveal(id); };
    assert.equal(await call('second', { model: 'other' }), 403);
    await providers.save(second);
    providers.revealKey = originalReveal;
    let release!: () => void;
    let entered!: () => void;
    const enteredKey = new Promise<void>((resolve) => { entered = resolve; });
    const waitKey = new Promise<void>((resolve) => { release = resolve; });
    providers.revealKey = async (id) => { entered(); await waitKey; return originalReveal(id); };
    const inFlight = call('second', { model: 'other' });
    await enteredKey;
    const raced = await wiring.prepareHotRelay('s1', 'w1', model, 'hub-first/same');
    assert.ok(raced);
    assert.equal(await wiring.revalidateHotRelay('s1', 'w1', raced), true);
    assert.equal(wiring.commitHotRelay('s1', 'w1', raced), true);
    model = 'hub-first/same';
    release();
    assert.equal(await inFlight, 403);
    providers.revealKey = originalReveal;
    assert.equal(await call('first'), 200);
    model = 'hub-first/other';
    const aborted = await wiring.prepareHotRelay('s1', 'w1', model, 'hub-first/same');
    assert.ok(aborted);
    assert.equal(wiring.abortHotRelay('s1', 'w1', aborted), true);
    assert.equal(wiring.commitHotRelay('s1', 'w1', aborted), false);
    assert.equal(await call('first', { model: 'other' }), 403);
    wiring.revoke('s1');
    assert.equal(await call('second', { model: 'other' }), 404);
    const coordinator = await create('coordinator');
    db.prepare('UPDATE model_providers SET scope = ?, owner_id = ? WHERE id = ?').run('team', 'team-one', coordinator.id);
    const teamCoordinator = await providers.byId(coordinator.id);
    assert.ok(teamCoordinator);
    await providers.save({ ...teamCoordinator, enabled: false });
    taskId = null;
    model = 'hub-coordinator/same';
    assert.equal((await wiring.grantFor({ ...start(model), taskId: null })).ok, false);
    await providers.save(teamCoordinator);
    const taskless = await wiring.grantFor({ ...start(model), taskId: null });
    assert.ok(taskless.ok && taskless.value.kind === 'start_session');
    assert.ok('relayCatalog' in taskless.value.provider!);
    // A custom role with own-scope provider.use depends on an explicit live grant.
    const accessGrant = { id: 'g1', teamId: 'team-one', userId: 'u1', permission: 'provider.use' as const, resourceKind: 'provider' as const, resourceId: coordinator.id, reason: 'test', createdBy: 'u1', createdAt: 1, expiresAt: null, revokedAt: null };
    actor = { ...principal, user: { ...principal.user, role: 'custom:r1', clusterAdmin: false }, customRole: { id: 'r1', teamId: 'team-one', name: 'limited', permissions: { 'provider.read': 'team', 'provider.use': 'own' }, createdBy: 'u1', createdAt: 1, updatedAt: 1 }, grants: [accessGrant] };
    const granted = await wiring.grantFor({ ...start(model), taskId: null });
    assert.ok(granted.ok && granted.value.kind === 'start_session' && granted.value.provider);
    const teamGrant = granted.value.provider;
    const teamCall = async () => (await app.request(`${teamGrant.baseUrl}/catalog/coordinator/chat/completions`, { method: 'POST', headers: { authorization: `Bearer ${teamGrant.apiKey}`, 'content-type': 'application/json' }, body: JSON.stringify({ model: 'same' }) })).status;
    assert.equal(await teamCall(), 200);
    assert.ok((await wiring.hotRelayModels('s1', 'w1', model)).includes(model));
    const grantToken = await wiring.prepareHotRelay('s1', 'w1', model, 'hub-coordinator/other');
    assert.ok(grantToken);
    actor = { ...actor, grants: [{ ...accessGrant, revokedAt: 1 }] };
    assert.equal(await wiring.revalidateHotRelay('s1', 'w1', grantToken), false);
    assert.equal(wiring.commitHotRelay('s1', 'w1', grantToken), false);
    assert.equal(wiring.abortHotRelay('s1', 'w1', grantToken), true);
    assert.equal(await teamCall(), 403);
    assert.equal((await wiring.hotRelayModels('s1', 'w1', model)).includes(model), false);
    assert.ok(first.id);
  } finally { await upstream.close(); }
});

test('catalog start fails closed on authorization and provider races without issuing a legacy handle', async () => {
  for (const race of ['routing-between-checks', 'permission-during-list', 'scope-during-list'] as const) {
    const db = new DatabaseSync(':memory:');
    const providers = createSqliteProviders(db, randomBytes(32));
    const deps = { providers, audit: null, now: () => Date.now() };
    const created = await createProvider(deps, systemSubject('test'), { scope: 'hub', slug: 'race', name: 'Race', protocol: 'openai-chat', baseUrl: 'http://127.0.0.1:9/v1', models: [{ id: 'm' }], routing: 'hub', enabled: true, apiKey: SECRET });
    assert.ok(created.ok);
    const principal = { user: { id: 'u1', email: 'u@example.com', displayName: 'U', role: 'owner', passwordHash: null, emailVerifiedAt: 1, disabledAt: null, createdAt: 1, teamId: 'team-one', clusterAdmin: true, deletedAt: null }, loginId: 'l1' } as Principal;
    let actor = principal;
    const model = 'hub-race/m';
    const context = () => ({ principal: actor, taskId: 't1', originProjectId: 'p1', projectTeamId: 'team-one', currentModel: model, supported: true });
    const originalRouting = providers.workerRouting.bind(providers);
    let routingReads = 0;
    providers.workerRouting = async () => race === 'routing-between-checks' && ++routingReads >= 3 ? { w1: 'direct' } : originalRouting();
    const originalList = providers.list.bind(providers);
    providers.list = async () => {
      const list = await originalList();
      if (race === 'permission-during-list') actor = { ...principal, user: { ...principal.user, role: 'viewer', clusterAdmin: false } };
      if (race === 'scope-during-list') db.prepare('UPDATE model_providers SET scope = ?, owner_id = ? WHERE id = ?').run('team', 'other-team', created.value.id);
      return list;
    };
    const wiring = createProviderWiring({ deps, projectTeam: async () => 'team-one', userTeam: async () => null, hostOf: () => 'w1', testFromWorker: async () => ok({ ok: true, status: 200, message: 'ok', models: [] }), log: () => undefined, hotRelaySupported: () => true, hotRelayStart: async () => context(), hotRelayContext: async () => context() });
    const result = await wiring.grantFor(start(model));
    assert.equal(result.ok, false, race);
    assert.equal(wiring.activeHandles(), 0, race);
  }
});

test('catalog registration bounds models and bytes while retaining selected model and legacy behavior', async () => {
  const providers = createSqliteProviders(new DatabaseSync(':memory:'), randomBytes(32));
  const deps = { providers, audit: null, now: () => Date.now() };
  for (let n = 0; n < 7; n++) {
    const created = await createProvider(deps, systemSubject('test'), { scope: 'hub', slug: `p${n}`, name: `p${n}`, protocol: 'openai-chat', baseUrl: 'http://127.0.0.1:9/v1', models: Array.from({ length: 100 }, (_, i) => ({ id: `model-${i}`, name: '名'.repeat(2000) })), routing: 'hub', enabled: true, apiKey: SECRET });
    assert.ok(created.ok);
  }
  const principal = { user: { id: 'u1', email: 'u@example.com', displayName: 'U', role: 'owner', passwordHash: null, emailVerifiedAt: 1, disabledAt: null, createdAt: 1, teamId: null, clusterAdmin: true, deletedAt: null }, loginId: 'l1' } as Principal;
  const model = 'hub-p0/model-99';
  const context = () => ({ principal, taskId: 't1', originProjectId: 'p1', projectTeamId: null, currentModel: model, supported: true });
  const base = { deps, projectTeam: async () => null, userTeam: async () => null, hostOf: () => 'w1', testFromWorker: async () => ok({ ok: true, status: 200, message: 'ok', models: [] }), log: () => undefined };
  const wiring = createProviderWiring({ ...base, hotRelaySupported: () => true, hotRelayStart: async () => context(), hotRelayContext: async () => context() });
  const result = await wiring.grantFor(start(model));
  assert.ok(result.ok && result.value.kind === 'start_session' && result.value.provider);
  const grant = result.value.provider;
  const descriptors = [{ models: grant.models }, ...(grant.relayCatalog ?? [])];
  assert.equal(grant.models[0]?.id, 'model-99');
  assert.ok(descriptors.every((p) => p.models.length <= 100));
  assert.ok(descriptors.reduce((count, p) => count + p.models.length, 0) <= 400);
  assert.ok(Buffer.byteLength(JSON.stringify(descriptors)) < 128 * 1024);
  assert.ok(descriptors.length < 7);
  for (const provider of await providers.list()) await providers.save({ ...provider, models: provider.models.map(({ id }) => ({ id })) });
  const countBound = await wiring.grantFor(start(model));
  assert.ok(countBound.ok && countBound.value.kind === 'start_session' && countBound.value.provider);
  assert.equal([countBound.value.provider, ...(countBound.value.provider.relayCatalog ?? [])].reduce((count, p) => count + p.models.length, 0), 400);
  const legacy = await createProviderWiring(base).grantFor(start(model));
  assert.ok(legacy.ok && legacy.value.kind === 'start_session' && legacy.value.provider);
  assert.equal(legacy.value.provider.models.length, 100);
  assert.equal(legacy.value.provider.relayCatalog, undefined);
});

/** 探测桩上游：回一份带元数据的 /models，并记下收到的头。 */
async function fakeModelsUpstream(reply: { status?: number; body?: string } = {}) {
  const seen: IncomingHttpHeaders[] = [];
  const server = createServer((request, response) => {
    seen.push(request.headers);
    request.resume();
    request.on('end', () => {
      response.writeHead(reply.status ?? 200, { 'content-type': 'application/json' });
      response.end(reply.body ?? JSON.stringify({
        data: [
          { id: 'm-1', display_name: 'Model One', context_length: 128000, max_completion_tokens: 8192 },
          { id: 'or-1', top_provider: { max_completion_tokens: 4096 }, context_length: 64000 },
          { id: 'bad' }
        ]
      }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  return { url: `http://127.0.0.1:${port}/v1`, seen, close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }) };
}

test('热更新：改 provider 后把新模型参数推给已建立的 direct 会话；离线只记日志不报错', async () => {
  const providers = createSqliteProviders(new DatabaseSync(':memory:'), randomBytes(32));
  const deps = { providers, audit: null, now: () => 1 };
  const pushes: { sessionId: string; workerId: string; models: readonly ProviderModel[] }[] = [];
  const logs: string[] = [];
  let online = true;
  const wiring = createProviderWiring({
    deps,
    projectTeam: async () => null,
    userTeam: async () => null,
    hostOf: () => 'w1',
    testFromWorker: async () => ok({ ok: true, status: 200, message: 'ok', models: [] }),
    updateProvider: (sessionId, workerId, models) => {
      pushes.push({ sessionId, workerId, models });
      return online;
    },
    log: (line) => logs.push(line)
  });
  const app = new Hono();
  wiring.install(app, () => systemSubject('test'));
  const created = await createProvider(deps, systemSubject('test'), {
    scope: 'hub',
    slug: 'gw',
    name: 'GW',
    protocol: 'openai-chat',
    baseUrl: 'http://127.0.0.1:9/v1',
    models: [{ id: 'm-1', extra: { temperature: 0.1 } }],
    routing: 'direct',
    enabled: true,
    apiKey: SECRET
  });
  assert.ok(created.ok);
  assert.ok((await wiring.grantFor(start('hub-gw/m-1'))).ok);

  const body = { slug: 'gw', name: 'GW', protocol: 'openai-chat', baseUrl: 'http://127.0.0.1:9/v1', models: [{ id: 'm-1', extra: { temperature: 0.9 } }], routing: 'direct', enabled: true };
  const updated = await app.request(`/api/providers/${created.value.id}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  assert.equal(updated.status, 200);
  assert.equal(pushes.length, 1);
  assert.equal(pushes[0]!.sessionId, 's1');
  assert.equal(pushes[0]!.workerId, 'w1');
  assert.deepEqual(pushes[0]!.models, [{ id: 'm-1', extra: { temperature: 0.9 } }]);

  // 换密钥也顺带推一次（保持会话与库一致）
  const rotated = await app.request(`/api/providers/${created.value.id}/key`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ apiKey: SECRET }) });
  assert.equal(rotated.status, 200);
  assert.equal(pushes.length, 2);

  // 会话结束后不再推（revoke 里清掉登记）
  wiring.revoke('s1');
  const afterEnd = await app.request(`/api/providers/${created.value.id}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  assert.equal(afterEnd.status, 200);
  assert.equal(pushes.length, 2);

  // 新会话再登记上
  assert.ok((await wiring.grantFor(start('hub-gw/m-1'))).ok);

  // worker 离线：HTTP 仍成功，只记日志
  online = false;
  const offline = await app.request(`/api/providers/${created.value.id}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  assert.equal(offline.status, 200);
  assert.equal(pushes.length, 3);
  assert.ok(logs.some((line) => line.includes('仍用旧参数')));

  // 删除：推空列表，会话不再带原来的 extra
  online = true;
  const removed = await app.request(`/api/providers/${created.value.id}`, { method: 'DELETE' });
  assert.equal(removed.status, 200);
  assert.deepEqual(pushes.at(-1)!.models, []);
});

test('probe：hub 直连拿模型元数据，按协议带鉴权头；上游 4xx/5xx 也 200 + ok:false', async () => {
  const upstream = await fakeModelsUpstream();
  const providers = createSqliteProviders(new DatabaseSync(':memory:'), randomBytes(32));
  const deps = { providers, audit: null, now: () => 1 };
  const wiring = createProviderWiring({ deps, projectTeam: async () => null, userTeam: async () => null, hostOf: () => null, testFromWorker: async () => ok({ ok: true, status: 200, message: 'ok', models: [] }), log: () => undefined });
  const app = new Hono();
  wiring.install(app, () => systemSubject('test'));
  const post = (body: unknown) => app.request('/api/providers/probe', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  try {
    const response = await post({ protocol: 'openai-chat', baseUrl: upstream.url, apiKey: SECRET });
    const body = (await response.json()) as { ok: boolean; status: number; via: string; message: string; models: { id: string; name?: string; contextWindow?: number; maxTokens?: number }[] };
    assert.equal(response.status, 200);
    assert.deepEqual({ ok: body.ok, status: body.status, via: body.via }, { ok: true, status: 200, via: 'hub' });
    assert.deepEqual(body.models, [
      { id: 'm-1', name: 'Model One', contextWindow: 128000, maxTokens: 8192 },
      { id: 'or-1', contextWindow: 64000, maxTokens: 4096 },
      { id: 'bad' }
    ]);
    assert.equal(upstream.seen.at(-1)!.authorization, `Bearer ${SECRET}`);
    assert.match(body.message, /3 个模型/);

    await post({ protocol: 'anthropic', baseUrl: upstream.url.replace(/\/v1$/, ''), apiKey: SECRET });
    assert.equal(upstream.seen.at(-1)!['x-api-key'], SECRET);
    assert.equal(upstream.seen.at(-1)!['anthropic-version'], '2023-06-01');

    assert.equal((await post({ protocol: 'openai-chat', baseUrl: 'ftp://x' })).status, 400);
    assert.equal((await post({ protocol: 'nope', baseUrl: upstream.url })).status, 400);
  } finally {
    await upstream.close();
  }

  const failing = await fakeModelsUpstream({ status: 503, body: 'upstream down' });
  try {
    const response = await post({ protocol: 'openai-chat', baseUrl: failing.url });
    const body = (await response.json()) as { ok: boolean; status: number; message: string; via: string };
    assert.equal(response.status, 200);
    assert.equal(body.ok, false);
    assert.equal(body.status, 503);
    assert.equal(body.via, 'hub');
    assert.match(body.message, /HTTP 503/);
  } finally {
    await failing.close();
  }
});

test('probe：给 providerId 用库里的密钥并校验管理权；worker 在线走 worker，离线退回 hub', async () => {
  const upstream = await fakeModelsUpstream();
  const providers = createSqliteProviders(new DatabaseSync(':memory:'), randomBytes(32));
  const deps = { providers, audit: null, now: () => 1 };
  const calls: { workerId: string; input: { protocol: string; baseUrl: string; apiKey: string } }[] = [];
  let offline = false;
  const wiring = createProviderWiring({
    deps,
    projectTeam: async () => null,
    userTeam: async () => null,
    hostOf: () => null,
    testFromWorker: async (workerId, input) => {
      calls.push({ workerId, input });
      return offline ? { ok: false as const, error: { code: 'unavailable' as const, message: '这台机器不在线' } } : ok({ ok: true, status: 200, message: '通了：1 个模型', models: ['m-1'] });
    },
    log: () => undefined
  });
  const app = new Hono();
  wiring.install(app, () => systemSubject('test'));
  const created = await createProvider(deps, systemSubject('test'), { scope: 'hub', slug: 'gw', name: 'GW', protocol: 'openai-chat', baseUrl: upstream.url, models: [{ id: 'm-1' }], routing: 'direct', enabled: true, apiKey: SECRET });
  assert.ok(created.ok);
  const post = (body: unknown) => app.request('/api/providers/probe', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  try {
    const viaWorker = (await (await post({ providerId: created.value.id, workerId: 'w1' })).json()) as { ok: boolean; via: string; models: unknown[] };
    assert.deepEqual(viaWorker, { ok: true, status: 200, message: '通了：1 个模型', via: 'worker', models: [{ id: 'm-1' }] });
    assert.equal(calls.at(-1)!.workerId, 'w1');
    assert.equal(calls.at(-1)!.input.apiKey, SECRET);
    assert.equal(calls.at(-1)!.input.baseUrl, upstream.url);

    offline = true;
    const fallback = (await (await post({ providerId: created.value.id, workerId: 'w1' })).json()) as { ok: boolean; via: string; models: unknown[] };
    assert.equal(fallback.via, 'hub');
    assert.equal(fallback.ok, true);
    assert.equal(fallback.models.length, 3);
    assert.equal(upstream.seen.at(-1)!.authorization, `Bearer ${SECRET}`);

    assert.equal((await post({ providerId: 'missing', workerId: 'w1' })).status, 404);
  } finally {
    await upstream.close();
  }
});

test('explain：被剔掉的提供商连原因一起返回，默认仍是纯数组', async () => {
  const { wiring, providers, provider } = await setup('direct', 'http://127.0.0.1:9/v1');
  await providers.save({ ...provider, enabled: false });
  const app = new Hono();
  wiring.install(app, () => systemSubject('test'));
  const plain = (await (await app.fetch(new Request('http://hub/api/providers/models'))).json()) as unknown;
  assert.deepEqual(plain, []);
  const explained = (await (await app.fetch(new Request('http://hub/api/providers/models?explain=1'))).json()) as {
    providers: unknown[];
    hidden: { slug: string; reason: string }[];
  };
  assert.equal(explained.providers.length, 0);
  assert.equal(explained.hidden[0]?.slug, 'gw');
  assert.match(explained.hidden[0]?.reason ?? '', /停用/);
});

test('UI /api/providers：workerRouting 按可见机器过滤；没权限整个省略（#261 LOW6）', async () => {
  const providers = createSqliteProviders(new DatabaseSync(':memory:'), randomBytes(32));
  await providers.setWorkerRouting('w-a', 'direct');
  await providers.setWorkerRouting('w-b', 'hub');
  const deps = { providers, audit: null, now: () => 1 };
  // 假授权策略：w-a 本团队，w-b 别的团队 → 只看得到 w-a。
  const access = {
    context: async () => ({ hubTeamId: 'team-1', settings: { membersCanAddMachines: true } }),
    worker: async (workerId: string | null) => ({
      kind: 'worker' as const,
      id: workerId,
      teamId: workerId === 'w-b' ? 'team-2' : 'team-1',
      createdBy: 'someone'
    })
  };
  const wiring = createProviderWiring({
    deps,
    projectTeam: async () => null,
    userTeam: async () => 'team-1',
    hostOf: () => null,
    testFromWorker: async () => ok({ ok: true, status: 200, message: 'ok', models: [] }),
    access: access as never,
    log: () => undefined
  });
  const owner = {
    user: {
      id: 'u1',
      email: 'u@x.co',
      displayName: 'U',
      role: 'owner',
      passwordHash: null,
      emailVerifiedAt: 1,
      disabledAt: null,
      createdAt: 1,
      teamId: 'team-1',
      clusterAdmin: false,
      deletedAt: null
    },
    loginId: 'l1'
  } as unknown as Principal;
  // 自定义角色一个权限都没有 → 没有 worker.read。
  const limited = {
    user: {
      id: 'u2',
      email: 'r@x.co',
      displayName: 'R',
      role: 'custom:r1',
      passwordHash: null,
      emailVerifiedAt: 1,
      disabledAt: null,
      createdAt: 1,
      teamId: 'team-1',
      clusterAdmin: false,
      deletedAt: null
    },
    loginId: 'l2',
    customRole: { id: 'r1', teamId: 'team-1', name: 'R', permissions: {}, createdBy: 'u', createdAt: 1, updatedAt: 1 }
  } as unknown as Principal;
  const app = new Hono();
  wiring.install(app, () => owner);
  const listed = await app.request('/api/providers');
  const body = (await listed.json()) as { workerRouting?: Record<string, string> };
  assert.equal(listed.status, 200, JSON.stringify(body));
  assert.deepEqual(body.workerRouting, { 'w-a': 'direct' }, `只能看见读得到的机器：${JSON.stringify(body)}`);

  const peekApp = new Hono();
  wiring.install(peekApp, () => limited);
  const peeked = await peekApp.request('/api/providers');
  const peekBody = (await peeked.json()) as Record<string, unknown>;
  assert.equal(peeked.status, 200, JSON.stringify(peekBody));
  assert.equal('workerRouting' in peekBody, false, `没有 worker.read 时整个字段省略：${JSON.stringify(peekBody)}`);
});
