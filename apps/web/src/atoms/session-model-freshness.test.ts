import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { checkedModel, modelSwitchAllowed, sessionModelFreshness } from './session-model-freshness.ts';

const verified = {
  open: true, startup: 'ready', startupFetching: false, startupError: false,
  workerId: 'worker-a', workerState: 'online', workersFailed: false,
  agentId: 'opencode', switchState: 'available', switchChecking: false,
  reportedModel: 'native/a', savedModel: 'native/a'
};

test('only an exact ready online session with model proof is current', () => {
  assert.deepEqual(sessionModelFreshness(verified), { agent: true, model: true });
  for (const patch of [
    { open: false }, { startup: 'untracked' }, { startup: 'offline' }, { startup: 'starting' },
    { startupFetching: true }, { startupError: true }, { workerId: null },
    { workerState: undefined }, { workerState: 'offline' }, { workersFailed: true }
  ]) assert.deepEqual(sessionModelFreshness({ ...verified, ...patch }), { agent: false, model: false });
});

test('cold consent binds target to the expected original; restore requires durable unknown', () => {
  const cold = { model: 'native/b', expectedModel: 'hub/a' };
  assert.equal(modelSwitchAllowed('verification_required', cold, 'hub/a', false), true);
  assert.equal(modelSwitchAllowed('verification_required', cold, 'hub/stale', false), false);
  assert.equal(modelSwitchAllowed('available', cold, 'hub/a', false), false);
  assert.equal(modelSwitchAllowed('unknown', cold, 'hub/a', true), false);
  assert.equal(modelSwitchAllowed('verification_required', { model: 'native/b' }, 'hub/a', false), false);
  assert.equal(modelSwitchAllowed('available', { model: 'native/b' }, 'hub/a', false), true);
  assert.equal(modelSwitchAllowed('unknown', { restore: true }, 'hub/a', false), false);
  assert.equal(modelSwitchAllowed('unknown', { restore: true }, 'hub/a', true), true);
  assert.equal(modelSwitchAllowed('available', { restore: true }, 'hub/a', true), false);
});

test('checked model requires an exact saved and reported original or target', () => {
  assert.equal(checkedModel('a', 'a', ['a', 'b']), true);
  assert.equal(checkedModel('b', 'b', ['a', 'b']), true);
  assert.equal(checkedModel('a', 'b', ['a', 'b']), false);
  assert.equal(checkedModel('c', 'c', ['a', 'b']), false);
  assert.equal(checkedModel('', '', ['']), false);
  assert.equal(checkedModel('a', undefined, ['a']), false);
});

test('ready does not make a persisted snapshot or saved target a current model', () => {
  for (const patch of [
    { agentId: 'other' }, { switchState: 'unknown' }, { switchState: 'verification_required' },
    { switchChecking: true }, { reportedModel: '' }, { savedModel: 'native/b' }
  ]) assert.deepEqual(sessionModelFreshness({ ...verified, ...patch }), { agent: true, model: false });
});
