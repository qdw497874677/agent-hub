import { test } from 'node:test';
import assert from 'node:assert/strict';
import { asAgentId, createProjectUseCase, createTaskUseCase, deriveSessionUseCase, ok, available, capabilityMatrix, type SessionStartReadiness } from '@agent-hub/domain';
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
  const deps = { ...w.deps, deliveries: inMemoryDeliveries(), gateway: { ...w.deps.gateway, sessionModelResumeConnection: () => 'socket', sessionStartReadiness: () => readiness, acceptModelResume: () => true } };
  const service = createModelResume(deps, store as never, { modelSwitchable: async () => ok(undefined) } as never, startupBusy);
  const metadata = { attemptId: 'initial', connectionId: 'socket', isCurrent: () => current, ready: { agentSessionRef: 'native-ref', options: [modelOption] } };
  return { ...w, deps, store, service, session, metadata, retire: () => { current = false; }, setReadiness: (value: SessionStartReadiness) => { readiness = value; } };
}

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
