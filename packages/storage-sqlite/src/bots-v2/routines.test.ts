import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createBotRoutinesStore } from './routines.ts';

test('例行运行记录：最近 10 次；撤销只认领一次', () => {
  const s = createBotRoutinesStore(new DatabaseSync(':memory:'));
  for (let i = 0; i < 12; i++) s.start({ id: `r${i}`, botId: 'b', kind: 'tidy', at: i });
  assert.equal(s.runs('b', 'tidy', 50).length, 10);
  assert.equal(s.lastAt('b', 'tidy'), 11);
  assert.equal(s.lastAt('b', 'look-around'), null);
  s.finish('r11', 'done', '整理了', 3);
  assert.deepEqual({ ...s.run('r11')!, at: 0 }, { id: 'r11', botId: 'b', kind: 'tidy', at: 0, state: 'done', summary: '整理了', undoVersion: 3, undone: false });
  assert.equal(s.claimUndo('r11'), true);
  assert.equal(s.claimUndo('r11'), false);
  assert.equal(s.claimUndo('r10'), false);
  s.removeBot('b');
  assert.equal(s.runs('b', 'tidy').length, 0);
});
