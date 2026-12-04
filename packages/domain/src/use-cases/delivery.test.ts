import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inMemoryDeps, inMemoryDeliveries } from '../testing/in-memory.ts';
import { ok, err } from '../result.ts';
import { invalid, unavailable } from '../errors.ts';
import { available, capabilityMatrix } from '../capability.ts';
import { asAgentId, type SessionId } from '../ids.ts';
import { createProjectUseCase } from './projects.ts';
import { createTaskUseCase } from './tasks.ts';
import { deriveSessionUseCase } from './sessions.ts';
import { ingestTurnReceipt, ingestWorkerEvent, promptSessionUseCase } from './conversation.ts';
import { cancelDelivery, editQueuedDelivery, promoteQueuedDelivery, attemptDelivery, findDeliveryEnded, pumpDeliveries, reconcileInFlightDelivery, reconcileSendingDeliveries, recoverOrphanedTurns, releaseAfterTurn, releaseAfterTurnResult, requeueRefusedPrompt, resolveOrphanTurnMs, retryDeliveryNow, turnInProgress, ORPHAN_TURN_MS, TURN_STALE_MS, TURN_WAIT_MS } from './delivery.ts';
import { recordEvent } from './sessions.ts';
import { flagStalledSessions } from './stall.ts';
import type { SessionStartReadiness, WorkerCommand } from '../ports/node-gateway.ts';
import type { SessionQueue } from '../ports/session-queue.ts';
import { applyEvent } from '../session.ts';

/**
 * 真串行版 per-session 队列：默认的 immediateQueue 直接执行 work，测不出「队列不可
 * 重入」——真队列里嵌套 `run` 会等自己，永久挂住。
 */
function serialQueue(): SessionQueue & { maxActive: number } {
  const tails = new Map<string, Promise<unknown>>();
  let active = 0;
  const stats = { maxActive: 0 };
  return {
    get maxActive() {
      return stats.maxActive;
    },
    async run<T>(sessionId: string, work: () => Promise<T>): Promise<T> {
      const previous = tails.get(sessionId) ?? Promise.resolve();
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      tails.set(sessionId, previous.catch(() => undefined).then(() => gate));
      await previous.catch(() => undefined);
      active += 1;
      stats.maxActive = Math.max(stats.maxActive, active);
      try {
        return await work();
      } finally {
        active -= 1;
        release();
      }
    }
  };
}

/**
 * promptSessionUseCase 现在先回 ack，再把派发丢到后台（MS-2）。
 * 测试要看派发结果，就等后台那一段的微任务跑完；setImmediate 在微任务清空后触发，不用睡固定时长。
 */
const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

async function world(overrides: Parameters<typeof inMemoryDeps>[0] = {}) {
  const deliveries = inMemoryDeliveries();
  let offline = true;
  let clock = 1_000;
  const w = inMemoryDeps({ deliveries, ...overrides });
  w.agents.push({ id: asAgentId('fake'), label: 'Fake', capabilities: capabilityMatrix({ prompt: available, interrupt: available, fork: available, resume: available, tool_calls: available, artifacts: available, structured_events: available, attachments: available }), models: ['m1'], defaultModel: 'm1', options: [] });
  const sent: WorkerCommand[] = [];
  const interrupts: SessionId[] = [];
  const baseDispatch = w.deps.gateway.dispatch;
  const deps = {
    ...w.deps,
    deliveries,
    random: () => 0.5,
    now: () => clock,
    gateway: { ...w.deps.gateway, dispatch: async (c: WorkerCommand) => {
      if (c.kind === 'interrupt') {
        interrupts.push(c.sessionId);
        return offline ? err(unavailable('Worker 不在线')) : baseDispatch(c);
      }
      if (c.kind === 'prompt' && offline) return err(unavailable('Worker 不在线'));
      if (c.kind === 'prompt') sent.push(c);
      return baseDispatch(c);
    } }
  };
  const project = await createProjectUseCase(deps, { name: 'demo', rootPath: '/tmp/demo' });
  assert.ok(project.ok);
  const task = await createTaskUseCase(deps, { projectId: project.value.id, title: 't' });
  assert.ok(task.ok);
  const session = await deriveSessionUseCase(deps, { taskId: task.value.id, agentId: 'fake', model: 'm1' });
  assert.ok(session.ok);
  return { deps, deliveries, sent, interrupts, sid: session.value.id, online: () => (offline = false), offline: () => (offline = true), tick: (ms: number) => (clock += ms) };
}

type World = Awaited<ReturnType<typeof world>>;

test('真人 Thread 拒绝旧 prompt 入口，在写 journal 或派发前返回', async () => {
  const w = await world();
  const session = (await w.deps.sessions.byId(w.sid))!;
  const deps = { ...w.deps, threadWriter: {
    isBound: (id: string) => id === w.sid,
    ownsProject: () => true, allowDelivery: async () => ok(undefined)
  } };
  const result = await promptSessionUseCase(deps, { sessionId: w.sid, text: '不能双写' });
  assert.equal(!result.ok && result.error.code, 'conflict');
  assert.equal((await deps.sessions.byId(w.sid))!.lastSeq, session.lastSeq);
  assert.deepEqual(await deps.deliveries.pendingFor(w.sid), []);
});

test('human admission honors atomic send decision and does not attempt a follower', async () => {
  const w = await world({ queue: serialQueue() });
  const session = (await w.deps.sessions.byId(w.sid))!;
  let queueRuns = 0;
  const queue = serialQueue();
  const deps = { ...w.deps, queue: { run: async <T>(id: string, fn: () => Promise<T>) => { queueRuns++; return queue.run(id, fn); } },
    humanPrompts: {
      hasReceipt: async () => false,
      lookup: async () => ({ kind: 'missing' as const }),
      admit: async (input: Parameters<import('../turn-model.ts').HumanPromptStore['admit']>[0]) => ({
        kind: 'accepted' as const, ack: { seq: 1, turn: 1, deliveryId: input.deliveryId, state: 'queued' as const },
        session: applyEvent(session, input.event, input.now), event: input.event,
        delivery: { id: input.deliveryId, sessionId: input.sessionId, seq: 1, kind: 'prompt' as const, payload: input.payload, state: 'queued' as const, attempt: 0, nextAt: null, lastError: null, createdAt: input.now, updatedAt: input.now }, send: false
      })
    }
  };
  const result = await promptSessionUseCase(deps, { sessionId: w.sid, text: 'B', humanIdentity: { actorId: 'u', loginId: 'l' } });
  assert.equal(result.ok, true);
  await settle();
  assert.equal(queueRuns, 1, 'follower admission must not enqueue attemptDelivery');
});

test('selected FIFO head waits, blocks without revival, and binds exact model generation', async () => {
  const w = await world({ queue: serialQueue() });
  w.online();
  const session = (await w.deps.sessions.byId(w.sid))!;
  await w.deps.sessions.save({ ...session, workerId: 'local', agentSessionRef: 'ref' });
  let mode: 'waiting' | 'blocked' | 'ready' = 'waiting';
  const prepared: string[] = [];
  const commands: Extract<WorkerCommand, { kind: 'prompt' }>[] = [];
  const deps = { ...w.deps, turnModels: {
    allowIngress: () => false,
    prepare: async (head: import('../turn-model.ts').TurnModelHead) => {
      prepared.push(head.headId);
      if (mode === 'waiting') return { status: 'waiting' as const };
      if (mode === 'blocked') return { status: 'blocked' as const, reason: 'revoked' };
      return { status: 'ready' as const, generation: 'start', agentSessionRef: 'ref' };
    },
    verify: async () => true
  }, gateway: { ...w.deps.gateway,
    sessionStartReadiness: (): SessionStartReadiness => ({ state: 'ready', startAttemptId: 'start' }),
    supportsTurnReceipt: () => true,
    supportsTurnModel: () => true,
    dispatch: async (c: WorkerCommand) => { if (c.kind === 'prompt') commands.push(c); return ok(undefined); }
  } };
  deps.hosting.add(w.sid, 'local');
  const row = (id: string, seq: number, model: string) => ({ id, sessionId: w.sid, seq, kind: 'prompt' as const, payload: { text: id, parts: [], modelSelection: { agentId: 'fake', model }, modelActorId: 'account', modelLoginId: 'login' }, state: 'queued' as const, attempt: 0, nextAt: 1000, lastError: null, createdAt: 1000, updatedAt: 1000 });
  const a = row('a', 1, 'm1'), b = row('b', 2, 'm2');
  await w.deliveries.save(a); await w.deliveries.save(b);
  await attemptDelivery(deps, b);
  assert.deepEqual(prepared, []);
  await attemptDelivery(deps, a);
  assert.deepEqual(prepared, ['a']);
  mode = 'blocked'; await attemptDelivery(deps, a);
  assert.equal((await w.deliveries.byId('a'))?.state, 'undelivered');
  await w.deliveries.claimPrompt(row('c', 3, 'm2'));
  assert.equal((await w.deliveries.byId('a'))?.state, 'undelivered');
  await attemptDelivery(deps, b);
  assert.equal(commands.length, 0);
  mode = 'ready';
  await retryDeliveryNow(deps, 'a');
  assert.equal(commands.length, 1);
  assert.deepEqual(commands[0]?.turnModel, { head: { sessionId: w.sid, headId: 'a', actorId: 'account', loginId: 'login', selection: { agentId: 'fake', model: 'm1' } }, generation: 'start', agentSessionRef: 'ref' });
});

test('later selected B never prepares ahead of earlier unselected A', async () => {
  const w = await world({ queue: serialQueue() }); w.online();
  const session = (await w.deps.sessions.byId(w.sid))!;
  await w.deps.sessions.save({ ...session, workerId: 'local', agentSessionRef: 'ref' });
  w.deps.hosting.add(w.sid, 'local');
  const prepared: string[] = [];
  const sent: WorkerCommand[] = [];
  const deps = { ...w.deps, turnModels: {
    allowIngress: () => false,
    prepare: async (head: import('../turn-model.ts').TurnModelHead) => { prepared.push(head.headId); return { status: 'ready' as const, generation: 'start', agentSessionRef: 'ref' }; },
    verify: async () => true
  }, gateway: { ...w.deps.gateway, sessionStartReadiness: (): SessionStartReadiness => ({ state: 'ready', startAttemptId: 'start' }), dispatch: async (c: WorkerCommand) => { sent.push(c); return ok(undefined); } } };
  const a = { id: 'unselected', sessionId: w.sid, seq: 1, kind: 'prompt' as const, payload: { text: 'A', parts: [] }, state: 'queued' as const, attempt: 0, nextAt: 1000, lastError: null, createdAt: 1000, updatedAt: 1000 };
  const b = { ...a, id: 'selected', seq: 2, payload: { text: 'B', parts: [], modelSelection: { agentId: 'fake', model: 'm2' }, modelActorId: 'user', modelLoginId: 'login' } };
  await w.deliveries.save(a); await w.deliveries.save(b);
  await attemptDelivery(deps, b);
  assert.deepEqual(prepared, []);
  await attemptDelivery(deps, a);
  assert.deepEqual(prepared, []);
  const prompt = sent.find((c) => c.kind === 'prompt');
  assert.ok(prompt && prompt.kind === 'prompt');
  assert.equal(prompt.deliveryId, 'unselected');
  assert.equal(prompt.turnModel, undefined);
  await attemptDelivery(deps, b);
  assert.deepEqual(prepared, []);
});

test('selected prompt requires trusted identity and rejects reserved review ids even with admission', async () => {
  const w = await world();
  const selected = await promptSessionUseCase(w.deps, { sessionId: w.sid, text: 'x', modelSelection: { agentId: 'fake', model: 'm' } });
  assert.equal(selected.ok, false);
  let invoked = false;
  const reserved = await promptSessionUseCase(w.deps, { sessionId: w.sid, text: 'x', clientMessageId: 'diff-review:fake', humanIdentity: { actorId: 'u', loginId: 'l' } }, async () => { invoked = true; throw new Error('must not be called'); });
  assert.equal(reserved.ok, false);
  assert.equal(invoked, false);
});

test('selected orphan resume and missing B1 binding block before claim without ending the turn', async () => {
  const w = await world({ queue: serialQueue() }); w.online();
  const session = (await w.deps.sessions.byId(w.sid))!;
  await w.deps.sessions.save({ ...session, workerId: 'local', agentSessionRef: 'ref' });
  w.deps.hosting.add(w.sid, 'local');
  const row = { id: 'orphan', sessionId: w.sid, seq: 1, kind: 'prompt' as const, payload: { text: 'x', parts: [], modelSelection: { agentId: 'fake', model: 'm' }, modelActorId: 'u', modelLoginId: 'l' }, state: 'queued' as const, attempt: 0, nextAt: 1000, lastError: null, createdAt: 1000, updatedAt: 1000 };
  await w.deliveries.save(row);
  let prepareCalls = 0;
  const deps = { ...w.deps, modelResumes: { byId: async () => ({}) } as NonNullable<typeof w.deps.modelResumes>, turnModels: { allowIngress: () => false, prepare: async () => { prepareCalls++; return { status: 'ready' as const, generation: 'start', agentSessionRef: 'ref' }; }, verify: async () => true }, gateway: { ...w.deps.gateway, sessionStartReadiness: (): SessionStartReadiness => ({ state: 'ready', startAttemptId: 'start' }) } };
  await attemptDelivery(deps, row);
  assert.equal((await w.deliveries.byId(row.id))?.state, 'undelivered');
  assert.equal((await w.deliveries.byId(row.id))?.nextAt, null);
  assert.equal(prepareCalls, 0);
  await w.deliveries.save(row);
  await attemptDelivery({ ...deps, modelResumes: undefined }, row);
  assert.equal((await w.deliveries.byId(row.id))?.state, 'undelivered');
  assert.match((await w.deliveries.byId(row.id))?.lastError ?? '', /精确模型绑定/);
  assert.equal((await w.deps.sessions.tail(w.sid, 20)).filter(e => e.event.kind === 'ended').length, 0);
});

test('selected admission checks agent and role; replay bypasses attachment materialization', async () => {
  const w = await world({ queue: serialQueue() });
  const original = (await w.deps.sessions.byId(w.sid))!;
  let admitCalls = 0, lookupCalls = 0;
  const ack = { seq: 42, deliveryId: 'prior', state: 'queued' as const, turn: 1 };
  const deps = { ...w.deps, humanPrompts: {
    hasReceipt: async () => true,
    lookup: async () => { lookupCalls++; return { kind: 'replay' as const, ack }; },
    admit: async () => { throw new Error('replay must not admit'); }
  }, turnModels: {
    admit: async () => { admitCalls++; return true; }, allowIngress: () => false,
    prepare: async () => ({ status: 'waiting' as const }), verify: async () => false
  }, fs: { ...w.deps.fs, writeFile: async () => { throw new Error('replay must not materialize attachment'); } } };
  const input = { sessionId: w.sid, text: 'x', clientMessageId: 'key', attachments: [{ kind: 'mention' as const, path: 'file' }], modelSelection: { agentId: 'opencode', model: 'm' }, humanIdentity: { actorId: 'u', loginId: 'l' } };
  assert.equal((await promptSessionUseCase(deps, input)).ok, false); // fake agent mismatch
  assert.equal(lookupCalls, 0);
  await w.deps.sessions.save({ ...original, agentId: asAgentId('opencode'), taskId: null });
  const replay = await promptSessionUseCase(deps, input);
  assert.deepEqual(replay, ok(ack));
  assert.equal(admitCalls, 1);
  assert.equal(lookupCalls, 1);
  await w.deps.sessions.save({ ...original, agentId: asAgentId('opencode'), botId: 'bot' as NonNullable<typeof original.botId> });
  assert.equal((await promptSessionUseCase(deps, input)).ok, false);
  assert.equal(lookupCalls, 1);
  const denied = { ...deps, turnModels: { ...deps.turnModels, admit: async () => false } };
  await w.deps.sessions.save({ ...original, agentId: asAgentId('opencode') });
  assert.equal((await promptSessionUseCase(denied, input)).ok, false);
  assert.equal(lookupCalls, 1);
});

test('receipt fence: wrong, unknown, duplicate, stale refusal and redispatch', async () => {
  const w = await world({ queue: serialQueue() });
  const session = (await w.deps.sessions.byId(w.sid))!;
  await w.deps.sessions.save({ ...session, workerId: 'worker' });
  const delivery = { id: 'receipt', sessionId: w.sid, seq: session.lastSeq, kind: 'prompt' as const, payload: { text: 'x', parts: [] }, state: 'queued' as const, attempt: 0, nextAt: null, lastError: null, createdAt: 1000, updatedAt: 1000 };
  await w.deliveries.save(delivery);
  assert.equal(await w.deliveries.claimSend(delivery.id, 1000), true);
  assert.equal(await requeueRefusedPrompt(w.deps, w.sid, delivery.id, { workerId: 'worker', startAttemptId: 'start', dispatchAttemptId: 'foreign' }), false);
  assert.equal(await requeueRefusedPrompt(w.deps, w.sid, delivery.id), true);
  const first = { workerId: 'worker', startAttemptId: 'start', dispatchAttemptId: 'first', afterSeq: session.lastSeq };
  assert.equal(await w.deliveries.claimSend(delivery.id, 1001, first), true);
  const done = { kind: 'ended', outcome: 'done', deliveryId: delivery.id } as const;
  assert.equal(await ingestTurnReceipt(w.deps, 'worker', w.sid, 'start', 'wrong', done), false);
  assert.equal(await ingestTurnReceipt(w.deps, 'worker', w.sid, 'start', 'first', { ...done, outcomeUnknown: true }), false);
  assert.equal(await ingestTurnReceipt(w.deps, 'worker', w.sid, 'start', 'first', { kind: 'ended', outcome: 'done' }), false);
  await ingestWorkerEvent(w.deps, w.sid, done);
  await ingestWorkerEvent(w.deps, w.sid, { kind: 'ended', outcome: 'done' });
  assert.equal(await findDeliveryEnded(w.deps, delivery), null);
  assert.equal(await requeueRefusedPrompt(w.deps, w.sid, delivery.id), false);
  assert.equal(await requeueRefusedPrompt(w.deps, w.sid, delivery.id, { ...first, dispatchAttemptId: 'wrong' }), false);
  assert.equal(await requeueRefusedPrompt(w.deps, w.sid, delivery.id, first), true);
  assert.equal(await requeueRefusedPrompt(w.deps, w.sid, delivery.id, first), false);
  const second = { ...first, dispatchAttemptId: 'second' };
  assert.equal(await w.deliveries.claimSend(delivery.id, 1002, second), true);
  assert.equal(await requeueRefusedPrompt(w.deps, w.sid, delivery.id, first), false);
  const beforeMove = (await w.deps.sessions.byId(w.sid))!;
  await w.deps.sessions.save({ ...beforeMove, workerId: 'other' });
  assert.equal(await requeueRefusedPrompt(w.deps, w.sid, delivery.id, second), false);
  await w.deps.sessions.save(beforeMove);
  assert.equal(await ingestTurnReceipt(w.deps, 'worker', w.sid, 'start', 'first', done), false);
  let published = 0;
  const deps = { ...w.deps, stream: { ...w.deps.stream, publish: (frame: Parameters<typeof w.deps.stream.publish>[0]) => { if (frame.event?.kind === 'ended') published++; w.deps.stream.publish(frame); } } };
  assert.equal(await ingestTurnReceipt(deps, 'worker', w.sid, 'start', 'second', done), true);
  assert.equal(await ingestTurnReceipt(w.deps, 'worker', w.sid, 'start', 'second', done), true);
  assert.equal(await ingestTurnReceipt(w.deps, 'worker', w.sid, 'start', 'second', { ...done, outcome: 'failed' }), false);
  assert.equal(await ingestTurnReceipt(w.deps, 'worker', w.sid, 'start', 'second', { ...done, reason: 'different' }), false);
  assert.equal((await w.deps.sessions.eventsAfter(w.sid, session.lastSeq)).filter((e) => e.event.kind === 'ended').length, 1);
  assert.equal(published, 1);
  assert.equal(await w.deliveries.finishSending(w.sid, delivery.id, 1003), true);
  assert.equal(await ingestTurnReceipt(w.deps, 'worker', w.sid, 'start', 'second', done), true);
  assert.equal(await requeueRefusedPrompt(w.deps, w.sid, delivery.id, second), false);
  const changed = (await w.deps.sessions.byId(w.sid))!;
  await w.deps.sessions.save({ ...changed, workerId: 'other' });
  assert.equal(await ingestTurnReceipt(w.deps, 'worker', w.sid, 'start', 'second', done), false);
});

test('negotiated dispatch binds exact ready placement and local unsent retry changes attempt', async () => {
  const w = await world({ queue: serialQueue() });
  w.online();
  const original = (await w.deps.sessions.byId(w.sid))!;
  await w.deps.sessions.save({ ...original, workerId: 'local' });
  let deferred = true;
  const commands: Extract<WorkerCommand, { kind: 'prompt' }>[] = [];
  const dispatch = w.deps.gateway.dispatch;
  const deps = { ...w.deps, gateway: { ...w.deps.gateway,
    sessionStartReadiness: (): SessionStartReadiness => ({ state: 'ready', startAttemptId: 'start' }),
    supportsTurnReceipt: (sid: SessionId, worker: string, start: string) => sid === w.sid && worker === 'local' && start === 'start',
    dispatch: async (command: WorkerCommand) => {
      if (command.kind === 'prompt') {
        commands.push(command);
        if (deferred) return err({ code: 'unavailable' as const, message: 'not sent', deliveryDeferred: true as const });
      }
      return dispatch(command);
    }
  } };
  const result = await promptSessionUseCase(deps, { sessionId: w.sid, text: 'A' });
  assert.ok(result.ok && result.value.deliveryId);
  await settle();
  const id = result.value.deliveryId;
  assert.equal((await w.deliveries.byId(id))?.state, 'queued');
  assert.ok(commands[0]?.dispatchAttemptId);
  deferred = false;
  w.tick(TURN_WAIT_MS);
  await pumpDeliveries(deps);
  assert.ok(commands[1]?.dispatchAttemptId);
  assert.notEqual(commands[0]!.dispatchAttemptId, commands[1]!.dispatchAttemptId);
  const binding = await w.deliveries.dispatchBinding(id);
  assert.equal(binding?.dispatchAttemptId, commands[1]!.dispatchAttemptId);
  const done = { kind: 'ended', outcome: 'done', deliveryId: id } as const;
  assert.equal(await ingestTurnReceipt(deps, 'local', w.sid, 'start', commands[0]!.dispatchAttemptId!, done), false);
  assert.equal(await ingestTurnReceipt(deps, 'local', w.sid, 'start', commands[1]!.dispatchAttemptId!, done), true);
});

test('release result requires exact terminal evidence and successful CAS, including concurrent and out-of-order callbacks', async () => {
  const w = await world({ queue: serialQueue() });
  w.online();
  const a = await promptSessionUseCase(w.deps, { sessionId: w.sid, text: 'A' });
  const b = await promptSessionUseCase(w.deps, { sessionId: w.sid, text: 'B' });
  assert.ok(a.ok && b.ok && a.value.deliveryId && b.value.deliveryId);
  const aId = a.value.deliveryId;
  await settle();
  const no = { released: false, attempted: false };
  assert.deepEqual(await releaseAfterTurnResult(w.deps, w.sid), no);
  assert.deepEqual(await releaseAfterTurnResult(w.deps, w.sid, b.value.deliveryId), no);
  assert.deepEqual(await releaseAfterTurnResult(w.deps, w.sid, a.value.deliveryId), no);
  const session = await w.deps.sessions.byId(w.sid);
  assert.ok(session);
  const unknown = { kind: 'ended', outcome: 'interrupted', outcomeUnknown: true, deliveryId: a.value.deliveryId } as const;
  await w.deps.sessions.append(applyEvent(session, unknown, 1001), unknown, 1001);
  assert.deepEqual(await releaseAfterTurnResult(w.deps, w.sid, a.value.deliveryId), no);
  await ingestWorkerEvent(w.deps, w.sid, { kind: 'ended', outcome: 'done', deliveryId: a.value.deliveryId });
  const failedCas = { ...w.deps, deliveries: { ...w.deliveries, finishSending: async () => false } };
  assert.deepEqual(await releaseAfterTurnResult(failedCas, w.sid, a.value.deliveryId), no);
  const results = await Promise.all(Array.from({ length: 5 }, () => releaseAfterTurnResult(w.deps, w.sid, aId)));
  assert.equal(results.filter(r => r.released).length, 1);
  assert.equal(results.filter(r => r.attempted).length, 1);
  assert.equal((await w.deliveries.inFlight(w.sid))?.id, b.value.deliveryId);
  assert.equal(w.sent.length, 2);
  assert.deepEqual(await releaseAfterTurnResult(w.deps, w.sid, a.value.deliveryId), no);
});

test('released is distinct from attempted with no head or a waiting head', async () => {
  for (const waiting of [false, true]) {
    const w = await world({ queue: serialQueue() });
    w.online();
    const a = await promptSessionUseCase(w.deps, { sessionId: w.sid, text: 'A' });
    assert.ok(a.ok && a.value.deliveryId);
    if (waiting) assert.ok((await promptSessionUseCase(w.deps, { sessionId: w.sid, text: 'B' })).ok);
    await settle();
    await ingestWorkerEvent(w.deps, w.sid, { kind: 'ended', outcome: 'done', deliveryId: a.value.deliveryId });
    const deps = waiting ? { ...w.deps, gateway: { ...w.deps.gateway, sessionStartReadiness: () => ({ state: 'starting' as const }) } } : w.deps;
    assert.deepEqual(await releaseAfterTurnResult(deps, w.sid, a.value.deliveryId), { released: true, attempted: waiting });
    assert.equal(w.sent.length, 1);
    if (waiting) assert.equal((await w.deliveries.pendingFor(w.sid))[0]?.state, 'queued');
  }
});

test('a failed durable head remains pending after exact release, ahead of other sources', async () => {
  const w = await world({ queue: serialQueue() });
  w.online();
  const a = await promptSessionUseCase(w.deps, { sessionId: w.sid, text: 'A' });
  const b = await promptSessionUseCase(w.deps, { sessionId: w.sid, text: 'B' });
  assert.ok(a.ok && b.ok && a.value.deliveryId && b.value.deliveryId);
  await settle();
  await ingestWorkerEvent(w.deps, w.sid, { kind: 'ended', outcome: 'done', deliveryId: a.value.deliveryId });
  const deps = { ...w.deps, gateway: { ...w.deps.gateway, dispatch: async () => err(invalid('head refused')) } };
  assert.deepEqual(await releaseAfterTurnResult(deps, w.sid, a.value.deliveryId), { released: true, attempted: true });
  assert.deepEqual((await w.deliveries.pendingFor(w.sid)).map(row => [row.id, row.state]), [[b.value.deliveryId, 'undelivered']]);
  assert.equal(w.sent.length, 1);
});

test('atomic bus admission receives safe exact body and durable internal provenance', async () => {
  const w = await world();
  const messageOrigin = { kind: 'agent_message', messageId: 'm', messageKind: 'reply', initiator: 'automatic_reply', sender: 'session', sourceSessionId: 'private' } as const;
  const result = await promptSessionUseCase(w.deps, { sessionId: w.sid, text: 'runtime wrapper', messageBody: 'raw\n', messageOrigin, author: { id: 'id', name: 'secret' } }, async ({ event, payload }) => {
    assert.equal(event.text, 'raw\n');
    assert.equal(event.author, undefined);
    assert.deepEqual(event.messageSource, { kind: 'agent_message', messageId: 'm', messageKind: 'reply', initiator: 'automatic_reply', sender: 'session' });
    assert.ok(typeof payload === 'object' && payload !== null && 'text' in payload && 'messageOrigin' in payload);
    assert.match(payload.text as string, /runtime wrapper$/);
    assert.deepEqual(payload.messageOrigin, messageOrigin);
    return ok({ ack: { seq: 1, deliveryId: 'd', state: 'queued', turn: 1 }, publishedSession: null });
  });
  assert.ok(result.ok);
});

test('atomic admission owns replay, publishes only a new event, and leaves dispatch to the durable runner', async () => {
  const w = await world({ queue: serialQueue() });
  const published: Parameters<typeof w.deps.stream.publish>[0][] = [];
  let injections = 0;
  const deps = { ...w.deps,
    stream: { ...w.deps.stream, publish: (event: Parameters<typeof w.deps.stream.publish>[0]) => published.push(event) },
    sessionInstructions: async () => 'instructions',
    peerBriefing: async () => 'peers',
    memoryGuidance: { text: 'memory', version: 1, injected: async () => { injections++; } }
  };
  const command = { sessionId: w.sid, text: 'hello', clientMessageId: 'same', author: { id: 'u', name: 'User', via: 'web' }, promptActor: 'account' as const };
  let calls = 0;
  let receipt: { seq: number; deliveryId: string; state: 'queued'; turn: number } | undefined;
  const admission: NonNullable<Parameters<typeof promptSessionUseCase>[2]> = async ({ event, payload, now }) => {
    calls++;
    if (receipt) return ok({ ack: receipt, publishedSession: null });
    assert.deepEqual(event, { kind: 'prompt', text: 'hello', clientMessageId: 'same', author: command.author, promptActor: 'account' });
    assert.ok(typeof payload === 'object' && payload !== null && 'text' in payload && 'parts' in payload);
    assert.equal(typeof payload.text, 'string');
    assert.match(payload.text as string, /^instructions\n\nmemory\n\n\[agent-hub 任务背景\]/);
    assert.match(payload.text as string, /\[\/任务背景\]\n\npeers\n\nhello$/);
    assert.deepEqual(payload.parts, []);
    const session = await deps.sessions.byId(w.sid);
    assert.ok(session);
    const persistedEvent = { ...event, queuedBehindInterrupted: true as const };
    const next = applyEvent(session, persistedEvent, now);
    await deps.sessions.append(next, persistedEvent, now);
    await w.deliveries.save({ id: 'atomic', sessionId: w.sid, seq: next.lastSeq, kind: 'prompt', payload, state: 'queued', attempt: 0, nextAt: now, lastError: null, createdAt: now, updatedAt: now });
    receipt = { seq: next.lastSeq, deliveryId: 'atomic', state: 'queued', turn: next.turn };
    return ok({ ack: receipt, publishedSession: next, publishedEvent: persistedEvent });
  };
  const first = await promptSessionUseCase(deps, command, admission);
  const replay = await promptSessionUseCase(deps, command, admission);
  assert.ok(first.ok && replay.ok);
  assert.deepEqual(replay.value, first.value);
  assert.equal(calls, 2); // journal idempotency must not bypass admission
  assert.equal(published.length, 1);
  assert.deepEqual(published[0], { sessionId: w.sid, seq: first.value.seq, event: { kind: 'prompt', text: 'hello', clientMessageId: 'same', author: command.author, promptActor: 'account', queuedBehindInterrupted: true }, status: 'running' });
  assert.equal(injections, 1);
  assert.equal(w.sent.length, 0);
  assert.equal((await w.deliveries.pendingFor(w.sid)).length, 1);
});

test('atomic admission is blocked by missing queue, branch and active task gates and does not publish errors', async () => {
  const w = await world();
  let calls = 0;
  let publications = 0;
  const admission: NonNullable<Parameters<typeof promptSessionUseCase>[2]> = async () => { calls++; return err(invalid('rejected')); };
  const command = { sessionId: w.sid, text: 'hello' };
  const deps = { ...w.deps, stream: { ...w.deps.stream, publish: () => { publications++; } } };
  const missing = await promptSessionUseCase({ ...deps, deliveries: undefined }, command, admission);
  assert.ok(!missing.ok && missing.error.code === 'unavailable');
  const branch = await promptSessionUseCase({ ...deps, branchAttempts: { bySession: async () => ({ id: 'branch', sessionId: w.sid, workerId: 'worker', brief: {} as never, state: 'pending' as const, createdAt: 0, updatedAt: 0 }) } }, command, admission);
  assert.ok(!branch.ok && branch.error.code === 'conflict');
  const archived = await promptSessionUseCase({ ...deps, tasks: { ...deps.tasks, byId: async (id) => {
    const task = await deps.tasks.byId(id);
    return task && { ...task, archivedAt: 123 };
  } } }, command, admission);
  assert.ok(!archived.ok && archived.error.code === 'conflict');
  assert.equal(calls, 0);
  const rejected = await promptSessionUseCase(deps, command, admission);
  assert.ok(!rejected.ok && rejected.error.message === 'rejected');
  assert.equal(calls, 1);
  assert.equal(publications, 0);
  assert.deepEqual(await w.deliveries.recent(w.sid, 10), []);
});

test('review IDs are reserved from ordinary prompts and ordinary journal IDs cannot bypass review admission', async () => {
  const w = await world({ queue: serialQueue() });
  const spoof = await promptSessionUseCase(w.deps, { sessionId: w.sid, text: 'spoof', clientMessageId: 'diff-review:123' });
  assert.ok(!spoof.ok && spoof.error.code === 'invalid');
  assert.deepEqual(await w.deps.sessions.eventsAfter(w.sid, 0), []);
  let reservedCalls = 0;
  const reservedReview = await promptSessionUseCase(w.deps, { sessionId: w.sid, text: 'review', clientMessageId: 'diff-review:123' }, async ({ event }) => {
    reservedCalls++;
    assert.equal(event.clientMessageId, 'diff-review:123');
    return ok({ ack: { seq: 1, deliveryId: 'review', state: 'queued', turn: 1 }, publishedSession: null });
  });
  assert.ok(reservedReview.ok);
  assert.equal(reservedCalls, 1);
  const normal = await promptSessionUseCase(w.deps, { sessionId: w.sid, text: 'ordinary', clientMessageId: 'same' });
  assert.ok(normal.ok);
  let calls = 0;
  const review = await promptSessionUseCase(w.deps, { sessionId: w.sid, text: 'review', clientMessageId: 'same' }, async () => {
    calls++;
    return err(invalid('review admission decides'));
  });
  assert.ok(!review.ok && review.error.message === 'review admission decides');
  assert.equal(calls, 1);
});

test('readiness keeps two prompts queued until ready, then preserves exact turn order', async () => {
  const w = await world({ queue: serialQueue() });
  w.online();
  let state: SessionStartReadiness = { state: 'starting' };
  const deps = { ...w.deps, gateway: { ...w.deps.gateway, sessionStartReadiness: () => state } };
  const a = await promptSessionUseCase(deps, { sessionId: w.sid, text: 'A' });
  const b = await promptSessionUseCase(deps, { sessionId: w.sid, text: 'B' });
  assert.ok(a.ok && b.ok && a.value.deliveryId && b.value.deliveryId);
  assert.equal(a.value.state, 'queued');
  await settle();
  assert.deepEqual((await w.deliveries.pendingFor(w.sid)).map(d => [d.state, d.attempt]), [['queued', 0], ['queued', 0]]);
  assert.equal(w.sent.length, 0);
  state = { state: 'ready', startAttemptId: 'start-1' };
  w.tick(TURN_WAIT_MS);
  await pumpDeliveries(deps);
  assert.equal(w.sent.length, 1);
  assert.ok(w.sent[0]?.kind === 'prompt' && w.sent[0].deliveryId === a.value.deliveryId && w.sent[0].startAttemptId === 'start-1');
  await pumpDeliveries(deps);
  assert.equal(w.sent.length, 1);
  await ingestWorkerEvent(deps, w.sid, { kind: 'ended', outcome: 'done', deliveryId: a.value.deliveryId });
  await releaseAfterTurn(deps, w.sid, a.value.deliveryId);
  assert.ok(w.sent[1]?.kind === 'prompt' && w.sent[1].deliveryId === b.value.deliveryId && w.sent[1].startAttemptId === 'start-1');
});

test('an exact unknown outcome is a safe notice only; terminal A cannot label B', async () => {
  const w = await world({ queue: serialQueue() });
  w.online();
  const a = await promptSessionUseCase(w.deps, { sessionId: w.sid, text: 'A' });
  const b = await promptSessionUseCase(w.deps, { sessionId: w.sid, text: 'B' });
  assert.ok(a.ok && b.ok && a.value.deliveryId && b.value.deliveryId);
  await settle();
  const notice = (id: string) => ingestWorkerEvent(w.deps, w.sid, {
    kind: 'diagnostic', level: 'error', text: 'private fixture payload', uncertainDeliveryId: id
  });
  await notice(b.value.deliveryId);
  await notice(a.value.deliveryId);
  assert.deepEqual((await w.deliveries.pendingFor(w.sid)).map(d => d.state), ['sending', 'queued']);
  assert.equal(await releaseAfterTurn(w.deps, w.sid, a.value.deliveryId), false);
  assert.equal(w.sent.length, 1);
  await ingestWorkerEvent(w.deps, w.sid, { kind: 'ended', outcome: 'failed', deliveryId: a.value.deliveryId });
  await notice(a.value.deliveryId);
  assert.equal(await releaseAfterTurn(w.deps, w.sid, a.value.deliveryId), true);
  await notice(a.value.deliveryId);
  assert.equal((await w.deliveries.inFlight(w.sid))?.id, b.value.deliveryId);
  const markers = (await w.deps.sessions.eventsAfter(w.sid, 0))
    .map(row => row.event)
    .filter(event => event.kind === 'diagnostic' && event.uncertainDeliveryId !== undefined);
  assert.deepEqual(markers, [{ kind: 'diagnostic', level: 'warn', text: '暂未确认这一轮的结果', uncertainDeliveryId: a.value.deliveryId }]);
});

test('keyed unknown ends never release or replay and a later genuine end remains accepted', async () => {
  const w = await world({ queue: serialQueue() });
  w.online();
  const a = await promptSessionUseCase(w.deps, { sessionId: w.sid, text: 'A' });
  const b = await promptSessionUseCase(w.deps, { sessionId: w.sid, text: 'B' });
  assert.ok(a.ok && b.ok && a.value.deliveryId && b.value.deliveryId);
  await settle();
  const id = a.value.deliveryId;
  for (const event of [
    { kind: 'ended', outcome: 'interrupted', reason: 'legacy outcome_unknown', deliveryId: id },
    { kind: 'ended', outcome: 'interrupted', outcomeUnknown: true, deliveryId: id },
    { kind: 'ended', outcome: 'done', outcomeUnknown: true, deliveryId: id },
    { kind: 'ended', outcome: 'done', outcomeUnknown: false, deliveryId: id },
    { kind: 'ended', outcome: 'done', deliveryId: b.value.deliveryId }
  ]) await ingestWorkerEvent(w.deps, w.sid, event as never);
  assert.equal((await w.deps.sessions.tail(w.sid, 20)).filter(e => e.event.kind === 'ended').length, 0);
  // Old persisted rows bypassed today's ingest; they still cannot serve as proof.
  for (const event of [
    { kind: 'ended', outcome: 'interrupted', reason: 'outcome_unknown', deliveryId: id },
    { kind: 'ended', outcome: 'done', outcomeUnknown: false, deliveryId: id },
    { kind: 'ended', outcome: 'interrupted', outcomeUnknown: true, deliveryId: id }
  ]) {
    const session = await w.deps.sessions.byId(w.sid);
    assert.ok(session);
    await w.deps.sessions.append(applyEvent(session, event as never, 1001), event as never, 1001);
  }
  assert.equal(await reconcileInFlightDelivery(w.deps, w.sid), false);
  assert.equal(await releaseAfterTurn(w.deps, w.sid, id), false);
  await pumpDeliveries(w.deps);
  assert.equal(w.sent.length, 1);
  await ingestWorkerEvent(w.deps, w.sid, { kind: 'ended', outcome: 'failed', deliveryId: id });
  assert.equal(await releaseAfterTurn(w.deps, w.sid, id), true);
  assert.equal((await w.deliveries.inFlight(w.sid))?.id, b.value.deliveryId);
  await ingestWorkerEvent(w.deps, w.sid, { kind: 'ended', outcome: 'done', deliveryId: id });
  assert.equal(await releaseAfterTurn(w.deps, w.sid, id), false);
  assert.equal(w.sent.length, 2);
});

test('unkeyed mixed-worker legacy unknown is normalized on ingest', async () => {
  const w = await world();
  await ingestWorkerEvent(w.deps, w.sid, { kind: 'ended', outcome: 'interrupted', reason: 'old outcome_unknown text' });
  const rows = await w.deps.sessions.tail(w.sid, 10);
  assert.deepEqual(rows.at(-1)?.event, { kind: 'ended', outcome: 'interrupted', reason: 'old outcome_unknown text', outcomeUnknown: true });
});

test('historically delivered unknown end does not prove the prior turn finished', async () => {
  const w = await world();
  w.online();
  const a = await promptSessionUseCase(w.deps, { sessionId: w.sid, text: 'A' });
  assert.ok(a.ok && a.value.deliveryId);
  await settle();
  const delivery = await w.deliveries.byId(a.value.deliveryId);
  assert.ok(delivery);
  const session = await w.deps.sessions.byId(w.sid);
  assert.ok(session);
  const event = { kind: 'ended', outcome: 'interrupted', deliveryId: delivery.id, outcomeUnknown: true } as const;
  await w.deps.sessions.append(applyEvent(session, event, 1001), event, 1001);
  await w.deliveries.save({ ...delivery, state: 'delivered' });
  assert.equal(await turnInProgress(w.deps, w.sid), true);
});

test('failed and upgrade readiness wait without attempts; explicit retry starts fresh', async () => {
  const w = await world({ queue: serialQueue() });
  w.online();
  let state: SessionStartReadiness = { state: 'upgrade_required' };
  let starts = 0;
  const dispatch = w.deps.gateway.dispatch;
  const deps = { ...w.deps, gateway: { ...w.deps.gateway,
    sessionStartReadiness: () => state,
    retrySessionStart: () => { state = { state: 'untracked' }; },
    dispatch: async (command: WorkerCommand) => {
      if (command.kind === 'start_session') { starts++; state = { state: 'starting' }; }
      return dispatch(command);
    }
  } };
  const a = await promptSessionUseCase(deps, { sessionId: w.sid, text: 'A' });
  assert.ok(a.ok && a.value.deliveryId);
  await settle();
  state = { state: 'failed', reason: 'runtime' };
  w.tick(TURN_WAIT_MS);
  await pumpDeliveries(deps);
  assert.equal(starts, 0);
  assert.equal((await w.deliveries.byId(a.value.deliveryId))?.attempt, 0);
  assert.equal((await w.deps.sessions.tail(w.sid, 20)).filter(e => e.event.kind === 'ended').length, 0);
  assert.ok((await retryDeliveryNow(deps, a.value.deliveryId)).ok);
  assert.equal(starts, 1);
  assert.equal((await w.deliveries.byId(a.value.deliveryId))?.state, 'queued');
  state = { state: 'ready', startAttemptId: 'retry' };
  w.tick(TURN_WAIT_MS);
  await pumpDeliveries(deps);
  assert.ok(w.sent[0]?.kind === 'prompt' && w.sent[0].startAttemptId === 'retry');
});

test('proved unsent dispatch and exact refusal requeue without overwriting stale turns', async () => {
  const w = await world({ queue: serialQueue() });
  w.online();
  let deferred = true;
  const dispatch = w.deps.gateway.dispatch;
  const deps = { ...w.deps, gateway: { ...w.deps.gateway,
    sessionStartReadiness: (): SessionStartReadiness => ({ state: 'ready', startAttemptId: 'start' }),
    dispatch: async (command: WorkerCommand) => command.kind === 'prompt' && deferred
      ? err({ code: 'unavailable' as const, message: 'checkpoint changed', deliveryDeferred: true as const })
      : dispatch(command)
  } };
  const a = await promptSessionUseCase(deps, { sessionId: w.sid, text: 'A' });
  assert.ok(a.ok && a.value.deliveryId);
  await settle();
  assert.equal((await w.deliveries.byId(a.value.deliveryId))?.state, 'queued');
  assert.equal((await w.deliveries.byId(a.value.deliveryId))?.attempt, 0);
  assert.equal((await w.deps.sessions.tail(w.sid, 20)).filter(e => e.event.kind === 'ended').length, 0);
  deferred = false;
  w.tick(TURN_WAIT_MS);
  await pumpDeliveries(deps);
  assert.equal(await requeueRefusedPrompt(deps, w.sid, 'stale'), false);
  assert.equal((await w.deliveries.inFlight(w.sid))?.id, a.value.deliveryId);
  assert.equal(await requeueRefusedPrompt(deps, w.sid, a.value.deliveryId), true);
  assert.equal((await w.deliveries.byId(a.value.deliveryId))?.state, 'queued');
  assert.equal(await requeueRefusedPrompt(deps, w.sid, a.value.deliveryId), false);
});

test('unproved prompt dispatch error remains in flight without replay', async () => {
  const w = await world({ queue: serialQueue() });
  w.online();
  let calls = 0;
  const dispatch = w.deps.gateway.dispatch;
  const deps = { ...w.deps, gateway: { ...w.deps.gateway,
    sessionStartReadiness: (): SessionStartReadiness => ({ state: 'ready', startAttemptId: 'start' }),
    dispatch: async (command: WorkerCommand) => {
      if (command.kind === 'prompt') { calls++; return err(unavailable('uncertain')); }
      return dispatch(command);
    }
  } };
  const a = await promptSessionUseCase(deps, { sessionId: w.sid, text: 'A' });
  assert.ok(a.ok && a.value.deliveryId);
  await settle();
  w.tick(TURN_WAIT_MS * 2);
  await pumpDeliveries(deps);
  assert.equal(calls, 1);
  assert.equal((await w.deliveries.inFlight(w.sid))?.id, a.value.deliveryId);
});

test('worker first-output tag requires exact open in-flight delivery and nonempty top-level text', async () => {
  const w = await world();
  w.online();
  const first = await promptSessionUseCase(w.deps, { sessionId: w.sid, text: 'first' });
  assert.ok(first.ok && first.value.deliveryId);
  await settle();
  const id = first.value.deliveryId;
  const second = await promptSessionUseCase(w.deps, { sessionId: w.sid, text: 'queued' });
  assert.ok(second.ok && second.value.deliveryId);

  const cases = [
    { input: { kind: 'text' as const, delta: 'first output', firstOutputDeliveryId: id }, expected: { kind: 'text', delta: 'first output', firstOutputDeliveryId: id } },
    { input: { kind: 'text' as const, delta: 'stale', firstOutputDeliveryId: 'stale' }, expected: { kind: 'text', delta: 'stale' } },
    { input: { kind: 'text' as const, delta: 'queued', firstOutputDeliveryId: second.value.deliveryId }, expected: { kind: 'text', delta: 'queued' } },
    { input: { kind: 'text' as const, delta: '', firstOutputDeliveryId: id }, expected: { kind: 'text', delta: '' } },
    { input: { kind: 'text' as const, delta: 'child', subagentId: 'child', firstOutputDeliveryId: id }, expected: { kind: 'text', delta: 'child', subagentId: 'child' } },
    { input: { kind: 'text' as const, delta: 'ordinary' }, expected: { kind: 'text', delta: 'ordinary' } }
  ];
  for (const { input, expected } of cases) {
    const result = await ingestWorkerEvent(w.deps, w.sid, input);
    assert.ok(result.ok);
    assert.deepEqual((await w.deps.sessions.tail(w.sid, 1))[0]?.event, expected);
  }

  // An ended event is journaled before release; the delivery remains in flight meanwhile.
  await ingestWorkerEvent(w.deps, w.sid, { kind: 'ended', outcome: 'done', deliveryId: id });
  assert.equal((await w.deliveries.inFlight(w.sid))?.id, id);
  await ingestWorkerEvent(w.deps, w.sid, { kind: 'text', delta: 'late', firstOutputDeliveryId: id });
  assert.deepEqual((await w.deps.sessions.tail(w.sid, 1))[0]?.event, { kind: 'text', delta: 'late' });
});

test('worker first-output tag is stripped without a matching session delivery', async () => {
  const w = await world();
  const event = { kind: 'text' as const, delta: 'output', firstOutputDeliveryId: 'delivery' };
  await ingestWorkerEvent(w.deps, w.sid, event);
  assert.deepEqual((await w.deps.sessions.tail(w.sid, 1))[0]?.event, { kind: 'text', delta: 'output' });

  // Defend against an inconsistent queue implementation returning another session's delivery.
  const delivery = { id: 'delivery', sessionId: 'other', seq: 1, kind: 'prompt' as const, payload: { text: '', parts: [] }, state: 'sending' as const, attempt: 0, nextAt: null, lastError: null, createdAt: 1, updatedAt: 1 };
  const deps = { ...w.deps, deliveries: { ...w.deliveries, inFlight: async () => delivery } };
  await ingestWorkerEvent(deps, w.sid, event);
  assert.deepEqual((await w.deps.sessions.tail(w.sid, 1))[0]?.event, { kind: 'text', delta: 'output' });

  await ingestWorkerEvent({ ...w.deps, deliveries: undefined }, w.sid, event);
  assert.deepEqual((await w.deps.sessions.tail(w.sid, 1))[0]?.event, { kind: 'text', delta: 'output' });
});

test('worker text survives first-output marker lookup failures', async () => {
  const w = await world();
  w.online();
  const first = await promptSessionUseCase(w.deps, { sessionId: w.sid, text: 'first' });
  assert.ok(first.ok && first.value.deliveryId);
  await settle();
  const event = { kind: 'text' as const, delta: 'output', firstOutputDeliveryId: first.value.deliveryId };
  const failure = () => { throw new Error('marker lookup failed'); };
  const lookupFails = { ...w.deps, deliveries: { ...w.deliveries, inFlight: async () => failure() } };
  const journalFails = { ...w.deps, sessions: { ...w.deps.sessions, eventsAfter: async () => failure() } };
  for (const deps of [lookupFails, journalFails]) {
    const result = await ingestWorkerEvent(deps, w.sid, event);
    assert.ok(result.ok);
    assert.deepEqual((await w.deps.sessions.tail(w.sid, 1))[0]?.event, { kind: 'text', delta: 'output' });
  }

  const appendFails = { ...w.deps, sessions: { ...w.deps.sessions, append: async () => { throw new Error('append failed'); } } };
  await assert.rejects(ingestWorkerEvent(appendFails, w.sid, event), /append failed/);
});

/**
 * 落一条真实回合结束。默认带上当前在途送达的 deliveryId——新语义下只有精确 id 才能收掉 sending。
 * 传 `deliveryId: null` 可模拟老协议 / 不带 id 的 ended。
 */
async function endTurn(
  w: World,
  outcome: 'done' | 'stopped' | 'interrupted' | 'failed' = 'done',
  deliveryId?: string | null
): Promise<string | undefined> {
  const inFlight = await w.deliveries.inFlight(w.sid);
  const id = deliveryId === null ? undefined : deliveryId ?? inFlight?.id;
  await recordEvent(w.deps, { sessionId: w.sid, event: { kind: 'ended', outcome, ...(id === undefined ? {} : { deliveryId: id }) } });
  return id;
}

test('冷断线后 A 仍在途：B 入队不抹掉 interrupted，真实结束后按序继续', async () => {
  const w = await world();
  w.online();
  const a = await promptSessionUseCase(w.deps, { sessionId: w.sid, text: 'A' });
  assert.ok(a.ok);
  await settle();
  assert.equal((await w.deliveries.inFlight(w.sid))?.id, a.value.deliveryId);
  const current = await w.deps.sessions.byId(w.sid);
  assert.ok(current);
  await w.deps.sessions.save({ ...current, status: 'interrupted' });
  const published: string[] = [];
  const publishedPrompts: unknown[] = [];
  const deps = { ...w.deps, stream: { ...w.deps.stream, publish: (frame: Parameters<typeof w.deps.stream.publish>[0]) => {
    if (frame.event?.kind === 'prompt') { published.push(frame.status); publishedPrompts.push(frame.event); }
    w.deps.stream.publish(frame);
  } } };
  const b = await promptSessionUseCase(deps, { sessionId: w.sid, text: 'B' });
  assert.ok(b.ok);
  await settle();
  const after = await w.deps.sessions.byId(w.sid);
  assert.equal(after?.status, 'interrupted');
  assert.equal(after?.turn, 2);
  assert.equal(after?.lastSeq, b.value.seq);
  assert.deepEqual(published, ['interrupted']);
  assert.equal((publishedPrompts[0] as { queuedBehindInterrupted?: boolean }).queuedBehindInterrupted, true);
  const recorded = await w.deps.sessions.eventsAfter(w.sid, 0);
  assert.deepEqual(recorded.find((entry) => entry.seq === b.value.seq)?.event, publishedPrompts[0]);
  assert.equal((await w.deliveries.byId(b.value.deliveryId!))?.state, 'queued');
  assert.equal((await w.deliveries.inFlight(w.sid))?.id, a.value.deliveryId);
  assert.equal(w.sent.length, 1);
  assert.equal((await w.deps.sessions.tail(w.sid, 20)).filter((entry) => entry.event.kind === 'ended').length, 0);
  await endTurn(w, 'done', a.value.deliveryId!);
  assert.equal(await releaseAfterTurn(w.deps, w.sid, a.value.deliveryId!), true);
  assert.equal((await w.deliveries.inFlight(w.sid))?.id, b.value.deliveryId);
  assert.equal(w.sent.length, 2);
});

test('没有未结束在途或上轮是 stopped：新 prompt 正常回到 running', async () => {
  for (const state of ['interrupted-idle', 'stopped-sending', 'interrupted-ended-sending'] as const) {
    const w = await world();
    w.online();
    if (state !== 'interrupted-idle') {
      const first = await promptSessionUseCase(w.deps, { sessionId: w.sid, text: 'A' });
      assert.ok(first.ok);
      await settle();
      assert.ok(await w.deliveries.inFlight(w.sid));
      if (state === 'interrupted-ended-sending') await endTurn(w, 'done', first.value.deliveryId!);
    }
    const session = await w.deps.sessions.byId(w.sid);
    assert.ok(session);
    await w.deps.sessions.save({ ...session, status: state === 'stopped-sending' ? 'stopped' : 'interrupted' });
    const prompt = await promptSessionUseCase(w.deps, { sessionId: w.sid, text: 'next' });
    assert.ok(prompt.ok);
    assert.equal((await w.deps.sessions.byId(w.sid))?.status, 'running', state);
    const entry = (await w.deps.sessions.eventsAfter(w.sid, 0)).find((item) => item.seq === prompt.value.seq);
    assert.ok(entry?.event.kind === 'prompt');
    assert.equal('queuedBehindInterrupted' in entry.event, false, state);
  }
});

test('Worker prompt cannot forge queued-behind-interrupted evidence', async () => {
  const w = await world();
  const session = await w.deps.sessions.byId(w.sid);
  assert.ok(session);
  await w.deps.sessions.save({ ...session, status: 'interrupted' });
  const result = await ingestWorkerEvent(w.deps, w.sid, { kind: 'prompt', text: 'worker', queuedBehindInterrupted: true });
  assert.ok(result.ok);
  const event = (await w.deps.sessions.tail(w.sid, 1))[0]?.event;
  assert.ok(event?.kind === 'prompt');
  assert.equal('queuedBehindInterrupted' in event, false);
  assert.equal((await w.deps.sessions.byId(w.sid))?.status, 'running');
});

test('并发两句：只有先认领的那条派给 worker，另一条停在 queued，两句都留在 journal', async () => {
  const w = await world();
  w.online();
  let pendingEntered = 0;
  const innerPending = w.deliveries.pendingFor.bind(w.deliveries);
  let releaseFirst: (() => void) | null = null;
  w.deliveries.pendingFor = async (sessionId) => {
    pendingEntered += 1;
    if (pendingEntered === 1) await new Promise<void>((resolve) => { releaseFirst = resolve; });
    else releaseFirst?.();
    return innerPending(sessionId);
  };
  const [first, second] = await Promise.all([
    promptSessionUseCase(w.deps, { sessionId: w.sid, text: '先' }),
    promptSessionUseCase(w.deps, { sessionId: w.sid, text: '后' })
  ]);
  assert.ok(first.ok && second.ok);
  await settle();
  // 并发窗口里可能两条都已排队、后台那条先被 reschedule；泵只会放行队首。
  await pumpDeliveries(w.deps);
  await settle();
  assert.equal(w.sent.length, 1, 'worker 只收到队首');
  assert.equal(pendingEntered, 0, '认领不能拆成 pendingFor 再 save');
  const rows = await w.deliveries.recent(w.sid, 10);
  assert.equal(rows.length, 2);
  const waiting = rows.find((row) => row.state === 'queued');
  assert.ok(waiting);
  assert.equal(waiting.attempt, 0);
  const events = await w.deps.sessions.eventsAfter(w.sid, 0 as never);
  assert.deepEqual(events.filter((event) => event.event.kind === 'prompt').map((event) => event.event.kind === 'prompt' ? event.event.text : ''), ['先', '后']);
});

test('离线时不再当场失败：进队列按退避重试，机器回来后送达并带 deliveryId', async () => {
  const w = await world();
  const out = await promptSessionUseCase(w.deps, { sessionId: w.sid, text: '你好' });
  assert.ok(out.ok, JSON.stringify(out));
  await settle();
  const [d] = await w.deliveries.pendingFor(w.sid);
  assert.equal(d!.state, 'queued');
  assert.equal(d!.attempt, 1);
  assert.equal(d!.nextAt, 1_000 + 2_000);
  assert.equal(await pumpDeliveries(w.deps), 0, '没到期不送');
  w.online();
  w.tick(2_000);
  assert.equal(await pumpDeliveries(w.deps), 1);
  assert.equal(w.sent.length, 1);
  assert.ok(w.sent[0]!.kind === 'prompt' && w.sent[0]!.deliveryId === d!.id);
  // 派发成功只是「交给了运行时」：通道仍是 sending，等这一轮真实结束。
  assert.equal((await w.deliveries.byId(d!.id))!.state, 'sending');
  await endTurn(w);
  assert.equal(await reconcileInFlightDelivery(w.deps, w.sid), true);
  assert.equal((await w.deliveries.byId(d!.id))!.state, 'delivered');
});

test('严格按序：前一条没送达，后面的只排队；送达且那一轮结束后下一条接着送', async () => {
  const w = await world();
  await promptSessionUseCase(w.deps, { sessionId: w.sid, text: '一' });
  await settle();
  await promptSessionUseCase(w.deps, { sessionId: w.sid, text: '二' });
  await settle();
  const pending = await w.deliveries.pendingFor(w.sid);
  assert.equal(pending.length, 2);
  assert.equal(pending[1]!.attempt, 0, '第二条没试过');
  w.online();
  w.tick(2_000);
  await pumpDeliveries(w.deps);
  await pumpDeliveries(w.deps);
  assert.equal(w.sent.length, 1, '第一轮没结束，第二条不塞进去');
  const ended = await endTurn(w);
  assert.ok(ended);
  assert.equal(await releaseAfterTurn(w.deps, w.sid, ended), true, '真实 ended 后才放行第二条');
  assert.deepEqual(w.sent.map((c) => (c.kind === 'prompt' ? c.text.split('\n').at(-1) : '')), ['一', '二']);
});

test('重试 10 次后未送达并收掉这一轮；立即重试、撤回', async () => {
  const w = await world();
  await promptSessionUseCase(w.deps, { sessionId: w.sid, text: '一' });
  await settle();
  for (let i = 0; i < 12; i++) {
    w.tick(60_000);
    await pumpDeliveries(w.deps);
  }
  const [d] = await w.deliveries.pendingFor(w.sid);
  assert.equal(d!.state, 'undelivered');
  const events = await w.deps.sessions.eventsAfter(w.sid, 0 as never);
  assert.ok(events.some((e) => e.event.kind === 'ended' && /未送达/.test(e.event.reason ?? '')));
  w.online();
  assert.ok((await retryDeliveryNow(w.deps, d!.id)).ok);
  assert.equal((await w.deliveries.byId(d!.id))!.state, 'sending', '重试成功也只进入在途');
  await endTurn(w);
  assert.equal(await reconcileInFlightDelivery(w.deps, w.sid), true);
  assert.equal((await w.deliveries.byId(d!.id))!.state, 'delivered');

  await w.deps.gateway.dispatch({ kind: 'interrupt', sessionId: w.sid });
});

test('撤回：不再送，journal 记一条说明', async () => {
  const w = await world();
  await promptSessionUseCase(w.deps, { sessionId: w.sid, text: '一' });
  await settle();
  const [d] = await w.deliveries.pendingFor(w.sid);
  assert.ok((await cancelDelivery(w.deps, d!.id)).ok);
  assert.equal((await w.deliveries.pendingFor(w.sid)).length, 0);
  // 撤回最后一条之后这一轮没有下文了：状态要收回来，别一直挂着「正在回复」并挡住删除。
  assert.equal((await w.deps.sessions.byId(w.sid))?.status, 'interrupted');
  w.online();
  w.tick(10_000);
  assert.equal(await pumpDeliveries(w.deps), 0);
  assert.ok(ok(undefined).ok);
});

test('撤回排队消息：前面还有一轮在跑，就不能标成 interrupted', async () => {
  const w = await world();
  w.online();
  // 定时触发的那一轮已经送到运行时，正在跑
  assert.ok((await promptSessionUseCase(w.deps, { sessionId: w.sid, text: '定时触发：扫一遍', author: { id: 'u', name: 'timer', via: 'connector' } })).ok);
  await settle();
  assert.equal(w.sent.length, 1);
  assert.equal((await w.deps.sessions.byId(w.sid))?.status, 'running');

  // 人插的一句排在这一轮后面，随后被撤回
  assert.ok((await promptSessionUseCase(w.deps, { sessionId: w.sid, text: '人插一句' })).ok);
  await settle();
  const q = (await w.deliveries.pendingFor(w.sid)).find((d) => d.state === 'queued');
  assert.ok(q);
  assert.ok((await cancelDelivery(w.deps, q!.id)).ok);

  assert.equal((await w.deliveries.pendingFor(w.sid)).length, 1, '在途的那条仍占着通道');
  assert.equal((await w.deliveries.inFlight(w.sid))?.state, 'sending');
  assert.equal((await w.deps.sessions.byId(w.sid))?.status, 'running', '撤的是排队的那条，前面那轮还在跑');

  // 那一轮真结束之后才收尾
  await endTurn(w);
  assert.equal(await reconcileInFlightDelivery(w.deps, w.sid), true);
});

test('上一轮还在跑（如定时触发）：人发的话排队、不扣次数，回合结束立刻送达', async () => {  const w = await world();
  w.online();
  const first = await promptSessionUseCase(w.deps, { sessionId: w.sid, text: '定时触发：扫一遍', author: { id: 'u', name: 'timer', via: 'connector' } });
  assert.ok(first.ok);
  await settle();
  assert.equal(w.sent.length, 1);
  const second = await promptSessionUseCase(w.deps, { sessionId: w.sid, text: '人插一句' });
  assert.ok(second.ok, JSON.stringify(second));
  await settle();
  assert.equal(w.sent.length, 1, '回合没结束，不往运行时塞');
  const q = (await w.deliveries.pendingFor(w.sid)).find((d) => d.state === 'queued');
  assert.ok(q);
  assert.equal(q!.attempt, 0);
  assert.equal(await pumpDeliveries(w.deps), 0, '泵也不越过还在跑的这一轮');
  w.tick(TURN_WAIT_MS);
  await pumpDeliveries(w.deps);
  assert.equal(w.sent.length, 1);
  const firstEnded = await endTurn(w);
  assert.ok(firstEnded);
  assert.equal(await releaseAfterTurn(w.deps, w.sid, firstEnded), true);
  assert.equal(w.sent.length, 2);
  assert.ok(w.sent[1]!.kind === 'prompt' && w.sent[1]!.text.endsWith('人插一句'));
  assert.equal((await w.deliveries.byId(q!.id))!.state, 'sending');
});

test('超过旧的 30 分钟上限也不放行：只有真实 ended 才能继续', async () => {
  const w = await world();
  w.online();
  await promptSessionUseCase(w.deps, { sessionId: w.sid, text: 'a' });
  await settle();
  assert.equal(w.sent.length, 1);

  // 旧实现会在这里用「超时」冒充结束，把 b 塞给仍在跑的 session。
  w.tick(TURN_STALE_MS + 1);
  await promptSessionUseCase(w.deps, { sessionId: w.sid, text: 'b' });
  await settle();
  assert.equal(w.sent.length, 1, '超时不是停止证据，b 只能排队');
  assert.equal((await w.deliveries.inFlight(w.sid))?.state, 'sending', 'a 仍在途');
  assert.equal((await w.deliveries.pendingFor(w.sid)).find((d) => d.state === 'queued')?.seq, (await w.deliveries.pendingFor(w.sid)).at(-1)?.seq);

  // 再过一个旧上限也一样：持久化的 sending + running 状态仍然说明这一轮没收尾。
  w.tick(TURN_STALE_MS + 1);
  await pumpDeliveries(w.deps);
  assert.equal(w.sent.length, 1, '无论等多久，没有真实 ended 都不放行');
  assert.equal((await w.deps.sessions.byId(w.sid))!.status, 'running');

  // 运行时真的结束了（带对应 deliveryId），才按正常回合收尾并放行。
  const endedB = await endTurn(w);
  assert.ok(endedB);
  assert.equal(await releaseAfterTurn(w.deps, w.sid, endedB), true);
  assert.equal(w.sent.length, 2);
  assert.ok(w.sent[1]!.kind === 'prompt' && w.sent[1]!.text.endsWith('b'));
});

test('sending 超过旧的 30 分钟上限仍算在跑：prompt 可能还没落盘，不能放行', async () => {
  const w = await world();
  w.online();
  await w.deliveries.save({
    id: 'inflight-1', sessionId: w.sid, seq: 1, kind: 'prompt', payload: { text: '在途', parts: [] },
    state: 'sending', attempt: 0, nextAt: null, lastError: null, createdAt: 1_000, updatedAt: 1_000
  });
  w.tick(TURN_STALE_MS * 2);
  assert.equal(await turnInProgress(w.deps, w.sid), true, 'sending 没有超时豁免');
});

test('sending 在 interrupted 状态也不放行：在途回合仍可能活着', async () => {
  const w = await world();
  await w.deps.sessions.markInterrupted(w.sid, w.deps.now());
  await w.deliveries.save({
    id: 'inflight-2', sessionId: w.sid, seq: 1, kind: 'prompt', payload: { text: '在途', parts: [] },
    state: 'sending', attempt: 0, nextAt: null, lastError: null, createdAt: 1_000, updatedAt: 1_000
  });
  assert.equal(await turnInProgress(w.deps, w.sid), true);
});

test('积压超过 recent(200) 窗口：精确 inFlight 仍挡住下一句，巡检也不漏', async () => {
  const w = await world();
  const base = (await w.deps.sessions.byId(w.sid))!;
  await w.deps.sessions.save({ ...base, status: 'running', updatedAt: w.deps.now() });
  await w.deliveries.save({
    id: 'inflight-old', sessionId: w.sid, seq: 1, kind: 'prompt', payload: { text: '在途', parts: [] },
    state: 'sending', attempt: 0, nextAt: null, lastError: null, createdAt: 1_000, updatedAt: 1_000
  });
  for (let i = 0; i < 205; i++) {
    await w.deliveries.save({
      id: `queued-${i}`, sessionId: w.sid, seq: 2 + i, kind: 'prompt', payload: { text: `q${i}`, parts: [] },
      state: 'queued', attempt: 0, nextAt: 1_000, lastError: null, createdAt: 1_001 + i, updatedAt: 1_001 + i
    });
  }

  // 旧实现只看 recent(200)，这条最早的 sending 已经被挤出窗口；现在必须命中精确 inFlight。
  assert.equal(await turnInProgress(w.deps, w.sid), true);
  assert.equal((await w.deliveries.inFlight(w.sid))?.id, 'inflight-old');
  assert.equal(await recoverOrphanedTurns(w.deps, ORPHAN_TURN_MS + 2_000), 1, '巡检也按精确 inFlight 看到窗口外的在途');
  assert.equal((await w.deliveries.byId('inflight-old'))!.state, 'sending', '巡检只诊断，不清在途');
});

test('journal 尾部读不到这一轮：仍按落盘的送达记录 fail closed', async () => {
  const w = await world();
  w.online();
  await promptSessionUseCase(w.deps, { sessionId: w.sid, text: 'a' });
  await settle();
  w.tick(TURN_STALE_MS + 1);

  // 有界 tail 被截断 / 返回空，不能因此把仍在跑的回合当成已结束。
  w.deps.sessions.tail = async () => [];
  await promptSessionUseCase(w.deps, { sessionId: w.sid, text: 'b' });
  await settle();
  assert.equal(w.sent.length, 1, '送达记录和 running 状态足够挡住下一句');
  assert.equal(await turnInProgress(w.deps, w.sid), true);
});

test('journal 尾部被截断且没有送达记录：无法证明空闲，按在跑处理', async () => {
  const w = await world();
  await promptSessionUseCase(w.deps, { sessionId: w.sid, text: '排队中' });
  await settle();
  w.deps.sessions.tail = async () =>
    Array.from({ length: 2_000 }, (_, i) => ({
      seq: (100 + i) as never,
      at: 1_000,
      event: { kind: 'text' as const, delta: '' }
    }));
  assert.equal(await turnInProgress(w.deps, w.sid), true, '更早的 prompt 可能被截断，不能判空闲');
});

test('撤回的那句不算开了一轮', async () => {
  const w = await world();
  await promptSessionUseCase(w.deps, { sessionId: w.sid, text: 'a' });
  await settle();
  const [d] = await w.deliveries.pendingFor(w.sid);
  assert.ok((await cancelDelivery(w.deps, d!.id)).ok);
  w.online();
  await promptSessionUseCase(w.deps, { sessionId: w.sid, text: 'b' });
  await settle();
  assert.equal(w.sent.length, 1);
});

test('托管进程无进展：两个巡检共用一条提醒，不中断、不放行', async () => {
  const w = await world();
  w.online();
  await promptSessionUseCase(w.deps, { sessionId: w.sid, text: '第一句' });
  await settle();
  await promptSessionUseCase(w.deps, { sessionId: w.sid, text: '第二句' });
  await settle();
  w.tick(ORPHAN_TURN_MS + 1);
  assert.equal(await recoverOrphanedTurns(w.deps), 1);
  assert.deepEqual(w.interrupts, []);
  assert.equal(w.sent.length, 1);
  const tail = await w.deps.sessions.tail(w.sid, 20);
  assert.equal(tail.filter((e) => e.event.kind === 'ended').length, 0);
  assert.equal(tail.filter((e) => e.event.kind === 'diagnostic' && e.event.text.startsWith('长时间无输出')).length, 1);
  assert.equal(await flagStalledSessions(w.deps, { idleMs: 1, marker: '长时间无输出' }).then((ids) => ids.length), 0);
  assert.equal(await recoverOrphanedTurns(w.deps), 0);
});

test('长时间无输出巡检先提醒后，孤儿巡检不重复', async () => {
  const w = await world();
  w.online();
  await promptSessionUseCase(w.deps, { sessionId: w.sid, text: '第一句' });
  await settle();
  w.tick(ORPHAN_TURN_MS + 1);
  assert.deepEqual(await flagStalledSessions(w.deps, { idleMs: 1, marker: '长时间无输出' }), [w.sid]);
  assert.equal(await recoverOrphanedTurns(w.deps), 0);
  assert.deepEqual(w.interrupts, []);
  assert.equal((await w.deps.sessions.tail(w.sid, 20)).filter((e) => e.event.kind === 'diagnostic' && e.event.text.startsWith('长时间无输出')).length, 1);
});

test('当前 sending 结果未知或会话 interrupted：孤儿巡检不提醒、不放行', async () => {
  for (const kind of ['diagnostic', 'ended', 'interrupted'] as const) {
    const w = await world();
    w.online();
    await promptSessionUseCase(w.deps, { sessionId: w.sid, text: '第一句' });
    await settle();
    const delivery = await w.deliveries.inFlight(w.sid);
    assert.ok(delivery);
    if (kind === 'diagnostic') await recordEvent(w.deps, { sessionId: w.sid, event: { kind: 'diagnostic', level: 'warn', text: '结果未知', uncertainDeliveryId: delivery.id } });
    if (kind === 'ended') await recordEvent(w.deps, { sessionId: w.sid, event: { kind: 'ended', outcome: 'done', outcomeUnknown: true, deliveryId: delivery.id } });
    if (kind === 'interrupted') {
      const session = await w.deps.sessions.byId(w.sid);
      assert.ok(session);
      await w.deps.sessions.save({ ...session, status: 'interrupted' });
    }
    w.tick(ORPHAN_TURN_MS + 1);
    assert.equal(await recoverOrphanedTurns(w.deps), 0, kind);
    assert.deepEqual(w.interrupts, []);
    assert.equal((await w.deliveries.inFlight(w.sid))?.id, delivery.id);
    assert.equal((await w.deps.sessions.tail(w.sid, 20)).filter((e) => e.event.kind === 'diagnostic' && e.event.text.startsWith('长时间无输出')).length, 0);
  }
});

test('进入会话队列前恢复输出：锁内观察跳过', async () => {
  const w = await world();
  w.online();
  await promptSessionUseCase(w.deps, { sessionId: w.sid, text: '第一句' });
  await settle();
  w.tick(ORPHAN_TURN_MS + 1);
  const queue = w.deps.queue;
  let inserted = false;
  const deps = { ...w.deps, queue: { run: async <T>(id: string, work: () => Promise<T>) => {
    if (!inserted) { inserted = true; await recordEvent(w.deps, { sessionId: w.sid, event: { kind: 'text', delta: '刚恢复' } }); }
    return queue.run(id, work);
  } } };
  assert.equal(await recoverOrphanedTurns(deps), 0);
  assert.deepEqual(w.interrupts, []);
});

test('固定 50 条窗口不再饿死后面的送达：每个会话按自己的最新记录判断', async () => {
  const w = await world();
  w.online();
  await promptSessionUseCase(w.deps, { sessionId: w.sid, text: '第一句' });
  await settle();
  const actual = (await w.deliveries.inFlight(w.sid));
  assert.ok(actual);
  // 让这条送达比 55 条填充记录更新：旧的全局「最旧 50 条 delivered」会把它挤出窗口。
  await w.deliveries.save({ ...actual, updatedAt: 2_000 });
  for (let i = 0; i < 55; i++) {
    await w.deliveries.save({
      id: `filler-${i}`, sessionId: w.sid, seq: 1, kind: 'prompt', payload: { text: `填充 ${i}`, parts: [] },
      state: 'delivered', attempt: 0, nextAt: null, lastError: null,
      createdAt: actual.createdAt - 1_000 + i, updatedAt: 1_000
    });
  }
  w.tick(2_000 + ORPHAN_TURN_MS + 1);

  assert.equal(await recoverOrphanedTurns(w.deps), 1);
  assert.deepEqual(w.interrupts, [], '不发送无法绑定代次的中断');
});

test('无法确认进程是否已停止（托管记录缺失）：只记诊断，不收尾、不放行', async () => {
  const w = await world();
  w.online();
  await promptSessionUseCase(w.deps, { sessionId: w.sid, text: '第一句' });
  await settle();
  assert.equal(w.sent.length, 1);
  // hub 重启 / Worker 掉线后托管表里没有它：这不能证明那一轮已经停了。
  w.deps.hosting.clear();
  await promptSessionUseCase(w.deps, { sessionId: w.sid, text: '第二句' });
  await settle();
  assert.equal(w.sent.length, 1, '第一轮还占着队首，第二句只能排队');

  w.tick(ORPHAN_TURN_MS + 1);
  assert.equal(await recoverOrphanedTurns(w.deps), 1);
  assert.deepEqual(w.interrupts, [], '托管记录缺失时不盲目发中断');
  assert.equal(w.sent.length, 1, '不放行第二句');
  const tail = await w.deps.sessions.tail(w.sid, 20);
  assert.equal(tail.filter((e) => e.event.kind === 'ended').length, 0, '不补 ended');
  assert.equal((await w.deps.sessions.byId(w.sid))!.status, 'running');
  const notice = tail.filter((e) => e.event.kind === 'diagnostic' && e.event.text.startsWith('长时间无输出')).at(-1);
  assert.ok(notice?.event.kind === 'diagnostic' && /需要核对/.test(notice.event.text));
  assert.ok((await w.deliveries.pendingFor(w.sid)).some((d) => d.state === 'queued'));

  assert.equal(await recoverOrphanedTurns(w.deps), 0, '同一个回合只记一次诊断');
  assert.deepEqual(w.interrupts, []);
});

test('送达后有真实输出：正常长回合，不请求中断也不记诊断', async () => {
  const w = await world();
  w.online();
  await promptSessionUseCase(w.deps, { sessionId: w.sid, text: '跑一个很慢的工具' });
  await settle();
  // 超过 ORPHAN_TURN_MS 之后还在出事件：这是正常的长回合。
  w.tick(ORPHAN_TURN_MS + 1);
  await recordEvent(w.deps, { sessionId: w.sid, event: { kind: 'text', delta: '还在跑' } });
  assert.equal(await recoverOrphanedTurns(w.deps), 0, '有进展就不插手');
  assert.deepEqual(w.interrupts, [], '绝不误杀正在出输出的长回合');
  assert.equal((await w.deps.sessions.byId(w.sid))!.status, 'running');
  const tail = await w.deps.sessions.tail(w.sid, 5);
  assert.equal(tail.filter((e) => e.event.kind === 'ended').length, 0, '不能补一条 ended');
  assert.equal(
    tail.filter((e) => e.event.kind === 'diagnostic' && e.event.text.startsWith('长时间无输出')).length,
    0,
    '有进展时连诊断都不写'
  );
});

test('提醒后 Worker 迟到的真实 ended：不抢跑收尾，显式 release 才放行', async () => {
  const w = await world();
  w.online();
  await promptSessionUseCase(w.deps, { sessionId: w.sid, text: '第一句' });
  await settle();
  await promptSessionUseCase(w.deps, { sessionId: w.sid, text: '第二句' });
  await settle();

  w.tick(ORPHAN_TURN_MS + 1);
  assert.equal(await recoverOrphanedTurns(w.deps), 1);
  assert.deepEqual(w.interrupts, []);

  // Worker 迟到的真实 ended 带对应送达 id，不是平台伪造的。
  await endTurn(w);
  const a = await w.deliveries.inFlight(w.sid);
  assert.ok(a);
  assert.equal((await w.deps.sessions.byId(w.sid))!.status, 'done');
  // 收尾钩子还挂在 ended 上：巡检必须让 sending 继续占着，不能提前放第二句。
  assert.equal(await recoverOrphanedTurns(w.deps), 0);
  assert.deepEqual(w.interrupts, [], '巡检不会请求中断');
  assert.equal((await w.deliveries.byId(a!.id))!.state, 'sending');
  assert.equal(w.sent.length, 1, 'hooks 尚未完成，不放行队首');

  // inbox 在钩子之后显式 release：精确收掉 A，再送 B。
  assert.equal(await releaseAfterTurn(w.deps, w.sid, a!.id), true);
  assert.equal((await w.deliveries.byId(a!.id))!.state, 'delivered');
  const tail = await w.deps.sessions.tail(w.sid, 20);
  assert.equal(tail.filter((e) => e.event.kind === 'ended').length, 1, '只有 Worker 那一条 ended');
  assert.equal(w.sent.length, 2, '显式 release 才放行队首');
  assert.equal((await w.deliveries.inFlight(w.sid))?.state, 'sending');
});

test('迟到的 A ended 不能放掉 B：B 早于 ended 入队也只看精确 deliveryId', async () => {
  const w = await world();
  w.online();
  await promptSessionUseCase(w.deps, { sessionId: w.sid, text: 'A' });
  await settle();
  const a = await w.deliveries.inFlight(w.sid);
  assert.ok(a);
  await promptSessionUseCase(w.deps, { sessionId: w.sid, text: 'B' });
  await settle();
  const b = (await w.deliveries.pendingFor(w.sid)).find((d) => d.state === 'queued');
  assert.ok(b, 'B 在 A 的 ended 之前已经排队');

  // A 的真实结束落盘，但钩子还没跑完：A 必须继续占着 sending，B 不能提前出队。
  await ingestWorkerEvent(w.deps, w.sid, { kind: 'ended', outcome: 'done', deliveryId: a!.id });
  assert.equal((await w.deliveries.byId(a!.id))!.state, 'sending');
  assert.equal((await w.deliveries.byId(b!.id))!.state, 'queued');
  assert.equal(w.sent.length, 1, 'hooks 期间队列保持占用');

  // release 之前的同 id 重复帧：journal 里已经有精确终态，不能再落一条。
  await ingestWorkerEvent(w.deps, w.sid, { kind: 'ended', outcome: 'failed', deliveryId: a!.id });
  assert.equal((await w.deliveries.byId(a!.id))!.state, 'sending');
  assert.equal((await w.deps.sessions.tail(w.sid, 20)).filter((e) => e.event.kind === 'ended').length, 1, '重复帧不落盘');

  // 维护巡检也不能替 hooks 抢跑；1s 泵同样被 sending 挡住。
  assert.equal(await recoverOrphanedTurns(w.deps), 0, '精确 ended 待 release，不当孤儿');
  assert.equal(await pumpDeliveries(w.deps), 0, 'sending 仍占着队首，泵无可送');
  assert.equal((await w.deliveries.byId(a!.id))!.state, 'sending');
  assert.equal(w.sent.length, 1);

  // 显式 release 才收 A、送 B；调用方带错 id 时不能误收当前在途。
  assert.equal(await releaseAfterTurn(w.deps, w.sid, 'someone-else'), false);
  assert.equal((await w.deliveries.byId(a!.id))!.state, 'sending');
  assert.equal(w.sent.length, 1);
  assert.equal(await releaseAfterTurn(w.deps, w.sid, a!.id), true);
  assert.equal((await w.deliveries.byId(a!.id))!.state, 'delivered');
  assert.equal((await w.deliveries.byId(b!.id))!.state, 'sending');
  assert.equal(w.sent.length, 2);

  // B 在途时，拿 A 的 id 来 release 也不能收掉 B。
  assert.equal(await releaseAfterTurn(w.deps, w.sid, a!.id), false);
  assert.equal((await w.deliveries.byId(b!.id))!.state, 'sending');
  assert.equal(w.sent.length, 2);

  // B 在途时，A 的迟到帧同样不能把 B 收掉。
  await ingestWorkerEvent(w.deps, w.sid, { kind: 'ended', outcome: 'done', deliveryId: a!.id });
  assert.equal((await w.deliveries.byId(b!.id))!.state, 'sending');
  assert.equal((await w.deps.sessions.tail(w.sid, 20)).filter((e) => e.event.kind === 'ended').length, 1, '重复帧不落盘');
});

test('sending 只认精确 ended：无 deliveryId 或别的 id 都不收尾', async () => {
  const w = await world();
  w.online();
  await promptSessionUseCase(w.deps, { sessionId: w.sid, text: 'A' });
  await settle();
  const a = await w.deliveries.inFlight(w.sid);
  assert.ok(a);

  await endTurn(w, 'done', null);
  assert.equal(await findDeliveryEnded(w.deps, a!), null);
  assert.equal(await reconcileInFlightDelivery(w.deps, w.sid), false);
  assert.equal((await w.deliveries.byId(a!.id))!.state, 'sending');

  await endTurn(w, 'done', 'someone-else');
  assert.equal(await reconcileInFlightDelivery(w.deps, w.sid), false);
  assert.equal((await w.deliveries.byId(a!.id))!.state, 'sending');

  await endTurn(w, 'done', a!.id);
  assert.equal((await findDeliveryEnded(w.deps, a!))?.event.kind, 'ended');
  assert.equal(await reconcileInFlightDelivery(w.deps, w.sid), true);
  assert.equal((await w.deliveries.byId(a!.id))!.state, 'delivered');
});

test('无 key 的 release 不收任何持久 sending：即使 journal 里已有匹配 ended 也不放行', async () => {
  const w = await world();
  w.online();
  await promptSessionUseCase(w.deps, { sessionId: w.sid, text: 'A' });
  await settle();
  const a = await w.deliveries.inFlight(w.sid);
  assert.ok(a);
  await promptSessionUseCase(w.deps, { sessionId: w.sid, text: 'B' });
  await settle();
  const b = (await w.deliveries.pendingFor(w.sid)).find((d) => d.state === 'queued');
  assert.ok(b);

  // A 的精确 ended 已落盘，但旧协议 / 平台补写路径不带 key：不能拿「当前 inFlight」替它收尾。
  await ingestWorkerEvent(w.deps, w.sid, { kind: 'ended', outcome: 'done', deliveryId: a!.id });
  assert.equal(await releaseAfterTurn(w.deps, w.sid), false);
  assert.equal((await w.deliveries.byId(a!.id))!.state, 'sending', '无 key 完全不动作');
  assert.equal((await w.deliveries.byId(b!.id))!.state, 'queued');
  assert.equal(w.sent.length, 1);

  // 带 A 的 id 才是 hooks 之后的授权收尾：A 收掉，B 才出队。
  assert.equal(await releaseAfterTurn(w.deps, w.sid, a!.id), true);
  assert.equal((await w.deliveries.byId(a!.id))!.state, 'delivered');
  assert.equal(w.sent.length, 2);

  // 启动对账仍是有授权的兜底：B 在途且 ended 已落盘时可以收掉它。
  await endTurn(w);
  assert.equal(await reconcileSendingDeliveries(w.deps), 1);
  assert.equal((await w.deliveries.inFlight(w.sid)), null);
});

test('维护 / 状态变更 / 重启对账都不清 sending，只有持久 ended 才收', async () => {
  const w = await world();
  w.online();
  await promptSessionUseCase(w.deps, { sessionId: w.sid, text: 'A' });
  await settle();
  const a = await w.deliveries.inFlight(w.sid);
  assert.ok(a);

  w.tick(TURN_STALE_MS * 2);
  assert.equal(await turnInProgress(w.deps, w.sid), true, '超时不等于停止');
  await w.deps.sessions.markInterrupted(w.sid, w.deps.now());
  assert.equal((await w.deliveries.byId(a!.id))!.state, 'sending');
  assert.equal(await turnInProgress(w.deps, w.sid), true, 'interrupted 也不放行');

  // 重启后只做精确对账；没有 ended 就一条都不能清。
  assert.equal(await reconcileSendingDeliveries(w.deps), 0);
  assert.equal((await w.deliveries.byId(a!.id))!.state, 'sending');

  await w.deps.sessions.markRunning(w.sid, w.deps.now());
  await endTurn(w, 'done', a!.id);
  assert.equal(await reconcileSendingDeliveries(w.deps), 1);
  assert.equal((await w.deliveries.byId(a!.id))!.state, 'delivered');
});

test('已知的派发前失败：保留 undelivered + failed ended，不占在途通道', async () => {
  const w = await world();
  w.online();
  const realDispatch = w.deps.gateway.dispatch;
  w.deps.gateway.dispatch = async (command) =>
    command.kind === 'prompt' ? err(invalid('参数不对')) : realDispatch(command);

  await promptSessionUseCase(w.deps, { sessionId: w.sid, text: 'A' });
  await settle();

  const [d] = await w.deliveries.pendingFor(w.sid);
  assert.equal(d!.state, 'undelivered');
  assert.equal(await w.deliveries.inFlight(w.sid), null);
  assert.equal(await turnInProgress(w.deps, w.sid), false);
  const tail = await w.deps.sessions.tail(w.sid, 20);
  const ended = tail.find((e) => e.event.kind === 'ended');
  assert.ok(ended?.event.kind === 'ended' && ended.event.outcome === 'failed' && /未送达：参数不对/.test(ended.event.reason ?? ''));
});
test('重试 / 撤回排队消息不能绕过在途 sending', async () => {
  const w = await world();
  w.online();
  await promptSessionUseCase(w.deps, { sessionId: w.sid, text: 'A' });
  await settle();
  await promptSessionUseCase(w.deps, { sessionId: w.sid, text: 'B' });
  await settle();
  const a = await w.deliveries.inFlight(w.sid);
  const b = (await w.deliveries.pendingFor(w.sid)).find((d) => d.state === 'queued');
  assert.ok(a && b);

  assert.equal((await retryDeliveryNow(w.deps, b!.id)).ok, false, '队首在途时不能重试后面的');
  assert.equal((await w.deliveries.byId(b!.id))!.state, 'queued');
  assert.ok((await cancelDelivery(w.deps, b!.id)).ok);
  assert.equal((await w.deliveries.inFlight(w.sid))!.id, a!.id, '撤回 B 不影响在途 A');
  assert.equal((await w.deps.sessions.byId(w.sid))!.status, 'running');
});

test('ingestWorkerEvent：有在途送达时丢弃无 deliveryId 的 ended，不改回合', async () => {
  const w = await world();
  w.online();
  await promptSessionUseCase(w.deps, { sessionId: w.sid, text: 'A' });
  await settle();
  const a = await w.deliveries.inFlight(w.sid);
  assert.ok(a);

  const ingested = await ingestWorkerEvent(w.deps, w.sid, { kind: 'ended', outcome: 'done' });
  assert.ok(ingested.ok);
  assert.equal((await w.deps.sessions.byId(w.sid))!.status, 'running', '不推进状态');
  assert.equal((await w.deps.sessions.tail(w.sid, 20)).filter((e) => e.event.kind === 'ended').length, 0, '不触发收尾');
  assert.equal((await w.deliveries.byId(a!.id))!.state, 'sending');
});

test('ingestWorkerEvent：带 id 的 ended 精确匹配才收，重复帧只认一次', async () => {
  const w = await world();
  w.online();
  await promptSessionUseCase(w.deps, { sessionId: w.sid, text: 'A' });
  await settle();
  const a = await w.deliveries.inFlight(w.sid);
  assert.ok(a);

  await ingestWorkerEvent(w.deps, w.sid, { kind: 'ended', outcome: 'done', deliveryId: 'other' });
  assert.equal((await w.deps.sessions.byId(w.sid))!.status, 'running');
  assert.equal((await w.deliveries.byId(a!.id))!.state, 'sending');

  await ingestWorkerEvent(w.deps, w.sid, { kind: 'ended', outcome: 'done', deliveryId: a!.id });
  assert.equal((await w.deps.sessions.byId(w.sid))!.status, 'done');
  assert.equal((await w.deliveries.byId(a!.id))!.state, 'sending', '等 hooks 后的 release');
  assert.equal((await w.deps.sessions.tail(w.sid, 20)).filter((e) => e.event.kind === 'ended').length, 1);

  // 重复的同 id 终态：sending 还在，但 journal 已有精确 ended，必须整条忽略。
  await ingestWorkerEvent(w.deps, w.sid, { kind: 'ended', outcome: 'failed', deliveryId: a!.id });
  assert.equal((await w.deps.sessions.byId(w.sid))!.status, 'done');
  assert.equal((await w.deliveries.byId(a!.id))!.state, 'sending');
  assert.equal((await w.deps.sessions.tail(w.sid, 20)).filter((e) => e.event.kind === 'ended').length, 1);

  // 后面没有排队句：release 只做精确收尾，返回 false 是正常的。
  assert.equal(await releaseAfterTurn(w.deps, w.sid, a!.id), false);
  assert.equal((await w.deliveries.byId(a!.id))!.state, 'delivered');
});

test('ingestWorkerEvent：B 在途时，A 的迟到 ended 被丢弃', async () => {
  const w = await world();
  w.online();
  await promptSessionUseCase(w.deps, { sessionId: w.sid, text: 'A' });
  await settle();
  const a = await w.deliveries.inFlight(w.sid);
  assert.ok(a);
  await promptSessionUseCase(w.deps, { sessionId: w.sid, text: 'B' });
  await settle();

  await ingestWorkerEvent(w.deps, w.sid, { kind: 'ended', outcome: 'done', deliveryId: a!.id });
  assert.equal(await releaseAfterTurn(w.deps, w.sid, a!.id), true);
  const b = await w.deliveries.inFlight(w.sid);
  assert.ok(b && b.id !== a!.id);

  await ingestWorkerEvent(w.deps, w.sid, { kind: 'ended', outcome: 'done', deliveryId: a!.id });
  assert.equal((await w.deliveries.inFlight(w.sid))!.id, b!.id, 'B 仍占着通道');
  assert.equal((await w.deps.sessions.tail(w.sid, 20)).filter((e) => e.event.kind === 'ended').length, 1, 'A 的重复帧被丢弃');
});

test('ingestWorkerEvent：keyed ended 收尾后，迟到的裸 idle ended 不再改状态 / 触发收尾', async () => {
  const w = await world();
  w.online();
  await promptSessionUseCase(w.deps, { sessionId: w.sid, text: 'A' });
  await settle();
  const a = await w.deliveries.inFlight(w.sid);
  assert.ok(a);

  await ingestWorkerEvent(w.deps, w.sid, { kind: 'ended', outcome: 'done', deliveryId: a!.id });
  await releaseAfterTurn(w.deps, w.sid, a!.id);
  assert.equal((await w.deliveries.byId(a!.id))!.state, 'delivered');
  const before = (await w.deps.sessions.tail(w.sid, 20)).filter((e) => e.event.kind === 'ended').length;
  assert.equal(before, 1);

  // 旧协议 / idle 生命周期补来的裸 ended：最近一条 delivered 已有自己的 keyed 终态，
  // 它只是重复帧，不能再推进状态或让 hooks 跑第二遍。
  await ingestWorkerEvent(w.deps, w.sid, { kind: 'ended', outcome: 'failed' });
  assert.equal((await w.deps.sessions.byId(w.sid))!.status, 'done');
  assert.equal((await w.deps.sessions.tail(w.sid, 20)).filter((e) => e.event.kind === 'ended').length, 1);
});

test('HUB_ORPHAN_TURN_MS 解析：正安全整数生效，空 / 非法 / 小数 / 非正回落默认 2 分钟', () => {
  assert.equal(resolveOrphanTurnMs('90000'), 90_000);
  assert.equal(resolveOrphanTurnMs(String(Number.MAX_SAFE_INTEGER)), Number.MAX_SAFE_INTEGER);
  for (const raw of [null, undefined, '', '   ', '0', '0.1', '-1', '1500.9', 'nope', 'Infinity', String(Number.MAX_SAFE_INTEGER + 1)]) {
    assert.equal(resolveOrphanTurnMs(raw), ORPHAN_TURN_MS, String(raw));
  }
});

test('回收阈值可独立指定：默认 2 分钟没到，自定义 1 分钟已经触发', async () => {
  const w = await world();
  w.online();
  await promptSessionUseCase(w.deps, { sessionId: w.sid, text: '第一句' });
  await settle();
  w.tick(60_001);
  assert.equal(await recoverOrphanedTurns(w.deps), 0, '默认阈值还没到');
  assert.equal(await recoverOrphanedTurns(w.deps, w.deps.now(), 60_000), 1);
  assert.deepEqual(w.interrupts, []);
});

test('同一会话两个入口同时触发：只投递一次', async () => {
  const w = await world();
  w.online();
  // 一条已经排队的消息：定时泵和「回合结束放行」会同时看见它。
  await w.deliveries.save({
    id: 'race-1', sessionId: w.sid, seq: 1, kind: 'prompt', payload: { text: '并发', parts: [] },
    state: 'queued', attempt: 0, nextAt: 0, lastError: null, createdAt: 1_000, updatedAt: 1_000
  });
  // 两个入口在同一 tick 启动，谁都还没把状态写成 sending。
  await Promise.all([pumpDeliveries(w.deps), releaseAfterTurn(w.deps, w.sid)]);
  assert.equal(w.sent.length, 1, '两个入口只能派发一次');
  const again = await releaseAfterTurn(w.deps, w.sid);
  assert.equal(again, false, '已经送出去的不该再被放行');
});

test('撤回与派发认领共用会话队列：读完 queued 后认领先到，就不能把 sending 覆盖成 cancelled', { timeout: 5_000 }, async () => {
  const w = await world({ queue: serialQueue() });
  w.online();
  await w.deliveries.save({
    id: 'c-1', sessionId: w.sid, seq: 1, kind: 'prompt', payload: { text: '撤回竞态', parts: [] },
    state: 'queued', attempt: 0, nextAt: 0, lastError: null, createdAt: 1_000, updatedAt: 1_000
  });

  // 卡住撤回的第一次读：让它在「读到 queued」之后停住，派发随后完成认领。
  let resumeRead!: () => void;
  const readGate = new Promise<void>((resolve) => (resumeRead = resolve));
  let held = false;
  const realById = w.deliveries.byId.bind(w.deliveries);
  w.deliveries.byId = async (deliveryId) => {
    const row = await realById(deliveryId);
    if (!held && deliveryId === 'c-1') {
      held = true;
      await readGate;
    }
    return row;
  };

  const cancel = cancelDelivery(w.deps, 'c-1');
  await settle();
  assert.equal((await w.deliveries.byId('c-1'))!.state, 'queued', '撤回只读到快照，还没写');

  const attempt = await attemptDelivery(w.deps, (await w.deliveries.byId('c-1'))!);
  assert.ok(attempt.ok);
  assert.equal(w.sent.length, 1, '认领先到，消息已经交给运行时');
  assert.equal((await w.deliveries.byId('c-1'))!.state, 'sending');

  resumeRead();
  const cancelled = await cancel;
  assert.equal(cancelled.ok, false, '在途消息不能撤回');
  assert.equal((await w.deliveries.byId('c-1'))!.state, 'sending', 'durable sending 不能被旧快照覆盖');
  const journal = await w.deps.sessions.tail(w.sid, 20);
  assert.equal(journal.filter((entry) => entry.event.kind === 'diagnostic' && /已撤回/.test(entry.event.text)).length, 0);
});

test('派发失败收尾不复用会话队列：串行队列下 attemptDelivery 正常返回、不自己等自己', { timeout: 5_000 }, async () => {
  const queue = serialQueue();
  const w = await world({ queue });
  w.online();
  const realDispatch = w.deps.gateway.dispatch;
  w.deps.gateway.dispatch = async (command) =>
    command.kind === 'prompt' ? err(invalid('参数不对')) : realDispatch(command);

  await w.deliveries.save({
    id: 'fail-1', sessionId: w.sid, seq: 1, kind: 'prompt', payload: { text: '必失败', parts: [] },
    state: 'queued', attempt: 0, nextAt: 0, lastError: null, createdAt: 1_000, updatedAt: 1_000
  });

  const result = await Promise.race([
    attemptDelivery(w.deps, (await w.deliveries.byId('fail-1'))!).then((out) => out),
    new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 1_000))
  ]);
  assert.notEqual(result, 'timeout', '队列内收尾不能再 queue.run（会等自己）');
  assert.equal(queue.maxActive, 1, 'claim → dispatch → 失败收尾都在同一次会话队列里');
  assert.equal((await w.deliveries.byId('fail-1'))!.state, 'undelivered');
  assert.equal(await w.deliveries.inFlight(w.sid), null);
  const tail = await w.deps.sessions.tail(w.sid, 20);
  const ended = tail.find((entry) => entry.event.kind === 'ended');
  assert.ok(ended?.event.kind === 'ended' && ended.event.outcome === 'failed' && /未送达：参数不对/.test(ended.event.reason ?? ''));
});

/** A 在跑，B、C 排在后面：输入框上方那一摞的典型场景。 */
async function queuedWorld(overrides: Parameters<typeof inMemoryDeps>[0] = {}) {
  const w = await world(overrides);
  w.online();
  assert.ok((await promptSessionUseCase(w.deps, { sessionId: w.sid, text: 'A' })).ok);
  await settle();
  assert.ok((await promptSessionUseCase(w.deps, { sessionId: w.sid, text: 'B' })).ok);
  assert.ok((await promptSessionUseCase(w.deps, { sessionId: w.sid, text: 'C' })).ok);
  await settle();
  const [a, b, c] = await w.deliveries.pendingFor(w.sid);
  assert.equal(a!.state, 'sending');
  return { w, a: a!, b: b!, c: c! };
}

const lastLine = (c: WorkerCommand): string => (c.kind === 'prompt' ? c.text.split('\n').at(-1) ?? '' : '');

test('改排队消息：原位替换，顺序不变，journal 追加新 prompt，旧的记成撤回', async () => {
  const { w, a, b, c } = await queuedWorld();
  const edited = await editQueuedDelivery(w.deps, b.id, 'B 改过');
  assert.ok(edited.ok);
  assert.notEqual(edited.value.deliveryId, b.id);
  assert.equal((await w.deliveries.byId(b.id))!.state, 'cancelled');
  assert.deepEqual((await w.deliveries.pendingFor(w.sid)).map((d) => d.id), [a.id, edited.value.deliveryId, c.id], '还在原来的位置');
  const events = await w.deps.sessions.eventsAfter(w.sid, 0 as never);
  const last = events.at(-1)!;
  assert.equal(last.seq, edited.value.seq);
  assert.ok(last.event.kind === 'prompt' && last.event.text === 'B 改过');
  // A 结束后按 A → B' → C 送
  assert.equal(await releaseAfterTurn(w.deps, w.sid, await endTurn(w)), true);
  assert.equal(await releaseAfterTurn(w.deps, w.sid, await endTurn(w)), true);
  assert.deepEqual(w.sent.map(lastLine), ['A', 'B 改过', 'C']);
});

test('改排队消息：已经被认领 / 送过的返回 409，空消息不行', async () => {
  const { w, a, b } = await queuedWorld();
  const empty = await editQueuedDelivery(w.deps, b.id, '  ');
  assert.equal(!empty.ok && empty.error.code, 'invalid');
  const inFlight = await editQueuedDelivery(w.deps, a.id, 'x');
  assert.equal(!inFlight.ok && inFlight.error.code, 'conflict');
  assert.equal(await releaseAfterTurn(w.deps, w.sid, await endTurn(w)), true);
  assert.equal((await w.deliveries.byId(b.id))!.state, 'sending');
  const late = await editQueuedDelivery(w.deps, b.id, 'x');
  assert.equal(!late.ok && late.error.code, 'conflict');
  assert.deepEqual(w.sent.map(lastLine), ['A', 'B'], '送出去的还是原文');
});

test('改排队消息与放行抢同一条：只有一个赢', async () => {
  for (const editFirst of [true, false]) {
    const { w, b } = await queuedWorld({ queue: serialQueue() });
    const ended = await endTurn(w);
    const [edit, released] = editFirst
      ? await Promise.all([editQueuedDelivery(w.deps, b.id, 'B2'), releaseAfterTurn(w.deps, w.sid, ended)])
      : await Promise.all([releaseAfterTurn(w.deps, w.sid, ended).then(async (r) => [await editQueuedDelivery(w.deps, b.id, 'B2'), r] as const)]).then(([pair]) => pair);
    assert.equal(released, true);
    await settle();
    w.tick(10_000);
    await pumpDeliveries(w.deps);
    await settle();
    const second = lastLine(w.sent[1]!);
    if (edit.ok) assert.equal(second, 'B2');
    else { assert.equal(edit.error.code, 'conflict'); assert.equal(second, 'B'); }
    assert.equal(w.sent.length, 2, '只送一次');
  }
});

test('中断并发送：只给队首；有回合在跑才中断，空闲时不发中断', async () => {
  const { w, b, c } = await queuedWorld();
  const notHead = await promoteQueuedDelivery({ ...w.deps, interrupt: async () => ok(undefined) }, c.id);
  assert.equal(!notHead.ok && notHead.error.code, 'conflict');
  const asked: SessionId[] = [];
  const promoted = await promoteQueuedDelivery({ ...w.deps, interrupt: async (id) => { asked.push(id); return ok(undefined); } }, b.id);
  assert.ok(promoted.ok && promoted.value.interrupted);
  assert.deepEqual(asked, [w.sid]);
  // 回合以 stopped 收尾后，B 成为下一轮
  assert.equal(await releaseAfterTurn(w.deps, w.sid, await endTurn(w, 'stopped')), true);
  assert.deepEqual(w.sent.map(lastLine), ['A', 'B']);

  const idle = await world();
  idle.online();
  const sent: SessionId[] = [];
  await recordEvent(idle.deps, { sessionId: idle.sid, event: { kind: 'prompt', text: 'old' } });
  await recordEvent(idle.deps, { sessionId: idle.sid, event: { kind: 'ended', outcome: 'done' } });
  const now = 5_000;
  await idle.deliveries.save({ id: 'dlv_idle', sessionId: idle.sid, seq: 1, kind: 'prompt', payload: { text: 'old', parts: [] }, state: 'queued', attempt: 0, nextAt: now, lastError: null, createdAt: now, updatedAt: now });
  const quiet = await promoteQueuedDelivery({ ...idle.deps, interrupt: async (id) => { sent.push(id); return ok(undefined); } }, 'dlv_idle');
  assert.ok(quiet.ok && !quiet.value.interrupted);
  assert.deepEqual(sent, [], '空闲时不中断');
});
