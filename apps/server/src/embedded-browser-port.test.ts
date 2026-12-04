import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { once } from 'node:events';
import { test } from 'node:test';
import { WebSocketServer } from 'ws';
import type { Principal } from '@agent-hub/domain';
import { createEmbeddedBrowserPort } from './embedded-browser-port.ts';

const selection = { id: 'service', name: 'Test page', port: 5001, workspaceId: 'ws', workerId: 'local', root: '/test', cwd: '/test', listenerIdentity: 'opaque', openable: true };
function child() {
  return Object.assign(new EventEmitter(), {
    connected: true, sent: [] as unknown[],
    send(value: unknown, cb: (err: Error | null) => void) { this.sent.push(value); cb(null); },
  });
}
test('only the current spawned Worker can finish its start; destruction cancels outstanding requests', async () => {
  const lost: string[] = [];
  const { port, bind, ready } = createEmbeddedBrowserPort(new Uint8Array(), id => lost.push(id));
  const a = child(), b = child();
  const start = (signal: AbortSignal) => port.start({ tabId: 'tab', threadId: 'thread', actor: {} as Principal, login: 'not forwarded', selection, signal });
  bind(a as unknown as ChildProcess);
  assert.equal(port.available(selection), false);
  assert.equal(ready('local'), false);
  a.emit('message', { type: 'browser.ready', workerId: 'local' });
  assert.equal(port.available(selection), true);
  assert.equal(ready('local'), true);
  assert.equal(ready('remote'), false);
  assert.equal(port.available({ ...selection, workerId: 'remote' }), false);
  const failed = assert.rejects(start(new AbortController().signal), /did not start/);
  assert.deepEqual(a.sent[0], { type: 'browser.start', tabId: 'tab', threadId: 'thread', port: 5001, listenerIdentity: 'opaque' });
  bind(b as unknown as ChildProcess);
  await failed;
  assert.deepEqual(lost, ['local']);
  a.emit('message', { type: 'browser.started', tabId: 'tab', socketPath: '/ignored.sock', token: 'a'.repeat(32) });
  assert.equal(port.available(selection), false);
  assert.equal(ready('local'), false);
  b.emit('message', { type: 'browser.ready', workerId: 'local' });
  const ac = new AbortController();
  const aborted = assert.rejects(start(ac.signal), /did not start/);
  ac.abort(); await aborted;
  assert.deepEqual(b.sent.at(-1), { type: 'browser.close', tabId: 'tab' });
});

test('Hub opens only the child-reported private socket; creator cookie never leaves the Hub', async () => {
  const root = await mkdtemp('/var/tmp/ah-port-');
  const socketPath = join(root, 'host.sock');
  const server = createServer();
  const ws = new WebSocketServer({ server });
  const { port, bind } = createEmbeddedBrowserPort(new Uint8Array(), () => {});
  try {
    server.listen(socketPath); await once(server, 'listening');
    const a = child(); bind(a as unknown as ChildProcess);
    a.emit('message', { type: 'browser.ready', workerId: 'local' });
    const started = port.start({ tabId: 't', threadId: 'r', actor: {} as Principal, login: 'private-login', selection, signal: new AbortController().signal });
    const token = 'b'.repeat(48);
    a.emit('message', { type: 'browser.started', tabId: 't', socketPath, token });
    const host = await started;
    ws.once('connection', (peer, req) => {
      assert.equal(req.headers.authorization, `Bearer ${token}`);
      assert.equal(req.headers.cookie, undefined);
      const query = new URL(req.url!, 'http://localhost').searchParams;
      assert.equal(query.get('interactive'), 'false'); assert.equal(query.get('tabId'), 't'); assert.equal(query.get('threadId'), 'r');
      peer.send('witness');
    });
    const signal = new AbortController().signal;
    const client = await host.connect({ interactive: false, query: new URLSearchParams('maxWidth=200'), signal });
    const [frame] = await once(client, 'message'); assert.equal(frame.toString(), 'witness');
    const closed = once(client, 'close'); client.close(); await closed;
    host.close(); assert.throws(() => host.connect({ interactive: true, query: new URLSearchParams(), signal }));
    assert.deepEqual(a.sent.at(-1), { type: 'browser.close', tabId: 't' });
  } finally {
    ws.close(); server.close(); await rm(root, { recursive: true, force: true });
  }
});
