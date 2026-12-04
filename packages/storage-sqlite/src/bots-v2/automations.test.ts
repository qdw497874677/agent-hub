import { test } from 'node:test';
import assert from 'node:assert/strict';
import { asProjectId, MIGRATED_PAUSE, type Bot, type ConnectorBinding } from '@agent-hub/domain';
import { openSqliteStore } from '../store.ts';
import { migrateBotsToV2 } from './migrate.ts';
import { migrateAutomationsToV2 } from './automations.ts';

const oldBot = (id: string, name: string): Bot => ({
  id, teamId: 'team_a', name, displayName: name, color: 'sage', description: '',
  ref: { runtime: 'opencode', model: 'hub-cn-glm-flash/glm-5.3-flash', options: {} }, reuse: 'per-trace', createdAt: 10, updatedAt: 10
});
const binding = (id: string, over: Partial<ConnectorBinding> = {}): ConnectorBinding => ({
  id, connector: 'timer', kind: 'tick', agentProjectId: 'p1', agentName: 'qa', projectId: null, name: id, target: 'main', targetKind: 'session', groupId: null,
  params: { everyMin: 60, prompt: 'x' }, enabled: true, pausedReason: null, consecutiveFailures: 0, nextRunAt: null, mainSessionId: null, createdBy: 'u1', timeZone: 'UTC', createdAt: 1, updatedAt: 1, ...over
});

test('自动化迁移：对得上的旧绑定记 bot_id、暂停；群目标和别人的不动；幂等', async (t) => {
  const store = openSqliteStore(':memory:');
  t.after(() => store.close());
  const db = store.db;
  db.prepare("INSERT INTO teams(id,name,owner_id,created_at) VALUES('team_a','A','u1',1)").run();
  await store.bots.save(oldBot('bot_a', 'qa'));
  await store.bots.grant({ botId: 'bot_a', projectId: asProjectId('p1'), workspaceId: null, createdAt: 5, createdBy: 'u1' });
  migrateBotsToV2(db, 100);
  await store.connectors.saveBinding(binding('b_main'));
  await store.connectors.saveBinding(binding('b_new', { target: 'new' }));
  await store.connectors.saveBinding(binding('b_group', { targetKind: 'group', groupId: 'g' }));
  await store.connectors.saveBinding(binding('b_other', { agentName: 'ops' }));
  assert.deepEqual(migrateAutomationsToV2(db, 200), { migrated: 2 });
  const auto = store.botsV2.automations;
  assert.deepEqual(auto.cols('b_main'), { botId: 'bot_a', runsIn: 'main', resultsTo: 'chat', onceBy: null });
  assert.equal(auto.cols('b_new')?.runsIn, 'new');
  assert.equal(auto.cols('b_group'), null);
  assert.equal(auto.cols('b_other'), null);
  const main = await store.connectors.binding('b_main');
  assert.equal(main?.enabled, false);
  assert.equal(main?.pausedReason, MIGRATED_PAUSE);
  assert.equal(main?.agentName, 'qa');
  assert.deepEqual(migrateAutomationsToV2(db, 300), { migrated: 0 });
  assert.deepEqual(auto.idsOf('bot_a').sort(), ['b_main', 'b_new']);
});

test('一次性：到点才算 due；停用 + 已提醒 + 没在途 → 可删', async (t) => {
  const store = openSqliteStore(':memory:');
  t.after(() => store.close());
  const auto = store.botsV2.automations;
  await store.connectors.saveBinding(binding('o1', { connector: 'bot-once', kind: 'once' }));
  auto.setCols('o1', { botId: 'b', runsIn: 'new', resultsTo: 'chat', onceBy: 1000 });
  assert.deepEqual(auto.onceDue(999), []);
  assert.deepEqual(auto.onceDue(1000), ['o1']);
  await store.connectors.saveBinding({ ...(await store.connectors.binding('o1'))!, enabled: false, pausedReason: '已提醒' });
  assert.deepEqual(auto.onceDue(2000), []);
  await store.connectors.insertRun({ id: 'r1', bindingId: 'o1', externalId: 'once', plannedAt: 1000, catchup: false, state: 'delivered', reason: null, sessionId: 's', text: 'x', createdAt: 1, updatedAt: 1 });
  assert.deepEqual(auto.onceSpent('已提醒'), []);
  await store.connectors.saveRun({ id: 'r1', bindingId: 'o1', externalId: 'once', plannedAt: 1000, catchup: false, state: 'done', reason: null, sessionId: 's', text: 'x', createdAt: 1, updatedAt: 2 });
  assert.deepEqual(auto.onceSpent('已提醒'), ['o1']);
});

test('渠道：名单外提示只一次；回复路由只认领一次', (t) => {
  const store = openSqliteStore(':memory:');
  t.after(() => store.close());
  const ch = store.botsV2.channels;
  assert.ok(ch.claimRefusal('b', 'fake:u9', 'c1', 1));
  assert.equal(ch.claimRefusal('b', 'fake:u9', 'c1', 2), false);
  assert.ok(ch.claimRefusal('b', 'fake:u9', 'c2', 3));
  ch.turn({ deliveryId: 'd1', botId: 'b', bindingId: 'x', connector: 'fake', conversation: 'c1', replyTo: 'm1', askedBy: '由 甲（fake）提问' }, 1);
  assert.equal(ch.claimTurn('d1')?.replyTo, 'm1');
  assert.equal(ch.claimTurn('d1'), null);
});
