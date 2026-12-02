import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { asProjectId, asTeamId, asUserId, asWorkspaceId, authenticateApiToken, type ApiToken, type Bot, type BotGrant, type User } from '@agent-hub/domain';
import { fakeBots } from '@agent-hub/domain/testing';
import { createSqliteApiTokens } from './api-tokens.ts';
import { openSqliteStore } from './store.ts';
import { createSqliteBotRepository, migrateBotsToTeamScope } from './bots.ts';

const bot = (id: string, teamId: string, name: string, createdAt = 10): Bot => ({
  id,
  teamId,
  name,
  displayName: `${name} 的显示名`,
  color: 'sage',
  description: `${name} 的职责`,
  ref: { runtime: 'opencode', model: 'my-codex/go-glm-5.3', options: { mode: 'build', effort: 'high' } },
  reuse: 'per-trace',
  createdAt,
  updatedAt: createdAt
});

const grant = (botId: string, project: string): BotGrant => ({
  botId, projectId: asProjectId(project), workspaceId: null, createdAt: 1, createdBy: null
});

for (const implementation of ['SQLite', 'in-memory'] as const) {
  test(`${implementation}: explicit delete removes all and only this bot's grants; a fresh insert cannot adopt old orphan grants`, async (t) => {
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());
    const repo = implementation === 'SQLite' ? createSqliteBotRepository(db) : fakeBots();
    const qa = bot('bot_a', 'team_a', 'qa');
    const other = bot('bot_b', 'team_b', 'qa');
    await repo.save(qa);
    await repo.save(other);
    await repo.grant(grant(qa.id, 'p1'));
    await repo.grant(grant(qa.id, 'p2'));
    await repo.grant(grant(other.id, 'other'));
    await repo.save({ ...qa, description: 'updated' });
    const moved = { ...grant(qa.id, 'p2'), workspaceId: asWorkspaceId('alternate') };
    await repo.grant({ ...moved, createdAt: 99, createdBy: 'later-editor' });
    assert.deepEqual(await repo.grantsOf(qa.id), [grant(qa.id, 'p1'), moved]);
    await repo.remove(qa.id);
    assert.deepEqual(await repo.grantsForProject(asProjectId('p1')), []);
    assert.deepEqual(await repo.grantsForProject(asProjectId('p2')), []);
    // A row left behind by an older binary; unrelated saves must not perform a global sweep.
    await repo.grant(grant(qa.id, 'orphan'));
    await repo.save(other);
    assert.deepEqual(await repo.grantsOf(qa.id), [grant(qa.id, 'orphan')]);
    await repo.save(qa);
    assert.deepEqual(await repo.grantsOf(qa.id), []);
    assert.deepEqual(await repo.listForProject(asProjectId('orphan')), []);
    assert.deepEqual(await repo.grantsOf(other.id), [grant(other.id, 'other')]);
  });
}

test('explicit delete revokes old bot bearers transactionally, even after same-name recreation', async (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const bots = createSqliteBotRepository(db);
  const apiTokens = createSqliteApiTokens(db);
  const qa = bot('bot_qa', 'team_a', 'qa');
  const user: User = {
    id: asUserId('issuer'), teamId: asTeamId('team_a'), clusterAdmin: false, role: 'member', email: 'u@example.test',
    displayName: 'Issuer', disabledAt: null, deletedAt: null, createdAt: 1, emailVerifiedAt: 1, passwordHash: null
  };
  const credential = (id: string, projectId: string): ApiToken => ({
    id, kind: 'bot', teamId: qa.teamId, userId: user.id, bot: {projectId, name: qa.name}, name: 'integration',
    scopes: ['projects:read'], prefix: 'ahb_', tokenHash: `hash:ahb_${id}`, createdBy: user.id,
    expiresAt: null, revokedAt: null, createdAt: 1, lastUsedAt: null
  });
  const authenticate = (id: string) => authenticateApiToken({
    apiTokens, users: {byId: async () => user, save: async () => {}},
    tokens: {hashOf: raw => `hash:${raw}`, issue: () => {throw Error('not issuing');}}, now: () => 10
  }, `ahb_${id}`);
  await bots.save(qa);
  for (const project of ['p1', 'p2']) {
    await bots.grant(grant(qa.id, project));
    await apiTokens.save(credential(project, project));
    assert.ok((await authenticate(project))?.via?.bot);
  }
  await apiTokens.save({...credential('other-team','p3'), teamId: 'other'});
  await apiTokens.save({...credential('other-name','p1'), bot: {projectId:'p1', name:'other'}});
  // A late failure must roll back both grant deletion and bearer revocation.
  db.exec(`CREATE TRIGGER reject_delete BEFORE DELETE ON bots BEGIN SELECT RAISE(ABORT, 'test rollback'); END`);
  await assert.rejects(bots.remove(qa.id), /test rollback/);
  assert.ok(await bots.byId(qa.id));
  assert.equal((await bots.grantsOf(qa.id)).length, 2);
  assert.ok(await authenticate('p1'));
  db.exec('DROP TRIGGER reject_delete');
  await bots.remove(qa.id);
  await bots.save(qa);
  await bots.grant(grant(qa.id, 'p1'));
  for (const project of ['p1','p2']) {
    assert.equal(await authenticate(project), null);
    assert.equal(typeof (await apiTokens.byId(project))?.revokedAt, 'number');
  }
  assert.ok(await authenticate('other-name'));
  assert.equal((await apiTokens.byId('other-team'))?.revokedAt, null);

  // Reopen/old-version state: before this fix a deleted bot left its grant and
  // bearer behind. An actual insert for that ID may revoke only proven orphans.
  db.prepare('DELETE FROM bots WHERE id = ?').run(qa.id);
  await apiTokens.save(credential('orphan-p1','p1'));
  await apiTokens.save(credential('legacy-elsewhere','p3'));
  assert.ok(await authenticate('orphan-p1'));
  await bots.save(qa);
  assert.deepEqual(await bots.grantsOf(qa.id), []);
  assert.equal(await authenticate('orphan-p1'), null);
  assert.ok(await authenticate('legacy-elsewhere'));
});

test('团队级 bot：两个团队同名互不影响、byName 按团队、listByTeam 排序', async () => {
  const store = openSqliteStore(':memory:');
  await store.bots.save(bot('bot_a', 'team_t1', 'qa', 20));
  await store.bots.save(bot('bot_b', 'team_t1', 'coder', 10));
  // 同名但另一个团队：不撞 UNIQUE(team_id, name)
  await store.bots.save(bot('bot_c', 'team_t2', 'qa', 5));

  assert.deepEqual(await store.bots.byId('bot_a'), bot('bot_a', 'team_t1', 'qa', 20));

  assert.equal((await store.bots.byName('team_t1', 'qa'))?.id, 'bot_a');
  assert.equal(await store.bots.byName('team_t1', 'nope'), null);
  assert.equal((await store.bots.byName('team_t2', 'qa'))?.id, 'bot_c');

  // created_at 再按 name
  assert.deepEqual((await store.bots.listByTeam('team_t1')).map((row) => row.name), ['coder', 'qa']);
  assert.deepEqual((await store.bots.listByTeam('team_t2')).map((row) => row.id), ['bot_c']);
  assert.deepEqual(await store.bots.listByTeam('team_none'), []);

  // 覆盖保存：同一 id 换列，不新增行
  await store.bots.save({ ...bot('bot_a', 'team_t1', 'qa', 20), displayName: '质检', updatedAt: 30 });
  const updated = await store.bots.byId('bot_a');
  assert.equal(updated?.displayName, '质检');
  assert.equal(updated?.updatedAt, 30);
  assert.equal((await store.bots.listByTeam('team_t1')).length, 2);
  store.close();
});

test('团队级 bot：同团队同名撞唯一约束，删掉才能复用', async () => {
  const store = openSqliteStore(':memory:');
  await store.bots.save(bot('bot_a', 'team_t1', 'qa'));
  await assert.rejects(store.bots.save(bot('bot_b', 'team_t1', 'qa')));
  await store.bots.remove('bot_a');
  await store.bots.save(bot('bot_b', 'team_t1', 'qa'));
  assert.equal((await store.bots.byName('team_t1', 'qa'))?.id, 'bot_b');
  assert.equal(await store.bots.byId('bot_a'), null);
  store.close();
});

test('授权：grant → listForProject，重复 grant 只换 workspaceId，revoke 不删 bot', async () => {
  const store = openSqliteStore(':memory:');
  await store.bots.save(bot('bot_a', 'team_t1', 'qa', 20));
  await store.bots.save(bot('bot_b', 'team_t1', 'coder', 10));

  const grantA: BotGrant = {
    botId: 'bot_a',
    projectId: asProjectId('p1'),
    workspaceId: null,
    createdAt: 100,
    createdBy: 'u1'
  };
  await store.bots.grant(grantA);
  assert.deepEqual((await store.bots.listForProject(asProjectId('p1'))).map((row) => row.id), ['bot_a']);
  assert.deepEqual(await store.bots.grantsOf('bot_a'), [grantA]);
  assert.deepEqual(await store.bots.grantsForProject(asProjectId('p1')), [grantA]);

  // listForProject 按 bots.created_at, bots.name（不是授权时间）
  await store.bots.grant({
    botId: 'bot_b',
    projectId: asProjectId('p1'),
    workspaceId: null,
    createdAt: 90,
    createdBy: 'u1'
  });
  assert.deepEqual((await store.bots.listForProject(asProjectId('p1'))).map((row) => row.id), ['bot_b', 'bot_a']);

  // 重复授权（换 workspace / 时间 / 授权人）：workspaceId 更新，createdAt / createdBy 保留原值
  await store.bots.grant({
    botId: 'bot_a',
    projectId: asProjectId('p1'),
    workspaceId: asWorkspaceId('ws_1'),
    createdAt: 999,
    createdBy: 'u2'
  });
  assert.deepEqual(await store.bots.grantsOf('bot_a'), [{ ...grantA, workspaceId: asWorkspaceId('ws_1') }]);
  assert.equal((await store.bots.grantsOf('bot_a')).length, 1);

  // 撤销：项目里不再有它，但 bot 行还在
  await store.bots.revoke('bot_a', asProjectId('p1'));
  assert.deepEqual((await store.bots.listForProject(asProjectId('p1'))).map((row) => row.id), ['bot_b']);
  assert.deepEqual(await store.bots.grantsOf('bot_a'), []);
  assert.notEqual(await store.bots.byId('bot_a'), null);
  assert.deepEqual((await store.bots.grantsForProject(asProjectId('p1'))).map((row) => row.botId), ['bot_b']);
  store.close();
});

/** 老形状的库：bots 按项目存（project_id NOT NULL + UNIQUE(project_id, name)），没有 team_id。 */
const legacyDb = (): DatabaseSync => {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE projects (id TEXT PRIMARY KEY, team_id TEXT);
    CREATE TABLE bots (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      name TEXT NOT NULL,
      doc TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE(project_id, name)
    );
    CREATE INDEX bots_project ON bots(project_id);
    INSERT INTO projects(id, team_id) VALUES ('p1', 'team_a'), ('p2', 'team_b');
  `);
  const doc = JSON.stringify({
    ref: { runtime: 'opencode', model: 'my-codex/go-glm-5.3', options: { mode: 'build', effort: 'high' } },
    displayName: '质检',
    color: 'sage',
    description: 'qa 的职责',
    reuse: 'per-trace'
  });
  db.prepare('INSERT INTO bots VALUES (?, ?, ?, ?, ?, ?)').run('bot_1', 'p1', 'qa', doc, 10, 10);
  db.prepare('INSERT INTO bots VALUES (?, ?, ?, ?, ?, ?)').run('bot_2', 'p2', 'qa', doc, 20, 20);
  return db;
};

const dump = (db: DatabaseSync): string =>
  JSON.stringify({
    bots: db.prepare('SELECT * FROM bots ORDER BY id').all(),
    grants: db.prepare('SELECT * FROM bot_grants ORDER BY bot_id, project_id').all()
  });

test('迁移：项目级 → 团队级 + 授权，幂等，唯一约束换到 team 上', () => {
  const db = legacyDb();
  migrateBotsToTeamScope(db);

  const teams = db.prepare('SELECT id, team_id, name, created_at FROM bots ORDER BY id').all() as unknown as {
    id: string;
    team_id: string;
    name: string;
    created_at: number;
  }[];
  assert.deepEqual(
    teams.map((row) => [row.id, row.team_id, row.name, row.created_at]),
    [
      ['bot_1', 'team_a', 'qa', 10],
      ['bot_2', 'team_b', 'qa', 20]
    ]
  );

  // 每个老 bot 一条授权：project 来自原行，workspace / createdBy 为空，createdAt 沿用老时间
  const grants = db.prepare('SELECT * FROM bot_grants ORDER BY bot_id').all() as unknown as {
    bot_id: string;
    project_id: string;
    workspace_id: string | null;
    created_at: number;
    created_by: string | null;
  }[];
  assert.deepEqual(
    grants.map((row) => [row.bot_id, row.project_id, row.workspace_id, row.created_at, row.created_by]),
    [
      ['bot_1', 'p1', null, 10, null],
      ['bot_2', 'p2', null, 20, null]
    ]
  );

  // UNIQUE(team_id, name) 生效：同团队同名插不进去（不同团队的同名是合法的，迁移后仍在）
  assert.throws(() =>
    db
      .prepare(
        "INSERT INTO bots(id, team_id, name, doc, created_at, updated_at) VALUES ('bot_x', 'team_a', 'qa', '{}', 1, 1)"
      )
      .run()
  );

  // 幂等：再跑一次，两表内容逐字节不变
  const before = dump(db);
  migrateBotsToTeamScope(db);
  assert.equal(dump(db), before);

  // PRAGMA foreign_keys 恢复
  assert.equal((db.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number }).foreign_keys, 1);
  db.close();
});

test('迁移后老数据不丢：listForProject / byName / listByTeam 仍能读到', async () => {
  const db = legacyDb();
  // createSqliteBotRepository 内部会先迁移；这里显式再跑一次也不会重复迁移
  migrateBotsToTeamScope(db);
  const bots = createSqliteBotRepository(db);

  assert.deepEqual((await bots.listForProject(asProjectId('p1'))).map((row) => row.id), ['bot_1']);
  assert.deepEqual((await bots.listForProject(asProjectId('p2'))).map((row) => row.id), ['bot_2']);
  assert.deepEqual((await bots.listForProject(asProjectId('p_missing'))), []);

  const migrated = await bots.byId('bot_1');
  assert.equal(migrated?.teamId, 'team_a');
  assert.equal(migrated?.name, 'qa');
  assert.equal(migrated?.displayName, '质检');
  assert.equal(migrated?.ref.model, 'my-codex/go-glm-5.3');
  assert.equal(migrated?.createdAt, 10);
  assert.equal((await bots.byName('team_a', 'qa'))?.id, 'bot_1');
  assert.deepEqual((await bots.listByTeam('team_a')).map((row) => row.id), ['bot_1']);
  db.close();
});
