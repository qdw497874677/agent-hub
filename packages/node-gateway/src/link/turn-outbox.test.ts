import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, chmodSync } from 'node:fs';
import { TurnOutbox } from './turn-outbox.ts';
import { serverToWorkerSchema, workerToServerSchema, WORKER_CAPABILITY_TURN_RECEIPT_V1 } from '@agent-hub/contract';

const key = { sessionId: 's', startAttemptId: 'start', dispatchAttemptId: 'dispatch', deliveryId: 'delivery' };
const event = { kind: 'ended' as const, deliveryId: 'delivery', outcome: 'done' as const };
function temp(): string { return mkdtempSync('/tmp/opencode/turn-outbox-'); }

test('steer claims survive reopening and never recycle', () => {
  const root=temp();
  try {
    let box=new TurnOutbox(root,'ws://hub/worker','w');
    assert.equal(box.claimSteer('message'),'claimed');box.close();
    box=new TurnOutbox(root,'ws://hub/worker','w');
    assert.equal(box.hasSteerClaim('message'),true);
    assert.equal(box.claimSteer('message'),'duplicate');box.close();
  } finally {rmSync(root,{recursive:true,force:true});}
});

test('wire schemas preserve negotiated identity and reject unbounded receipt', () => {
  assert.equal(WORKER_CAPABILITY_TURN_RECEIPT_V1, 'turn_receipt_v1');
  assert.deepEqual(serverToWorkerSchema.parse({ kind: 'prompt', text: '', parts: [], ...key }), { kind: 'prompt', text: '', parts: [], ...key });
  assert.equal(serverToWorkerSchema.safeParse({ kind: 'turn_receipt_ack_v1', ...key }).success, true);
  assert.equal(workerToServerSchema.safeParse({ type: 'turn_receipt_v1', ...key, event }).success, false);
  assert.equal(workerToServerSchema.safeParse({ type: 'turn_receipt_v1', sessionId: 's', startAttemptId: 'start', dispatchAttemptId: 'dispatch', event: { ...event, reason: 'x'.repeat(20000) } }).success, false);
});

test('durable bounded reservation, completion, exact ack and namespace', () => {
  const root = temp();
  try {
    let box = new TurnOutbox(root, 'ws://hub/worker?token=secret', 'worker');
    assert.equal(box.reserve(key), 'reserved');
    assert.equal(box.reserve(key), 'duplicate');
    assert.deepEqual(box.pending(), []);
    const receipt = box.complete(key, event);
    box.close();
    box = new TurnOutbox(root, 'ws://hub/worker?token=other', 'worker');
    assert.deepEqual(box.pending(), [receipt]);
    box.ack({ ...key, dispatchAttemptId: 'wrong' });
    assert.deepEqual(box.pending(), [receipt]);
    box.ack(key); assert.deepEqual(box.pending(), []);
    for (let i = 0; i < 64; i++) assert.equal(box.reserve({ ...key, sessionId: `s${i}`, deliveryId: `d${i}` }), 'reserved');
    assert.equal(box.reserve({ ...key, deliveryId: 'overflow' }), 'full');
    box.close();
    const other = new TurnOutbox(root, 'ws://other/worker', 'worker');
    assert.equal(other.reserve(key), 'reserved'); other.close();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('private storage required', () => {
  const root = temp();
  try { chmodSync(root, 0o755); assert.throws(() => new TurnOutbox(root, 'ws://hub/worker', 'w'), /private/); }
  finally { rmSync(root, { recursive: true, force: true }); }
});

test('namespace allocations are bounded without evicting existing durable data', () => {
  const root = temp();
  try {
    for (let i = 0; i < 64; i++) {
      const box = new TurnOutbox(root, `ws://hub${i}/worker`, 'w');
      if (i === 0) { assert.equal(box.reserve(key), 'reserved'); box.complete(key, event); }
      box.close();
    }
    assert.throws(() => new TurnOutbox(root, 'ws://overflow/worker', 'w'), /namespace capacity/);
    const first = new TurnOutbox(root, 'ws://hub0/worker', 'w');
    assert.equal(first.pending().length, 1); first.close();
  } finally { rmSync(root, { recursive: true, force: true }); }
});
