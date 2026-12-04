import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createDevelopmentBrowserBridge, type DevelopmentBrowserPort } from './development-browser-bridge.ts';
import type { Principal } from '@agent-hub/domain';
import type { DevelopmentServiceSelection } from './development-services.ts';

const selection: DevelopmentServiceSelection = { id: 'service', name: 'dev', port: 1234, workerId: 'worker', workspaceId: 'ws', root: '/repo', cwd: '/repo', listenerIdentity: 'listener', openable: true };
const actor = { user: { id: 'alice', disabledAt: null, deletedAt: null, emailVerifiedAt: 1 } } as Principal;
const deferred = <T>() => { let resolve!: (value: T) => void; const promise = new Promise<T>((r) => { resolve = r; }); return { promise, resolve }; };
function fixture(overrides: Partial<DevelopmentBrowserPort> = {}, opts: { timeoutMs?: number; maxTabs?: number; maxPerUser?: number } = {}) {
  let loggedIn = true, listener = true, available = true, closed = 0;
  const host = { connect: () => { throw new Error('unused'); }, close: () => { closed++; } };
  const port: DevelopmentBrowserPort = { viewerModule: 'module', available: () => available, start: async () => host, ...overrides };
  const bridge = createDevelopmentBrowserBridge({ port, directory: { selectOpen: async () => listener ? selection : null }, authenticate: async (login) => loggedIn && login === 'login' ? actor : null, hubPort: 7878, ...opts });
  return { bridge, host, port, closed: () => closed, logout: () => { loggedIn = false; }, revoke: () => { listener = false; }, disable: () => { available = false; } };
}

test('creates UUIDs, close is owner-only and idempotent', async () => {
  const f = fixture();
  try {
    const tab = await f.bridge.create(actor, 'login', 'service');
    assert.ok(tab);
    assert.match(tab.tabId, /^[0-9a-f-]{36}$/); assert.match(tab.threadId, /^[0-9a-f-]{36}$/);
    assert.equal(await f.bridge.remove('other', tab.tabId), false);
    assert.equal(await f.bridge.remove('login', tab.tabId), true);
    assert.equal(await f.bridge.remove('login', tab.tabId), true);
    assert.equal(f.closed(), 1);
  } finally { f.bridge.close(); }
});

test('revoked listener or logout during start closes late host', async () => {
  for (const revocation of ['listener', 'logout'] as const) {
    const started = deferred<ReturnType<typeof fixture>['host']>();
    const f = fixture({ start: () => started.promise });
    try {
      const creating = f.bridge.create(actor, 'login', 'service');
      await new Promise((r) => setImmediate(r));
      if (revocation === 'logout') f.logout(); else f.revoke();
      started.resolve(f.host);
      assert.equal(await creating, null);
      assert.equal(f.closed(), 1);
    } finally { f.bridge.close(); }
  }
});

test('pending reservations enforce per-user quota; timeout aborts and closes late start', async () => {
  const started = deferred<ReturnType<typeof fixture>['host']>();
  let signal: AbortSignal | undefined;
  const f = fixture({ start: (input) => { signal = input.signal; return started.promise; } }, { timeoutMs: 20, maxPerUser: 1 });
  try {
    const creating = f.bridge.create(actor, 'login', 'service');
    await new Promise((r) => setImmediate(r));
    assert.equal(await f.bridge.create(actor, 'login', 'service'), null);
    assert.equal(await creating, null);
    assert.equal(signal?.aborted, true);
    assert.equal(await f.bridge.create(actor, 'login', 'service'), null);
    started.resolve(f.host);
    await new Promise((r) => setImmediate(r));
    assert.equal(f.closed(), 1);
  } finally { f.bridge.close(); }
});

test('worker loss closes host and disabled port does not create', async () => {
  const f = fixture();
  try {
    const tab = await f.bridge.create(actor, 'login', 'service'); assert.ok(tab);
    f.bridge.onWorkerGone('worker'); assert.equal(f.closed(), 1);
    f.disable(); assert.equal(await f.bridge.create(actor, 'login', 'service'), null);
  } finally { f.bridge.close(); }
});

test('socket checks identity and blocks navigation; listener revocation blocks in-flight data', async () => {
  const { Duplex } = await import('node:stream');
  const { EventEmitter } = await import('node:events');
  const { WebSocket } = await import('ws');
  class Wire extends Duplex {
    writes: Buffer[] = [];
    _read() {}
    _write(chunk: Buffer, _encoding: BufferEncoding, callback: () => void) { this.writes.push(Buffer.from(chunk)); callback(); }
  }
  class Upstream extends EventEmitter {
    readyState: number = WebSocket.OPEN; bufferedAmount = 0; sent: string[] = [];
    send(data: Buffer) { this.sent.push(data.toString()); }
    terminate() { this.readyState = WebSocket.CLOSED; this.emit('close'); }
  }
  const upstream = new Upstream();
  const port: DevelopmentBrowserPort = { viewerModule: '', available: () => true, start: async () => ({ connect: () => upstream as unknown as import('ws').WebSocket, close() {} }) };
  const bridge = createDevelopmentBrowserBridge({ port, hubPort: 7878, authenticate: async (token) => token === 'good' ? actor : null, directory: { selectOpen: async () => selection } });
  try {
    const tab = await bridge.create(actor, 'good', 'service'); assert.ok(tab);
    const socket = new Wire();
    const request = { url: `/api/development-services/browser-tabs/${tab.tabId}/stream/ws?threadId=${tab.threadId}&tabId=${tab.tabId}&maxWidth=100`, method: 'GET', headers: { host: '127.0.0.1:7878', origin: 'http://127.0.0.1:7878', cookie: 'hub_login=good', upgrade: 'websocket', connection: 'Upgrade', 'sec-websocket-version': '13', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==' } } as import('node:http').IncomingMessage;
    bridge.attach(request, socket, Buffer.alloc(0));
    await new Promise((r) => setImmediate(r));
    assert.match(Buffer.concat(socket.writes).toString(), /^HTTP\/1.1 101/);
    function frame(value: unknown) {
      const payload = Buffer.from(JSON.stringify(value)); const mask = Buffer.from([1, 2, 3, 4]);
      const coded = Buffer.from(payload.map((b, i) => b ^ mask[i % 4]!));
      socket.push(Buffer.concat([Buffer.from([0x81, 0x80 | payload.length]), mask, coded]));
    }
    frame({ type: 'navigate', url: 'http://evil' });
    frame({ type: 'text', text: 'hello' });
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(upstream.sent.map((s) => JSON.parse(s).type), ['text']);
    const beforeEvents = socket.writes.length;
    for (const type of ['fileChooser', 'fileChooserClosed', 'download', 'clipboard', 'popup']) upstream.emit('message', Buffer.from(JSON.stringify({ type, text: 'secret' })), false);
    await new Promise((r) => setImmediate(r));
    assert.equal(socket.writes.length, beforeEvents);
    upstream.emit('message', Buffer.from([1, 2, 3]), true);
    await new Promise((r) => setImmediate(r));
    const afterFrame = socket.writes.length;
    assert.ok(afterFrame > beforeEvents);
    frame({ type: 'ack' });
    await new Promise((r) => setImmediate(r));
    assert.equal(JSON.parse(upstream.sent.at(-1)!).type, 'ack');
    upstream.emit('message', Buffer.from([4, 5, 6]), true);
    await new Promise((r) => setImmediate(r));
    assert.equal(socket.writes.length, afterFrame);
    await new Promise((r) => setTimeout(r, 510));
    assert.ok(socket.writes.length > afterFrame);
    upstream.emit('message', Buffer.alloc(2 * 1024 * 1024 + 1), true);
    assert.equal(upstream.readyState, WebSocket.CLOSED);
  } finally { bridge.close(); }
});

test('revalidation blocks an input when listener changes in flight', async () => {
  const { Duplex } = await import('node:stream');
  const { EventEmitter } = await import('node:events');
  const { WebSocket } = await import('ws');
  class Wire extends Duplex { writes: Buffer[] = []; _read() {} _write(chunk: Buffer, _encoding: BufferEncoding, callback: () => void) { this.writes.push(Buffer.from(chunk)); callback(); } }
  class Upstream extends EventEmitter { readyState: number = WebSocket.OPEN; bufferedAmount = 0; sent: string[] = []; send(data: Buffer) { this.sent.push(data.toString()); } terminate() { this.readyState = WebSocket.CLOSED; this.emit('close'); } }
  const upstream = new Upstream();
  let gate: ReturnType<typeof deferred<DevelopmentServiceSelection | null>> | null = null;
  const port: DevelopmentBrowserPort = { viewerModule: '', available: () => true, start: async () => ({ connect: () => upstream as unknown as import('ws').WebSocket, close() {} }) };
  const bridge = createDevelopmentBrowserBridge({ port, hubPort: 7878, authenticate: async () => actor, directory: { selectOpen: async () => gate ? gate.promise : selection } });
  try {
    const tab = await bridge.create(actor, 'login', 'service'); assert.ok(tab);
    const socket = new Wire();
    const request = { url: `/api/development-services/browser-tabs/${tab.tabId}/stream/ws?threadId=${tab.threadId}&tabId=${tab.tabId}`, method: 'GET', headers: { host: '127.0.0.1:7878', origin: 'http://127.0.0.1:7878', cookie: 'hub_login=login', upgrade: 'websocket', connection: 'Upgrade', 'sec-websocket-version': '13', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==' } } as import('node:http').IncomingMessage;
    bridge.attach(request, socket, Buffer.alloc(0));
    await new Promise((r) => setImmediate(r));
    const frame = (value: unknown) => { const payload = Buffer.from(JSON.stringify(value)); const mask = Buffer.from([1, 2, 3, 4]); socket.push(Buffer.concat([Buffer.from([0x81, 0x80 | payload.length]), mask, Buffer.from(payload.map((b, i) => b ^ mask[i % 4]!))])); };
    gate = deferred<DevelopmentServiceSelection | null>();
    frame({ type: 'text', text: 'forbidden' });
    await new Promise((r) => setImmediate(r));
    gate.resolve(null);
    await new Promise((r) => setImmediate(r));
    assert.equal(upstream.sent.length, 0);
  } finally { bridge.close(); }
});

test('same account other login is passive and another account cannot attach', async () => {
  const { Duplex } = await import('node:stream');
  const { EventEmitter } = await import('node:events');
  const { WebSocket } = await import('ws');
  class Wire extends Duplex {
    writes: Buffer[] = [];
    _read() {}
    _write(chunk: Buffer, _encoding: BufferEncoding, callback: () => void) { this.writes.push(Buffer.from(chunk)); callback(); }
  }
  class Upstream extends EventEmitter {
    readyState: number = WebSocket.OPEN; bufferedAmount = 0;
    terminate() { this.readyState = WebSocket.CLOSED; this.emit('close'); }
  }
  const flags: boolean[] = [];
  const port: DevelopmentBrowserPort = { viewerModule: '', available: () => true, start: async () => ({ connect: ({ interactive }) => { flags.push(interactive); return new Upstream() as unknown as import('ws').WebSocket; }, close() {} }) };
  const bob = { user: { ...actor.user, id: 'bob' } } as Principal;
  const bridge = createDevelopmentBrowserBridge({ port, hubPort: 7878, authenticate: async (token) => token === 'bob' ? bob : ['one', 'two'].includes(token) ? actor : null, directory: { selectOpen: async () => selection } });
  try {
    const tab = await bridge.create(actor, 'one', 'service'); assert.ok(tab);
    const attach = async (login: string) => {
      const socket = new Wire();
      const request = { url: `/api/development-services/browser-tabs/${tab.tabId}/stream/ws?threadId=${tab.threadId}&tabId=${tab.tabId}`, method: 'GET', headers: { host: '127.0.0.1:7878', origin: 'http://127.0.0.1:7878', cookie: `hub_login=${login}`, upgrade: 'websocket', connection: 'Upgrade', 'sec-websocket-version': '13', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==' } } as import('node:http').IncomingMessage;
      bridge.attach(request, socket, Buffer.alloc(0));
      await new Promise((r) => setImmediate(r));
      return Buffer.concat(socket.writes).toString();
    };
    assert.match(await attach('two'), /^HTTP\/1.1 101/);
    assert.match(await attach('bob'), /^HTTP\/1.1 404/);
    assert.deepEqual(flags, [false]);
  } finally { bridge.close(); }
});

test('idle tabs are reclaimed and explicit revocation closes immediately', async () => {
  const f = fixture({}, { timeoutMs: 2000 });
  try {
    const tab = await f.bridge.create(actor, 'login', 'service'); assert.ok(tab);
    f.bridge.onRevoked(); assert.equal(f.closed(), 1);
  } finally { f.bridge.close(); }
  let closed = 0;
  const port: DevelopmentBrowserPort = { viewerModule: '', available: () => true, start: async () => ({ connect: () => { throw new Error('unused'); }, close() { closed++; } }) };
  const bridge = createDevelopmentBrowserBridge({ port, hubPort: 7878, idleMs: 10, authenticate: async () => actor, directory: { selectOpen: async () => selection } });
  try {
    assert.ok(await bridge.create(actor, 'login', 'service'));
    await new Promise((r) => setTimeout(r, 1100));
    assert.equal(closed, 1);
  } finally { bridge.close(); }
});

test('concurrent controller upgrades reserve before async authorization', async () => {
  const { Duplex } = await import('node:stream');
  const { EventEmitter } = await import('node:events');
  const { WebSocket } = await import('ws');
  class Wire extends Duplex { writes: Buffer[] = []; _read() {} _write(chunk: Buffer, _encoding: BufferEncoding, cb: () => void) { this.writes.push(Buffer.from(chunk)); cb(); } }
  class Upstream extends EventEmitter { readyState = WebSocket.OPEN; bufferedAmount = 0; terminate() { this.emit('close'); } }
  let gate: ReturnType<typeof deferred<DevelopmentServiceSelection | null>> | undefined;
  const port: DevelopmentBrowserPort = { viewerModule: '', available: () => true, start: async () => ({ connect: () => new Upstream() as unknown as import('ws').WebSocket, close() {} }) };
  const bridge = createDevelopmentBrowserBridge({ port, hubPort: 7878, authenticate: async () => actor, directory: { selectOpen: async () => gate ? gate.promise : selection } });
  try {
    const tab = await bridge.create(actor, 'login', 's'); assert.ok(tab);
    gate = deferred();
    const request = { url: `/api/development-services/browser-tabs/${tab.tabId}/stream/ws?threadId=${tab.threadId}&tabId=${tab.tabId}`, method: 'GET', headers: { host: '127.0.0.1:7878', origin: 'http://127.0.0.1:7878', cookie: 'hub_login=login', upgrade: 'websocket', connection: 'Upgrade', 'sec-websocket-version': '13', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==' } } as import('node:http').IncomingMessage;
    const one = new Wire(), two = new Wire();
    bridge.attach(request, one, Buffer.alloc(0)); bridge.attach(request, two, Buffer.alloc(0));
    await new Promise((r) => setImmediate(r));
    assert.match(Buffer.concat(two.writes).toString(), /^HTTP\/1.1 404/);
    gate.resolve(selection);
    await new Promise((r) => setImmediate(r));
    assert.match(Buffer.concat(one.writes).toString(), /^HTTP\/1.1 101/);
  } finally { bridge.close(); }
});

test('async upstream is aborted on client close and late socket is terminated', async () => {
  const { createServer } = await import('node:http');
  const { EventEmitter } = await import('node:events');
  const { WebSocket } = await import('ws');
  class Upstream extends EventEmitter {
    readyState: number = WebSocket.OPEN; bufferedAmount = 0; terminated = false;
    terminate() { this.terminated = true; this.readyState = WebSocket.CLOSED; }
    resume() { throw new Error('late socket must not resume'); }
  }
  const gate = deferred<import('ws').WebSocket>();
  let signal: AbortSignal | undefined;
  const port: DevelopmentBrowserPort = { viewerModule: '', available: () => true, start: async () => ({ connect: (input) => { signal = input.signal; return gate.promise; }, close() {} }) };
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const host = `127.0.0.1:${address.port}`;
  const bridge = createDevelopmentBrowserBridge({ port, hubPort: address.port, authenticate: async () => actor, directory: { selectOpen: async () => selection } });
  server.on('upgrade', (req, socket, head) => bridge.attach(req, socket, head));
  try {
    const tab = await bridge.create(actor, 'login', 'service'); assert.ok(tab);
    const client = new WebSocket(`ws://${host}/api/development-services/browser-tabs/${tab.tabId}/stream/ws?threadId=${tab.threadId}&tabId=${tab.tabId}`, { headers: { origin: `http://${host}`, cookie: 'hub_login=login' } });
    await once(client, 'open');
    const closed = once(client, 'close'); client.close(); await closed;
    assert.equal(signal?.aborted, true);
    const upstream = new Upstream(); gate.resolve(upstream as unknown as import('ws').WebSocket);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(upstream.terminated, true);
  } finally { bridge.close(); await new Promise<void>((resolve, reject) => server.close((e) => e ? reject(e) : resolve())); }
});

test('async upstream remains paused until listeners attach and revocation drops a late result', async () => {
  const { createServer } = await import('node:http');
  const { EventEmitter } = await import('node:events');
  const { WebSocket } = await import('ws');
  class Upstream extends EventEmitter {
    readyState: number = WebSocket.OPEN; bufferedAmount = 0; terminated = false; resumed = false;
    terminate() { this.terminated = true; this.readyState = WebSocket.CLOSED; this.emit('close'); }
    resume() { this.resumed = true; this.emit('message', Buffer.from('initial'), true); }
  }
  const gates = [deferred<import('ws').WebSocket>(), deferred<import('ws').WebSocket>()];
  let count = 0;
  const port: DevelopmentBrowserPort = { viewerModule: '', available: () => true, start: async () => ({ connect: () => gates[count++]!.promise, close() {} }) };
  const server = createServer(); await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const host = `127.0.0.1:${address.port}`;
  let allowed = true;
  const bridge = createDevelopmentBrowserBridge({ port, hubPort: address.port, authenticate: async () => actor, directory: { selectOpen: async () => allowed ? selection : null } });
  server.on('upgrade', (req, socket, head) => bridge.attach(req, socket, head));
  try {
    const tab = await bridge.create(actor, 'login', 'service'); assert.ok(tab);
    const connect = () => new WebSocket(`ws://${host}/api/development-services/browser-tabs/${tab.tabId}/stream/ws?threadId=${tab.threadId}&tabId=${tab.tabId}`, { headers: { origin: `http://${host}`, cookie: 'hub_login=login' } });
    const client = connect(); await once(client, 'open');
    const message = once(client, 'message'); const upstream = new Upstream(); gates[0]!.resolve(upstream as unknown as import('ws').WebSocket);
    assert.equal((await message)[0].toString(), 'initial'); assert.equal(upstream.resumed, true);
    const closed = once(client, 'close'); client.close(); await closed;
    const second = connect(); await once(second, 'open');
    allowed = false;
    const rejected = once(second, 'close'); const late = new Upstream(); gates[1]!.resolve(late as unknown as import('ws').WebSocket);
    await rejected; assert.equal(late.terminated, true); assert.equal(late.resumed, false);
  } finally { bridge.close(); await new Promise<void>((resolve, reject) => server.close((e) => e ? reject(e) : resolve())); }
});

test('real websocket close codes, observer logout and ordered normal input', async () => {
  const { createServer } = await import('node:http');
  const { EventEmitter } = await import('node:events');
  const { WebSocket } = await import('ws');
  class Upstream extends EventEmitter {
    readyState: number = WebSocket.OPEN; bufferedAmount = 0; sent: string[] = [];
    send(data: Buffer | string) { this.sent.push(data.toString()); }
    terminate() { if (this.readyState === WebSocket.CLOSED) return; this.readyState = WebSocket.CLOSED; this.emit('close'); }
  }
  const upstreams: Upstream[] = [];
  let observerValid = true, hostCloses = 0;
  const port: DevelopmentBrowserPort = { viewerModule: '', available: () => true, start: async () => ({ connect: () => { const upstream = new Upstream(); upstreams.push(upstream); return upstream as unknown as import('ws').WebSocket; }, close() { hostCloses++; } }) };
  // The HTTP server is an isolated test socket. Access remains restricted to the configured loopback Host and Origin.
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const host = `127.0.0.1:${address.port}`;
  const bridge = createDevelopmentBrowserBridge({ port, hubPort: address.port, authenticate: async (token) => token === 'owner' || (token === 'observer' && observerValid) ? actor : null, directory: { selectOpen: async () => selection } });
  server.on('upgrade', (request, socket, head) => bridge.attach(request, socket, head));
  const sockets: import('ws').WebSocket[] = [];
  try {
    const tab = await bridge.create(actor, 'owner', 's'); assert.ok(tab);
    const connect = async (login: string) => {
      const ws = new WebSocket(`ws://${host}/api/development-services/browser-tabs/${tab.tabId}/stream/ws?threadId=${tab.threadId}&tabId=${tab.tabId}`, { headers: { origin: `http://${host}`, cookie: `hub_login=${login}` } });
      sockets.push(ws); await once(ws, 'open'); return ws;
    };
    const owner = await connect('owner');
    const observer = await connect('observer');
    const commands = [{ type: 'mouse', action: 'down', x: 1, y: 1 }, { type: 'key', action: 'down', key: 'a' }, { type: 'key', action: 'up', key: 'a' }, { type: 'mouse', action: 'up', x: 1, y: 1 }];
    for (const command of commands) owner.send(JSON.stringify(command));
    await new Promise((r) => setTimeout(r, 160));
    assert.deepEqual(upstreams[0]!.sent.map((s) => JSON.parse(s)), commands);
    const observerClosed = once(observer, 'close');
    let observerFrames = 0;
    observer.on('message', () => { observerFrames++; });
    observerValid = false;
    upstreams[1]!.emit('message', Buffer.from([1, 2, 3]), true);
    const [observerCode] = await observerClosed;
    assert.equal(observerCode, 4401); assert.equal(observerFrames, 0); assert.equal(hostCloses, 0); assert.equal(owner.readyState, WebSocket.OPEN);
    const ownerClosed = once(owner, 'close');
    assert.equal(await bridge.remove('owner', tab.tabId), true);
    const [ownerCode] = await ownerClosed;
    assert.equal(ownerCode, 4404); assert.equal(hostCloses, 1);
  } finally {
    bridge.close();
    for (const socket of sockets) socket.terminate();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test('real websocket delivers sole delayed final frame after viewer ACK; revoked waiter never delivers', async () => {
  const { createServer } = await import('node:http');
  const { EventEmitter } = await import('node:events');
  const { WebSocket } = await import('ws');
  class Upstream extends EventEmitter {
    readyState: number = WebSocket.OPEN; bufferedAmount = 0; sent: string[] = [];
    send(data: Buffer | string) { this.sent.push(data.toString()); }
    terminate() { if (this.readyState !== WebSocket.CLOSED) { this.readyState = WebSocket.CLOSED; this.emit('close'); } }
  }
  const streams: Upstream[] = [];
  const port: DevelopmentBrowserPort = { viewerModule: '', available: () => true, start: async () => ({ connect: () => { const stream = new Upstream(); streams.push(stream); return stream as unknown as import('ws').WebSocket; }, close() {} }) };
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const host = `127.0.0.1:${address.port}`;
  let authorized = true;
  const bridge = createDevelopmentBrowserBridge({ port, hubPort: address.port, authenticate: async () => actor, directory: { selectOpen: async () => authorized ? selection : null } });
  server.on('upgrade', (req, socket, head) => bridge.attach(req, socket, head));
  const sockets: import('ws').WebSocket[] = [];
  try {
    const tab = await bridge.create(actor, 'login', 'service'); assert.ok(tab);
    const connect = async () => {
      const socket = new WebSocket(`ws://${host}/api/development-services/browser-tabs/${tab.tabId}/stream/ws?threadId=${tab.threadId}&tabId=${tab.tabId}`, { headers: { origin: `http://${host}`, cookie: 'hub_login=login' } });
      sockets.push(socket); await once(socket, 'open'); return socket;
    };
    const client = await connect();
    const first = once(client, 'message');
    streams[0]!.emit('message', Buffer.from('first'), true);
    assert.equal((await first)[0].toString(), 'first');
    client.send('{"type":"ack"}');
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(streams[0]!.sent, ['{"type":"ack"}']);
    const final = once(client, 'message');
    streams[0]!.emit('message', Buffer.from('final'), true);
    const [data] = await final;
    assert.equal(data.toString(), 'final');
    assert.deepEqual(streams[0]!.sent, ['{"type":"ack"}']);
    client.send('{"type":"ack"}');
    await new Promise((r) => setTimeout(r, 20));
    const closed = once(client, 'close');
    let afterRevoke = 0;
    client.on('message', () => { afterRevoke++; });
    streams[0]!.emit('message', Buffer.from('must not escape'), true);
    authorized = false;
    assert.equal((await closed)[0], 4401);
    assert.equal(afterRevoke, 0);
  } finally {
    bridge.close();
    for (const socket of sockets) socket.terminate();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test('real websocket batches 60Hz movement and ordered input, without replay after revocation or disconnect', async () => {
  const { createServer } = await import('node:http');
  const { EventEmitter } = await import('node:events');
  const { WebSocket } = await import('ws');
  class Upstream extends EventEmitter {
    readyState: number = WebSocket.OPEN; bufferedAmount = 0; sent: string[] = [];
    send(data: Buffer | string) { this.sent.push(data.toString()); }
    terminate() { if (this.readyState !== WebSocket.CLOSED) { this.readyState = WebSocket.CLOSED; this.emit('close'); } }
  }
  const streams: Upstream[] = [];
  const port: DevelopmentBrowserPort = { viewerModule: '', available: () => true, start: async () => ({ connect: () => { const stream = new Upstream(); streams.push(stream); return stream as unknown as import('ws').WebSocket; }, close() {} }) };
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const host = `127.0.0.1:${address.port}`;
  let gate: ReturnType<typeof deferred<DevelopmentServiceSelection | null>> | null = null;
  let checks = 0;
  const bridge = createDevelopmentBrowserBridge({ port, hubPort: address.port, authenticate: async (login) => ['owner', 'observer'].includes(login) ? actor : null, directory: { selectOpen: async () => { checks++; return gate ? gate.promise : selection; } } });
  server.on('upgrade', (req, socket, head) => bridge.attach(req, socket, head));
  const sockets: import('ws').WebSocket[] = [];
  try {
    const tab = await bridge.create(actor, 'owner', 'service'); assert.ok(tab);
    const connect = async (login: string) => {
      const ws = new WebSocket(`ws://${host}/api/development-services/browser-tabs/${tab.tabId}/stream/ws?threadId=${tab.threadId}&tabId=${tab.tabId}`, { headers: { origin: `http://${host}`, cookie: `hub_login=${login}` } });
      sockets.push(ws); await once(ws, 'open'); return ws;
    };
    let owner = await connect('owner');
    const observer = await connect('observer');
    observer.send(JSON.stringify({ type: 'text', text: 'forbidden' }));
    const startChecks = checks;
    const semantic = [
      { type: 'mouse', action: 'down', x: 1, y: 1 },
      ...Array.from({ length: 10 }, (_, i) => ({ type: 'text', text: String(i) })),
      { type: 'mouse', action: 'up', x: 1, y: 1 },
    ];
    for (const item of semantic) owner.send(JSON.stringify(item));
    for (let i = 0; i < 60; i++) {
      owner.send(JSON.stringify({ type: 'mouse', action: 'move', button: 'none', buttons: 0, modifiers: 0, x: i, y: 0 }));
      await new Promise((r) => setTimeout(r, 16));
    }
    await new Promise((r) => setTimeout(r, 200));
    const received = streams[0]!.sent.map((raw) => JSON.parse(raw) as { type: string; action?: string; x?: number });
    assert.deepEqual(received.filter((item) => item.type !== 'mouse' || item.action !== 'move'), semantic);
    assert.equal(received.filter((item) => item.action === 'move').at(-1)?.x, 59);
    assert.ok(received.filter((item) => item.action === 'move').length < 20);
    assert.ok(checks - startChecks < 16, `unexpected checks: ${checks - startChecks}`);
    assert.deepEqual(streams[1]!.sent, []);
    assert.equal(owner.readyState, WebSocket.OPEN);

    gate = deferred();
    owner.send(JSON.stringify({ type: 'text', text: 'revoked' }));
    await new Promise((r) => setTimeout(r, 150));
    const ownerClosed = once(owner, 'close');
    bridge.onRevoked();
    gate.resolve(selection); gate = null;
    assert.equal((await ownerClosed)[0], 4401);
    assert.equal(streams[0]!.sent.some((s) => s.includes('revoked')), false);

    const tab2 = await bridge.create(actor, 'owner', 'service'); assert.ok(tab2);
    owner = new WebSocket(`ws://${host}/api/development-services/browser-tabs/${tab2.tabId}/stream/ws?threadId=${tab2.threadId}&tabId=${tab2.tabId}`, { headers: { origin: `http://${host}`, cookie: 'hub_login=owner' } });
    sockets.push(owner); await once(owner, 'open');
    gate = deferred();
    owner.send(JSON.stringify({ type: 'text', text: 'disconnected' }));
    await new Promise((r) => setTimeout(r, 50));
    const gone = once(owner, 'close'); owner.close(); await gone;
    gate.resolve(selection); gate = null;
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(streams[2]!.sent.some((s) => s.includes('disconnected')), false);
  } finally {
    bridge.close(); for (const socket of sockets) socket.terminate();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});
