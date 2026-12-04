import { test } from 'node:test';
import assert from 'node:assert/strict';
import { turnActivityCopy } from './turn-activity.ts';
import type { TurnHint } from './turn-hint.ts';

test('投递和实际工作各自说清状态，不使用不可信的计时', () => {
  const delivery: TurnHint = { stage: 'delivery', phase: 'sending', text: '处理中…', detail: '服务器正在投递，还没有输出' };
  const runtime: TurnHint = { stage: 'runtime', phase: 'writing', text: '正在输出…', detail: 'Codex 正在回复：正在输出…' };
  assert.deepEqual(turnActivityCopy(delivery), { text: delivery.text, accessible: delivery.detail });
  assert.deepEqual(turnActivityCopy(runtime), { text: '正在工作…', accessible: `正在工作。${runtime.detail}` });
  assert.doesNotMatch(turnActivityCopy(runtime).text, /秒|分钟|首次/);
});
