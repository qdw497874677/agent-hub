import { test } from 'node:test';
import assert from 'node:assert/strict';
import { modelScope, sameModelScope } from './model-scope.ts';

test('模型地址分类保留斜线模型 id、非法地址与空值语义', () => {
  assert.deepEqual(modelScope('hub-team-1/vendor/model'), { kind: 'hub', slug: 'team-1' });
  for (const value of ['my-codex/model', 'local', '', 'hub-', 'hub-team-1', 'hub-team-1/', 'hub-Team/model']) {
    assert.deepEqual(modelScope(value), { kind: 'native' });
  }
  assert.deepEqual(modelScope(undefined), { kind: 'native' });
  assert.deepEqual(modelScope(null), { kind: 'native' });
});

test('同来源只比较 hub slug，原生之间同来源', () => {
  assert.equal(sameModelScope('hub-a/vendor/x', 'hub-a/y'), true);
  assert.equal(sameModelScope('hub-a/x', 'hub-b/x'), false);
  assert.equal(sameModelScope('hub-a/x', 'native/x'), false);
  assert.equal(sameModelScope('hub-A/x', ''), true);
  assert.equal(sameModelScope('local', 'openai/gpt-5'), true);
});
