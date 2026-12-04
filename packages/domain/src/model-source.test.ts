import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hubModelId, modelScope, parseHubModel, sameModelScope } from './model-source.ts';
import { validateProviderInput } from './provider.ts';

test('model source parsing preserves address syntax and provider slug validation', () => {
  assert.equal(hubModelId('team-1', 'vendor/model'), 'hub-team-1/vendor/model');
  assert.deepEqual(parseHubModel('hub-team-1/vendor/model'), { slug: 'team-1', modelId: 'vendor/model' });
  for (const address of ['', 'native/model', 'hub-', 'hub-a/', 'hub-A/model', 'hub--a/model', `hub-${'a'.repeat(32)}/model`]) {
    assert.equal(parseHubModel(address), null);
    assert.deepEqual(modelScope(address), { kind: 'native' });
  }
  assert.equal(parseHubModel(null), null);
  assert.equal(parseHubModel(undefined), null);
  assert.deepEqual(parseHubModel('hub-a//'), { slug: 'a', modelId: '/' });
  const input = { name: 'x', protocol: 'openai-chat' as const, baseUrl: 'https://example.com', models: [{ id: 'vendor/model' }], routing: 'direct' as const, enabled: true };
  assert.equal(validateProviderInput({ ...input, slug: 'a'.repeat(31) }).ok, true);
  assert.equal(validateProviderInput({ ...input, slug: 'a'.repeat(32) }).ok, false);
});

test('sameModelScope compares source only, not model or switching eligibility', () => {
  assert.equal(sameModelScope('hub-a/vendor/model', 'hub-a/another'), true);
  assert.equal(sameModelScope('hub-a/x', 'hub-b/x'), false);
  assert.equal(sameModelScope('hub-a/x', 'native/x'), false);
  assert.equal(sameModelScope('', 'hub-A/x'), true);
  assert.equal(sameModelScope(null, undefined), true);
});
