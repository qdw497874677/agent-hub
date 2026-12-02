import { test } from 'node:test';
import assert from 'node:assert/strict';
import { matchingBotContainer } from './bot-container.ts';

test('单会话 Bot 容器必须是当前项目与会话，且没有任务', () => {
  const session = { id: 's1', taskId: null, botContainer: { projectId: 'p1', botId: 'b1', direct: true } };
  assert.deepEqual(matchingBotContainer(session, 'p1', 's1'), session.botContainer);
  assert.equal(matchingBotContainer(session, 'p2', 's1'), null);
  assert.equal(matchingBotContainer(session, 'p1', 's2'), null);
  assert.equal(matchingBotContainer({ ...session, taskId: 'task' }, 'p1', 's1'), null);
  assert.equal(matchingBotContainer({ ...session, botContainer: undefined }, 'p1', 's1'), null);
  assert.equal(matchingBotContainer(null, 'p1', 's1'), null);
  assert.equal(matchingBotContainer(session, null, 's1'), null);
  assert.equal(matchingBotContainer({ ...session, botContainer: { ...session.botContainer, direct: false } }, 'p1', 's1')?.direct, false);
});
