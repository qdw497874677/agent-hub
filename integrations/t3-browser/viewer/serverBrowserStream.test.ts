import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPreviewStreamClient } from './serverBrowserStream.ts';

class FakeSocket extends EventTarget {
  static OPEN = 1;
  static instances: FakeSocket[] = [];
  readyState = 1;
  binaryType = '';
  sent: string[] = [];
  constructor(_url: string) { super(); FakeSocket.instances.push(this); }
  send(data: string) { this.sent.push(data); }
  close() { this.readyState = 3; this.dispatchEvent(new Event('close')); }
  message(data: unknown) { this.dispatchEvent(new MessageEvent('message', { data })); }
}

test('stream requires control, drops disconnected input and does not replay after reconnect', async () => {
  const old = globalThis.WebSocket;
  globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;
  FakeSocket.instances = [];
  try {
    const client = createPreviewStreamClient({ access: { wsBase: 'ws://localhost', httpBase: 'http://localhost', query: {}, credentials: true }, threadId: 'session', tabId: 'tab', maxWidth: 390, maxHeight: 800 }, { onFrame() {}, onViewport() {}, onConnectedChange() {}, onUnauthorized() {} });
    const first = FakeSocket.instances[0]!;
    first.dispatchEvent(new Event('open'));
    const text = { type: 'text', text: 'sensitive' } as const;
    assert.equal(client.send(text), false);
    first.message(JSON.stringify({ type: 'control', canOperate: true, controller: 'you', generation: 1, dialog: null }));
    assert.equal(client.send(text), true);
    assert.equal(first.sent.length, 1);
    first.close();
    assert.equal(client.send(text), false);
    await new Promise(resolve => setTimeout(resolve, 550));
    const second = FakeSocket.instances[1]!;
    second.dispatchEvent(new Event('open'));
    assert.deepEqual(second.sent, []);
    assert.equal(client.send(text), false);
    client.stop();
  } finally { globalThis.WebSocket = old; }
});

test('stopping cancels retry and ignores messages from the old socket', async () => {
  const old = globalThis.WebSocket;
  globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;
  FakeSocket.instances = [];
  try {
    let frames = 0;
    const client = createPreviewStreamClient({ access: { wsBase: 'ws://localhost', httpBase: 'http://localhost', query: {}, credentials: true }, threadId: 'session', tabId: 'tab', maxWidth: 1, maxHeight: 1 }, { onFrame() { frames++; }, onViewport() {}, onConnectedChange() {}, onUnauthorized() {} });
    const socket = FakeSocket.instances[0]!;
    socket.dispatchEvent(new Event('open'));
    socket.close();
    client.stop();
    socket.message(new ArrayBuffer(1));
    await new Promise(resolve => setTimeout(resolve, 550));
    assert.equal(frames, 0);
    assert.equal(FakeSocket.instances.length, 1);
  } finally { globalThis.WebSocket = old; }
});
