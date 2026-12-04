import assert from 'node:assert/strict';
import { test } from 'node:test';
import { modelSwitchRequest } from './model-switch.ts';

test('model-switch wire: legacy restart, confirmed cold load, hot selection and recovery are distinct intents', () => {
  for (const input of [
    { model: 'b' }, { model: 'b', expectedModel: 'a' }, { mode: 'hot', model: 'b', expectedModel: 'a' },
    { restore: true }, { verify: true, expectedModel: 'a' },
  ]) assert.deepEqual(modelSwitchRequest.parse(input), input);
  for (const input of [
    { mode: 'hot', model: 'b' }, { mode: 'other', model: 'b' }, { model: 'b', restore: true },
    { restore: true, verify: true }, { restore: true, target: 'b' }, { model: '' }, { verify: true },
  ]) assert.equal(modelSwitchRequest.safeParse(input).success, false);
});
