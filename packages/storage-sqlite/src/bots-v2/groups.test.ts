import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openSqliteStore } from '../store.ts';

test('群：帖子 requestId 幂等、同一轮只叫醒一次、转投只认领一次', (t) => {
  const store = openSqliteStore(':memory:');
  t.after(() => store.close());
  const groups = store.botsV2.groups;
  groups.save({ id: 'g1', teamId: 't1', name: '发版', members: ['a', 'b'], replyMode: { kind: 'all' }, room: 1, held: null, limits: { maxRounds: 6, maxMessages: 30 }, createdBy: 'u1', createdAt: 1, updatedAt: 1 });
  assert.equal(groups.byTeam('t1').length, 1);
  assert.equal(groups.byTeam('t2').length, 0);
  const p = { id: 'p1', groupId: 'g1', room: 1, author: 'user:u1', authorName: '甲', text: 'hi', chain: 'p1', depth: 0, at: 1 };
  assert.equal(groups.post(p, 'r1').replay, false);
  assert.equal(groups.post({ ...p, id: 'p2' }, 'r1').post.id, 'p1');
  assert.equal(groups.count('g1', 1), 1);
  assert.equal(groups.count('g1', 2), 0);
  assert.ok(groups.claimWake('p1', 'a'));
  assert.equal(groups.claimWake('p1', 'a'), false);
  assert.deepEqual(groups.woken('p1'), ['a']);
  groups.relay({ deliveryId: 'd1', kind: 'group', botId: 'a', groupId: 'g1', chain: 'p1', depth: 0, initiator: 'u1', replyChatId: null });
  assert.equal(groups.claimRelay('d1')?.botId, 'a');
  assert.equal(groups.claimRelay('d1'), null);
  assert.equal(groups.claimRelay('nope'), null);
  groups.remove('g1');
  assert.equal(groups.group('g1'), null);
  assert.equal(groups.posts('g1', 1).length, 0);
});
