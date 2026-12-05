import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hostCommands, mergeCommands } from './commands-host.ts';

test('宿主未接入时创建和分叉不可用；同名运行时命令保留来源', () => {
  const commands = mergeCommands(hostCommands({}), [{ name: 'new', hint: '运行时新建', run: async () => {} }]);
  assert.equal(commands.find(c => c.name === 'new' && c.source === 'Hub')?.disabled, true);
  assert.equal(commands.find(c => c.name === 'fork' && c.source === 'Hub')?.disabled, true);
  assert.equal(commands.find(c => c.name === 'new' && c.source === '运行时')?.hint, '运行时新建');
});

test('只运行明确提供的宿主动作', async () => {
  let count = 0;
  const commands = hostCommands({ onNew: async () => { count++; } });
  const action = commands.find(c => c.name === 'new')!;
  assert.equal(action.disabled, false);
  await action.run();
  assert.equal(count, 1);
});
