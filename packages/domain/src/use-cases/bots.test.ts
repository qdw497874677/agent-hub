import { test } from 'node:test';
import assert from 'node:assert/strict';
import { botIdFrom, type PersistentAgent, type ConnectorBinding, type MessagingConfig } from '../index.ts';
import { createProject } from '../project.ts';
import type { Principal, User } from '../account.ts';
import { inMemoryDeps } from '../testing/in-memory.ts';
import {
  createBotUseCase,
  botGrantsUseCase,
  grantBotUseCase,
  getBotUseCase,
  listBotsUseCase,
  listTeamBotsUseCase,
  loadBotConfig,
  removeBotUseCase,
  revokeBotUseCase,
  updateBotUseCase
} from './bots.ts';

const user: User = {
  id: 'u1',
  email: 'alice@x.test',
  displayName: 'Alice',
  role: 'member',
  passwordHash: null,
  emailVerifiedAt: 1,
  disabledAt: null,
  createdAt: 1,
  teamId: 'T',
  clusterAdmin: false,
  deletedAt: null
} as unknown as User;
const alice = { user, loginId: 'l' } as unknown as Principal;

/** 只提供 config() 的旧配置端口；legacy 是「迁移前仍躺在 agent_messaging_config.roles 里的数据」。 */
function world(legacy: MessagingConfig | null = null) {
  const memory = inMemoryDeps();
  const messages = { config: async () => legacy };
  const deps = { ...memory.deps, messages };
  return { deps, memory };
}

async function withProject() {
  const w = world();
  const project = createProject({ name: 'p', now: 1, teamId: 'T', createdBy: 'u1' });
  assert.ok(project.ok);
  await w.deps.projects.save(project.value);
  return { ...w, project: project.value };
}

test('团队 bot 管理：其他团队的 admin 和集群管理员不能仅凭角色跨团队操作', async (t) => {
  const { deps, project } = await withProject();
  const created = await createBotUseCase(deps, alice, project.id, { name: 'qa', agentId: 'pi' });
  assert.ok(created.ok);
  const outsider = { ...alice, user: { ...user, teamId: 'other', role: 'admin' } } as unknown as Principal;
  const operator = { ...outsider, user: { ...outsider.user, clusterAdmin: true } } as Principal;
  for (const [label, actor] of [['admin', outsider], ['cluster admin', operator]] as const) {
    const operations = [
      ['list', () => listTeamBotsUseCase(deps, actor, 'T')],
      ['get', () => getBotUseCase(deps, actor, created.value.id)],
      ['grants', () => botGrantsUseCase(deps, actor, created.value.id)],
      ['update', () => updateBotUseCase(deps, actor, created.value.id, { description: 'unauthorized' })],
      ['remove', () => removeBotUseCase(deps, actor, created.value.id)]
    ] as const;
    for (const [operation, run] of operations) {
      await t.test(`${label}: ${operation}`, async () => {
        const result = await run();
        assert.ok(!result.ok && result.error.code === 'forbidden');
      });
    }
  }
  assert.equal((await deps.bots.byId(created.value.id))?.description, '');
  assert.equal((await deps.bots.grantsOf(created.value.id)).length, 1);
});

test('团队 bot 管理：同团队 admin 和成员仍可列出、读取、编辑和删除', async () => {
  const { deps, project } = await withProject();
  const admin = { ...alice, user: { ...user, role: 'admin' } } as Principal;
  for (const [name, actor] of [['admin-bot', admin], ['member-bot', alice]] as const) {
    const created = await createBotUseCase(deps, alice, project.id, { name, agentId: 'pi' });
    assert.ok(created.ok);
    const list = await listTeamBotsUseCase(deps, actor, 'T');
    assert.ok(list.ok && list.value.some((bot) => bot.id === created.value.id));
    assert.ok((await getBotUseCase(deps, actor, created.value.id)).ok);
    const grants = await botGrantsUseCase(deps, actor, created.value.id);
    assert.ok(grants.ok && grants.value.length === 1);
    assert.ok((await updateBotUseCase(deps, actor, created.value.id, { description: 'updated' })).ok);
    assert.ok((await removeBotUseCase(deps, actor, created.value.id)).ok);
  }
});

test('bot 用例：创建、查重、按项目列、按 id 取', async () => {
  const { deps, project } = await withProject();
  const created = await createBotUseCase(deps, alice, project.id, { name: 'qa', agentId: 'pi', description: '测试' });
  assert.ok(created.ok, created.ok ? '' : created.error.message);
  assert.match(created.value.id, /^bot_[0-9a-f]{16}$/);
  assert.equal(created.value.teamId, project.teamId ?? 'team_legacy');
  assert.equal(created.value.reuse, 'sticky');

  const duplicate = await createBotUseCase(deps, alice, project.id, { name: 'qa', agentId: 'pi' });
  assert.ok(!duplicate.ok && /已经有了/.test(duplicate.error.message));

  const badName = await createBotUseCase(deps, alice, project.id, { name: 'QA 测试', agentId: 'pi' });
  assert.ok(!badName.ok);

  const listed = await listBotsUseCase(deps, alice, project.id);
  assert.ok(listed.ok);
  assert.deepEqual(listed.value.map((bot) => bot.name), ['qa']);

  const got = await getBotUseCase(deps, alice, created.value.id);
  assert.ok(got.ok);
  assert.equal(got.value.name, 'qa');
});

test('bot 用例：能改字段，不能改 name', async () => {
  const { deps, project } = await withProject();
  const created = await createBotUseCase(deps, alice, project.id, { name: 'qa', agentId: 'pi' });
  assert.ok(created.ok);

  const renamed = await updateBotUseCase(deps, alice, created.value.id, { name: 'qc' });
  assert.ok(!renamed.ok);
  assert.ok(!renamed.ok && renamed.error.code === 'invalid' && /建好就不能改/.test(renamed.error.message));

  const edited = await updateBotUseCase(deps, alice, created.value.id, { displayName: '质检', description: '新职责', color: 'rose' });
  assert.ok(edited.ok, edited.ok ? '' : edited.error.message);
  assert.equal(edited.value.name, 'qa');
  assert.equal(edited.value.displayName, '质检');
  assert.equal(edited.value.description, '新职责');
  assert.equal(edited.value.color, 'rose');

  // 同名传回来不算改名
  const same = await updateBotUseCase(deps, alice, created.value.id, { name: 'qa', displayName: '质检 v2' });
  assert.ok(same.ok, same.ok ? '' : same.error.message);
  assert.equal(same.value.displayName, '质检 v2');
});

test('换运行时只清除未显式指定的模型和选项，同一运行时保留旧值', async () => {
  const { deps, project } = await withProject();
  const created = await createBotUseCase(deps, alice, project.id, {
    name: 'qa', agentId: 'pi', model: 'shared/model', options: { thinking: 'high' },
    displayName: '质检', color: 'rose', description: '保留职责', reuse: 'per-trace'
  });
  assert.ok(created.ok);
  const id = created.value.id;
  const same = await updateBotUseCase(deps, alice, id, { agentId: ' pi ', description: '更新职责' });
  assert.ok(same.ok);
  assert.deepEqual(same.value.ref, { runtime: 'pi', model: 'shared/model', options: { thinking: 'high' } });

  const changed = await updateBotUseCase(deps, alice, id, { agentId: 'opencode' });
  assert.ok(changed.ok);
  assert.deepEqual(changed.value.ref, { runtime: 'opencode', model: '', options: {} });
  assert.equal(changed.value.displayName, '质检');
  assert.equal(changed.value.color, 'rose');
  assert.equal(changed.value.description, '更新职责');
  assert.equal(changed.value.reuse, 'per-trace');
  const reread = await getBotUseCase(deps, alice, id);
  assert.ok(reread.ok);
  assert.deepEqual(reread.value.ref, changed.value.ref);
  const config = await loadBotConfig(deps, project.id);
  assert.deepEqual(config.roles[0]?.ref, changed.value.ref);

  // 相同 slug 也可以显式重新选择；显式选项不能被重置覆盖。
  const explicit = await updateBotUseCase(deps, alice, id, { agentId: 'grok', model: 'shared/model', options: { effort: 'high' } });
  assert.ok(explicit.ok, explicit.ok ? '' : explicit.error.message);
  assert.deepEqual(explicit.value.ref, { runtime: 'grok', model: 'shared/model', options: { effort: 'high' } });
  const onlyModel = await updateBotUseCase(deps, alice, id, { agentId: 'pi', model: 'other/model' });
  assert.ok(onlyModel.ok);
  assert.deepEqual(onlyModel.value.ref, { runtime: 'pi', model: 'other/model', options: {} });
  const onlyOptions = await updateBotUseCase(deps, alice, id, { agentId: 'grok', options: { effort: 'low' } });
  assert.ok(onlyOptions.ok);
  assert.deepEqual(onlyOptions.value.ref, { runtime: 'grok', model: '', options: { effort: 'low' } });
});

test('bot 用例：删除 Bot 和它的项目授权', async () => {
  const { deps, project } = await withProject();
  const created = await createBotUseCase(deps, alice, project.id, { name: 'qa', agentId: 'pi' });
  assert.ok(created.ok);
  const removed = await removeBotUseCase(deps, alice, created.value.id);
  assert.deepEqual(removed, { ok: true, value: { removed: true } });
  assert.equal(await deps.bots.byId(created.value.id), null);
  assert.deepEqual(await deps.bots.grantsOf(created.value.id), []);
  assert.ok(!(await getBotUseCase(deps, alice, created.value.id)).ok);
});

test('bot 用例：删除顺手清掉连接器 binding 与上下文设置（#221）', async () => {
  const { deps, project } = await withProject();
  const created = await createBotUseCase(deps, alice, project.id, { name: 'qa', agentId: 'pi' });
  assert.ok(created.ok);
  const asked: { projectId: string; name: string }[] = [];
  const deleted: string[] = [];
  const cleared: { key: string; value: unknown }[] = [];
  const wired = {
    ...deps,
    connectors: {
      bindingsOf: async (projectId: string, name: string) => {
        asked.push({ projectId, name });
        return name === 'qa' ? ([{ id: 'b1' }, { id: 'b2' }] as unknown as ConnectorBinding[]) : [];
      },
      deleteBinding: async (id: string) => void deleted.push(id)
    },
    contextSettings: { set: async (key: string, value: unknown) => void cleared.push({ key, value }) }
  };
  const removed = await removeBotUseCase(wired, alice, created.value.id);
  assert.ok(removed.ok, removed.ok ? '' : removed.error.message);
  assert.deepEqual(asked, [{ projectId: project.id, name: 'qa' }]);
  assert.deepEqual(deleted, ['b1', 'b2']);
  // 新旧两套键都清（旧库还有 role:<pid>:<name>）
  assert.deepEqual(cleared, [
    { key: `bot:${project.id}:qa`, value: null },
    { key: `role:${project.id}:qa`, value: null }
  ]);
  // 别的 bot 的 binding 不动
  const coder = await createBotUseCase(deps, alice, project.id, { name: 'coder', agentId: 'pi' });
  assert.ok(coder.ok);
  await removeBotUseCase(wired, alice, coder.value.id);
  assert.deepEqual(deleted, ['b1', 'b2']);
});

test('bot 用例：改名被拒；同名重建沿用确定 id，不同名字不会拿到同一个 id（#221）', async () => {
  const { deps, project } = await withProject();
  const first = await createBotUseCase(deps, alice, project.id, { name: 'qa', agentId: 'pi' });
  assert.ok(first.ok);
  const rename = await updateBotUseCase(deps, alice, first.value.id, { name: 'qc' });
  assert.ok(!rename.ok && /建好就不能改/.test(rename.error.message));

  const other = await createBotUseCase(deps, alice, project.id, { name: 'coder', agentId: 'pi' });
  assert.ok(other.ok);
  assert.notEqual(other.value.id, first.value.id);

  // 删掉再建同名：id 只由 (projectId, name) 决定，仍会得到同一个 id（bot.ts 有意为之），
  // 所以不会把旧会话串到「另一个 bot」上；想彻底隔离只能换 id 生成策略。
  assert.ok((await removeBotUseCase(deps, alice, first.value.id)).ok);
  const again = await createBotUseCase(deps, alice, project.id, { name: 'qa', agentId: 'pi' });
  assert.ok(again.ok);
  assert.equal(again.value.id, first.value.id);
  assert.notEqual(again.value.id, other.value.id);
});

test('消息配置从 bots 表读，不再读旧 roles JSON', async () => {
  const w = await withProject();
  const created = await createBotUseCase(w.deps, alice, w.project.id, { name: 'qa', agentId: 'pi' });
  assert.ok(created.ok);
  const config = await loadBotConfig(w.deps, w.project.id);
  assert.deepEqual(config.roles.map((bot) => bot.name), ['qa']);
  assert.equal(config.roles[0]?.id, created.value.id);
});

test('bots 表为空时回落到旧 roles JSON（只读、不写回）', async () => {
  const legacyRole = {
    name: 'reviewer',
    description: '审代码',
    ref: { runtime: 'pi', model: 'm', options: {} },
    reuse: 'sticky' as const
  };
  const w = await withProject();
  const legacy: MessagingConfig = {
    projectId: w.project.id,
    roles: [legacyRole] as never,
    limits: { maxDepth: 6 },
    updatedAt: 42
  };
  const deps = { ...w.deps, messages: { config: async () => legacy } };

  const listed = await listBotsUseCase(deps, alice, w.project.id);
  assert.ok(listed.ok);
  assert.deepEqual(listed.value.map((bot) => bot.name), ['reviewer']);
  const fallback: PersistentAgent = listed.value[0]!;
  assert.equal(fallback.id, botIdFrom(`${w.project.id}\0reviewer`));
  assert.equal(fallback.teamId, w.project.teamId ?? 'team_legacy');
  assert.equal(fallback.createdAt, 42);

  const config = await loadBotConfig(deps, w.project.id);
  assert.deepEqual(config.roles.map((bot) => bot.name), ['reviewer']);
  assert.deepEqual(config.limits, { maxDepth: 6 });
  assert.equal(config.updatedAt, 42);

  // 回落是只读的：表里仍然没有
  assert.deepEqual(await deps.bots.listForProject(w.project.id), []);
});

test('旧 bot 按 id 读取及未授权操作不补写；获准编辑后保留旧项目授权', async () => {
  const w = await withProject();
  const role = { name: 'reviewer', description: 'old', ref: { runtime: 'pi', model: '', options: {} }, reuse: 'sticky' as const };
  const legacy: MessagingConfig = { projectId: w.project.id, roles: [role] as never, limits: {}, updatedAt: 42 };
  const deps = {
    ...w.deps,
    messages: { config: async (projectId: string) => projectId === w.project.id ? legacy : null },
    policy: { context: async () => ({ hubTeamId: 'T', settings: { membersCanAddMachines: true } }), worker: async () => ({ teamId: 'T' }) }
  };
  const id = botIdFrom(`${w.project.id}\0reviewer`);
  const outsider = { ...alice, user: { ...user, teamId: 'other', role: 'admin' } } as unknown as Principal;
  assert.ok(!(await getBotUseCase(deps, outsider, id)).ok);
  assert.ok(!(await botGrantsUseCase(deps, outsider, id)).ok);
  assert.ok(!(await updateBotUseCase(deps, outsider, id, { description: 'bad' })).ok);
  assert.ok(!(await removeBotUseCase(deps, outsider, id)).ok);
  assert.ok(!(await grantBotUseCase(deps, outsider, id, w.project.id)).ok);
  assert.ok(!(await revokeBotUseCase(deps, outsider, id, w.project.id)).ok);
  assert.equal(await deps.bots.byId(id), null);
  assert.deepEqual(await deps.bots.grantsOf(id), []);
  assert.ok((await getBotUseCase(deps, alice, id)).ok);
  assert.ok((await botGrantsUseCase(deps, alice, id)).ok);
  assert.equal(await deps.bots.byId(id), null);
  assert.deepEqual(await deps.bots.grantsOf(id), []);
  const edited = await updateBotUseCase(deps, alice, id, { description: 'new' });
  assert.ok(edited.ok);
  assert.equal((await deps.bots.byId(id))?.description, 'new');
  assert.deepEqual((await deps.bots.grantsOf(id)).map((g) => g.projectId), [w.project.id]);
});

test('撤销只清理确属该项目的授权，不影响跨团队或未授权项目的同名引用', async () => {
  const w = await withProject();
  const otherTeam = createProject({ name: 'other team', now: 2, teamId: 'other', createdBy: 'u1' });
  const ungranted = createProject({ name: 'ungranted', now: 3, teamId: 'T', createdBy: 'u1' });
  assert.ok(otherTeam.ok && ungranted.ok);
  await w.deps.projects.save(otherTeam.value);
  await w.deps.projects.save(ungranted.value);
  const bot = await createBotUseCase(w.deps, alice, w.project.id, { name: 'qa', agentId: 'pi' });
  assert.ok(bot.ok);
  const effects: string[] = [];
  const deps = {
    ...w.deps,
    detach: async () => { effects.push('detach'); },
    connectors: { bindingsOf: async () => { effects.push('bindingsOf'); return []; }, deleteBinding: async () => { effects.push('deleteBinding'); } },
    contextSettings: { set: async () => { effects.push('set'); } }
  };
  assert.ok(!(await revokeBotUseCase(deps, alice, bot.value.id, otherTeam.value.id)).ok);
  await revokeBotUseCase(deps, alice, bot.value.id, ungranted.value.id);
  assert.deepEqual(effects, []);
  assert.deepEqual((await deps.bots.grantsOf(bot.value.id)).map((g) => g.projectId), [w.project.id]);
  assert.ok((await revokeBotUseCase(deps, alice, bot.value.id, w.project.id)).ok);
  assert.deepEqual(effects, ['detach', 'bindingsOf', 'set', 'set']);
});

test('旧 bot 可授权新项目、撤销旧授权或删除，补写仅发生在获准写操作', async (t) => {
  for (const operation of ['grant', 'revoke', 'remove'] as const) {
    await t.test(operation, async () => {
      const w = await withProject();
      const role = { name: 'reviewer', description: 'old', ref: { runtime: 'pi', model: '', options: {} }, reuse: 'sticky' as const };
      const legacy: MessagingConfig = { projectId: w.project.id, roles: [role] as never, limits: {}, updatedAt: 42 };
      const deps = { ...w.deps, messages: { config: async (projectId: string) => projectId === w.project.id ? legacy : null } };
      const other = createProject({ name: 'other', now: 2, teamId: 'T', createdBy: 'u1' });
      assert.ok(other.ok);
      await deps.projects.save(other.value);
      const id = botIdFrom(`${w.project.id}\0reviewer`);
      if (operation === 'grant') {
        assert.ok((await grantBotUseCase(deps, alice, id, other.value.id)).ok);
        assert.deepEqual(new Set((await deps.bots.grantsOf(id)).map((g) => g.projectId)), new Set([w.project.id, other.value.id]));
      } else if (operation === 'revoke') {
        const detached: string[] = [];
        assert.ok((await revokeBotUseCase({ ...deps, detach: async (_actor, projectId) => { detached.push(projectId); } }, alice, id, w.project.id)).ok);
        assert.ok(await deps.bots.byId(id));
        assert.deepEqual(await deps.bots.grantsOf(id), []);
        assert.deepEqual(detached, [w.project.id]);
      } else {
        assert.ok((await removeBotUseCase(deps, alice, id)).ok);
        assert.equal(await deps.bots.byId(id), null);
        assert.deepEqual(await deps.bots.grantsOf(id), []);
      }
    });
  }
});

test('授权：可授到同团队的另一个项目；撤销后该项目列表不再有它，并把它从那个项目的群里移出', async () => {
  const w = await withProject();
  const other = createProject({ name: 'q', now: 2, teamId: 'T', createdBy: 'u1' });
  assert.ok(other.ok);
  await w.deps.projects.save(other.value);
  const created = await createBotUseCase(w.deps, alice, w.project.id, { name: 'qa', agentId: 'pi' });
  assert.ok(created.ok);

  const detached: string[] = [];
  const deps = {
    ...w.deps,
    detach: async (_actor: unknown, projectId: string, name: string) => {
      detached.push(`${projectId}:${name}`);
      return [];
    }
  };
  const { grantBotUseCase, revokeBotUseCase } = await import('./bots.ts');
  const granted = await grantBotUseCase(deps as never, alice, created.value.id, other.value.id, null);
  assert.ok(granted.ok, granted.ok ? '' : granted.error.message);
  assert.deepEqual((await deps.bots.listForProject(other.value.id)).map((bot) => bot.name), ['qa']);

  const revoked = await revokeBotUseCase(deps as never, alice, created.value.id, other.value.id);
  assert.ok(revoked.ok);
  assert.deepEqual(await deps.bots.listForProject(other.value.id), []);
  assert.deepEqual(detached, [`${other.value.id}:qa`]);
  // 原来的授权不受影响。
  assert.deepEqual((await deps.bots.listForProject(w.project.id)).map((bot) => bot.name), ['qa']);
});
