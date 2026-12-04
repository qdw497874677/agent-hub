import { test } from 'node:test';
import assert from 'node:assert/strict';
import { composerKeyAction, sendKeyHint } from './composer-keys.ts';

const event = (key: string, modifiers: Partial<{ meta: boolean; ctrl: boolean; shift: boolean }> = {}) => ({
  key,
  metaKey: modifiers.meta ?? false,
  ctrlKey: modifiers.ctrl ?? false,
  shiftKey: modifiers.shift ?? false
});

test('⌘/Ctrl + Enter 是发送', () => {
  assert.equal(composerKeyAction(event('Enter', { meta: true })), 'send');
  assert.equal(composerKeyAction(event('Enter', { ctrl: true })), 'send');
});

test('再加 Shift 是发送并新建', () => {
  assert.equal(composerKeyAction(event('Enter', { meta: true, shift: true })), 'send-and-new');
  assert.equal(composerKeyAction(event('Enter', { ctrl: true, shift: true })), 'send-and-new');
});

test('没有修饰键的回车不归这里管（换行还是发送由输入框决定）', () => {
  assert.equal(composerKeyAction(event('Enter')), null);
  assert.equal(composerKeyAction(event('Enter', { shift: true })), null);
});

test('其他键一律不认，哪怕带着修饰键', () => {
  assert.equal(composerKeyAction(event('a', { meta: true })), null);
  assert.equal(composerKeyAction(event('Escape', { ctrl: true, shift: true })), null);
  assert.equal(composerKeyAction(event('Enter', {})), null);
});

test('发送提示按平台写：Mac 是 ⌘↵，其他是 Ctrl+↵', () => {
  assert.equal(sendKeyHint('MacIntel'), '⌘↵ 发送');
  assert.equal(sendKeyHint('macOS'), '⌘↵ 发送');
  assert.equal(sendKeyHint('Linux x86_64'), 'Ctrl+↵ 发送');
  assert.equal(sendKeyHint('Win32'), 'Ctrl+↵ 发送');
  assert.equal(sendKeyHint(''), 'Ctrl+↵ 发送');
});

test('「Enter 发送」：硬件键盘上 Enter 发，Shift/Alt+Enter 换行，触屏回车仍换行', () => {
  assert.equal(composerKeyAction(event('Enter'), 'enter'), 'send');
  assert.equal(composerKeyAction(event('Enter', { shift: true }), 'enter'), null);
  assert.equal(composerKeyAction({ ...event('Enter'), altKey: true }, 'enter'), null);
  assert.equal(composerKeyAction(event('Enter'), 'enter', true), null);
  assert.equal(composerKeyAction(event('Enter', { ctrl: true }), 'enter'), 'send');
  assert.equal(composerKeyAction(event('Enter', { meta: true, shift: true }), 'enter'), 'send-and-new');
  assert.equal(composerKeyAction(event('Enter'), 'mod-enter'), null);
});

test('「Enter 发送」时提示写 ↵', () => {
  assert.equal(sendKeyHint('MacIntel', 'enter'), '↵ 发送');
  assert.equal(sendKeyHint('Linux x86_64', 'mod-enter'), 'Ctrl+↵ 发送');
});
