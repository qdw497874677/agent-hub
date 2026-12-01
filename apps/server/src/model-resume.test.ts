import { test } from 'node:test';
import assert from 'node:assert/strict';
import { asAgentId, createProjectUseCase, createTaskUseCase, deriveSessionUseCase, err, forbidden, ok, available, capabilityMatrix, type SessionStartReadiness } from '@agent-hub/domain';
import { inMemoryDeps, inMemoryDeliveries } from '@agent-hub/domain/testing';
import { createModelResume } from './model-resume.ts';
import type { ModelResumeClaim } from '@agent-hub/storage-sqlite';

async function fixture(model = 'hub-old/model', startupBusy: (id: string) => boolean = () => false) {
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
    settle(input: ModelResumeClaim, ref: string, actual: string) { if (record?.attemptId !== input.attemptId || ref !== input.ref || actual !== input.target) return false; record = null; return true; }
  };
  let current = true;
  let readiness: SessionStartReadiness = { state: 'ready', startAttemptId: 'initial' };
  let socket: string | null = 'socket';
  let reverifySupported = true;
  let providerAllowed = true;
  let reservationAllowed = true;
  let afterReserve: () => void = () => {};
  const reservations: { command: unknown; phase: string }[] = [];
  const checkedModels: string[] = [];
  const deps = { ...w.deps, deliveries: inMemoryDeliveries(), gateway: { ...w.deps.gateway, sessionModelResumeConnection: (_worker: string, requireReverify?: boolean) => requireReverify && !reverifySupported ? null : socket, sessionStartReadiness: () => readiness, acceptModelResume: () => true, prepareModelResume: async (command: unknown, phase: 'reserve' | 'cutover') => { reservations.push({ command, phase }); afterReserve(); return reservationAllowed ? ok(undefined) : err(forbidden('reservation refused')); } } };
  const service = createModelResume(deps, store as never, { modelSwitchable: async (_actor: unknown, model: string) => { checkedModels.push(model); return providerAllowed ? ok(undefined) : err(forbidden('provider denied')); } } as never, startupBusy);
  const metadata = { attemptId: 'initial', connectionId: 'socket', isCurrent: () => current, ready: { agentSessionRef: 'native-ref', options: [modelOption] } };
  return { ...w, deps, store, service, session, metadata, reservations, checkedModels, retire: () => { current = false; }, setSocket: (value: string | null) => { socket = value; }, setProviderAllowed: (value: boolean) => { providerAllowed = value; }, setReverifySupported: (value: boolean) => { reverifySupported = value; }, setReservationAllowed: (value: boolean) => { reservationAllowed = value; }, onReserve: (fn: () => void) => { afterReserve = fn; }, setReadiness: (value: SessionStartReadiness) => { readiness = value; } };
}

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
    const original = f.deps.sessions.byId.bind(f.deps.sessions);
    let calls = 0;
    f.deps.sessions.byId = async (id) => {
      const result = await original(id);
      if (++calls === 6) { if (change === 'start') f.setReadiness({ state: 'starting' }); else f.setSocket('new-socket'); }
      return result;
    };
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
  assert.deepEqual(await state(), { state: 'unavailable' });
  await f.service.changed('local', f.session.id, { ...f.metadata, ready: { ...f.metadata.ready, agentSessionRef: 'wrong' } });
  assert.deepEqual(await state(), { state: 'unavailable' });
  await f.service.changed('local', f.session.id, f.metadata);
  assert.deepEqual(await state(), { state: 'available' });
  f.service.invalidate(f.session.id);
  await f.service.changed('local', f.session.id, f.metadata);
  assert.deepEqual(await state(), { state: 'unavailable' });
  await f.service.changed('local', f.session.id, { ...f.metadata, attemptId: 'fresh' });
  assert.deepEqual(await state(), { state: 'available' });
  f.retire();
  assert.deepEqual(await state(), { state: 'unavailable' });
  const blank = await fixture('');
  await blank.service.changed('local', blank.session.id, blank.metadata);
  const blankState = await blank.service.get(null, blank.session.id); assert.ok(blankState.ok);
  assert.deepEqual(blankState.value, { state: 'unavailable' });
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
