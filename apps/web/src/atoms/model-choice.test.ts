import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deferredModel, modelPick, setDeferredModel } from './model-choice.ts';

test('选回当前模型就撤销待切换', () => {
  assert.equal(modelPick({ same: true, restart: false, running: true, inline: true }), 'clear');
});

test('同来源：空闲时立刻切，本轮在跑时等这一轮结束', () => {
  assert.equal(modelPick({ same: false, restart: false, running: false, inline: true }), 'now');
  assert.equal(modelPick({ same: false, restart: false, running: true, inline: true }), 'defer-option');
});

test('跨来源：输入框里不弹框，发送时再切；没有内嵌条的地方保留确认框', () => {
  assert.equal(modelPick({ same: false, restart: true, running: false, inline: true }), 'defer-restart');
  assert.equal(modelPick({ same: false, restart: true, running: false, inline: false }), 'confirm-restart');
});

test('没有内嵌条的地方，同来源照旧立刻切', () => {
  assert.equal(modelPick({ same: false, restart: false, running: true, inline: false }), 'now');
});

test('按会话记账，互不影响', () => {
  setDeferredModel('s1', { kind: 'restart', model: 'm2', original: 'm1', label: 'M2' });
  setDeferredModel('s2', { kind: 'option', optionId: 'model', model: 'b', label: 'B' });
  assert.equal(deferredModel('s1')?.model, 'm2');
  assert.equal(deferredModel('s2')?.kind, 'option');
  setDeferredModel('s1', null);
  assert.equal(deferredModel('s1'), undefined);
  assert.equal(deferredModel('s2')?.model, 'b');
  setDeferredModel('s2', null);
});

test('OpenCode draft is intent rather than a current-model observation', async () => {
  const { pickerModelDisplay, promptModelSelection, switchBlocksPrompt } = await import('./model-choice.ts');
  assert.deepEqual(pickerModelDisplay('old/model', '', (v) => v, true), { title: 'old/model', short: 'model', status: '当前模型' });
  assert.equal(pickerModelDisplay('', '', (v) => v, false, 'startup/model').status, '启动设置，未确认');
  assert.deepEqual(pickerModelDisplay('old/model', 'new/model', (v) => v, true), { title: 'new/model', short: 'model', status: '已选模型（随消息发送）' });
  assert.equal(pickerModelDisplay('old/model', undefined, (v) => v, true).status, '当前模型');
  assert.deepEqual(promptModelSelection('opencode', { agentId: 'opencode', model: 'new/model' }), { agentId: 'opencode', model: 'new/model' });
  assert.equal(promptModelSelection('other', { agentId: 'opencode', model: 'new/model' }), undefined);
  assert.equal(promptModelSelection('opencode', { agentId: 'other', model: 'new/model' }), undefined);
  assert.equal(promptModelSelection('opencode', undefined), undefined);
  assert.equal(switchBlocksPrompt('opencode', true, undefined), false);
  assert.equal(switchBlocksPrompt('opencode', true, { state: 'unknown' }), false);
  assert.equal(switchBlocksPrompt('opencode', true, { state: 'unknown', target: 'x' }), true);
  assert.equal(switchBlocksPrompt('opencode', true, { state: 'restarting' }), true);
  const selected = { agentId: 'opencode', model: 'provider/B' };
  assert.equal(switchBlocksPrompt('opencode', true, { state: 'switching', target: 'provider/A' }, selected), true);
  assert.equal(switchBlocksPrompt('opencode', true, { state: 'switching', target: 'provider/A', deliveryOwned: true }, selected), false);
  assert.equal(switchBlocksPrompt('opencode', true, { state: 'restarting', deliveryOwned: true }, selected), false);
  assert.equal(switchBlocksPrompt('opencode', true, { state: 'restarting', deliveryOwned: true, writing: true }, selected), true);
  assert.equal(switchBlocksPrompt('opencode', true, { state: 'unknown', target: 'provider/A', deliveryOwned: true }, selected), true);
  assert.equal(switchBlocksPrompt('opencode', true, { state: 'switching', deliveryOwned: true }), true);
  assert.equal(switchBlocksPrompt('other', true, undefined), true);
});
