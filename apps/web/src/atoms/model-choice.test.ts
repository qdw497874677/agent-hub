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
