import { test } from 'node:test';
import assert from 'node:assert/strict';
import { automationProblem } from './automations.ts';
import { BOT_AUTOMATION_TEMPLATES, ROUTINE_MODEL, lookAroundAllows, lookAroundPrompt, routineDue, tidyResult } from './routines.ts';

test('例行：模型固定 hub-cn-glm-flash；默认关不跑；按节奏到点才跑', () => {
  assert.equal(ROUTINE_MODEL, 'hub-cn-glm-flash/glm-5.3-flash');
  assert.equal(routineDue('look-around', { on: false, every: 'every-4h' }, null, 0), false);
  assert.equal(routineDue('look-around', { on: true, every: 'every-4h' }, null, 0), true);
  assert.equal(routineDue('look-around', { on: true, every: 'every-4h' }, 0, 3 * 3600_000), false);
  assert.equal(routineDue('tidy', { on: true, every: 'week' }, 0, 7 * 24 * 3600_000), true);
  assert.equal(routineDue('tidy', { on: true, every: 'bogus' }, null, 0), false);
});

test('巡视：只读工具白名单', () => {
  for (const t of ['bot.self', 'bot.item.list', 'bot.memory.read', 'task.list', 'workspace.changes', 'git.status']) assert.equal(lookAroundAllows(t), true, t);
  for (const t of ['bot.item.add', 'bot.memory.add', 'bot.soul.update', 'bot.work.start', 'bot.automation.create', 'git.commit', 'task.create', 'message.send']) assert.equal(lookAroundAllows(t), false, t);
  assert.match(lookAroundPrompt('看 CI'), /只读[\s\S]*重点看：看 CI/);
});

test('整理记忆：去围栏；空、像密钥、超长、没变化都不写', () => {
  const before = '# 记忆\n\n- a\n- a\n- b\n';
  assert.deepEqual(tidyResult(before, '```markdown\n# 记忆\n\n- a\n- b\n```'), { ok: true, body: '# 记忆\n\n- a\n- b\n' });
  assert.equal(tidyResult(before, '   ').ok, false);
  assert.equal(tidyResult(before, before).ok, false);
  assert.equal(tidyResult(before, before + 'x'.repeat(500)).ok, false);
  assert.equal(tidyResult(before, '- token sk-ant-api03-' + 'a'.repeat(40)).ok, false);
});

test('模板：3 个，触发合法', () => {
  assert.equal(BOT_AUTOMATION_TEMPLATES.length, 3);
  for (const t of BOT_AUTOMATION_TEMPLATES) assert.equal(automationProblem({ name: t.name, prompt: t.prompt, trigger: t.trigger, runsIn: t.runsIn }, 0), null, t.id);
});
