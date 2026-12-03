import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { asProjectId, asSessionId, type Group, type GroupDelivery } from '@agent-hub/domain';
import { openSqliteStore } from './store.ts';

const group: Group = {
  id: 'g1', projectId: asProjectId('p'), name: '群', members: ['coder'], hostRole: null, speakingStrategy: 'host',
  limits: { maxRounds: 3, maxMessages: 10 }, held: [], needsUser: false, createdBy: 'alice', createdAt: 1, updatedAt: 1
};
const delivery = (over: Partial<GroupDelivery>): GroupDelivery => ({
  id: 'd1', groupId: 'g1', threadId: 't1', round: 1, purpose: 'member', role: 'coder', sessionId: asSessionId('s1'),
  status: 'queued', result: null, score: null, prompt: 'p', note: '', createdAt: 5, deliveredAt: null, updatedAt: 5, ...over
});

test('群聊存储往返：群 / 消息 seq / 对话 / 投递队列 / 常驻会话，重开库还在', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-grp-'));
  try {
    const path = join(dir, 'hub.db');
    {
      const store = openSqliteStore(path);
      await store.groups.saveGroup(group);
      await store.groups.saveGroup({ ...group, name: '改名' });
      const a = await store.groups.appendPost({ id: 'p1', groupId: 'g1', threadId: null, round: 0, author: { kind: 'system' }, body: 'a', mentions: [], needsUser: false, createdAt: 1 });
      const b = await store.groups.appendPost({ id: 'p2', groupId: 'g1', threadId: 't1', round: 0, author: { kind: 'user', id: 'alice', name: 'alice' }, body: 'b', mentions: [], needsUser: false, createdAt: 2 });
      assert.deepEqual([a.seq, b.seq], [1, 2]);
      await store.groups.saveThread({ id: 't1', groupId: 'g1', rootPostId: 'p2', status: 'running', round: 1, messages: 0, createdAt: 2, updatedAt: 2 });
      await store.groups.saveDelivery(delivery({}));
      await store.groups.saveDelivery(delivery({ id: 'd2', status: 'delivered', createdAt: 6 }));
      await store.groups.setSession('g1', 'coder', asSessionId('s1'));
      store.close?.();
    }
    const store = openSqliteStore(path);
    assert.equal((await store.groups.group('g1'))?.name, '改名');
    assert.equal((await store.groups.groupsOf(asProjectId('p'))).length, 1);
    assert.deepEqual((await store.groups.posts('g1', null, 1)).map((p) => p.id), ['p2']);
    assert.deepEqual((await store.groups.posts('g1', 0, 10)).map((p) => p.seq), [1, 2]);
    assert.equal((await store.groups.runningThreads('g1')).length, 1);
    assert.deepEqual((await store.groups.queuedFor(asSessionId('s1'))).map((d) => d.id), ['d1']);
    assert.deepEqual((await store.groups.deliveredTo(asSessionId('s1'))).map((d) => d.id), ['d2']);
    assert.equal((await store.groups.openBefore(6)).length, 1);
    assert.equal(await store.groups.sessionFor('g1', 'coder'), 's1');
    assert.deepEqual(await store.groups.memberOfSession(asSessionId('s1')), { groupId: 'g1', role: 'coder' });
    assert.equal(await store.groups.memberOfSession(asSessionId('zz')), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('client post reservation is atomic, scoped, and survives reopening', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-grp-client-'));
  try {
    const path = join(dir, 'hub.db');
    const a = openSqliteStore(path);
    const b = openSqliteStore(path);
    const post = (id: string, groupId = 'g1') => ({ id, groupId, threadId: null, round: 0, author: { kind: 'user' as const, id: 'alice', name: 'alice' }, body: 'hi', mentions: [], needsUser: false, createdAt: 1 });
    const [one, two] = await Promise.all([
      a.groups.admitClientPost(post('p1'), 'alice', 'key', 'hi'),
      b.groups.admitClientPost(post('p2'), 'alice', 'key', 'different')
    ]);
    assert.equal(Number(one.created) + Number(two.created), 1);
    assert.equal(one.post.id, two.post.id);
    assert.equal(one.requestBody, two.requestBody);
    const author = await a.groups.admitClientPost(post('p3'), 'bob', 'key', 'hi');
    const group = await b.groups.admitClientPost(post('p4', 'g2'), 'alice', 'key', 'hi');
    assert.ok(author.created && group.created);
    a.close?.(); b.close?.();
    const reopened = openSqliteStore(path);
    assert.equal((await reopened.groups.clientPost('g1', 'alice', 'key'))?.id, one.post.id);
    assert.equal((await reopened.groups.admitClientPost(post('p5'), 'alice', 'key', 'different')).requestBody, one.requestBody);
    assert.equal(await reopened.groups.clientPost('g2', 'bob', 'key'), null);
    reopened.close?.();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('群已读位置：未读不算自己发的；标已读只进不退；重开库还在', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-grp-read-'));
  try {
    const path = join(dir, 'hub.db');
    {
      const store = openSqliteStore(path);
      await store.groups.saveGroup(group);
      for (const [i, author] of [{ kind: 'system' }, { kind: 'user', id: 'alice', name: 'alice' }, { kind: 'user', id: 'bob', name: 'bob' }].entries()) {
        await store.groups.appendPost({ id: `p${i}`, groupId: 'g1', threadId: null, round: 0, author: author as never, body: 'x', mentions: [], needsUser: false, createdAt: i });
      }
      assert.equal(await store.groups.unreadCount('g1', 'alice'), 2);
      assert.equal(await store.groups.unreadCount('g1', 'carol'), 3);
      assert.equal(await store.groups.latestSeq('g1'), 3);
      await store.groups.markRead('g1', 'alice', 2);
      await store.groups.markRead('g1', 'alice', 1);
      assert.equal(await store.groups.unreadCount('g1', 'alice'), 1);
      store.close?.();
    }
    const store = openSqliteStore(path);
    assert.equal(await store.groups.unreadCount('g1', 'alice'), 1);
    assert.equal(await store.groups.latestSeq('nope'), 0);
    store.close?.();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('表情反应：往返、去重、按 createdAt 升序；重开库还在', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-grp-react-'));
  try {
    const path = join(dir, 'hub.db');
    const alice = { kind: 'user' as const, name: 'alice' };
    const coder = { kind: 'agent' as const, name: 'coder' };
    {
      const store = openSqliteStore(path);
      await store.groups.saveGroup(group);
      await store.groups.appendPost({ id: 'p1', groupId: 'g1', threadId: null, round: 0, author: { kind: 'user', id: 'alice', name: 'alice' }, body: 'a', mentions: [], needsUser: false, createdAt: 1 });
      await store.groups.addReaction('g1', 'p1', alice, '👍', 10);
      await store.groups.addReaction('g1', 'p1', coder, '✅', 11);
      await store.groups.addReaction('g1', 'p1', alice, '👍', 12); // 幂等
      await store.groups.addReaction('g1', 'p1', coder, '👀', 9);
      const map = await store.groups.reactions('g1', ['p1', 'p2']);
      assert.deepEqual(map.get('p1')!.map((r) => [r.emoji, r.actor.name, r.createdAt]), [['👀', 'coder', 9], ['👍', 'alice', 10], ['✅', 'coder', 11]]);
      assert.equal(map.has('p2'), false);
      assert.equal((await store.groups.reactions('g1', [])).size, 0);
      await store.groups.removeReaction('g1', 'p1', alice, '👍');
      store.close?.();
    }
    const store = openSqliteStore(path);
    const map = await store.groups.reactions('g1', ['p1']);
    assert.deepEqual(map.get('p1')!.map((r) => r.emoji), ['👀', '✅']);
    await store.groups.removeReaction('g1', 'p1', alice, '👍'); // 撤不存在的也算成功
    store.close?.();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('群帖 external_id：同 externalId 幂等查到同一条，重复插入被唯一索引挡住；重开库还在（#219 C3）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-grp-ext-'));
  try {
    const path = join(dir, 'hub.db');
    {
      const store = openSqliteStore(path);
      await store.groups.saveGroup(group);
      const a = await store.groups.appendPost({ id: 'e1', groupId: 'g1', threadId: null, round: 0, author: { kind: 'external', name: 'Ada' }, body: 'hi', mentions: [], needsUser: false, createdAt: 1, externalId: 'x1' });
      assert.equal(a.seq, 1);
      assert.equal(a.externalId, 'x1');
      assert.equal((await store.groups.postByExternalId('g1', 'x1'))?.id, 'e1');
      assert.equal(await store.groups.postByExternalId('g1', 'nope'), null);
      const plain = await store.groups.appendPost({ id: 'p2', groupId: 'g1', threadId: null, round: 0, author: { kind: 'user', id: 'alice', name: 'alice' }, body: 'b', mentions: [], needsUser: false, createdAt: 2 });
      assert.equal(plain.externalId, undefined, '普通帖不带 external_id');
      // 部分唯一索引只作用于 external_id 非空的帖
      await assert.rejects(() => store.groups.appendPost({ id: 'e2', groupId: 'g1', threadId: null, round: 0, author: { kind: 'external', name: 'Ada' }, body: 'again', mentions: [], needsUser: false, createdAt: 3, externalId: 'x1' }));
      store.close?.();
    }
    const store = openSqliteStore(path);
    assert.equal((await store.groups.postByExternalId('g1', 'x1'))?.body, 'hi');
    assert.deepEqual((await store.groups.posts('g1', 0, 10)).map((p) => p.id), ['e1', 'p2']);
    store.close?.();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
