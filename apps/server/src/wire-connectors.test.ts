import { test } from 'node:test';
import assert from 'node:assert/strict';
import { asSessionId } from '@agent-hub/domain';
import { createReleaseDelivery } from './wire-connectors.ts';

test('release wiring pumps only a real release after the durable head attempt', async () => {
  const sid = asSessionId('session');
  const calls: string[] = [];
  let result = { released: false, attempted: true };
  const release = createReleaseDelivery(async (id, key) => {
    assert.equal(id, sid);
    calls.push(`release:${key ?? 'none'}`);
    calls.push('durable-attempt-complete');
    return result;
  }, async (id) => { assert.equal(id, sid); calls.push('pump'); });
  assert.equal(await release(sid), true);
  assert.deepEqual(calls, ['release:none', 'durable-attempt-complete']);
  calls.length = 0;
  result = { released: true, attempted: false };
  assert.equal(await release(sid, 'key'), false);
  assert.deepEqual(calls, ['release:key', 'durable-attempt-complete', 'pump']);
});
