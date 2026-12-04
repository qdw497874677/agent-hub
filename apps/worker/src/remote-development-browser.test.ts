import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket, WebSocketServer } from 'ws';
import { createRemoteDevelopmentBrowser, developmentBrowserStreamUrl } from './remote-development-browser.ts';
import type { DevelopmentBrowserEvent } from '@agent-hub/contract';

const credential = 'ahw_individual';
test('remote browser permits only trusted Worker origins and individual credentials', () => {
  assert.equal(developmentBrowserStreamUrl('wss://hub.example/worker?secret=ignored', credential, ''), 'wss://hub.example/worker/browser-stream');
  assert.equal(developmentBrowserStreamUrl('ws://127.0.0.1:7878/worker', credential, ''), 'ws://127.0.0.1:7878/worker/browser-stream');
  assert.equal(developmentBrowserStreamUrl('ws://[::1]:7878/worker', credential, ''), 'ws://[::1]:7878/worker/browser-stream');
  for (const url of ['ws://localhost/worker', 'ws://127.1/worker', 'ws://0x7f000001/worker', 'ws://192.168.1.2/worker', 'http://127.0.0.1/worker', 'wss://user:password@hub/worker']) assert.equal(developmentBrowserStreamUrl(url, credential, ''), undefined);
  assert.equal(developmentBrowserStreamUrl('wss://hub/worker', '', ''), undefined);
  assert.equal(developmentBrowserStreamUrl('wss://hub/worker', credential, 'embedded'), undefined);
  assert.equal(developmentBrowserStreamUrl('wss://hub/worker', credential, '', 'shared'), undefined);
  assert.equal(developmentBrowserStreamUrl('wss://hub/worker', 'ahw_pair_code', ''), undefined);
});

test('proof and runtime callbacks cannot cross transport generations', { skip: process.getuid?.() === 0 || process.geteuid?.() === 0 }, async () => {
  const proofs: Array<(value: string | undefined) => void> = [];
  const notifications: Array<(tabId: string, result: { socketPath: string; token: string } | null) => void> = [];
  let stops = 0;
  const browser = createRemoteDevelopmentBrowser('ws://127.0.0.1/worker/browser-stream', {
    prepare: () => new Promise((resolve) => proofs.push(resolve)),
    createRuntime: (_root, notify) => { notifications.push(notify); return { start() {}, close() {}, stop() { stops++; } }; },
  });
  const a: DevelopmentBrowserEvent[] = [], b: DevelopmentBrowserEvent[] = [];
  browser.connected((event) => { a.push(event); return true; });
  browser.disconnected();
  browser.connected((event) => { b.push(event); return true; });
  proofs[0]!('/old'); await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(a, []); assert.deepEqual(b, []);
  proofs[1]!('/new'); await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(b, [{ op: 'ready' }]);
  const tabId = '00000000-0000-4000-8000-000000000001';
  const threadId = '00000000-0000-4000-8000-000000000002';
  browser.command({ op: 'start', tabId, threadId, port: 3000, listenerIdentity: 'a'.repeat(64) });
  browser.disconnected();
  notifications[0]!(tabId, { socketPath: '/secret', token: 'secret' });
  assert.deepEqual(b, [{ op: 'ready' }]);
  assert.equal(stops, 1);
});

test('pending tabs are bounded and cancelled when their generation disconnects', { skip: process.getuid?.() === 0 || process.geteuid?.() === 0 }, async () => {
  let started = 0, stopped = 0;
  let signal: AbortSignal | undefined;
  const events: DevelopmentBrowserEvent[] = [];
  const browser = createRemoteDevelopmentBrowser('ws://127.0.0.1/worker/browser-stream', {
    prepare: async (nextSignal) => { signal = nextSignal; return '/runtime'; },
    createRuntime: () => ({ start() { started++; }, close() {}, stop() { stopped++; } }),
  });
  browser.connected((event) => { events.push(event); return true; });
  await new Promise<void>((resolve) => setImmediate(resolve));
  for (let i = 0; i < 5; i++) {
    browser.command({ op: 'start', tabId: `00000000-0000-4000-8000-00000000000${i}`, threadId: '00000000-0000-4000-8000-000000000010', port: 3000, listenerIdentity: 'a'.repeat(64) });
  }
  assert.equal(started, 4);
  assert.deepEqual(events.at(-1), { op: 'failed', tabId: '00000000-0000-4000-8000-000000000004' });
  browser.disconnected();
  assert.equal(stopped, 1);
  // Active startup has finished; pending preparations are aborted in the next test.
  assert.equal(signal?.aborted, false);
});

test('published failure invalidates tab and makes its slot reusable', { skip: process.getuid?.() === 0 || process.geteuid?.() === 0 }, async () => {
  let notify!: (tabId: string, result: { socketPath: string; token: string } | null) => void;
  let observePublishedFailure = false, starts = 0;
  const events: DevelopmentBrowserEvent[] = [];
  const browser = createRemoteDevelopmentBrowser('ws://127.0.0.1/worker/browser-stream', {
    prepare: async () => '/runtime',
    createRuntime: (_root, next, enabled) => { notify = next; observePublishedFailure = enabled === true; return { start() { starts++; }, close() {}, stop() {} }; },
  });
  browser.connected(event => { events.push(event); return true; });
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(observePublishedFailure, true);
  const tabId = '00000000-0000-4000-8000-000000000001';
  const start = { op: 'start' as const, tabId, threadId: '00000000-0000-4000-8000-000000000002', port: 3000, listenerIdentity: 'a'.repeat(64) };
  browser.command(start);
  notify(tabId, { socketPath: '/not-used', token: 'secret' });
  notify(tabId, null);
  assert.deepEqual(events, [{ op: 'ready' }, { op: 'started', tabId }, { op: 'failed', tabId }]);
  browser.command(start); assert.equal(starts, 2);
  browser.command({ op: 'close', tabId });
  browser.disconnected();
  assert.equal(events.length, 3);
});

test('disconnect aborts in-flight runtime preparation', { skip: process.getuid?.() === 0 || process.geteuid?.() === 0 }, () => {
  let signal: AbortSignal | undefined;
  const browser = createRemoteDevelopmentBrowser('ws://127.0.0.1/worker/browser-stream', {
    prepare: (nextSignal) => { signal = nextSignal; return new Promise(() => {}); },
  });
  browser.connected(() => true);
  browser.disconnected();
  assert.equal(signal?.aborted, true);
});

test('shared process provisioning survives reconnect and only the current generation probes', { skip: process.getuid?.() === 0 || process.geteuid?.() === 0 }, async () => {
  let complete!: () => void;
  const provision = new Promise<void>((resolve) => { complete = resolve; });
  let probes = 0;
  const browser = createRemoteDevelopmentBrowser('ws://127.0.0.1/worker/browser-stream', {
    provision,
    prepare: async () => { probes++; return '/runtime'; },
    createRuntime: () => ({ start() {}, close() {}, stop() {} }),
  });
  const old: DevelopmentBrowserEvent[] = [], current: DevelopmentBrowserEvent[] = [];
  browser.connected((event) => { old.push(event); return true; });
  browser.disconnected();
  browser.connected((event) => { current.push(event); return true; });
  assert.equal(probes, 0);
  complete();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(probes, 1);
  assert.deepEqual(old, []);
  assert.deepEqual(current, [{ op: 'ready' }]);
  browser.disconnected();
});

test('stream holds first local frame until Hub upgrade, prevents concurrent duplicate ticket, and closes sockets', { skip: process.getuid?.() === 0 || process.geteuid?.() === 0, timeout: 10000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ahbr-'));
  const socketPath = join(dir, 'host.sock');
  const localServer = createServer();
  const localWss = new WebSocketServer({ noServer: true });
  const remoteServer = createServer();
  const remoteWss = new WebSocketServer({ noServer: true });
  const localPeers = new Set<WebSocket>(), remotePeers = new Set<WebSocket>();
  let localConnections = 0;
  let resumeUpgrade: (() => void) | undefined;
  let acceptedUpgrade!: () => void;
  const upgradeSeen = new Promise<void>((resolve) => { acceptedUpgrade = resolve; });
  const ticket = 'b'.repeat(64);
  localServer.on('upgrade', (request, socket, head) => {
    assert.equal(request.headers.authorization, 'Bearer local-secret');
    assert.match(request.url!, /threadId=00000000-0000-4000-8000-000000000002/);
    localWss.handleUpgrade(request, socket, head, (ws) => {
      localConnections++; localPeers.add(ws); ws.once('close', () => localPeers.delete(ws));
      ws.send('first-frame');
    });
  });
  remoteServer.on('upgrade', (request, socket, head) => {
    assert.equal(request.url, '/worker/browser-stream');
    assert.equal(request.headers.authorization, `Bearer ${ticket}`);
    assert.equal(request.headers.origin, undefined);
    assert.equal(request.headers.cookie, undefined);
    resumeUpgrade = () => remoteWss.handleUpgrade(request, socket, head, (ws) => {
      remotePeers.add(ws); ws.once('close', () => remotePeers.delete(ws));
      remoteWss.emit('connection', ws, request);
    });
    acceptedUpgrade();
  });
  await new Promise<void>((resolve) => localServer.listen(socketPath, resolve));
  await new Promise<void>((resolve) => remoteServer.listen(0, '127.0.0.1', resolve));
  const address = remoteServer.address();
  assert.ok(address && typeof address !== 'string');
  const browser = createRemoteDevelopmentBrowser(`ws://127.0.0.1:${address.port}/worker/browser-stream`, {
    prepare: async () => '/runtime',
    createRuntime: (_root, notify) => ({ start({ tabId }) { notify(tabId, { socketPath, token: 'local-secret' }); }, close() {}, stop() {} }),
  });
  try {
    browser.connected(() => true); await new Promise<void>((resolve) => setImmediate(resolve));
    const tabId = '00000000-0000-4000-8000-000000000001';
    browser.command({ op: 'start', tabId, threadId: '00000000-0000-4000-8000-000000000002', port: 3000, listenerIdentity: 'a'.repeat(64) });
    const attach = { op: 'attach' as const, tabId, ticket, interactive: true, maxWidth: 1280, maxHeight: 800 };
    browser.command(attach);
    await upgradeSeen;
    browser.command(attach);
    assert.equal(localConnections, 1);
    const connection = once(remoteWss, 'connection');
    resumeUpgrade!();
    const [peer] = await connection as [WebSocket];
    const [frame] = await once(peer, 'message');
    assert.equal(frame.toString(), 'first-frame');
    const localPeer = [...localPeers][0]!;
    const input = once(localPeer, 'message');
    peer.send('one-input');
    const [message] = await input;
    assert.equal(message.toString(), 'one-input');
    const localClosed = once(localPeer, 'close');
    const remoteClosed = once(peer, 'close');
    peer.terminate();
    await Promise.all([localClosed, remoteClosed]);
    // The mock Hub deliberately accepts the same ticket again to exercise Worker
    // bookkeeping; the real Hub independently enforces single-use tickets.
    const secondUpgrade = once(remoteServer, 'upgrade');
    browser.command(attach);
    await secondUpgrade;
    assert.equal(localConnections, 2);
    const secondConnection = once(remoteWss, 'connection');
    resumeUpgrade!();
    const [secondPeer] = await secondConnection as [WebSocket];
    const secondLocal = [...localPeers][0]!;
    const secondLocalClosed = once(secondLocal, 'close');
    const secondRemoteClosed = once(secondPeer, 'close');
    browser.disconnected();
    await Promise.all([secondLocalClosed, secondRemoteClosed]);
  } finally {
    browser.disconnected();
    for (const peer of [...localPeers, ...remotePeers]) peer.terminate();
    localWss.close(); remoteWss.close();
    await Promise.all([new Promise<void>((resolve) => localServer.close(() => resolve())), new Promise<void>((resolve) => remoteServer.close(() => resolve()))]);
    await rm(dir, { recursive: true, force: true });
  }
});
