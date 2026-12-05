import { test } from 'node:test';
import assert from 'node:assert/strict';
import { automationProblem } from './automations.ts';
import { BOT_AVATAR_COLORS } from './model.ts';
import { BOT_AUTOMATION_TEMPLATES, BOT_TEMPLATES, ROUTINE_MODEL, lookAroundAllows, lookAroundPrompt, routineDue, tidyResult } from './routines.ts';

test('例行：模型固定 hub-cn-glm-flash；默认关不跑；按 Bot 时区的墙钟对齐', () => {
  assert.equal(ROUTINE_MODEL, 'hub-cn-glm-flash/glm-5.3-flash');
  const at = (iso: string) => Date.parse(iso); // 用 +08:00 写，Asia/Shanghai
  const la = { on: true, every: 'every-4h' };
  assert.equal(routineDue('look-around', { ...la, on: false }, null, at('2026-12-07T12:10:00+08:00')), false);
  assert.equal(routineDue('look-around', la, null, at('2026-12-07T12:10:00+08:00')), true, '周一 12 点档');
  assert.equal(routineDue('look-around', la, at('2026-12-07T12:01:00+08:00'), at('2026-12-07T12:30:00+08:00')), false, '这一档跑过了');
  assert.equal(routineDue('look-around', la, at('2026-12-07T12:01:00+08:00'), at('2026-12-07T16:05:00+08:00')), true, '下一档');
  assert.equal(routineDue('look-around', la, null, at('2026-12-07T14:30:00+08:00')), false, '错过一小时就等下一档');
  assert.equal(routineDue('look-around', la, null, at('2026-12-06T12:10:00+08:00')), false, '周六默认不跑');
  assert.equal(routineDue('look-around', { ...la, weekdaysOnly: false }, null, at('2026-12-06T12:10:00+08:00')), true);
  assert.equal(routineDue('look-around', la, null, at('2026-12-07T04:10:00Z'), { timeZone: 'UTC' }), false, 'UTC 4 点不是档');
  const tidy = { on: true, every: 'night' };
  assert.equal(routineDue('tidy', tidy, null, at('2026-12-07T04:00:00+08:00')), true);
  assert.equal(routineDue('tidy', tidy, null, at('2026-12-07T04:00:00+08:00'), { activeSince: false }), false, '没有新对话不整理');
  assert.equal(routineDue('tidy', tidy, null, at('2026-12-07T10:00:00+08:00')), false, '窗口外');
  assert.equal(routineDue('tidy', tidy, at('2026-12-07T03:05:00+08:00'), at('2026-12-07T05:00:00+08:00')), false, '今天跑过了');
  assert.equal(routineDue('tidy', { on: true, every: 'week' }, null, at('2026-12-08T04:00:00+08:00')), false, '周二不是周日夜里');
  assert.equal(routineDue('tidy', { on: true, every: 'week' }, null, at('2026-12-07T04:00:00+08:00')), true);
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
  assert.equal(BOT_AUTOMATION_TEMPLATES.length, 5);
  for (const b of BOT_TEMPLATES) for (const a of b.automations) assert.ok(BOT_AUTOMATION_TEMPLATES.some((t) => t.id === a), `${b.id}→${a}`);
  for (const b of BOT_TEMPLATES) if (b.color) assert.ok((BOT_AVATAR_COLORS as readonly string[]).includes(b.color), b.id);
  for (const t of BOT_AUTOMATION_TEMPLATES) assert.equal(automationProblem({ name: t.name, prompt: t.prompt, trigger: t.trigger, runsIn: t.runsIn }, 0), null, t.id);
});
