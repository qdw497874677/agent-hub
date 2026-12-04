import assert from 'node:assert/strict';
import test from 'node:test';
import { ApprovalStore, initialState, type ApprovalDeps, type AttemptStorage } from './approval-store.ts';

class Fail extends Error { readonly status: number; constructor(status: number, message = 'x') { super(message); this.status = status; } }
function memory(seed: Record<string, string> = {}): AttemptStorage & { data: Record<string, string> } {
  const data = { ...seed };
  return { data, read: (k) => data[k] ?? null, write: (k, v) => { if (v === null) delete data[k]; else data[k] = v; return true; } };
}
function deps(over: Partial<ApprovalDeps> = {}): ApprovalDeps & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    submit: async (d) => { calls.push(d); return { requested: true }; },
    events: async () => [],
    isAuthError: (c) => c instanceof Fail && (c.status === 401 || c.status === 403),
    invalidDecision: (c) => c instanceof Fail && c.status === 400 ? c.message : null,
    isGone: (c) => c instanceof Fail && c.status === 409,
    ...over
  };
}

test('初始状态沿用尝试记录', () => {
  assert.equal(initialState('submitted-allow').submitted, 'allow');
  assert.equal(initialState('submitted-deny').submitted, 'deny');
  assert.equal(initialState('unknown').uncertain, true);
  assert.equal(initialState('auth').accessDenied, true);
  assert.deepEqual(initialState(null), { busy: null, submitted: null, error: null, uncertain: false, checking: false, accessDenied: false, checkedResolution: null });
});

test('两处同时点只发一次请求，状态共享', async () => {
  const storage = memory();
  const store = new ApprovalStore(storage);
  let release: (v: unknown) => void = () => {};
  const d = deps({ submit: (x) => { d.calls.push(x); return new Promise((r) => { release = r; }); } });
  const seen: string[] = [];
  store.subscribe('k', () => seen.push(String(store.get('k').busy)));
  const a = store.answer('k', 'allow', d);
  const b = store.answer('k', 'deny', d);
  assert.equal(a, b);
  assert.equal(store.get('k').busy, 'allow');
  assert.equal(storage.data['k'], 'unknown');
  release({ requested: true });
  await a;
  assert.deepEqual(d.calls, ['allow']);
  assert.equal(store.get('k').submitted, 'allow');
  assert.equal(store.get('k').busy, null);
  assert.equal(storage.data['k'], 'submitted-allow');
  assert.ok(seen.includes('allow'));
});

test('回执格式不对 / 网络错误 → 待确认，不清尝试记录', async () => {
  const storage = memory();
  const store = new ApprovalStore(storage);
  await store.answer('k', 'allow', deps({ submit: async () => ({}) }));
  assert.equal(store.get('k').uncertain, true);
  assert.match(store.get('k').error!, /待确认/);
  assert.equal(storage.data['k'], 'unknown');
});

test('入参校验失败清掉记录；401 记 auth；409 说不再接受', async () => {
  const s1 = memory(); const st1 = new ApprovalStore(s1);
  await st1.answer('k', 'allow', deps({ submit: async () => { throw new Fail(400, 'decision 是 allow 或 deny'); } }));
  assert.equal(st1.get('k').error, '未提交：decision 是 allow 或 deny');
  assert.equal(s1.data['k'], undefined);
  assert.equal(st1.get('k').uncertain, false);
  const s2 = memory(); const st2 = new ApprovalStore(s2);
  await st2.answer('k', 'deny', deps({ submit: async () => { throw new Fail(403); } }));
  assert.equal(st2.get('k').accessDenied, true);
  assert.equal(s2.data['k'], 'auth');
  const st3 = new ApprovalStore(memory());
  await st3.answer('k', 'deny', deps({ submit: async () => { throw new Fail(409); } }));
  assert.match(st3.get('k').error!, /不再接受回答/);
});

test('存不了尝试记录就不提交', async () => {
  const store = new ApprovalStore({ read: () => null, write: () => false });
  const d = deps();
  await store.answer('k', 'allow', d);
  assert.deepEqual(d.calls, []);
  assert.match(store.get('k').error!, /无法保存审批状态/);
});

test('核对记录：找到 resolved 就采用；没有就提示；401 进入无权限', async () => {
  const store = new ApprovalStore(memory());
  await store.check('k', 'a1', deps({ events: async () => [{ event: { kind: 'approval', id: 'a1', phase: 'resolved', decision: 'deny', by: 'timeout' } }] }));
  assert.deepEqual(store.get('k').checkedResolution, { decision: 'deny', by: 'timeout' });
  assert.equal(store.get('k').checking, false);
  const s2 = new ApprovalStore(memory());
  await s2.check('k', 'a1', deps());
  assert.match(s2.get('k').error!, /还没有这条审批的最终结果/);
  const mem = memory({ k: 'auth' }); const s3 = new ApprovalStore(mem);
  await s3.check('k', 'a1', deps({ events: async () => [] }));
  assert.equal(s3.get('k').accessDenied, false);
  assert.equal(mem.data['k'], 'unknown');
  const s4 = new ApprovalStore(memory());
  await s4.check('k', 'a1', deps({ events: async () => { throw new Fail(401); } }));
  assert.equal(s4.get('k').accessDenied, true);
});
