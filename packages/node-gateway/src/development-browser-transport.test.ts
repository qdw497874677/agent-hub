import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocket, WebSocketServer } from 'ws';
import { developmentBrowserCommandSchema, developmentBrowserEventSchema, WORKER_CAPABILITY_DEVELOPMENT_BROWSER_V1 as capability } from '@agent-hub/contract';
import type { DevelopmentBrowserEvent } from '@agent-hub/contract';
import { createServerGateway } from './server-gateway.ts';
import { connectWorkerLink } from './worker-link.ts';

async function until(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 3000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test('browser control contracts are bounded and reject additional fields', () => {
  const tabId = randomUUID(), threadId = randomUUID(), hex = 'a'.repeat(64);
  const start = { op: 'start', tabId, threadId, port: 1024, listenerIdentity: hex };
  const attach = { op: 'attach', tabId, ticket: hex, interactive: true, maxWidth: 4096, maxHeight: 1 };
  for (const value of [start, attach, { op: 'close', tabId }]) assert.equal(developmentBrowserCommandSchema.safeParse(value).success, true);
  for (const value of [{ ...start, port: 1023 }, { ...start, listenerIdentity: 'x' }, { ...start, url: 'https://example.com' }, { ...start, threadId: 'x' }, { ...attach, maxWidth: 4097 }, { ...attach, ticket: 'A'.repeat(64) }, { ...attach, maxHeight: 0 }]) assert.equal(developmentBrowserCommandSchema.safeParse(value).success, false);
  assert.equal(developmentBrowserEventSchema.safeParse({ op: 'ready' }).success, true);
  assert.equal(developmentBrowserEventSchema.safeParse({ op: 'failed', tabId, reason: 'secret' }).success, false);
});

test('gateway fences browser controls by trusted ingress, enrollment, grants, readiness and generation', async () => {
  let trusted = true;
  const events: Array<[string, string, DevelopmentBrowserEvent]> = [];
  const disconnected: string[] = [];
  const gateway = createServerGateway({ token: null, authenticate: async ({ workerId }) => workerId === 'shared' ? { ok: true, via: 'shared', capabilities: ['service', 'files.read'] } : {
    ok: true, via: 'credential', enrollment: { workerId: workerId === 'wrong' ? 'other' : workerId, enrolledBy: 'u', createdAt: 1 }, capabilities: workerId === 'restricted' ? ['service'] : workerId === 'no-service' ? ['files.read'] : ['service', 'files.read']
  }, onHello: () => {}, onEvent: () => {}, onAgentSession: () => {}, onOptions: () => {}, onStatus: () => {}, onWorkerGone: () => {},
  onDevelopmentBrowserEvent: (...args) => events.push(args), onDevelopmentBrowserDisconnected: (_worker, generation) => disconnected.push(generation) },
  { echoMs: 0, developmentBrowserTransport: () => trusted, developmentBrowserAssigned: (workerId) => {
    if (workerId === 'assignment-error') throw new Error('assignment unavailable');
    return workerId !== 'unassigned';
  } });
  const server = createServer();
  server.on('upgrade', (request, socket, head) => gateway.handleUpgrade(request, socket, head));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const sockets: WebSocket[] = [];
  async function connect(workerId: string, opted = true) {
    const ws = new WebSocket(url); sockets.push(ws);
    const frames: any[] = [];
    ws.on('message', (data) => frames.push(JSON.parse(data.toString())));
    await new Promise<void>((resolve) => ws.once('open', resolve));
    ws.send(JSON.stringify({ type: 'hello', workerId, label: workerId, origin: 'remote', agents: [], capabilities: opted ? [capability] : [] }));
    await until(() => frames.some((frame) => frame.kind === 'welcome'));
    return { ws, frames };
  }
  try {
    const old = await connect('old', false), shared = await connect('shared'), wrong = await connect('wrong'), restricted = await connect('restricted'), noService = await connect('no-service');
    trusted = false; const untrusted = await connect('untrusted'); trusted = true;
    const unassigned = await connect('unassigned'), assignmentError = await connect('assignment-error'), good = await connect('good');
    for (const peer of [old, shared, wrong, restricted, noService, untrusted, unassigned, assignmentError]) {
      assert.equal(peer.frames.find((f) => f.kind === 'welcome').accepts.includes(capability), false);
      peer.ws.send(JSON.stringify({ type: capability, event: { op: 'ready' } }));
    }
    assert.equal(good.frames.find((f) => f.kind === 'welcome').accepts.includes(capability), true);
    const tabId = randomUUID();
    good.ws.send(JSON.stringify({ type: capability, event: { op: 'started', tabId } }));
    assert.equal(gateway.developmentBrowserConnection('good'), null);
    good.ws.send(JSON.stringify({ type: capability, event: { op: 'ready' } }));
    await until(() => gateway.developmentBrowserConnection('good') !== null);
    const generation = gateway.developmentBrowserConnection('good')!;
    assert.deepEqual(events, [['good', generation, { op: 'ready' }]]);
    assert.equal(gateway.sendDevelopmentBrowser('good', 'wrong', { op: 'close', tabId }), false);
    assert.equal(gateway.sendDevelopmentBrowser('good', generation, { op: 'close', tabId }), true);
    await until(() => good.frames.some((f) => f.kind === capability));
    const replacement = await connect('good');
    assert.deepEqual(disconnected, [generation]);
    assert.equal(gateway.sendDevelopmentBrowser('good', generation, { op: 'close', tabId }), false);
    assert.equal(gateway.developmentBrowserConnection('good'), null);
    if (good.ws.readyState === WebSocket.OPEN) good.ws.send(JSON.stringify({ type: capability, event: { op: 'failed', tabId } }), () => {});
    replacement.ws.send(JSON.stringify({ type: capability, event: { op: 'ready' } }));
    await until(() => gateway.developmentBrowserConnection('good') !== null);
    assert.notEqual(gateway.developmentBrowserConnection('good'), generation);
    assert.equal(events.length, 2);
    gateway.disconnect('good', 'revoked');
    assert.equal(gateway.developmentBrowserConnection('good'), null);
    assert.equal(disconnected.length, 2);
  } finally {
    for (const socket of sockets) socket.terminate();
    gateway.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

for (const missing of ['ingress', 'assignment'] as const) test(`gateway denies browser negotiation when ${missing} policy is absent`, async () => {
  const gateway = createServerGateway({ token: null, authenticate: async ({ workerId }) => ({ ok: true, via: 'credential', enrollment: { workerId, enrolledBy: 'u', createdAt: 1 }, capabilities: ['service', 'files.read'] }), onHello: () => {}, onEvent: () => {}, onAgentSession: () => {}, onOptions: () => {}, onStatus: () => {}, onWorkerGone: () => {} }, { echoMs: 0, ...(missing === 'ingress' ? { developmentBrowserAssigned: () => true } : { developmentBrowserTransport: () => true }) });
  const server = createServer();
  server.on('upgrade', (request, socket, head) => gateway.handleUpgrade(request, socket, head));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const socket = new WebSocket(`ws://127.0.0.1:${(server.address() as AddressInfo).port}`);
  const frames: any[] = [];
  socket.on('message', (data) => frames.push(JSON.parse(data.toString())));
  try {
    await new Promise<void>((resolve) => socket.once('open', resolve));
    socket.send(JSON.stringify({ type: 'hello', workerId: 'w', label: 'w', origin: 'remote', agents: [], capabilities: [capability] }));
    await until(() => frames.some((frame) => frame.kind === 'welcome'));
    assert.equal(frames.find((frame) => frame.kind === 'welcome').accepts.includes(capability), false);
    socket.send(JSON.stringify({ type: capability, event: { op: 'ready' } }));
    assert.equal(gateway.developmentBrowserConnection('w'), null);
  } finally {
    socket.terminate();
    gateway.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('worker browser send is per socket, unbuffered, and revoked on lost grant or close', async () => {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>((resolve) => wss.once('listening', resolve));
  const peers: WebSocket[] = [], frames: any[] = [];
  wss.on('connection', (ws) => { peers.push(ws); ws.on('message', (data) => frames.push(JSON.parse(data.toString()))); });
  const senders: Array<(event: DevelopmentBrowserEvent) => boolean> = [];
  const commands: unknown[] = [];
  let disconnected = 0;
  const link = connectWorkerLink({ url: `ws://127.0.0.1:${(wss.address() as AddressInfo).port}`, workerId: 'w', label: 'w', token: '', runtimes: [], reconnect: true, initialBackoffMs: 5, maxBackoffMs: 5, heartbeatTimeoutMs: 0,
    developmentBrowser: { connected: (send) => senders.push(send), command: (command) => commands.push(command), disconnected: () => { disconnected++; } } });
  const tabId = randomUUID();
  const welcome = { kind: 'welcome', accepts: [capability], capabilities: ['service', 'files.read'] };
  try {
    await until(() => frames.some((f) => f.type === 'hello'));
    assert.equal(frames[0].capabilities.includes(capability), true);
    peers[0]!.send(JSON.stringify({ kind: capability, command: { op: 'close', tabId } }));
    peers[0]!.send(JSON.stringify(welcome));
    await until(() => senders.length === 1);
    assert.equal(commands.length, 0);
    assert.equal(senders[0]!({ op: 'ready' }), true);
    peers[0]!.send(JSON.stringify({ kind: capability, command: { op: 'close', tabId } }));
    await until(() => commands.length === 1);
    peers[0]!.send(JSON.stringify({ ...welcome, capabilities: ['service'] }));
    await until(() => disconnected === 1);
    assert.equal(senders[0]!({ op: 'ready' }), false);
    peers[0]!.terminate();
    await until(() => peers.length === 2);
    peers[1]!.send(JSON.stringify(welcome));
    await until(() => senders.length === 2);
    assert.equal(senders[0]!({ op: 'ready' }), false);
    assert.equal(senders[1]!({ op: 'ready' }), true);
    await link.close();
    assert.equal(disconnected, 2);
    assert.equal(senders[1]!({ op: 'ready' }), false);
  } finally {
    await link.close();
    for (const peer of peers) peer.terminate();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
  }
});
