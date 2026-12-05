import assert from 'node:assert/strict';
import { test } from 'node:test';
import { asAgentId, asSessionId, attemptDelivery, available, capabilityMatrix, createProjectUseCase, createTaskUseCase, deriveSessionUseCase, err, forbidden, ok, promptSessionUseCase, type WorkerCommand } from '@agent-hub/domain';
import { inMemoryDeps } from '@agent-hub/domain/testing';
import { openSqliteStore } from '@agent-hub/storage-sqlite';
import { createBotChatGuard } from './bot-chat-guard.ts';

const bot = { id: 'bot', name: 'bot', teamId: 'team', reuse: 'sticky' as const, description: '',
  ref: { runtime: 'fake', model: 'm', options: {} }, createdAt: 1, updatedAt: 1 };

test('durable active and archived chats stay guarded with Bot service unavailable', async t => {
  const store = openSqliteStore(':memory:');
  t.after(() => store.close());
  await store.bots.save(bot);
  const guard = createBotChatGuard(store.botsV2, () => null);
  const w = inMemoryDeps();
  w.agents.push({ id: asAgentId('fake'), label: 'Fake', models: ['m'], defaultModel: 'm', options: [], capabilities: capabilityMatrix({ prompt: available, interrupt: available, fork: available, resume: available, tool_calls: available, artifacts: available, structured_events: available, attachments: available }) });
  const deps = { ...w.deps, deliveries: store.deliveries, botDirect: guard };
  const project = await createProjectUseCase(deps, { name: 'test', rootPath: '/tmp/test' });
  assert.ok(project.ok);
  const task = await createTaskUseCase(deps, { projectId: project.value.id, title: 'test' });
  assert.ok(task.ok);
  for (const archived of [false, true]) {
    const session = await deriveSessionUseCase(deps, { taskId: task.value.id, agentId: 'fake', model: 'm' });
    assert.ok(session.ok);
    const sessionId = session.value.id;
    const dispatchedBefore = w.dispatched.length;
    await store.botsV2.saveChat({ id: sessionId, botId: 'bot', kind: 'home', sessionId, askerUserId: sessionId,
      origin: null, title: null, archivedAt: archived ? 2 : null, createdAt: 1, updatedAt: 1 });
    assert.equal(guard.isBound(sessionId), true);
    const delivery = { id: `delivery-${sessionId}`, sessionId, seq: 1, kind: 'prompt' as const,
      payload: { text: 'pending', parts: [] }, state: 'queued' as const, attempt: 0, nextAt: 1,
      lastError: null, createdAt: 1, updatedAt: 1 };
    await store.deliveries.save(delivery);
    const before = await deps.sessions.byId(sessionId);
    const raw = await promptSessionUseCase(deps, { sessionId, text: 'raw' });
    assert.ok(!raw.ok && raw.error.code === 'forbidden');
    assert.equal((await deps.sessions.byId(sessionId))?.lastSeq, before?.lastSeq);
    assert.equal((await attemptDelivery(deps, delivery)).ok, false);
    assert.equal((await store.deliveries.byId(delivery.id))?.attempt, 0);
    assert.equal((await store.deliveries.byId(delivery.id))?.state, 'queued');
    assert.equal(w.dispatched.length, dispatchedBefore);
    const start: Extract<WorkerCommand, { kind: 'start_session' }> = { kind: 'start_session', sessionId,
      workerId: 'w', taskId: null, agentId: 'fake', workspaceRoot: '/tmp', origin: { kind: 'derive' }, resume: null, options: {} };
    const prompt: Extract<WorkerCommand, { kind: 'prompt' }> = { kind: 'prompt', sessionId, text: 'queued', parts: [], deliveryId: delivery.id };
    assert.equal((await guard.checkCommand(start)).ok, false);
    const blocked = await guard.checkCommand(prompt);
    assert.ok(!blocked.ok && blocked.error.deliveryDeferred === true);
  }
  // A Bot work item is not necessarily a registered chat.
  assert.equal(guard.isBound('work-item'), false);
  assert.equal((await guard.checkCommand({ kind: 'prompt', sessionId: asSessionId('work-item'), text: 'work', parts: [] })).ok, true);
});

test('active service retains the receipt, placement and policy checks for recorded chats', async t => {
  const store = openSqliteStore(':memory:');
  t.after(() => store.close());
  await store.bots.save(bot);
  const sessionId = asSessionId('chat');
  await store.botsV2.saveChat({ id: 'chat', botId: 'bot', kind: 'home', sessionId, askerUserId: 'u',
    origin: null, title: null, archivedAt: null, createdAt: 1, updatedAt: 1 });
  let allowed = false, matches = false;
  const guard = createBotChatGuard(store.botsV2, () => ({
    async check() { return allowed ? ok(undefined) : err(forbidden('revoked')); },
    async matchesStart() { return matches; }
  }));
  const start: Extract<WorkerCommand, { kind: 'start_session' }> = { kind: 'start_session', sessionId,
    workerId: 'w', taskId: null, agentId: 'fake', workspaceRoot: '/tmp', origin: { kind: 'derive' }, resume: null, options: {} };
  const prompt: Extract<WorkerCommand, { kind: 'prompt' }> = { kind: 'prompt', sessionId, text: 'hi', parts: [], deliveryId: 'd' };
  assert.equal((await guard.checkCommand(start)).ok, false);
  matches = true;
  assert.equal((await guard.checkCommand(start)).ok, false);
  assert.equal((await guard.allowDelivery(sessionId, 'd')).ok, false);
  allowed = true;
  assert.equal((await guard.checkCommand({ ...prompt, deliveryId: undefined })).ok, false);
  assert.equal((await guard.checkCommand(prompt)).ok, true);
  assert.equal((await guard.checkCommand(start)).ok, true);
});
