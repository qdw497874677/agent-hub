import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { DeliveryDto } from '@agent-hub/contract';
import { completedDeliveryDuration, formatTurnDuration } from './turn-duration.ts';

const delivery: DeliveryDto = { id: 'delivery-a', sessionId: 'session-a', seq: 7, kind: 'prompt', state: 'delivered', attempt: 1, nextAt: null, lastError: null, createdAt: 1000, updatedAt: 1000, runtimeStartedAt: 1000, runtimeEndedAt: 62_900 };

test('formats validated evidence consistently for active and completed turns', () => {
  assert.equal(formatTurnDuration(1000, 1000), '0:00');
  assert.equal(formatTurnDuration(1000, 62_900), '1:01');
  assert.equal(formatTurnDuration(1000, 3_662_000), '1:01:01');
  for (const [start, end] of [[undefined, 2], [1, undefined], [-1, 2], [2, 1], [NaN, 2], [1, Infinity], [1.2, 3]] as const) assert.equal(formatTurnDuration(start, end), null);
});

test('only the exact session and prompt delivery with a known matching end has a duration', () => {
  const result = (d: DeliveryDto | undefined, session = 'session-a', seq = 7, ended = ['delivery-a'], uncertain: string[] = []) => completedDeliveryDuration(d, session, seq, ended, uncertain);
  assert.equal(result(delivery), '1:01');
  assert.equal(result({ ...delivery, state: 'sending' }), '1:01');
  assert.equal(result(undefined), null);
  assert.equal(result(delivery, 'session-b'), null);
  assert.equal(result(delivery, 'session-a', 8), null);
  assert.equal(result(delivery, 'session-a', 7, ['delivery-b']), null);
  assert.equal(result(delivery, 'session-a', 7, ['delivery-a'], ['delivery-a']), null);
  assert.equal(result({ ...delivery, runtimeStartedAt: undefined }), null);
  assert.equal(result({ ...delivery, runtimeEndedAt: undefined }), null);
  assert.equal(result({ ...delivery, runtimeEndedAt: 999 }), null);
  for (const state of ['queued', 'undelivered', 'cancelled'] as const) assert.equal(result({ ...delivery, state }), null);
});
