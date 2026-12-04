import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openSqliteStore } from '../store.ts';

test('待办：编号自增、事件、链接去重；worker 回报每回合一次；删 Bot 级联', (t) => {
  const store = openSqliteStore(':memory:');
  t.after(() => store.close());
  const items = store.botsV2.items;
  const base = { botId: 'b1', title: 'x', description: null, doneMeans: null, status: 'planned' as const, assignee: 'bot', chatId: 'c1', waitingOn: null, question: null, choices: [], snoozedUntil: null, createdAt: 1, updatedAt: 1 };
  const a = items.create({ ...base, uid: 'i1' }, { id: 'e1', itemUid: 'i1', kind: 'created', actor: 'bot:s', data: {}, at: 1 });
  const b = items.create({ ...base, uid: 'i2' }, { id: 'e2', itemUid: 'i2', kind: 'created', actor: 'bot:s', data: {}, at: 1 });
  assert.deepEqual([a.number, b.number], [1, 2]);
  items.update({ ...a, status: 'needs_you', question: '合吗？', choices: ['合', '不合'], updatedAt: 2 }, { id: 'e3', itemUid: 'i1', kind: 'status', actor: 'bot:s', data: { status: 'needs_you' }, at: 2 });
  assert.deepEqual(items.byNumber('b1', 1)?.choices, ['合', '不合']);
  assert.equal(items.list('b1', ['needs_you']).length, 1);
  assert.equal(items.events('i1').length, 2);
  assert.ok(items.link({ itemUid: 'i1', kind: 'pr', ref: 'https://github.com/o/r/pull/1' }));
  assert.equal(items.link({ itemUid: 'i1', kind: 'pr', ref: 'https://github.com/o/r/pull/1' }), false);
  items.saveWork({ id: 'w1', botId: 'b1', chatId: 'c1', itemUid: 'i1', projectId: 'p', taskId: 't', sessionId: 's2', workdirId: null, branch: 'bot/x/1-a', prUrl: null, prState: null, state: 'starting', report: null, createdAt: 1, updatedAt: 1 });
  assert.equal(items.workBySession('s2')?.id, 'w1');
  assert.ok(items.claimReport('w1', 5, 3));
  assert.equal(items.claimReport('w1', 5, 4), false);
  items.removeBot('b1');
  assert.equal(items.list('b1', null).length, 0);
  assert.equal(items.events('i1').length, 0);
});
