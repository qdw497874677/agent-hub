import { test } from 'node:test';
import assert from 'node:assert/strict';
import { asProjectId, DEFAULT_BOT_SETTINGS, type Bot } from '@agent-hub/domain';
import { openSqliteStore } from '../store.ts';
import { migrateBotsToV2, BOTS_V2_MIGRATION } from './migrate.ts';

const oldBot = (id: string, name: string): Bot => ({
  id, teamId: 'team_a', name, displayName: `${name} 显示`, color: 'sage', description: `${name} 的职责`,
  ref: { runtime: 'opencode', model: 'hub-cn-glm-flash/glm-5.3-flash', options: { mode: 'build' } }, reuse: 'per-trace', createdAt: 10, updatedAt: 10
});

test('迁移：备份、档案、SOUL = 原描述、role 记忆并进 MEMORY；幂等；不改旧 doc', async (t) => {
  const store = openSqliteStore(':memory:');
  t.after(() => store.close());
  const db = store.db;
  db.prepare("INSERT INTO teams(id,name,owner_id,created_at) VALUES('team_a','A','u_owner',1)").run();
  await store.bots.save(oldBot('bot_a', 'qa'));
  await store.bots.grant({ botId: 'bot_a', projectId: asProjectId('p1'), workspaceId: null, createdAt: 5, createdBy: 'u_granter' });
  await store.bots.save(oldBot('bot_b', 'ops'));
  db.prepare("INSERT INTO memory_entries(id,scope_key,kind,status,version,updated_at,body) VALUES('m1','role:team_a/qa','fact','active',1,1764547200000,?)")
    .run(JSON.stringify({ title: '用 pnpm', body: '不用 npm', createdAt: 1764547200000 }));
  const before = (db.prepare("SELECT doc FROM bots WHERE id='bot_a'").get() as { doc: string }).doc;
  const first = migrateBotsToV2(db, 2000);
  assert.deepEqual(first, { backedUp: true, profiles: 2, chats: 0 });
  assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE name='bots_pre_v2'").get());
  assert.ok(db.prepare('SELECT 1 FROM schema_migrations WHERE version=?').get(BOTS_V2_MIGRATION));
  const a = await store.botsV2.profile('bot_a');
  assert.equal(a?.handle, 'qa');
  assert.equal(a?.ownerUserId, 'u_granter');
  assert.equal(a?.homeProjectId, 'p1');
  assert.equal(a?.runtime, 'opencode');
  assert.equal((await store.botsV2.profile('bot_b'))?.ownerUserId, 'u_owner');
  assert.equal((await store.botsV2.doc('bot_a', 'SOUL.md'))?.body, '# qa 显示\n\nqa 的职责\n');
  assert.match((await store.botsV2.doc('bot_a', 'MEMORY.md'))!.body, /- 2025-12-01 用 pnpm：不用 npm/);
  assert.equal((db.prepare("SELECT doc FROM bots WHERE id='bot_a'").get() as { doc: string }).doc, before);
  assert.deepEqual(migrateBotsToV2(db, 3000), { backedUp: false, profiles: 0, chats: 0 });
});

test('迁移：旧私聊（bot_direct_binding 里有效的）转成只读历史 chat，作废的不迁；幂等', async (t) => {
  const store = openSqliteStore(':memory:');
  t.after(() => store.close());
  const db = store.db;
  db.prepare("INSERT INTO teams(id,name,owner_id,created_at) VALUES('team_a','A','u_owner',1)").run();
  await store.bots.save(oldBot('bot_a', 'qa'));
  await store.bots.grant({ botId: 'bot_a', projectId: asProjectId('p1'), workspaceId: null, createdAt: 5, createdBy: 'u_granter' });
  // 只造绑定行（会话本身与迁移无关）：关掉外键再插。
  db.exec('PRAGMA foreign_keys=OFF');
  const bind = db.prepare("INSERT INTO bot_direct_binding(project_id,bot_id,account_id,session_id,workspace_id,worker_id,root,active) VALUES('p1','bot_a',?,?,'ws','w','/r',?)");
  bind.run('u_granter', 'ses_live', 1);
  bind.run('u_granter', 'ses_old', 0);
  db.exec('PRAGMA foreign_keys=ON');
  assert.deepEqual(migrateBotsToV2(db, 2000), { backedUp: true, profiles: 1, chats: 1 });
  const chats = await store.botsV2.chats('bot_a', true);
  assert.equal(chats.length, 1);
  assert.equal(chats[0]!.sessionId, 'ses_live');
  assert.equal(chats[0]!.kind, 'chat');
  assert.equal(chats[0]!.origin, 'v1-direct');
  assert.equal(chats[0]!.archivedAt, 2000);
  assert.deepEqual(migrateBotsToV2(db, 3000), { backedUp: false, profiles: 0, chats: 0 });
});

test('文档：If-Match 版本、历史；名单与申请；Home Chat 唯一', async (t) => {
  const store = openSqliteStore(':memory:');
  t.after(() => store.close());
  await store.bots.save(oldBot('bot_a', 'qa'));
  const v2 = store.botsV2;
  await v2.saveProfile({ botId: 'bot_a', teamId: 'team_a', handle: 'qa', displayName: 'QA', avatar: { color: 'sky' }, ownerUserId: 'u1', runtime: 'fakeacp', launch: {}, permissionMode: null, homeProjectId: null, homeWorkdirId: null, paused: false, firstRun: true, settings: DEFAULT_BOT_SETTINGS, createdAt: 1, updatedAt: 1 });
  const w1 = await v2.putDoc('bot_a', 'SOUL.md', 'a', 'owner:u1', 1, null);
  assert.ok(w1.ok);
  assert.equal((await v2.putDoc('bot_a', 'SOUL.md', 'b', 'owner:u1', 2, null)).ok, false);
  const w2 = await v2.putDoc('bot_a', 'SOUL.md', 'b', 'owner:u1', 2, 1);
  assert.ok(w2.ok && w2.doc.version === 2);
  assert.deepEqual((await v2.docHistory('bot_a', 'SOUL.md', 10)).map((d) => d.body), ['b', 'a']);
  await v2.addAsker({ botId: 'bot_a', kind: 'user', subject: 'u2', label: 'Bob', addedBy: 'u1', addedAt: 1 });
  assert.equal((await v2.askers('bot_a')).length, 1);
  assert.ok(await v2.removeAsker('bot_a', 'user', 'u2'));
  const r1 = await v2.requestAsk({ id: 'r1', botId: 'bot_a', userId: 'u3', label: 'C', text: 'hi', createdAt: 1, resolvedAt: null, resolution: null });
  const r2 = await v2.requestAsk({ id: 'r2', botId: 'bot_a', userId: 'u3', label: 'C', text: 'again', createdAt: 2, resolvedAt: null, resolution: null });
  assert.equal(r2.id, r1.id);
  assert.ok(await v2.resolveAskerRequest('r1', 'approved', 3));
  assert.equal((await v2.askerRequests('bot_a', true)).length, 0);
  const chat = { id: 'c1', botId: 'bot_a', kind: 'home' as const, sessionId: 's1', askerUserId: 'u1', origin: null, title: null, archivedAt: null, createdAt: 1, updatedAt: 1 };
  await v2.saveChat(chat);
  await assert.rejects(v2.saveChat({ ...chat, id: 'c2', sessionId: 's2' }));
  await v2.archiveChat('c1', 5);
  await v2.saveChat({ ...chat, id: 'c2', sessionId: 's2' });
  assert.equal((await v2.homeChat('bot_a', 'u1'))?.id, 'c2');
  assert.equal((await v2.chats('bot_a', true)).length, 2);
});
