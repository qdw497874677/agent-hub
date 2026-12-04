import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { WebSocket } from 'ws';
import type { Principal } from '@agent-hub/domain';
import type { DevelopmentBrowserCommand } from '@agent-hub/contract';
import { browserGrants, BROWSER_STREAM_WORKER_PATH, createRemoteDevelopmentBrowserPort } from './remote-development-browser-port.ts';

test('browser grants require an exact account and Worker pair; malformed configuration grants nothing', () => {
  const pair = { userId: 'alice', workerId: 'w' };
  const granted = browserGrants(JSON.stringify([pair]));
  assert.equal(granted.assigned('w'), true);
  assert.equal(granted.assigned('x'), false);
  assert.equal(granted.allows('alice', 'w'), true);
  assert.equal(granted.allows('bob', 'w'), false);
  assert.equal(granted.allows('alice', 'x'), false);
  for (const bad of ['!', 'null', JSON.stringify([pair, { ...pair, userId: '*' }]), JSON.stringify([pair, { ...pair, extra: true }])]) {
    assert.equal(browserGrants(bad).allows('alice', 'w'), false);
  }
});

test('only one binary return socket can attach to a live tab generation; a replacement never inherits its stream', async () => {
  let generation = 'first', trusted = true;
  const commands: DevelopmentBrowserCommand[] = [];
  const remote = createRemoteDevelopmentBrowserPort(new Uint8Array(), {
    generation: id => id === 'w' ? generation : null,
    trusted: () => trusted,
    send: (_id, _gen, command) => { commands.push(command); return true; },
  });
  const server = createServer();
  server.on('upgrade', (req, socket, head) => remote.attach(req, socket, head));
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address(); assert.ok(addr && typeof addr !== 'string');
  const url = `ws://127.0.0.1:${addr.port}${BROWSER_STREAM_WORKER_PATH}`;
  const tabId = 'tab', signal = new AbortController().signal;
  const start = () => remote.port.start({ tabId, threadId: 'thread', actor: {} as Principal, login: 'not-for-worker', signal,
    selection: { id: 's', name: 's', workerId: 'w', workspaceId: 'ws', root: '/w', cwd: '/w', port: 3333, listenerIdentity: 'a'.repeat(64), openable: true } });
  try {
    const pending = start();
    assert.deepEqual(commands, [{ op: 'start', tabId, threadId: 'thread', port: 3333, listenerIdentity: 'a'.repeat(64) }]);
    remote.event('w', 'first', { op: 'started', tabId });
    const host = await pending;
    const attach = () => host.connect({ interactive: true, query: new URLSearchParams('maxWidth=390'), signal });
    const attached = attach();
    const command = commands.at(-1); assert.ok(command?.op === 'attach');
    assert.equal(command.maxWidth, 390);
    const headers = { authorization: `Bearer ${command.ticket}` };
    async function refused(suffix = '', extra: Record<string, string> = {}) {
      const socket = new WebSocket(url + suffix, { headers: { ...headers, ...extra } });
      await assert.rejects(once(socket, 'open'));
    }
    await refused('?ignored=1'); await refused('', { cookie: 'not-a-worker' });
    trusted = false; await refused(); trusted = true;
    const socket = new WebSocket(url, { headers });
    const [up] = await Promise.all([attached, once(socket, 'open')]);
    assert.equal(up.isPaused, true);
    const received = once(up, 'message');
    socket.send(Buffer.from('first frame')); up.resume();
    assert.equal((await received)[0].toString(), 'first frame');
    await refused(); // already consumed
    const late = Promise.resolve(attach()), rejected = assert.rejects(late);
    const closed = once(socket, 'close');
    generation = 'next';
    assert.equal(host.isCurrent?.(), false);
    remote.disconnected('w', 'first');
    await Promise.all([rejected, closed]);
    assert.equal(commands.filter(c => c.op === 'close').length, 0); // never send old cleanup to new generation
  } finally { remote.close(); await new Promise<void>(resolve => server.close(() => resolve())); }
});
