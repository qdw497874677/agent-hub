import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { checkedModel, hotCurrentRechecked, hotRequestDenied, hotTargetAllowed, modelSwitchAllowed, restoreOffered, retainSessionModelFreshness, sessionModelFreshness, switchObservationExpected } from './session-model-freshness.ts';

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

test('a refresh keeps only proof from this opening and never overrides failure or an unsafe write', () => {
  const proof = { agent: true, model: true };
  const refreshing = { ...verified, startupFetching: true, switchChecking: true };
  assert.deepEqual(retainSessionModelFreshness(refreshing, null, false), { agent: false, model: false });
  assert.deepEqual(retainSessionModelFreshness(refreshing, proof, false), proof);
  for (const patch of [{ workerState: 'offline' }, { workersFailed: true }, { startupError: true }, { startup: 'untracked' }, { open: false }]) {
    assert.deepEqual(retainSessionModelFreshness({ ...refreshing, ...patch }, proof, false), { agent: false, model: false });
  }
  assert.deepEqual(retainSessionModelFreshness(refreshing, proof, true), { agent: true, model: false });
  assert.deepEqual(retainSessionModelFreshness({ ...refreshing, switchState: 'unavailable' }, proof, false), { agent: true, model: false });
  assert.deepEqual(retainSessionModelFreshness({ ...refreshing, savedModel: 'native/b' }, proof, false), { agent: true, model: false });
});

test('hot switch only admits a registered cross-Hub target bound to the exact original', () => {
  const source = 'hub-a/model', target = 'hub-b/model';
  const body = { model: target, expectedModel: source, mode: 'hot' as const };
  const proof = { source, models: [target] };
  assert.equal(hotTargetAllowed(source, target, source, [target]), true);
  assert.equal(modelSwitchAllowed('available', body, source, false, proof), true);
  assert.equal(modelSwitchAllowed('verification_required', body, source, false, proof), false);
  assert.equal(modelSwitchAllowed('available', body, 'hub-c/model', false, proof), false);
  assert.equal(modelSwitchAllowed('available', body, source, false, { source: 'hub-c/model', models: [target] }), false);
  assert.equal(modelSwitchAllowed('available', body, source, false), false);
  for (const [a, b] of [['native/a', target], [source, 'native/b'], [source, 'hub-a/other'], [source, source]]) {
    assert.equal(hotTargetAllowed(a!, b!, a, [b!]), false);
  }
  assert.equal(hotTargetAllowed(source, target, source, []), false);
});

test('restore respects explicit metadata and never infers restart for a known hot switch', () => {
  assert.equal(restoreOffered({ state: 'unknown', target: 'a' }), true); // legacy restart record
  assert.equal(restoreOffered({ state: 'unknown', target: 'a', mode: 'hot' }), false);
  assert.equal(restoreOffered({ state: 'unknown', target: 'a' }, 'hot'), false);
  assert.equal(restoreOffered({ state: 'unknown', target: 'a', restoreAllowed: false }), false);
  assert.equal(restoreOffered({ state: 'unknown', target: 'a', mode: 'hot', restoreAllowed: true }, 'hot'), true);
  assert.equal(restoreOffered({ state: 'unknown' }), false);
  assert.equal(restoreOffered({ state: 'available', target: 'a', restoreAllowed: true }), false);
});

test('unreceipted hot target stays unknown even if a later read reports the target', () => {
  const target = 'hub-b/model', original = 'hub-a/model';
  assert.equal(checkedModel(target, target, switchObservationExpected(target, original, 'hot', false, true, target)), false);
  assert.equal(checkedModel(original, original, switchObservationExpected(target, original, 'hot', false, true, original)), true);
  assert.equal(checkedModel(target, target, switchObservationExpected(target, original, 'hot', true, false, target)), true);
  assert.equal(checkedModel(target, original, switchObservationExpected(target, original, 'hot', true, false, target)), false);
});

test('only an explicit 4xx is a definite hot request denial', () => {
  for (const status of [400, 401, 403, 409, 429, 499]) assert.equal(hotRequestDenied(status), true);
  for (const status of [undefined, 0, 200, 399, 500, 502, 503, 599]) assert.equal(hotRequestDenied(status), false);
});

test('manual recheck needs two source-bound live eligibility proofs and exactly one matching reported model', () => {
  const model = 'hub-b/model';
  const available = { state: 'available', hotSource: model, hotModels: ['hub-a/model'] };
  assert.equal(hotCurrentRechecked(available, model, [model], available), true);
  // Empty list is still a source-bound proof: recovery is not a new write.
  assert.equal(hotCurrentRechecked({ ...available, hotModels: [] }, model, [model], available), true);
  for (const bad of [
    { state: 'unknown', hotSource: model, hotModels: [] },
    { state: 'available', hotSource: 'hub-a/model', hotModels: [] },
    { state: 'available', hotSource: model },
    { state: 'available', hotModels: [] }
  ]) {
    assert.equal(hotCurrentRechecked(bad, model, [model], available), false);
    assert.equal(hotCurrentRechecked(available, model, [model], bad), false);
  }
  for (const reports of [[], ['hub-a/model'], [model, model], [undefined]]) {
    assert.equal(hotCurrentRechecked(available, model, reports, available), false);
  }
  assert.equal(hotCurrentRechecked(available, '', [''], available), false);
});
