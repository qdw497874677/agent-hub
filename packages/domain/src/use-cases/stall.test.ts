import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inMemoryDeps, inMemoryDeliveries } from '../testing/in-memory.ts';
import { createTask } from '../task.ts';
import { deriveSession } from '../session.ts';
import { asAgentId } from '../ids.ts';
import type { SessionEvent } from '../event.ts';
import { recordEvent } from './sessions.ts';
import { flagStalledSessions } from './stall.ts';

const policy = { idleMs: 60_000, marker: '长时间无输出' };

async function world(last: SessionEvent) {
  let clock = 1_000;
  const { deps } = inMemoryDeps({ now: () => clock });
  const task = createTask({ projectId: 'p' as never, title: 't', goal: '', now: 1, id: undefined });
  assert.ok(task.ok);
  const session = deriveSession({ task: task.value, agentId: asAgentId('pi'), model: 'm', now: 1 });
  assert.ok(session.ok);
  await deps.tasks.save(task.value);
  await deps.sessions.save({ ...session.value, status: 'running' });
  await recordEvent(deps, { sessionId: session.value.id, event: last });
  return { deps, id: session.value.id, advance: (ms: number) => (clock += ms) };
}

test('一轮没结束又超时没动静：记一条 warn 诊断，且只记一次', async () => {
  const w = await world({ kind: 'prompt', text: '你好' });
  assert.deepEqual(await flagStalledSessions(w.deps, policy), [], '没超时不提醒');
  w.advance(120_000);
  assert.deepEqual(await flagStalledSessions(w.deps, policy), [w.id]);
  const last = (await w.deps.sessions.tail(w.id, 1))[0]?.event;
  assert.equal(last?.kind, 'diagnostic');
  assert.ok(last?.kind === 'diagnostic' && last.level === 'warn' && last.text.startsWith(policy.marker));
  assert.match(last?.kind === 'diagnostic' ? last.text : '', /不会自动收尾/);
  assert.deepEqual(last?.kind === 'diagnostic' ? last.stallTurn : null, { promptSeq: 1 });
  const tail = await w.deps.sessions.tail(w.id, 20);
  assert.equal(tail.filter((e) => e.event.kind === 'ended').length, 0, '只提醒，不补 ended');
  assert.equal((await w.deps.sessions.byId(w.id))!.status, 'running', '状态留给人和运行时');
  w.advance(600_000);
  assert.deepEqual(await flagStalledSessions(w.deps, policy), [], '同一次卡顿不重复提醒');
});

test('旧提醒无结构化身份时仍按前缀去重', async () => {
  const w = await world({ kind: 'prompt', text: '你好' });
  await recordEvent(w.deps, { sessionId: w.id, event: { kind: 'diagnostic', level: 'warn', text: '长时间无输出：旧提醒' } });
  w.advance(120_000);
  assert.deepEqual(await flagStalledSessions(w.deps, policy), []);
});

test('上一轮已经结束（在等用户）不算卡住', async () => {
  const w = await world({ kind: 'ended', outcome: 'done' });
  w.advance(600_000);
  assert.deepEqual(await flagStalledSessions(w.deps, policy), []);
});

test('初始化命令、配置和诊断不代表回合', async () => {
  const w = await world({ kind: 'commands', commands: [] });
  await recordEvent(w.deps, { sessionId: w.id, event: { kind: 'context_usage', usedTokens: 1, windowTokens: 10, percent: 10 } });
  await recordEvent(w.deps, { sessionId: w.id, event: { kind: 'diagnostic', level: 'warn', text: 'diagnostic' } });
  w.advance(600_000);
  assert.deepEqual(await flagStalledSessions(w.deps, policy), []);
});

test('等待审批或输入不报警，解决后重新计时', async () => {
  for (const kind of ['approval', 'ask'] as const) {
    const w = await world({ kind: 'prompt', text: 'run' });
    if (kind === 'approval') await recordEvent(w.deps, { sessionId: w.id, event: { kind: 'approval', phase: 'request', id: 'x' } });
    else await recordEvent(w.deps, { sessionId: w.id, event: { kind: 'tool_call', name: 'ask_user', input: '{}' } });
    w.advance(600_000);
    assert.deepEqual(await flagStalledSessions(w.deps, policy), []);
    if (kind === 'approval') await recordEvent(w.deps, { sessionId: w.id, event: { kind: 'approval', phase: 'resolved', id: 'x' } });
    else await recordEvent(w.deps, { sessionId: w.id, event: { kind: 'tool_result', name: 'ask_user', ok: true, durationMs: 1 } });
    assert.deepEqual(await flagStalledSessions(w.deps, policy), []);
    w.advance(60_001);
    assert.deepEqual(await flagStalledSessions(w.deps, policy), [w.id]);
  }
});

test('仅排队的 prompt 不代表派发；sending 不认别的 id 或无 id 的结束及未知标记', async () => {
  const w = await world({ kind: 'prompt', text: 'queued' });
  const deliveries = inMemoryDeliveries();
  const row = { id: 'a', sessionId: w.id, seq: 1, kind: 'prompt' as const, payload: {}, state: 'queued' as const, attempt: 0, nextAt: null, lastError: null, createdAt: 1_000, updatedAt: 1_000 };
  await deliveries.save(row);
  w.advance(120_000);
  assert.deepEqual(await flagStalledSessions({ ...w.deps, deliveries }, policy), []);
  await deliveries.save({ ...row, state: 'sending' });
  await recordEvent(w.deps, { sessionId: w.id, event: { kind: 'ended', outcome: 'done', deliveryId: 'other' } });
  await recordEvent(w.deps, { sessionId: w.id, event: { kind: 'ended', outcome: 'done', outcomeUnknown: true, deliveryId: 'other' } });
  await recordEvent(w.deps, { sessionId: w.id, event: { kind: 'ended', outcome: 'done', outcomeUnknown: true } });
  await recordEvent(w.deps, { sessionId: w.id, event: { kind: 'diagnostic', level: 'warn', text: '结果未知', uncertainDeliveryId: 'other' } });
  assert.deepEqual(await flagStalledSessions({ ...w.deps, deliveries }, policy), [w.id]);
  await recordEvent(w.deps, { sessionId: w.id, event: { kind: 'ended', outcome: 'done', deliveryId: 'a' } });
  assert.deepEqual(await flagStalledSessions({ ...w.deps, deliveries }, policy), []);
});

test('当前 sending 结果未知或会话 interrupted：不记慢回合提醒', async () => {
  for (const kind of ['diagnostic', 'ended', 'interrupted'] as const) {
    const w = await world({ kind: 'prompt', text: 'run' });
    const deliveries = inMemoryDeliveries();
    const row = { id: 'a', sessionId: w.id, seq: 1, kind: 'prompt' as const, payload: {}, state: 'sending' as const, attempt: 0, nextAt: null, lastError: null, createdAt: 1_000, updatedAt: 1_000 };
    await deliveries.save(row);
    if (kind === 'diagnostic') await recordEvent(w.deps, { sessionId: w.id, event: { kind: 'diagnostic', level: 'warn', text: '结果未知', uncertainDeliveryId: 'a' } });
    if (kind === 'ended') await recordEvent(w.deps, { sessionId: w.id, event: { kind: 'ended', outcome: 'done', outcomeUnknown: true, deliveryId: 'a' } });
    if (kind === 'interrupted') {
      const session = await w.deps.sessions.byId(w.id);
      assert.ok(session);
      await w.deps.sessions.save({ ...session, status: 'interrupted' });
    }
    const deps = { ...w.deps, deliveries };
    w.advance(600_000);
    assert.deepEqual(await flagStalledSessions(deps, policy), [], kind);
    assert.equal((await w.deps.sessions.tail(w.id, 20)).filter((entry) => entry.event.kind === 'diagnostic' && entry.event.text.startsWith(policy.marker)).length, 0);
    assert.equal((await deliveries.inFlight(w.id))?.id, 'a');
  }
});

test('A 提醒前 B 已排队：B 派发后仍有自己的提醒', async () => {
  const w = await world({ kind: 'prompt', text: 'A' });
  const deliveries = inMemoryDeliveries();
  const a = { id: 'A', sessionId: w.id, seq: 1, kind: 'prompt' as const, payload: {}, state: 'sending' as const, attempt: 0, nextAt: null, lastError: null, createdAt: 1_000, updatedAt: 1_000 };
  await deliveries.save(a);
  await recordEvent(w.deps, { sessionId: w.id, event: { kind: 'prompt', text: 'B' } });
  const b = { ...a, id: 'B', seq: 2, state: 'queued' as const };
  await deliveries.save(b);
  const deps = { ...w.deps, deliveries };
  w.advance(120_000);
  assert.deepEqual(await flagStalledSessions(deps, policy), [w.id]);
  assert.deepEqual(await flagStalledSessions(deps, policy), []);
  await recordEvent(w.deps, { sessionId: w.id, event: { kind: 'ended', outcome: 'done', deliveryId: 'A' } });
  await deliveries.save({ ...a, state: 'delivered' });
  await deliveries.save({ ...b, state: 'sending', updatedAt: 121_000 });
  w.advance(120_000);
  assert.deepEqual(await flagStalledSessions(deps, policy), [w.id]);
  assert.deepEqual(await flagStalledSessions(deps, policy), []);
  const diagnostics = (await w.deps.sessions.tail(w.id, 20)).filter((entry) => entry.event.kind === 'diagnostic');
  assert.equal(diagnostics.length, 2);
  assert.ok(diagnostics[0]?.event.kind === 'diagnostic' && diagnostics[1]?.event.kind === 'diagnostic');
  assert.deepEqual(diagnostics[0].event.stallTurn, { deliveryId: 'A' });
  assert.deepEqual(diagnostics[1].event.stallTurn, { deliveryId: 'B' });
  assert.doesNotMatch(diagnostics[0].event.text, /\[turn:/);
  assert.doesNotMatch(diagnostics[1].event.text, /\[turn:/);
});
