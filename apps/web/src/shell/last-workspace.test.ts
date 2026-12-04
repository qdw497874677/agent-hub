import assert from 'node:assert/strict';
import test from 'node:test';
import { lastUsedWorkspace } from './last-workspace.ts';

const ws = (id: string, extra: Record<string, unknown> = {}) => ({ id, workerId: 'w1', kind: 'long_lived', state: 'ready', ...extra });
const s = (workspaceId: string | null, updatedAt: number, extra: Record<string, unknown> = {}) => ({ workspaceId, updatedAt, taskId: 't1', groupId: null, ...extra });
const pick = (sessions: unknown[], workspaces: unknown[], task = 't1') => lastUsedWorkspace({ sessions, workspaces } as never, task);

test('取最近活动会话的目录', () => {
  assert.deepEqual(pick([s('a', 1), s('b', 3), s('c', 2)], [ws('a'), ws('b'), ws('c')]), { id: 'b', workerId: 'w1' });
});
test('没有会话或目录不可用时不预选', () => {
  assert.equal(pick([], [ws('a')]), null);
  assert.equal(pick([s(null, 5)], [ws('a')]), null);
  assert.equal(pick([s('a', 5)], [ws('a', { state: 'removed' })]), null);
  assert.equal(pick([s('a', 5)], [ws('a', { workerId: null })]), null);
  assert.equal(pick([s('gone', 5)], [ws('a')]), null);
});
test('跳过不可用的，退到下一个', () => {
  assert.deepEqual(pick([s('a', 9), s('b', 3)], [ws('a', { state: 'failed' }), ws('b')]), { id: 'b', workerId: 'w1' });
});
test('临时目录只在同一任务里预选；组合目录不预选', () => {
  assert.equal(pick([s('t', 9, { taskId: 'other' })], [ws('t', { kind: 'temporary' })]), null);
  assert.deepEqual(pick([s('t', 9)], [ws('t', { kind: 'temporary' })]), { id: 't', workerId: 'w1' });
  assert.equal(pick([s('a', 9, { groupId: 'g' })], [ws('a')]), null);
});
