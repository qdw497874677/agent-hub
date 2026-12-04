import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { createProject, createTask, deriveSession, asAgentId } from '@agent-hub/domain';
import { openSqliteStore } from './store.ts';

test('human admission atomically persists selection, actor and idempotency across reopen', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'human-prompt-'));
  const path = join(dir, 'test.db');
  try {
    let store = openSqliteStore(path);
    const project = createProject({ name: 'p', now: 1 }); assert.ok(project.ok);
    const task = createTask({ projectId: project.value.id, title: 't', now: 1 }); assert.ok(task.ok);
    const session = deriveSession({ task: task.value, agentId: asAgentId('fake'), model: 'm1', now: 1 }); assert.ok(session.ok);
    await store.projects.save(project.value); await store.tasks.save(task.value); await store.sessions.save(session.value);
    const base = { sessionId: session.value.id, actorId: 'user', clientMessageId: 'key', fingerprint: 'text + m2', event: { kind: 'prompt' as const, text: 'A', clientMessageId: 'key' }, payload: { text: 'A', parts: [], modelSelection: { agentId: 'fake', model: 'm2' }, modelActorId: 'user', modelLoginId: 'login' }, deliveryId: 'a', now: 2 };
    const first = await store.humanPrompts.admit(base);
    assert.equal(first.kind, 'accepted');
    store.close();
    const inspect = new DatabaseSync(path);
    const receipt = inspect.prepare('SELECT fingerprint FROM human_prompt_receipt WHERE session_id=? AND client_message_id=?').get(session.value.id, 'key');
    assert.match(String(receipt?.fingerprint), /^[0-9a-f]{64}$/);
    assert.notEqual(receipt?.fingerprint, base.fingerprint);
    inspect.close();
    store = openSqliteStore(path);
    assert.equal((await store.humanPrompts.lookup(session.value.id, 'key', 'user', base.fingerprint)).kind, 'replay');
    assert.equal((await store.humanPrompts.lookup(session.value.id, 'key', 'other', base.fingerprint)).kind, 'conflict');
    assert.equal((await store.humanPrompts.admit({ ...base, deliveryId: 'other' })).kind, 'replay');
    assert.equal((await store.humanPrompts.admit({ ...base, actorId: 'other' })).kind, 'conflict');
    assert.equal((await store.humanPrompts.admit({ ...base, fingerprint: 'text + omitted' })).kind, 'conflict');
    assert.deepEqual((await store.deliveries.byId('a'))?.payload, base.payload);
    assert.equal((await store.sessions.tail(session.value.id, 100)).length, 1);
    const later = await store.humanPrompts.admit({ ...base, clientMessageId: 'b', deliveryId: 'b', fingerprint: 'B', event: { kind: 'prompt', text: 'B', clientMessageId: 'b' }, payload: { ...base.payload, text: 'B' } });
    assert.equal(later.kind, 'accepted');
    assert.deepEqual((await store.deliveries.pendingFor(session.value.id)).map(d => d.id), ['a', 'b']);
    store.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('human FIFO admission preserves follower scheduling, blocked heads and replay', async () => {
  const store = openSqliteStore(':memory:');
  try {
    const project = createProject({ name: 'p', now: 1 }); assert.ok(project.ok);
    const task = createTask({ projectId: project.value.id, title: 't', now: 1 }); assert.ok(task.ok);
    await store.projects.save(project.value); await store.tasks.save(task.value);
    const makeSession = async () => {
      const session = deriveSession({ task: task.value, agentId: asAgentId('fake'), model: 'm1', now: 1 });
      assert.ok(session.ok); await store.sessions.save(session.value); return session.value.id;
    };
    const admission = (sessionId: Awaited<ReturnType<typeof makeSession>>, id: string, now: number) => ({
      sessionId, actorId: 'user', clientMessageId: id, fingerprint: id, event: { kind: 'prompt' as const, text: id, clientMessageId: id },
      payload: { text: id, parts: [] }, deliveryId: id, now
    });
    const sid = await makeSession();
    const a = await store.humanPrompts.admit(admission(sid, 'a', 2));
    assert.equal(a.kind, 'accepted'); if (a.kind !== 'accepted') return;
    assert.equal(a.send, true); assert.equal(a.delivery.nextAt, 2);
    assert.equal(await store.deliveries.claimSend('a', 3), true);
    const b = await store.humanPrompts.admit(admission(sid, 'b', 4));
    assert.equal(b.kind, 'accepted'); if (b.kind !== 'accepted') return;
    assert.equal(b.send, false); assert.equal(b.delivery.nextAt, null);
    assert.equal((await store.humanPrompts.admit({ ...admission(sid, 'b', 8), deliveryId: 'duplicate' })).kind, 'replay');
    assert.equal((await store.deliveries.pendingFor(sid)).length, 2);
    assert.equal(await store.deliveries.finishSending(sid, 'a', 5), true);
    assert.equal((await store.deliveries.pendingFor(sid))[0]?.id, 'b');
    assert.equal(await store.deliveries.claimSend('b', 6), true);

    for (const [index, payload] of [
      { text: 'selected', parts: [], modelSelection: { agentId: 'fake', model: 'm2' } },
      { unknown: true }
    ].entries()) {
      const s = await makeSession();
      const head = admission(s, `head${index}`, 10);
      const first = await store.humanPrompts.admit({ ...head, payload });
      assert.equal(first.kind, 'accepted'); if (first.kind !== 'accepted') return;
      await store.deliveries.save({ ...first.delivery, state: 'undelivered', nextAt: null, lastError: 'blocked' });
      const follower = await store.humanPrompts.admit(admission(s, `follower${index}`, 11));
      assert.equal(follower.kind, 'accepted'); if (follower.kind !== 'accepted') return;
      assert.equal(follower.send, false); assert.equal(follower.delivery.nextAt, null);
      assert.equal((await store.deliveries.byId(head.deliveryId))?.state, 'undelivered');
    }
    const s = await makeSession();
    const ordinary = await store.humanPrompts.admit(admission(s, 'ordinary', 20));
    assert.equal(ordinary.kind, 'accepted'); if (ordinary.kind !== 'accepted') return;
    await store.deliveries.save({ ...ordinary.delivery, state: 'undelivered', nextAt: null });
    const after = await store.humanPrompts.admit(admission(s, 'after', 21));
    assert.equal(after.kind, 'accepted'); if (after.kind !== 'accepted') return;
    assert.equal(after.send, false); assert.equal(after.delivery.nextAt, null);
    assert.equal((await store.deliveries.byId('ordinary'))?.state, 'queued');
    assert.equal((await store.deliveries.byId('ordinary'))?.nextAt, 21);
  } finally { store.close(); }
});
