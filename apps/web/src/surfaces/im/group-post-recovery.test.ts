import { test } from 'node:test';
import assert from 'node:assert/strict';
import { definitiveGroupPostRejection, groupDraft, groupLoadError, isGroupAccessError, loadGroupIntents, saveGroupDraft, saveGroupIntents, withGroupPostTimeout } from './group-post-recovery.ts';
import { newClientMessageId } from '../../atoms/pending-prompt.ts';

function storage(): Storage {
  const values = new Map<string, string>();
  return {
    get length() { return values.size; }, clear: () => values.clear(),
    getItem: (key) => values.get(key) ?? null, key: (index) => [...values.keys()][index] ?? null,
    removeItem: (key) => { values.delete(key); }, setItem: (key, value) => { values.set(key, value); }
  };
}

test('pending IDs are scoped to account and group and contain no body', () => {
  const store = storage();
  saveGroupIntents(store, 'alice', 'group-a', ['intent-1', 'intent-2']);
  assert.deepEqual(loadGroupIntents(store, 'alice', 'group-a'), ['intent-1', 'intent-2']);
  assert.deepEqual(loadGroupIntents(store, 'bob', 'group-a'), []);
  assert.deepEqual(loadGroupIntents(store, 'alice', 'group-b'), []);
  assert.equal(store.getItem(store.key(0)!), '["intent-1","intent-2"]');
  saveGroupIntents(store, 'alice', 'group-a', []);
  assert.equal(store.length, 0);
});

test('drafts are volatile and isolated by account and group; definitive errors stay distinct', () => {
  saveGroupDraft('alice', 'a', 'private draft');
  assert.equal(groupDraft('alice', 'a'), 'private draft');
  assert.equal(groupDraft('bob', 'a'), '');
  assert.equal(groupDraft('alice', 'b'), '');
  saveGroupDraft('alice', 'a', '');
  assert.equal(groupDraft('alice', 'a'), '');
  assert.equal(definitiveGroupPostRejection({ status: 400 }), true);
  assert.equal(definitiveGroupPostRejection({ status: 403 }), true);
  assert.equal(definitiveGroupPostRejection({ status: 401 }), false);
  assert.equal(definitiveGroupPostRejection({ status: 503 }), false);
});

test('unresolved requests time out without resending', async () => {
  let calls = 0;
  const request = () => { calls++; return new Promise<never>(() => {}); };
  await assert.rejects(withGroupPostTimeout(request(), 1), /timed out/);
  assert.equal(calls, 1);
});

test('client IDs work without secure-context randomUUID', () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
  try {
    Object.defineProperty(globalThis, 'crypto', { configurable: true, value: {} });
    const first = newClientMessageId();
    const second = newClientMessageId();
    assert.match(first, /^[A-Za-z0-9_-]{1,128}$/);
    assert.notEqual(first, second);
  } finally {
    if (descriptor) Object.defineProperty(globalThis, 'crypto', descriptor);
    else Reflect.deleteProperty(globalThis, 'crypto');
  }
});

test('access failures are distinguished from connectivity failures', () => {
  const denied = { status: 403 };
  const expired = { status: 401 };
  const offline = new TypeError('Failed to fetch');
  assert.equal(groupLoadError(denied, '群列表'), '没有权限查看群列表');
  assert.equal(groupLoadError(expired, '群列表'), '登录已失效，请重新登录');
  assert.equal(groupLoadError(offline, '群列表'), '群列表加载失败，请检查连接后重试');
  assert.equal(isGroupAccessError(denied), true);
  assert.equal(isGroupAccessError(offline), false);
});
