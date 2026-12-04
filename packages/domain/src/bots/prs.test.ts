import { test } from 'node:test';
import assert from 'node:assert/strict';
import { describePr, itemDoneByPrs, parsePrRef, prChanges, prRef, summarizeChecks, summarizeReview } from './prs.ts';

test('PR 引用：链接、pr:owner/name#n、owner/name#n；别的不认', () => {
  assert.deepEqual(parsePrRef('https://github.com/acme/api/pull/17'), { repo: 'acme/api', number: 17 });
  assert.deepEqual(parsePrRef('https://github.com/acme/api/pull/17/files'), { repo: 'acme/api', number: 17 });
  assert.deepEqual(parsePrRef('pr:acme/api#3'), { repo: 'acme/api', number: 3 });
  assert.deepEqual(parsePrRef('acme/api#3'), { repo: 'acme/api', number: 3 });
  assert.equal(parsePrRef('https://github.com/acme/api/issues/3'), null);
  assert.equal(parsePrRef('acme#3'), null);
  assert.equal(prRef('acme/api', 3), 'pr:acme/api#3');
});

test('checks：有失败 = failing；有没跑完 = pending；全过 = passing；没有 = null', () => {
  assert.equal(summarizeChecks([]), null);
  assert.equal(summarizeChecks([{ status: 'completed', conclusion: 'success' }, { status: 'completed', conclusion: 'skipped' }]), 'passing');
  assert.equal(summarizeChecks([{ status: 'in_progress', conclusion: null }, { status: 'completed', conclusion: 'success' }]), 'pending');
  assert.equal(summarizeChecks([{ status: 'in_progress' }, { status: 'completed', conclusion: 'failure' }]), 'failing');
  assert.equal(summarizeChecks([], [{ state: 'error' }]), 'failing');
});

test('review：每人最后一次；有人要改 = changes_requested；还有人没评 = review_required', () => {
  assert.equal(summarizeReview([]), null);
  assert.equal(summarizeReview([{ user: { login: 'a' }, state: 'CHANGES_REQUESTED' }, { user: { login: 'a' }, state: 'APPROVED' }]), 'approved');
  assert.equal(summarizeReview([{ user: { login: 'a' }, state: 'APPROVED' }, { user: { login: 'b' }, state: 'CHANGES_REQUESTED' }]), 'changes_requested');
  assert.equal(summarizeReview([{ user: { login: 'a' }, state: 'COMMENTED' }], 1), 'review_required');
});

test('变化：合并 / CI 由过变挂 / 修好 / 评审；合并后自动完成要求全结束且有合并', () => {
  const base = { state: 'open' as const, checks: 'passing' as const, review: null };
  assert.deepEqual(prChanges(base, { ...base, checks: 'failing' }), ['ci_failed']);
  assert.deepEqual(prChanges({ ...base, checks: 'failing' }, base), ['ci_passed']);
  assert.deepEqual(prChanges(base, { ...base, state: 'merged' }), ['merged']);
  assert.deepEqual(prChanges(base, { ...base, review: 'changes_requested' }), ['changes_requested']);
  assert.deepEqual(prChanges(base, base), []);
  assert.equal(itemDoneByPrs([{ state: 'merged' }, { state: 'closed' }]), true);
  assert.equal(itemDoneByPrs([{ state: 'merged' }, { state: 'open' }]), false);
  assert.equal(itemDoneByPrs([{ state: 'closed' }]), false);
  assert.equal(itemDoneByPrs([]), false);
  assert.match(describePr({ repo: 'acme/api', number: 3, state: 'open', checks: 'failing', review: 'approved', title: 'fix' }), /acme\/api#3 fix（开着 · CI 挂了 · 已批准）/);
});
