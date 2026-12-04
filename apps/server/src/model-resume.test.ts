import { test } from 'node:test';
import assert from 'node:assert/strict';
import { asAgentId, createProjectUseCase, createTaskUseCase, deriveSessionUseCase, err, forbidden, ok, available, capabilityMatrix, type SessionStartReadiness } from '@agent-hub/domain';
import { inMemoryDeps, inMemoryDeliveries } from '@agent-hub/domain/testing';
import { createModelResume } from './model-resume.ts';
import type { ModelResumeClaim } from '@agent-hub/storage-sqlite';

async function fixture(model = 'hub-old/model', startupBusy: (id: string) => boolean = () => false, relay = false) {
  const w = inMemoryDeps();
  w.agents.push({ id: asAgentId('opencode'), label: 'OpenCode', models: ['m1'], defaultModel: 'm1', options: [], capabilities: capabilityMatrix({ prompt: available, interrupt: available, fork: available, resume: available, tool_calls: available, artifacts: available, structured_events: available, attachments: available }) });
  const project = await createProjectUseCase(w.deps, { name: 'demo', rootPath: '/tmp/demo' }); assert.ok(project.ok);
  const task = await createTaskUseCase(w.deps, { projectId: project.value.id, title: 't' }); assert.ok(task.ok);
  const made = await deriveSessionUseCase(w.deps, { taskId: task.value.id, agentId: 'opencode', model: 'm1' }); assert.ok(made.ok);
  const choices = [{ kind: 'value', value: { value: 'native/model', label: 'native/model' } }] as const;
  const modelOption = { id: 'model', label: 'Model', category: 'model', kind: 'select', current: model, choices } as const;
  const session = { ...made.value, model, workerId: 'local', agentSessionRef: 'native-ref', optionSpec: [modelOption] };
  await w.deps.sessions.save(session);
  let record: (ModelResumeClaim & { state: 'claimed' | 'unknown' }) | null = null;
  const store = {
    byId: () => record,
    claim(input: ModelResumeClaim) { if (record) return false; record = { ...input, state: 'claimed' }; return true; },
    unknown(input: ModelResumeClaim) { if (record?.attemptId !== input.attemptId) return false; record = { ...record, state: 'unknown' }; return true; },
    restore(input: ModelResumeClaim) { if (record?.state !== 'unknown' || input.target !== record.originalModel || input.attemptId === record.attemptId) return false; record = { ...input, state: 'claimed' }; return true; },
    settle(input: ModelResumeClaim, ref: string, actual: string) { if (record?.attemptId !== input.attemptId || ref !== input.ref || actual !== input.target) return false; record = null; if (relay) void w.deps.sessions.save({ ...session, model: actual }); return true; }
  };
  let current = true;
  let readiness: SessionStartReadiness = { state: 'ready', startAttemptId: 'initial' };
  let socket: string | null = 'socket';
  let reverifySupported = true;
  let inspectionSupported = true;
  type Observation = { state: 'matched'; generation: string } | { state: 'absent' | 'busy' | 'unverified' | 'mismatch' };
  let observation: Observation = { state: 'absent' };
  let afterInspection: () => void | Promise<void> = () => {};
  let providerAllowed = true;
  let actorAllowed = true;
  let reservationAllowed = true;
  let afterReserve: () => void | Promise<void> = () => {};
  const reservations: { command: unknown; phase: string }[] = [];
  const inspections: unknown[] = [];
  const checkedModels: string[] = [];
  const deps = { ...w.deps, deliveries: inMemoryDeliveries(), gateway: { ...w.deps.gateway,
    sessionModelResumeConnection: (_worker: string, requireReverify?: boolean) => requireReverify && !reverifySupported ? null : socket,
    sessionModelResumeInspectionConnection: () => reverifySupported && inspectionSupported ? socket : null,
    inspectModelResume: async (input: unknown) => { inspections.push(input); await afterInspection(); return ok(observation); },
    sessionStartReadiness: () => readiness, acceptModelResume: () => true, supportsOpenCodeRelayCatalog: () => relay,
    prepareModelResume: async (command: unknown, phase: 'reserve' | 'cutover') => { reservations.push({ command, phase }); await afterReserve(); return reservationAllowed ? ok(undefined) : err(forbidden('reservation refused')); }
  } };
  const sent: { requestId: string; value: string }[] = [];
  let denied = false;
  let denials = 0;
  const service = createModelResume(deps, store as never, { modelSwitchable: async (_actor: unknown, model: string) => { checkedModels.push(model); return providerAllowed && actorAllowed ? ok(undefined) : err(forbidden('provider denied')); }, hotRelayModels: async () => providerAllowed ? ['hub-new/model', 'hub-old/other'] : [], prepareHotRelay: async () => 'token', revalidateHotRelay: async () => providerAllowed, commitHotRelay: () => providerAllowed, abortHotRelay: () => { denied = true; denials++; return true; }, revoke: () => { denied = true; denials++; } } as never, startupBusy, relay ? async (command) => { sent.push(command); return ok(undefined); } : undefined, async (actor) => actorAllowed ? actor ?? {} as never : null, async () => actorAllowed ? {} as never : null);
  const metadata = { attemptId: 'initial', connectionId: 'socket', isCurrent: () => current, ready: { agentSessionRef: 'native-ref', ...(relay ? { modelCurrent: model } : {}), options: [modelOption] } };
  return { ...w, deps, store, service, session, metadata, reservations, inspections, checkedModels, sent, isDenied: () => denied, denialCount: () => denials, retire: () => { current = false; }, setSocket: (value: string | null) => { socket = value; }, setProviderAllowed: (value: boolean) => { providerAllowed = value; }, setActorAllowed: (value: boolean) => { actorAllowed = value; }, setReverifySupported: (value: boolean) => { reverifySupported = value; }, setReservationAllowed: (value: boolean) => { reservationAllowed = value; }, setObservation: (value: Observation) => { observation = value; }, setInspectionSupported: (value: boolean) => { inspectionSupported = value; }, onInspection: (fn: () => void | Promise<void>) => { afterInspection = fn; }, onReserve: (fn: () => void | Promise<void>) => { afterReserve = fn; }, setReadiness: (value: SessionStartReadiness) => { readiness = value; } };
}

test('guarded relay hot hides and rejects unauthorized actor, and fences revocation before receipt', async () => {
  const f = await fixture('hub-old/model', () => false, true);
  await f.service.changed('local', f.session.id, f.metadata);
  f.setActorAllowed(false);
  assert.deepEqual(await f.service.get(null, f.session.id), ok({ state: 'available' }));
  assert.equal((await f.service.start(null, f.session.id, { model: 'hub-new/model', expectedModel: f.session.model, mode: 'hot' })).ok, false);
  assert.equal(f.store.byId(), null); assert.equal(f.sent.length, 0);
  f.setActorAllowed(true);
  const pending = f.service.start(null, f.session.id, { model: 'hub-new/model', expectedModel: f.session.model, mode: 'hot' });
  while (!f.sent.length) await new Promise((resolve) => setImmediate(resolve));
  f.setActorAllowed(false);
  assert.deepEqual(await f.service.get(null, f.session.id), ok({ state: 'switching', mode: 'hot' }));
  await f.service.relayHotReceipt('local', f.session.id, f.sent[0]!.requestId, 'model', 'applied', undefined, () => true, { startAttemptId: 'initial', agentSessionRef: 'native-ref', modelCurrent: 'hub-new/model' });
  assert.deepEqual(await pending, ok({ state: 'unknown', target: 'hub-new/model', mode: 'hot', restoreAllowed: true }));
  assert.equal(f.store.byId()?.state, 'unknown'); assert.equal(f.isDenied(), true);
});

test('queued switch owns exact head, waits for receipt and fences actor and generation', async () => {
  const f = await fixture('hub-old/model', () => false, true);
  f.deps.gateway.supportsTurnModel = () => true;
  const head = { sessionId: f.session.id, headId: 'delivery-1', actorId: 'human', loginId: 'login', selection: { agentId: 'opencode', model: 'hub-new/model' } };
  await f.deps.deliveries.save({ id: head.headId, sessionId: head.sessionId, seq: 1, kind: 'prompt', payload: { modelSelection: head.selection, modelActorId: head.actorId, modelLoginId: head.loginId }, state: 'queued', attempt: 0, nextAt: 0, lastError: null, createdAt: 0, updatedAt: 0 });
  await f.service.changed('local', f.session.id, f.metadata);
  assert.deepEqual(await f.service.prepare(head), { status: 'waiting' });
  assert.equal(f.sent.length, 1);
  assert.equal(f.service.allowIngress(head.sessionId), true);
  assert.deepEqual(await f.service.get(null, head.sessionId), ok({ state: 'switching', target: head.selection.model, mode: 'hot', deliveryOwned: true }));
  assert.deepEqual(await f.service.prepare(head), { status: 'waiting' });
  assert.equal(f.sent.length, 1);
  await f.service.relayHotReceipt('local', head.sessionId, f.sent[0]!.requestId, 'model', 'applied', undefined, () => true, { startAttemptId: 'initial', agentSessionRef: 'native-ref', modelCurrent: head.selection.model });
  const prepared = await f.service.prepare(head);
  assert.deepEqual(prepared, { status: 'ready', generation: 'initial', agentSessionRef: 'native-ref' });
  assert.equal(await f.service.verify(head, 'initial'), true);
  f.setActorAllowed(false);
  assert.equal(await f.service.verify(head, 'initial'), false);
  f.setActorAllowed(true); f.retire();
  assert.equal(await f.service.verify(head, 'initial'), false);
});

test('queued cold resume requires absent original and exact fresh proof without replay', async () => {
  const f = await fixture('hub-old/model', () => false, true);
  f.setReadiness({ state: 'untracked' });
  f.deps.gateway.supportsTurnModel = () => true;
  const head = { sessionId: f.session.id, headId: 'cold', actorId: 'human', loginId: 'login', selection: { agentId: 'opencode', model: 'hub-new/model' } };
  await f.deps.deliveries.save({ id: head.headId, sessionId: head.sessionId, seq: 1, kind: 'prompt', payload: { modelSelection: head.selection, modelActorId: head.actorId, modelLoginId: head.loginId }, state: 'queued', attempt: 0, nextAt: 0, lastError: null, createdAt: 0, updatedAt: 0 });
  f.setObservation({ state: 'matched', generation: 'live' });
  assert.equal((await f.service.prepare(head)).status, 'blocked');
  assert.equal(f.reservations.length, 0);
  f.setObservation({ state: 'absent' });
  assert.deepEqual(await f.service.prepare(head), { status: 'waiting' });
  const claim = f.store.byId()!;
  assert.equal(claim.ref, 'native-ref');
  assert.equal(f.reservations.length, 1);
  assert.deepEqual(await f.service.prepare(head), { status: 'waiting' });
  assert.equal(f.reservations.length, 1);
  f.setReadiness({ state: 'ready', startAttemptId: claim.attemptId });
  await f.service.changed('local', head.sessionId, { attemptId: claim.attemptId, connectionId: 'socket', isCurrent: () => true, ready: { agentSessionRef: 'native-ref', modelResume: head.selection.model, modelCurrent: head.selection.model } });
  assert.equal((await f.service.prepare(head)).status, 'ready');
  assert.equal(await f.service.verify(head, claim.attemptId), true);
});

test('queued receipt with revoked identity stays durably unknown and cannot replay', async () => {
  const f = await fixture('hub-old/model', () => false, true);
  f.deps.gateway.supportsTurnModel = () => true;
  const head = { sessionId: f.session.id, headId: 'revoked', actorId: 'human', loginId: 'login', selection: { agentId: 'opencode', model: 'hub-new/model' } };
  await f.deps.deliveries.save({ id: head.headId, sessionId: head.sessionId, seq: 1, kind: 'prompt', payload: { modelSelection: head.selection, modelActorId: head.actorId, modelLoginId: head.loginId }, state: 'queued', attempt: 0, nextAt: 0, lastError: null, createdAt: 0, updatedAt: 0 });
  await f.service.changed('local', f.session.id, f.metadata);
  assert.equal((await f.service.prepare(head)).status, 'waiting');
  f.setActorAllowed(false);
  await f.service.relayHotReceipt('local', head.sessionId, f.sent[0]!.requestId, 'model', 'applied', undefined, () => true, { startAttemptId: 'initial', agentSessionRef: 'native-ref', modelCurrent: head.selection.model });
  assert.equal(f.store.byId()?.state, 'unknown');
  f.setActorAllowed(true);
  assert.deepEqual(await f.service.get(null, head.sessionId), ok({ state: 'unknown', target: head.selection.model, mode: 'hot', restoreAllowed: true }));
  assert.equal((await f.service.prepare(head)).status, 'blocked');
  const reopened = createModelResume(f.deps, f.store as never, {} as never, () => false, undefined, undefined, async () => ({} as never));
  assert.equal((await reopened.prepare(head)).status, 'blocked');
  assert.equal(f.sent.length, 1);
});

test('offline and starting queued runtime waits without inspection or retrying unknown', async () => {
  const f = await fixture('hub-old/model', () => false, true);
  f.deps.gateway.supportsTurnModel = () => true;
  const head = { sessionId: f.session.id, headId: 'offline', actorId: 'human', loginId: 'login', selection: { agentId: 'opencode', model: 'hub-new/model' } };
  await f.deps.deliveries.save({ id: head.headId, sessionId: head.sessionId, seq: 1, kind: 'prompt', payload: { modelSelection: head.selection, modelActorId: head.actorId, modelLoginId: head.loginId }, state: 'queued', attempt: 0, nextAt: 0, lastError: null, createdAt: 0, updatedAt: 0 });
  for (const state of ['offline', 'starting'] as const) {
    f.setReadiness({ state });
    assert.deepEqual(await f.service.prepare(head), { status: 'waiting' });
  }
  assert.equal(f.inspections.length, 0); assert.equal(f.reservations.length, 0); assert.equal(f.sent.length, 0);
  f.setReadiness({ state: 'ready', startAttemptId: 'initial' });
  await f.service.changed('local', f.session.id, f.metadata);
  assert.deepEqual(await f.service.prepare(head), { status: 'waiting' });
  f.setReadiness({ state: 'offline' });
  f.setSocket(null);
  assert.equal((await f.service.prepare(head)).status, 'blocked');
  assert.equal(f.sent.length, 1);
});

test('queued same-provider Hub change uses guarded relay and checks original grant', async () => {
  const f = await fixture('hub-old/model', () => false, true);
  f.deps.gateway.supportsTurnModel = () => true;
  const head = { sessionId: f.session.id, headId: 'same-source', actorId: 'human', loginId: 'login', selection: { agentId: 'opencode', model: 'hub-old/other' } };
  await f.deps.deliveries.save({ id: head.headId, sessionId: head.sessionId, seq: 1, kind: 'prompt', payload: { modelSelection: head.selection, modelActorId: head.actorId, modelLoginId: head.loginId }, state: 'queued', attempt: 0, nextAt: 0, lastError: null, createdAt: 0, updatedAt: 0 });
  await f.service.changed('local', head.sessionId, f.metadata);
  assert.deepEqual(await f.service.prepare(head), { status: 'waiting' });
  assert.ok(f.checkedModels.includes('hub-old/model'));
  await f.service.relayHotReceipt('local', head.sessionId, f.sent[0]!.requestId, 'model', 'applied', undefined, () => true, { startAttemptId: 'initial', agentSessionRef: 'native-ref', modelCurrent: head.selection.model });
  assert.equal((await f.service.prepare(head)).status, 'ready');
});

test('guarded relay hot switch settles only keyed exact live attestation', async () => {
  for (const failure of ['none', 'attestation', 'model', 'ref', 'start', 'socket', 'revoked', 'busy'] as const) {
    const f = await fixture('hub-old/model', () => false, true);
    await f.service.changed('local', f.session.id, f.metadata);
    assert.deepEqual(await f.service.get(null, f.session.id), ok({ state: 'available', hotModels: ['hub-new/model', 'hub-old/other'], hotSource: 'hub-old/model' }));
    const result = f.service.start(null, f.session.id, { model: 'hub-new/model', expectedModel: 'hub-old/model', mode: 'hot' });
    while (!f.sent.length) await new Promise((resolve) => setImmediate(resolve));
    const id = f.sent[0]!.requestId;
    assert.deepEqual(await f.service.get(null, f.session.id), ok({ state: 'switching', target: 'hub-new/model', mode: 'hot' }));
    if (failure === 'socket') f.setSocket('new-socket');
    if (failure === 'revoked') f.setProviderAllowed(false);
    if (failure === 'busy') f.deps.deliveries.pendingFor = async () => [{ id: 'queued' }] as never;
    const attestation = failure === 'attestation' ? undefined : { startAttemptId: failure === 'start' ? 'other' : 'initial', agentSessionRef: failure === 'ref' ? 'other' : 'native-ref', modelCurrent: failure === 'model' ? 'other' : 'hub-new/model' };
    await f.service.relayHotReceipt('local', f.session.id, id, 'model', 'applied', undefined, () => true, attestation);
    assert.deepEqual(await result, failure === 'none' ? ok({ state: 'applied', target: 'hub-new/model' }) : ok({ state: 'unknown', target: 'hub-new/model', mode: 'hot', restoreAllowed: true }), failure);
    assert.equal(f.store.byId()?.state ?? null, failure === 'none' ? null : 'unknown', failure);
    assert.equal(f.isDenied(), failure !== 'none', failure);
  }
});

test('restore cannot replace a held live hot claim; stale callbacks cannot revoke it', async () => {
  const f = await fixture('hub-old/model', () => false, true);
  await f.service.changed('local', f.session.id, f.metadata);
  const pending = f.service.start(null, f.session.id, { model: 'hub-new/model', expectedModel: f.session.model, mode: 'hot' });
  while (!f.sent.length) await new Promise((resolve) => setImmediate(resolve));
  const id = f.sent[0]!.requestId;
  const restore = await f.service.start(null, f.session.id, { restore: true });
  assert.equal(restore.ok, false);
  assert.equal(f.reservations.length, 0);
  assert.equal(f.store.byId()?.attemptId, id);
  assert.equal(f.isDenied(), false);
  f.service.failRelayHot(f.session.id, 'old-hot-attempt');
  await f.service.relayHotReceipt('local', f.session.id, 'old-hot-attempt', 'model', 'applied', undefined, () => true, { startAttemptId: 'initial', agentSessionRef: 'native-ref', modelCurrent: 'hub-new/model' });
  await f.service.changed('local', f.session.id, { attemptId: id, connectionId: 'socket', isCurrent: () => true, ready: { agentSessionRef: 'native-ref', modelResume: 'hub-new/model' } });
  assert.equal(f.store.byId()?.attemptId, id);
  assert.equal(f.isDenied(), false);
  await f.service.relayHotReceipt('local', f.session.id, id, 'model', 'applied', undefined, () => true, { startAttemptId: 'initial', agentSessionRef: 'native-ref', modelCurrent: 'hub-new/model' });
  assert.deepEqual(await pending, ok({ state: 'applied', target: 'hub-new/model' }));
  assert.equal(f.isDenied(), false);
});

test('disconnected hot claim is aborted before restore; old callbacks cannot revoke successor', async () => {
  const f = await fixture('hub-old/model', () => false, true);
  await f.service.changed('local', f.session.id, f.metadata);
  const pending = f.service.start(null, f.session.id, { model: 'hub-new/model', expectedModel: f.session.model, mode: 'hot' });
  while (!f.sent.length) await new Promise((resolve) => setImmediate(resolve));
  const old = f.sent[0]!.requestId;
  f.setSocket('new-socket');
  assert.deepEqual(await f.service.get(null, f.session.id), ok({ state: 'unknown', target: 'hub-new/model', mode: 'hot', restoreAllowed: true }));
  const restore = await f.service.start(null, f.session.id, { restore: true });
  assert.equal(restore.ok, true);
  assert.deepEqual(await pending, ok({ state: 'unknown', target: 'hub-new/model', mode: 'hot', restoreAllowed: true }));
  assert.equal(f.isDenied(), true);
  const successor = f.store.byId();
  assert.ok(successor); assert.notEqual(successor.attemptId, old);
  const deniedBefore = f.denialCount();
  f.service.failRelayHot(f.session.id, old);
  await f.service.relayHotReceipt('local', f.session.id, old, 'model', 'applied', undefined, () => true, { startAttemptId: 'initial', agentSessionRef: 'native-ref', modelCurrent: 'hub-new/model' });
  assert.equal(f.denialCount(), deniedBefore);
  assert.equal(f.store.byId()?.attemptId, successor.attemptId);
});

test('hot callback with superseded durable attempt cannot revoke successor', async () => {
  const f = await fixture('hub-old/model', () => false, true);
  await f.service.changed('local', f.session.id, f.metadata);
  const pending = f.service.start(null, f.session.id, { model: 'hub-new/model', expectedModel: f.session.model, mode: 'hot' });
  while (!f.sent.length) await new Promise((resolve) => setImmediate(resolve));
  const old = f.store.byId()!;
  f.store.unknown(old);
  const next = { ...old, target: old.originalModel, attemptId: 'new-attempt' };
  assert.equal(f.store.restore(next), true);
  f.service.failRelayHot(f.session.id, old.attemptId);
  assert.deepEqual(await pending, ok({ state: 'unknown', target: old.target, mode: 'hot', restoreAllowed: true }));
  await f.service.relayHotReceipt('local', f.session.id, old.attemptId, 'model', 'applied', undefined, () => true, { startAttemptId: 'initial', agentSessionRef: 'native-ref', modelCurrent: old.target });
  assert.equal(f.denialCount(), 0);
  assert.equal(f.store.byId()?.attemptId, next.attemptId);
});

test('guarded relay hot rejects missing catalog, stale expected model and old Worker', async () => {
  for (const failure of ['catalog', 'stale', 'worker'] as const) {
    const f = await fixture('hub-old/model', () => false, failure !== 'worker');
    await f.service.changed('local', f.session.id, f.metadata);
    if (failure === 'catalog') f.setProviderAllowed(false);
    const result = await f.service.start(null, f.session.id, { model: 'hub-new/model', expectedModel: failure === 'stale' ? 'stale' : f.session.model, mode: 'hot' });
    assert.equal(result.ok, false); assert.equal(f.store.byId(), null); assert.equal(f.sent.length, 0);
  }
});

test('guarded relay hot revocation prevents stale receipt from recovering proof', async () => {
  const f = await fixture('hub-old/model', () => false, true);
  await f.service.changed('local', f.session.id, f.metadata);
  const result = f.service.start(null, f.session.id, { model: 'hub-new/model', expectedModel: f.session.model, mode: 'hot' });
  while (!f.sent.length) await new Promise((resolve) => setImmediate(resolve));
  const id = f.sent[0]!.requestId;
  f.service.invalidate(f.session.id);
  assert.deepEqual(await result, ok({ state: 'unknown', target: 'hub-new/model', mode: 'hot', restoreAllowed: true }));
  await f.service.relayHotReceipt('local', f.session.id, id, 'model', 'applied', undefined, () => true, { startAttemptId: 'initial', agentSessionRef: 'native-ref', modelCurrent: 'hub-new/model' });
  assert.equal(f.store.byId()?.state, 'unknown'); assert.equal(f.isDenied(), true);
});

test('legacy model snapshot does not qualify for guarded relay hot', async () => {
  const f = await fixture('hub-old/model', () => false, true);
  await f.service.changed('local', f.session.id, { ...f.metadata, ready: { agentSessionRef: 'native-ref', options: f.metadata.ready.options } });
  assert.deepEqual(await f.service.get(null, f.session.id), ok({ state: 'available' }));
  assert.equal((await f.service.start(null, f.session.id, { model: 'hub-new/model', expectedModel: f.session.model, mode: 'hot' })).ok, false);
  assert.equal(f.store.byId(), null); assert.equal(f.sent.length, 0);
});

test('hot receipt rotates only a current exact raw proof after durable save', async () => {
  for (const failure of ['none', 'missing', 'model', 'ref', 'attempt', 'socket', 'retired', 'revoked', 'unkeyed', 'start'] as const) {
    const f = await fixture();
    await f.service.changed('local', f.session.id, f.metadata);
    await f.service.beginHotChange(f.session.id, failure === 'unkeyed' ? undefined : 'request', 'hub-old/new');
    await f.deps.sessions.save({ ...f.session, model: 'hub-old/new' });
    if (failure === 'socket') f.setSocket('other');
    if (failure === 'retired') f.retire();
    if (failure === 'revoked') f.service.invalidate(f.session.id);
    if (failure === 'start') f.setReadiness({ state: 'ready', startAttemptId: 'other' });
    const attestation = failure === 'missing' ? undefined : {
      startAttemptId: failure === 'attempt' ? 'other' : 'initial',
      agentSessionRef: failure === 'ref' ? 'other' : 'native-ref',
      modelCurrent: failure === 'model' ? 'wrong' : 'hub-old/new'
    };
    await f.service.confirmHotChange('local', f.session.id, 'request', 'hub-old/new', attestation, () => true);
    assert.deepEqual(await f.service.get(null, f.session.id), failure === 'none'
      ? ok({ state: 'available' }) : ok({ state: 'unavailable', reason: 'runtime_unverified' }), failure);
  }
});

test('hot confirmation cannot survive revocation while pending-work inspection is in flight', async () => {
  const f = await fixture();
  await f.service.changed('local', f.session.id, f.metadata);
  await f.service.beginHotChange(f.session.id, 'request', 'hub-old/new');
  await f.deps.sessions.save({ ...f.session, model: 'hub-old/new' });
  let entered!: () => void; let release!: () => void;
  const pending = new Promise<void>((resolve) => { entered = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  f.deps.deliveries.pendingFor = async () => { entered(); await gate; return []; };
  const confirmation = f.service.confirmHotChange('local', f.session.id, 'request', 'hub-old/new',
    { startAttemptId: 'initial', agentSessionRef: 'native-ref', modelCurrent: 'hub-old/new' }, () => true);
  await pending;
  f.service.invalidate(f.session.id);
  release(); await confirmation;
  assert.deepEqual(await f.service.get(null, f.session.id), ok({ state: 'unavailable', reason: 'runtime_unverified' }));
});

test('confirmed absent original resumes directly to the requested native target with exact receipt', async () => {
  const f = await fixture(); f.setReadiness({ state: 'untracked' });
  const before = await f.deps.sessions.byId(f.session.id);
  const count = f.dispatched.length;
  assert.deepEqual(await f.service.get(null, f.session.id), ok({ state: 'verification_required' }));
  assert.equal(f.store.byId(), null); assert.equal(f.dispatched.length, count);
  const result = await f.service.start(null, f.session.id, { model: 'native/model', expectedModel: f.session.model });
  assert.deepEqual(result, ok({ state: 'restarting', target: 'native/model' }));
  assert.equal(f.inspections.length, 2);
  const claim = f.store.byId()!;
  assert.equal(claim.originalModel, f.session.model); assert.equal(claim.target, 'native/model');
  const command = f.dispatched.at(-1)!;
  assert.equal(command.kind, 'start_session');
  if (command.kind !== 'start_session') throw new Error('expected start');
  assert.equal(command.resume?.agentSessionRef, f.session.agentSessionRef);
  assert.equal(command.options.model, 'native/model');
  assert.equal(command.requireModelResume, true); assert.equal(command.requireModelResumeCutover, true);
  assert.deepEqual(command.expectedLiveModelResume, { absent: true });
  assert.deepEqual(f.reservations, [{ command, phase: 'reserve' }]);
  assert.deepEqual(await f.deps.sessions.byId(f.session.id), before);
  const receipt = { attemptId: claim.attemptId, connectionId: claim.connectionId, isCurrent: () => true };
  for (const ready of [{ agentSessionRef: 'wrong', modelResume: claim.target }, { agentSessionRef: claim.ref, modelResume: claim.originalModel }]) {
    await f.service.changed('local', f.session.id, { ...receipt, ready });
    assert.equal(f.store.byId()?.state, 'claimed');
    assert.deepEqual(await f.deps.sessions.byId(f.session.id), before);
  }
  f.setReadiness({ state: 'ready', startAttemptId: claim.attemptId });
  await f.service.changed('local', f.session.id, { ...receipt, ready: { agentSessionRef: claim.ref, modelResume: claim.target } });
  assert.equal(f.store.byId(), null); assert.equal(f.dispatched.length, count + 1);
});

test('confirmed switch rechecks absence, original and reservation before claim', async () => {
  for (const failure of ['stale', 'appeared', 'changed-during-inspection', 'changed-during-reserve', 'socket', 'reservation'] as const) {
    const f = await fixture(); f.setReadiness({ state: 'untracked' });
    const count = f.dispatched.length;
    assert.deepEqual(await f.service.get(null, f.session.id), ok({ state: 'verification_required' }));
    if (failure === 'appeared') f.setObservation({ state: 'matched', generation: 'new' });
    if (failure === 'changed-during-inspection') f.onInspection(async () => { await f.deps.sessions.save({ ...f.session, model: 'changed/model' }); });
    if (failure === 'changed-during-reserve') f.onReserve(async () => { await f.deps.sessions.save({ ...f.session, model: 'changed/model' }); });
    if (failure === 'socket') f.onReserve(() => f.setSocket('replacement'));
    if (failure === 'reservation') f.setReservationAllowed(false);
    const result = await f.service.start(null, f.session.id, { model: 'native/model', expectedModel: failure === 'stale' ? 'stale/model' : f.session.model });
    assert.equal(result.ok, false, failure);
    assert.equal(f.store.byId(), null, failure); assert.equal(f.dispatched.length, count, failure);
  }
});

test('confirmed switch validates the selected target and does not authorize the old Hub model', async () => {
  const native = await fixture(); native.setReadiness({ state: 'untracked' }); native.setProviderAllowed(false);
  assert.ok((await native.service.start(null, native.session.id, { model: 'native/model', expectedModel: native.session.model })).ok);
  assert.deepEqual(native.checkedModels, []);
  const hub = await fixture('native/model'); hub.setReadiness({ state: 'untracked' }); hub.setProviderAllowed(false);
  const count = hub.dispatched.length;
  assert.equal((await hub.service.start(null, hub.session.id, { model: 'hub-new/model', expectedModel: hub.session.model })).ok, false);
  assert.deepEqual(hub.checkedModels, ['hub-new/model']);
  assert.equal(hub.store.byId(), null); assert.equal(hub.dispatched.length, count);
  hub.setProviderAllowed(true);
  assert.ok((await hub.service.start(null, hub.session.id, { model: 'hub-new/model', expectedModel: hub.session.model })).ok);
  assert.equal(hub.store.byId()?.target, 'hub-new/model');
  const unselectable = await fixture(); unselectable.setReadiness({ state: 'untracked' });
  assert.equal((await unselectable.service.start(null, unselectable.session.id, { model: 'native/unreported', expectedModel: unselectable.session.model })).ok, false);
  assert.equal(unselectable.store.byId(), null);
  assert.equal((await unselectable.service.start(null, unselectable.session.id, { model: 'native/model' })).ok, false);
});

test('confirmed absent switch permits distinct validated same-source models but warm and identical requests do not', async () => {
  const hub = await fixture(); hub.setReadiness({ state: 'untracked' });
  hub.setProviderAllowed(false);
  assert.equal((await hub.service.start(null, hub.session.id, { model: 'hub-old/other', expectedModel: hub.session.model })).ok, false);
  assert.deepEqual(hub.checkedModels, ['hub-old/other']); assert.equal(hub.store.byId(), null);
  hub.setProviderAllowed(true);
  assert.ok((await hub.service.start(null, hub.session.id, { model: 'hub-old/other', expectedModel: hub.session.model })).ok);
  assert.equal(hub.store.byId()?.target, 'hub-old/other');
  const command = hub.dispatched.at(-1)!;
  assert.ok(command.kind === 'start_session');
  assert.equal(command.resume?.agentSessionRef, hub.session.agentSessionRef);
  assert.deepEqual(command.expectedLiveModelResume, { absent: true });

  const native = await fixture('native/old'); native.setReadiness({ state: 'untracked' });
  assert.equal((await native.service.start(null, native.session.id, { model: 'native/unreported', expectedModel: native.session.model })).ok, false);
  assert.equal(native.store.byId(), null);
  assert.ok((await native.service.start(null, native.session.id, { model: 'native/model', expectedModel: native.session.model })).ok);
  assert.equal(native.store.byId()?.target, 'native/model');

  const warm = await fixture(); await warm.service.changed('local', warm.session.id, warm.metadata);
  assert.equal((await warm.service.start(null, warm.session.id, { model: 'hub-old/other' })).ok, false);
  assert.equal(warm.store.byId(), null); assert.equal(warm.reservations.length, 0);
  const identical = await fixture(); identical.setReadiness({ state: 'untracked' });
  const count = identical.dispatched.length;
  assert.equal((await identical.service.start(null, identical.session.id, { model: identical.session.model, expectedModel: identical.session.model })).ok, false);
  assert.equal(identical.store.byId(), null); assert.equal(identical.reservations.length, 0); assert.equal(identical.dispatched.length, count);
});

test('confirmed switch denies mismatched saved model and pending work', async () => {
  const mismatch = await fixture(); mismatch.setReadiness({ state: 'untracked' });
  await mismatch.deps.sessions.save({ ...mismatch.session, optionSpec: [{ ...mismatch.session.optionSpec[0]!, current: 'other' }] });
  assert.equal((await mismatch.service.start(null, mismatch.session.id, { model: 'native/model', expectedModel: mismatch.session.model })).ok, false);
  const busy = await fixture(); busy.setReadiness({ state: 'untracked' });
  busy.deps.deliveries.pendingFor = async () => [{}] as never;
  assert.equal((await busy.service.start(null, busy.session.id, { model: 'native/model', expectedModel: busy.session.model })).ok, false);
  for (const f of [mismatch, busy]) { assert.equal(f.store.byId(), null); assert.equal(f.reservations.length, 0); }
});

test('untracked saved model requires explicit keyed verification with the original model', async () => {
  const f = await fixture();
  f.setReadiness({ state: 'untracked' });
  const count = f.dispatched.length;
  const state = await f.service.get(null, f.session.id);
  assert.ok(state.ok); assert.deepEqual(state.value, { state: 'verification_required' });
  assert.equal(f.dispatched.length, count); assert.equal(f.store.byId(), null);
  const started = await f.service.start(null, f.session.id, { verify: true, expectedModel: f.session.model });
  assert.ok(started.ok, !started.ok ? started.error.message : '');
  assert.equal(started.value.state, 'restarting');
  assert.deepEqual(f.checkedModels, [f.session.model]);
  const claim = f.store.byId()!;
  assert.equal(claim.originalModel, f.session.model); assert.equal(claim.target, f.session.model);
  const command = f.dispatched.at(-1)!;
  assert.equal(command.kind, 'start_session');
  if (command.kind !== 'start_session') throw new Error('expected start');
  assert.equal(command.resume?.agentSessionRef, f.session.agentSessionRef);
  assert.equal(command.options.model, f.session.model);
  assert.equal(command.requireModelResume, true);
  assert.equal(command.requireModelResumeCutover, true);
  assert.deepEqual(command.expectedLiveModelResume, { absent: true });
  assert.equal(command.startAttemptId, claim.attemptId);
  assert.equal(command.expectedStartConnectionId, claim.connectionId);
  assert.deepEqual(f.reservations, [{ command, phase: 'reserve' }]);
  await f.service.changed('local', f.session.id);
  await f.service.changed('local', f.session.id, { attemptId: 'old', connectionId: claim.connectionId, isCurrent: () => true, ready: { agentSessionRef: claim.ref, modelResume: claim.target } });
  await f.service.changed('local', f.session.id, { attemptId: claim.attemptId, connectionId: claim.connectionId, isCurrent: () => false, ready: { agentSessionRef: claim.ref, modelResume: claim.target } });
  assert.equal(f.store.byId()?.state, 'claimed');
  f.setReadiness({ state: 'ready', startAttemptId: claim.attemptId });
  await f.service.changed('local', f.session.id, { attemptId: claim.attemptId, connectionId: claim.connectionId, isCurrent: () => true, ready: { agentSessionRef: claim.ref, modelResume: claim.target } });
  assert.equal(f.store.byId(), null);
  const verified = await f.service.get(null, f.session.id); assert.ok(verified.ok); assert.equal(verified.value.state, 'available');
  assert.equal(f.dispatched.length, count + 1);
});

test('reservation refusal or a replaced socket before claim does not dispatch', async () => {
  for (const failure of ['refused', 'socket'] as const) {
    const f = await fixture(); f.setReadiness({ state: 'untracked' });
    if (failure === 'refused') f.setReservationAllowed(false);
    else f.onReserve(() => f.setSocket('replacement'));
    const count = f.dispatched.length;
    const result = await f.service.start(null, f.session.id, { verify: true, expectedModel: f.session.model });
    assert.equal(result.ok, false, failure);
    assert.equal(f.reservations.length, 1);
    assert.equal(f.store.byId(), null);
    assert.equal(f.dispatched.length, count);
  }
});

test('live adopted proof is read only, and consent reserves the exact observed runtime instead of recovering one', async () => {
  const f = await fixture();
  f.setReadiness({ state: 'untracked' });
  f.setObservation({ state: 'matched', generation: 'adopted-generation' });
  const count = f.dispatched.length;
  const stored = await f.deps.sessions.byId(f.session.id);
  const before = await f.service.get(null, f.session.id);
  assert.deepEqual(before, ok({ state: 'available' }));
  assert.equal(f.reservations.length, 0);
  assert.equal(f.store.byId(), null);
  assert.deepEqual(await f.deps.sessions.byId(f.session.id), stored);
  assert.equal(f.dispatched.length, count);
  assert.deepEqual(f.deps.gateway.sessionStartReadiness(), { state: 'untracked' });
  assert.equal((await f.service.start(null, f.session.id, { verify: true, expectedModel: f.session.model })).ok, false);
  assert.equal(f.dispatched.length, count);
  const result = await f.service.start(null, f.session.id, { model: 'native/model' });
  assert.ok(result.ok);
  assert.equal(result.value.state, 'restarting');
  assert.equal(f.inspections.length, 3);
  const start = f.dispatched.at(-1);
  assert.ok(start?.kind === 'start_session');
  assert.deepEqual(start.expectedLiveModelResume, { generation: 'adopted-generation', model: f.session.model });
  assert.deepEqual(f.reservations, [{ command: start, phase: 'reserve' }]);
});

test('untracked mismatch, busy, unknown, old capability and replaced connection are not verification', async () => {
  const f = await fixture();
  f.setReadiness({ state: 'untracked' });
  const count = f.dispatched.length;
  for (const [state, reason] of [['mismatch', 'original_model_mismatch'], ['busy', 'runtime_busy'], ['unverified', 'runtime_unverified']] as const) {
    f.setObservation({ state });
    assert.deepEqual(await f.service.get(null, f.session.id), ok({ state: 'unavailable', reason }));
    assert.equal((await f.service.start(null, f.session.id, { model: 'native/model' })).ok, false);
    assert.equal((await f.service.start(null, f.session.id, { verify: true, expectedModel: f.session.model })).ok, false);
  }
  f.setInspectionSupported(false);
  assert.deepEqual(await f.service.get(null, f.session.id), ok({ state: 'unavailable', reason: 'worker_upgrade_required' }));
  f.setInspectionSupported(true);
  f.setObservation({ state: 'matched', generation: 'stale-generation' });
  f.onInspection(() => f.setSocket('replacement'));
  assert.deepEqual(await f.service.get(null, f.session.id), ok({ state: 'unavailable', reason: 'runtime_unverified' }));
  assert.equal(f.dispatched.length, count);
  assert.equal(f.store.byId(), null);
  assert.equal(f.reservations.length, 0);
});

test('verification rejects stale consent before reservation', async () => {
  const f = await fixture(); f.setReadiness({ state: 'untracked' });
  const count = f.dispatched.length;
  const result = await f.service.start(null, f.session.id, { verify: true, expectedModel: 'stale/model' });
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.error.code, 'conflict');
  assert.equal(f.reservations.length, 0); assert.equal(f.store.byId(), null); assert.equal(f.dispatched.length, count);
});

test('verification fails closed if reservation port is missing', async () => {
  const f = await fixture(); f.setReadiness({ state: 'untracked' });
  delete (f.deps.gateway as { prepareModelResume?: unknown }).prepareModelResume;
  const state = await f.service.get(null, f.session.id); assert.ok(state.ok); assert.equal(state.value.state, 'unavailable');
  const count = f.dispatched.length;
  const result = await f.service.start(null, f.session.id, { verify: true, expectedModel: f.session.model });
  assert.equal(result.ok, false); assert.equal(f.store.byId(), null); assert.equal(f.dispatched.length, count);
});

test('v2 switch and restore reserve first, v1 switch retains old path', async () => {
  const f = await fixture(); await f.service.changed('local', f.session.id, f.metadata);
  const started = await f.service.start(null, f.session.id, { model: 'native/model' }); assert.ok(started.ok);
  assert.equal(f.reservations.length, 1);
  f.store.unknown(f.store.byId()!);
  const restored = await f.service.start(null, f.session.id, { restore: true }); assert.ok(restored.ok);
  assert.equal(f.reservations.length, 2);
  const old = await fixture(); old.setReverifySupported(false); await old.service.changed('local', old.session.id, old.metadata);
  const switched = await old.service.start(null, old.session.id, { model: 'native/model' }); assert.ok(switched.ok);
  assert.equal(old.reservations.length, 0);
  const command = old.dispatched.at(-1)!; assert.equal(command.kind, 'start_session');
  if (command.kind === 'start_session') assert.equal(command.requireModelResumeCutover, undefined);
});

test('verification requires untracked online capability and unique matching saved option and ref', async () => {
  const f = await fixture();
  const state = async () => { const result = await f.service.get(null, f.session.id); assert.ok(result.ok); return result.value.state; };
  for (const value of [{ state: 'ready', startAttemptId: 'x' }, { state: 'starting' }, { state: 'failed', reason: 'runtime' }, { state: 'upgrade_required' }, { state: 'offline' }] as const) {
    f.setReadiness(value); assert.equal(await state(), 'unavailable');
    assert.equal((await f.service.start(null, f.session.id, { verify: true, expectedModel: f.session.model })).ok, false);
  }
  f.setReadiness({ state: 'untracked' }); f.setSocket(null); assert.equal(await state(), 'unavailable'); f.setSocket('socket');
  f.setReverifySupported(false); assert.equal(await state(), 'unavailable');
  assert.equal((await f.service.start(null, f.session.id, { verify: true, expectedModel: f.session.model })).ok, false); f.setReverifySupported(true);
  for (const update of [
    { agentSessionRef: null }, { agentSessionRef: 'pending' }, { model: '' },
    { optionSpec: [] }, { optionSpec: [f.session.optionSpec[0]!, f.session.optionSpec[0]!] },
    { optionSpec: [{ ...f.session.optionSpec[0]!, current: 'other' }] },
    { optionSpec: [{ ...f.session.optionSpec[0]!, kind: 'boolean' as const }] }
  ]) {
    await f.deps.sessions.save({ ...f.session, ...update });
    assert.equal(await state(), 'unavailable');
    assert.equal((await f.service.start(null, f.session.id, { verify: true, expectedModel: f.session.model })).ok, false);
  }
  assert.equal(f.store.byId(), null);
});

test('verification rejects a start or socket change during final recheck', async () => {
  for (const change of ['start', 'socket'] as const) {
    const f = await fixture(); f.setReadiness({ state: 'untracked' });
    f.onReserve(() => { if (change === 'start') f.setReadiness({ state: 'starting' }); else f.setSocket('new-socket'); });
    const count = f.dispatched.length;
    const result = await f.service.start(null, f.session.id, { verify: true, expectedModel: f.session.model });
    assert.equal(result.ok, false, change);
    assert.equal(f.store.byId(), null); assert.equal(f.dispatched.length, count);
  }
});

test('verification refuses startup reservation, denied original provider and pending delivery', async () => {
  let busy = true;
  const f = await fixture('hub-old/model', () => busy); f.setReadiness({ state: 'untracked' });
  assert.equal((await f.service.start(null, f.session.id, { verify: true, expectedModel: f.session.model })).ok, false);
  busy = false; f.setProviderAllowed(false);
  assert.equal((await f.service.start(null, f.session.id, { verify: true, expectedModel: f.session.model })).ok, false);
  assert.deepEqual(f.checkedModels, [f.session.model]);
  f.setProviderAllowed(true);
  f.deps.deliveries.pendingFor = async () => [{}] as never;
  assert.equal((await f.service.start(null, f.session.id, { verify: true, expectedModel: f.session.model })).ok, false);
  assert.equal(f.store.byId(), null);
});

test('requires an exact current keyed original model proof; blank defaults are unavailable', async () => {
  const f = await fixture();
  const state = async () => { const result = await f.service.get(null, f.session.id); assert.ok(result.ok); return result.value; };
  assert.deepEqual(await state(), { state: 'unavailable', reason: 'runtime_unverified' });
  await f.service.changed('local', f.session.id, { ...f.metadata, ready: { ...f.metadata.ready, agentSessionRef: 'wrong' } });
  assert.deepEqual(await state(), { state: 'unavailable', reason: 'runtime_unverified' });
  await f.service.changed('local', f.session.id, f.metadata);
  assert.deepEqual(await state(), { state: 'available' });
  f.service.invalidate(f.session.id);
  await f.service.changed('local', f.session.id, f.metadata);
  assert.deepEqual(await state(), { state: 'unavailable', reason: 'runtime_unverified' });
  f.setReadiness({ state: 'ready', startAttemptId: 'fresh' });
  await f.service.changed('local', f.session.id, { ...f.metadata, attemptId: 'fresh' });
  assert.deepEqual(await state(), { state: 'available' });
  f.retire();
  assert.deepEqual(await state(), { state: 'unavailable', reason: 'runtime_unverified' });
  const blank = await fixture('');
  await blank.service.changed('local', blank.session.id, blank.metadata);
  const blankState = await blank.service.get(null, blank.session.id); assert.ok(blankState.ok);
  assert.deepEqual(blankState.value, { state: 'unavailable', reason: 'original_model_missing' });
});

test('ordinary keyed ready accepts the bounded model without a catalog, never a negative or contradictory attestation', async () => {
  const f = await fixture();
  const { ready, ...key } = f.metadata;
  const getState = async () => { const result = await f.service.get(null, f.session.id); assert.ok(result.ok); return result.value.state; };
  for (const rejected of [
    { ...ready, modelCurrent: null },
    { ...ready, modelCurrent: 'native/other' },
    { ...ready, options: [{ ...ready.options[0]!, current: 'native/other' }], modelCurrent: f.session.model },
    { ...ready, modelCurrent: '界'.repeat(683) },
    { agentSessionRef: 'wrong', modelCurrent: f.session.model }
  ]) {
    await f.service.changed('local', f.session.id, { ...key, ready: rejected });
    assert.equal(await getState(), 'unavailable');
  }
  await f.service.changed('local', f.session.id, { ...key, ready: { agentSessionRef: ready.agentSessionRef, modelCurrent: f.session.model } });
  assert.equal(await getState(), 'available');
  f.setSocket('replacement');
  assert.equal(await getState(), 'unavailable');
});

test('a session finishing reservation blocks model claim until it is released', async () => {
  let finishing = true;
  const f = await fixture('hub-old/model', () => finishing);
  await f.service.changed('local', f.session.id, f.metadata);
  const blocked = await f.service.start(null, f.session.id, { model: 'native/model' });
  assert.equal(blocked.ok, false);
  assert.equal(f.store.byId(), null);
  finishing = false;
  const started = await f.service.start(null, f.session.id, { model: 'native/model' });
  assert.ok(started.ok);
  assert.equal(f.store.byId()?.state, 'claimed');
});

test('only the matching live non-timeout failed start immediately becomes unknown', async () => {
  const f = await fixture();
  await f.service.changed('local', f.session.id, f.metadata);
  const started = await f.service.start(null, f.session.id, { model: 'native/model' });
  assert.ok(started.ok);
  const dispatchCount = f.dispatched.length;
  const claim = f.store.byId()!;
  const receipt = { attemptId: claim.attemptId, connectionId: claim.connectionId, isCurrent: () => true };
  f.setReadiness({ state: 'failed', reason: 'runtime' });
  await f.service.changed('local', f.session.id);
  await f.service.changed('local', f.session.id, { ...receipt, attemptId: 'stale' });
  await f.service.changed('local', f.session.id, { ...receipt, connectionId: 'stale' });
  await f.service.changed('other', f.session.id, receipt);
  await f.service.changed('local', f.session.id, { ...receipt, isCurrent: () => false });
  assert.equal(f.store.byId()?.state, 'claimed');
  f.setReadiness({ state: 'failed', reason: 'timed_out' });
  await f.service.changed('local', f.session.id, receipt);
  assert.equal(f.store.byId()?.state, 'claimed');
  f.setReadiness({ state: 'starting' });
  await f.service.changed('local', f.session.id, receipt);
  assert.equal(f.store.byId()?.state, 'claimed');
  f.setReadiness({ state: 'failed', reason: 'configuration' });
  await f.service.changed('local', f.session.id, receipt);
  const state = await f.service.get(null, f.session.id);
  assert.ok(state.ok);
  assert.deepEqual(state.value, { state: 'unknown', target: 'native/model' });
  assert.equal(f.store.byId()?.state, 'unknown');
  assert.equal(f.dispatched.length, dispatchCount);
});

test('mismatched proof cannot settle; explicit restore uses a new attempt and the original model', async () => {
  const f = await fixture();
  await f.service.changed('local', f.session.id, f.metadata);
  const started = await f.service.start(null, f.session.id, { model: 'native/model' });
  assert.ok(started.ok, !started.ok ? started.error.message : '');
  assert.equal(started.value.state, 'restarting');
  const claim = f.store.byId()!;
  const cmd = f.dispatched.at(-1)!;
  assert.equal(cmd.kind, 'start_session');
  if (cmd.kind !== 'start_session') throw new Error('expected start');
  assert.equal(cmd.resume?.agentSessionRef, 'native-ref');
  assert.equal(cmd.requireModelResume, true);
  await f.service.changed('local', f.session.id, { attemptId: claim.attemptId, connectionId: claim.connectionId, isCurrent: () => true, ready: { agentSessionRef: 'wrong', modelResume: claim.target } });
  assert.equal(f.store.byId()?.state, 'claimed');
  f.store.unknown(claim);
  const restored = await f.service.start(null, f.session.id, { restore: true });
  assert.ok(restored.ok, !restored.ok ? restored.error.message : '');
  const next = f.store.byId()!;
  assert.equal(next.target, f.session.model);
  assert.notEqual(next.attemptId, claim.attemptId);
  await f.service.changed('local', f.session.id, { attemptId: next.attemptId, connectionId: next.connectionId, isCurrent: () => true, ready: { agentSessionRef: next.ref, modelResume: next.target } });
  assert.equal(f.store.byId(), null);
});
