import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addTeamMember, inMemoryAccounts, inMemoryDeps } from '@agent-hub/domain/testing';
import { openSqliteStore, type SqliteStore } from '@agent-hub/storage-sqlite';
import {
  asAgentId, asProjectId, asSessionId, botIdFrom, botGrantsUseCase, deriveSession, err, grantBotUseCase, revokeBotUseCase, unavailable,
  createAccessPolicy,
  createBotUseCase,
  getBotUseCase,
  listBotsUseCase,
  ok,
  removeBotUseCase,
  updateBotUseCase,
  type AgentTaskStore,
  type BindingView,
  type ConnectorHub,
  type GroupChat,
  type TriggerRun
} from '@agent-hub/domain';
import { createApp, type AppOptions } from './http.ts';
import { createStreamHub } from './stream-hub.ts';

const PASSWORD = 'long enough pw';

function harness(extra: Partial<AppOptions> = {}, stored?: Pick<SqliteStore, 'bots' | 'messages'>) {
  const accounts = inMemoryAccounts();
  const world = inMemoryDeps();
  const access = createAccessPolicy({
    users: accounts.users,
    settings: accounts.settings,
    enrollment: { credentialFor: async () => null },
    gateway: world.deps.gateway
  });
  const deps = { ...world.deps, access, bots: stored?.bots ?? world.deps.bots };
  const botDeps = { ...deps, policy: access, messages: stored?.messages ?? { config: async () => null } };
  const app = createApp({
    deps,
    hub: createStreamHub(),
    token: null,
    auth: { accounts },
    bots: {
      botGrants: (actor, id) => botGrantsUseCase(botDeps, actor, id),
      teamBots: async () => ok([]),
      grantBot: (actor, id, projectId, workspaceId) => grantBotUseCase(botDeps, actor, id, projectId, workspaceId),
      revokeBot: (actor, id, projectId) => revokeBotUseCase(botDeps, actor, id, projectId),
      listBots: (actor, projectId) => listBotsUseCase(botDeps, actor, projectId),
      getBot: (actor, id) => getBotUseCase(botDeps, actor, id),
      createBot: (actor, projectId, input) => createBotUseCase(botDeps, actor, projectId, input),
      updateBot: (actor, id, patch) => updateBotUseCase(botDeps, actor, id, patch),
      removeBot: (actor, id) => removeBotUseCase(botDeps, actor, id)
    },
    ...extra
  });
  const browser = () => {
    const jar = new Map<string, string>();
    return async (path: string, init: RequestInit = {}) => {
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      if (jar.size) headers.cookie = [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
      if (jar.get('hub_csrf')) headers['x-hub-csrf'] = jar.get('hub_csrf')!;
      const response = await app.fetch(new Request(`http://hub${path}`, { ...init, headers }));
      for (const line of response.headers.getSetCookie()) {
        const [name, value] = line.split(';')[0]!.split('=');
        if (value === '' || /Max-Age=0/.test(line)) jar.delete(name!);
        else jar.set(name!, value!);
      }
      return { status: response.status, body: (await response.json().catch(() => null)) as any };
    };
  };
  return { accounts, browser, deps };
}

const post = (body: unknown) => ({ method: 'POST', body: JSON.stringify(body) });
const patch = (body: unknown) => ({ method: 'PATCH', body: JSON.stringify(body) });

async function setup(extra: Partial<AppOptions> = {}, stored?: Pick<SqliteStore, 'bots' | 'messages'>) {
  const h = harness(extra, stored);
  const david = h.browser();
  assert.equal((await david('/api/auth/register', post({ email: 'david@b.co', password: PASSWORD }))).status, 200);
  assert.equal((await david('/api/auth/login', post({ email: 'david@b.co', password: PASSWORD }))).status, 200);
  const project = (await david('/api/projects', post({ name: 'p' }))).body;
  assert.ok(project.id);
  return { ...h, david, project };
}

test('bot 路由：列表、创建、改名被拒、删除', async () => {
  const { david, project } = await setup();

  assert.equal((await david('/api/bots')).status, 400);
  assert.deepEqual((await david(`/api/bots?projectId=${project.id}`)).body, { bots: [] });

  const created = await david('/api/bots', post({ projectId: project.id, name: 'qa', agentId: 'pi', description: '测试', reuse: 'sticky' }));
  assert.equal(created.status, 201);
  assert.match(created.body.id, /^bot_[0-9a-f]{16}$/);
  assert.equal(created.body.projectId, project.id);
  assert.equal(created.body.name, 'qa');
  assert.equal(created.body.agentId, 'pi');
  assert.equal(created.body.model, '');
  assert.equal(created.body.description, '测试');

  const listed = await david(`/api/bots?projectId=${project.id}`);
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.body.bots.map((bot: any) => bot.name), ['qa']);

  const got = await david(`/api/bots/${created.body.id}`);
  assert.equal(got.status, 200);
  assert.equal(got.body.name, 'qa');

  const duplicate = await david('/api/bots', post({ projectId: project.id, name: 'qa', agentId: 'pi' }));
  assert.equal(duplicate.status, 400);

  const renamed = await david(`/api/bots/${created.body.id}`, patch({ name: 'qc' }));
  assert.equal(renamed.status, 400);
  assert.match(renamed.body.error.message, /建好就不能改/);

  const edited = await david(`/api/bots/${created.body.id}`, patch({ displayName: '质检', agentId: 'pi', model: 'm1' }));
  assert.equal(edited.status, 200, JSON.stringify(edited.body));
  assert.equal(edited.body.displayName, '质检');
  assert.equal(edited.body.model, 'm1');

  const removed = await david(`/api/bots/${created.body.id}`, { method: 'DELETE' });
  assert.deepEqual(removed, { status: 200, body: { ok: true } });
  assert.equal((await david(`/api/bots/${created.body.id}`)).status, 404);
});

// ---- C4：触发器读接口 ----

const binding = (over: Partial<BindingView> = {}): BindingView => ({
  id: 'bnd_1', connector: 'timer', kind: 'tick', agentProjectId: 'proj_1', agentName: 'qa',
  projectId: null, name: '每天早上', target: 'main', params: {}, enabled: true, pausedReason: null,
  consecutiveFailures: 0, nextRunAt: null, mainSessionId: null, createdBy: 'user_1', timeZone: 'UTC',
  createdAt: 100, updatedAt: 200, summary: '每 15 分钟', lastRun: null, ...over
});

const run = (index: number): TriggerRun => ({
  id: `run_${index}`, bindingId: 'bnd_1', externalId: `ext_${index}`, plannedAt: 1_000 + index, catchup: index === 0,
  state: 'done', reason: null, sessionId: 'ses_1', text: `第 ${index} 次的唤醒内容`, createdAt: 2_000 + index, updatedAt: 3_000 + index
});

/** 只实现 bot 触发器读接口用到的三个方法；agentTasks 是装 connector 路由的形状要求。 */
const fakeHub = (bindings: readonly BindingView[], runs: readonly TriggerRun[]) => ({
  sources: () => [{ id: 'timer', kinds: ['tick'] }, { id: 'github', kinds: ['issue'] }],
  list: async (_actor: unknown, projectId: string, name: string) => ok(bindings.map(b => ({ ...b, agentProjectId: projectId, agentName: name }))),
  runs: async (_actor: unknown, _id: string, limit = 30) => ok(runs.slice(0, limit))
});
/** AppOptions 里 `connectors.hub` 是完整 ConnectorHub；这里只喂读接口用到的三件。 */
const asHub = (bindings: readonly BindingView[], runs: readonly TriggerRun[]) => fakeHub(bindings, runs) as unknown as ConnectorHub;
const fakeTasks = { pendingFor: async () => [] } as unknown as AgentTaskStore;

async function saveSession(deps: ReturnType<typeof harness>['deps'], id: string, projectId: string, botId: string) {
  const session = deriveSession({ id: asSessionId(id), originProjectId: asProjectId(projectId), botId, agentId: asAgentId('pi'), model: '', now: 1 });
  assert.ok(session.ok);
  await deps.sessions.save(session.value);
}

test('bot 触发器：按 id 读，带最近运行与来源', async () => {
  const runs = Array.from({ length: 7 }, (_, index) => ({...run(index), reason:'外部异常：private-diagnostic'}));
  const { david, project, deps } = await setup({ connectors: { hub: asHub([binding({
    pausedReason:'private-diagnostic',params:{token:'private-credential'}
  })], runs), agentTasks: fakeTasks } });
  const created = await david('/api/bots', post({ projectId: project.id, name: 'qa', agentId: 'pi' }));
  await saveSession(deps, 'ses_1', project.id, created.body.id);

  const got = await david(`/api/bots/${created.body.id}/triggers`);
  assert.equal(got.status, 200, JSON.stringify(got.body));
  // 来源的形状跟 hub.sources() 一致：id + kinds，没有显示名。
  assert.deepEqual(got.body.sources, [{ id: 'timer', kinds: ['tick'] }, { id: 'github', kinds: ['issue'] }]);
  assert.equal(got.body.bindings.length, 1);
  const trigger = got.body.bindings[0];
  assert.equal(trigger.id, 'bnd_1');
  assert.equal(trigger.name, '每天早上');
  assert.equal(trigger.connector, 'timer');
  assert.equal(trigger.target, 'main');
  assert.equal(trigger.projectId, null);
  assert.equal(trigger.enabled, true);
  // 只回最近 5 条，且按 hub.runs 给的顺序。
  assert.deepEqual(trigger.runs.map((r: any) => r.id), ['run_0', 'run_1', 'run_2', 'run_3', 'run_4']);
  assert.equal(trigger.runs[0].state, 'done');
  assert.equal(trigger.runs[0].catchup, true);
  assert.equal(trigger.runs[0].sessionId, 'ses_1');
  // 运行记录里的 text（投进去的原文）不外泄。
  assert.equal('text' in trigger.runs[0], false);
  assert.doesNotMatch(JSON.stringify(got.body), /private-diagnostic|private-credential|唤醒内容/);
});

test('bot 触发器：按名字读要带 projectId；单条也支持按名字', async () => {
  const { david, project, deps } = await setup({ connectors: { hub: asHub([binding()], [run(0)]), agentTasks: fakeTasks } });
  const created = await david('/api/bots', post({ projectId: project.id, name: 'qa', agentId: 'pi' }));
  await saveSession(deps, 'ses_1', project.id, created.body.id);

  const byName = await david(`/api/bots/qa/triggers?projectId=${project.id}`);
  assert.equal(byName.status, 200, JSON.stringify(byName.body));
  assert.deepEqual(byName.body.bindings.map((b: any) => b.id), ['bnd_1']);

  const noProject = await david('/api/bots/qa/triggers');
  assert.equal(noProject.status, 400);
  assert.match(noProject.body.error.message, /按名字找 bot 要带 projectId/);

  const single = await david(`/api/bots/qa?projectId=${project.id}`);
  assert.equal(single.status, 200);
  assert.equal(single.body.name, 'qa');

  assert.equal((await david('/api/bots/qa')).status, 400);
  assert.equal((await david(`/api/bots/nobody?projectId=${project.id}`)).status, 404);
  assert.equal((await david(`/api/bots/nobody/triggers?projectId=${project.id}`)).status, 404);
});

test('bot 触发器：没接连接器不能冒充空列表', async () => {
  const { david, project } = await setup();
  const created = await david('/api/bots', post({ projectId: project.id, name: 'qa', agentId: 'pi' }));

  const got = await david(`/api/bots/${created.body.id}/triggers`);
  assert.equal(got.status, 503);
  assert.equal(got.body.error.code, 'unavailable');
});

test('trigger summary uses only the selected actual grant and project read; an ambiguous legacy URL fails closed', async () => {
  const reads: string[] = [];
  const hub = asHub([], []);
  hub.list = async (_actor, projectId, name) => {
    reads.push(projectId);
    return ok([binding({id: `binding-of-${projectId}`, agentProjectId: projectId, agentName:name})]);
  };
  const { david, project, accounts, browser } = await setup({ connectors: { hub, agentTasks: fakeTasks } });
  const other = (await david('/api/projects', post({name:'other'}))).body;
  const created = await david('/api/bots', post({ projectId: project.id, name:'qa', agentId:'pi' }));
  const base = `/api/bots/${created.body.id}`;
  const scoped = `${base}/triggers?projectId=${other.id}`;
  assert.equal((await david(scoped)).status,404);
  assert.equal((await david(`${base}/grants/${other.id}`,{method:'PUT'})).status,201);
  assert.equal((await david(`${base}/triggers`)).status,400);
  await addTeamMember(accounts,'reader@example.test',PASSWORD);
  const member = browser();
  assert.equal((await member('/api/auth/login',post({email:'reader@example.test',password:PASSWORD}))).status,200);
  assert.equal((await member(scoped)).status,404);
  assert.deepEqual(reads,[]);
  const result = await david(scoped);
  assert.equal(result.status,200,JSON.stringify(result.body));
  assert.deepEqual(result.body.bindings.map((b: {id:string})=>b.id),[`binding-of-${other.id}`]);
  assert.deepEqual(reads,[other.id]);
  assert.equal((await david(`${base}/grants/${other.id}`,{method:'DELETE'})).status,200);
  assert.equal((await david(scoped)).status,404);
  assert.deepEqual(reads,[other.id]);
});

test('ungranted legacy role (by deterministic id or name): GET never adopts or mutates SQLite', async t => {
  const store = openSqliteStore(':memory:');
  t.after(() => store.close());
  const { david, project } = await setup({connectors:{hub:asHub([],[]),agentTasks:fakeTasks}},store);
  const id = botIdFrom(`${project.id}\0qa`);
  const role = {id, teamId: project.teamId, name:'qa', description:'',ref:{runtime:'pi',model:'',options:{}},reuse:'sticky' as const,createdAt:1,updatedAt:1};
  await store.messages.saveConfig({projectId:project.id,roles:[role],limits:{},updatedAt:1});
  const changes = () => store.db.prepare('SELECT total_changes() AS n').get()!.n;
  for (const persisted of [false, true]) {
    if (persisted) await store.bots.save(role);
    const before = changes();
    for (const key of [id,'qa']) assert.equal((await david(`/api/bots/${key}/triggers?projectId=${project.id}`)).status,404);
    assert.equal(changes(),before);
    assert.deepEqual(await store.bots.grantsOf(id),[]);
    assert.equal(!!(await store.bots.byId(id)),persisted);
  }
});

test('project reader cannot see the run of a session they cannot read in that project', async () => {
  const { david, project, deps, accounts, browser } = await setup({
    connectors: {hub: asHub([binding()], [run(0)]), agentTasks: fakeTasks}
  });
  const id = (await david('/api/bots',post({projectId:project.id,name:'qa',agentId:'pi'}))).body.id;
  await saveSession(deps, 'ses_1', project.id, id);
  await addTeamMember(accounts, 'shared@example.test', PASSWORD);
  const reader = (await accounts.users.byEmail('shared@example.test'))!;
  const p = (await deps.projects.byId(project.id))!;
  await deps.projects.save({...p, members:[reader.id]});
  const shared = browser();
  assert.equal((await shared('/api/auth/login',post({email:reader.email,password:PASSWORD}))).status,200);
  const got = await shared(`/api/bots/${id}/triggers?projectId=${project.id}`);
  assert.equal(got.status,200,JSON.stringify(got.body));
  assert.deepEqual(got.body.bindings,[]);
});

test('only in-project groups, scopes and sessions contribute; broken sources/instances are not empty history', async () => {
  const rows: BindingView[] = [];
  const reads: string[] = [];
  const hub = asHub(rows, []);
  const groups = {list: async (_a:unknown, p:string) => ok([{id:'local-group',projectId:p}])} as unknown as GroupChat;
  const { david, deps, project } = await setup({connectors:{hub,agentTasks:fakeTasks},groups:{groups}});
  const other = (await david('/api/projects',post({name:'other'}))).body;
  const id = (await david('/api/bots',post({projectId:project.id,name:'qa',agentId:'pi'}))).body.id;
  const url = `/api/bots/${id}/triggers?projectId=${project.id}`;
  await saveSession(deps,'foreign-session',other.id,id);
  const add = (id:string,over:Partial<BindingView>) => rows.push(binding({id,...over}));
  add('foreign-scope',{projectId:other.id});
  add('foreign-group',{targetKind:'group',groupId:'private-group'});
  add('foreign-main',{mainSessionId:'foreign-session'});
  add('foreign-run',{});
  add('local',{targetKind:'group',groupId:'local-group',projectId:project.id});
  hub.runs = async (_actor,id) => {
    reads.push(id);
    return ok(id==='foreign-run' ? [{...run(1),bindingId:id,sessionId:'foreign-session',reason:'private reason'}] : []);
  };
  const filtered = await david(url);
  assert.equal(filtered.status,200,JSON.stringify(filtered.body));
  assert.deepEqual(filtered.body.bindings.map((b:{id:string})=>b.id),['local']);
  assert.deepEqual(filtered.body.bindings[0].runs,[]);
  assert.deepEqual(reads,['foreign-run','local']);
  assert.doesNotMatch(JSON.stringify(filtered.body),/foreign|private/);
  rows.splice(0,rows.length,binding());
  for (const runs of [
    async () => err(unavailable('private reason')), async () => {throw Error('private reason');},
    async () => ok([{...run(0),bindingId:'foreign-binding'}]), async () => ok([run(0)]) // session cannot be proven
  ]) {
    hub.runs = runs;
    const failed = await david(url);
    assert.equal(failed.status,503);
    assert.equal(failed.body.error.code,'unavailable');
    assert.doesNotMatch(JSON.stringify(failed.body),/private reason|foreign-binding|ses_1/);
  }
});
