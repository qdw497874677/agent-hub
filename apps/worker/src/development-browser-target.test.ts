import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createConnection, createServer, type AddressInfo } from 'node:net';
import { once } from 'node:events';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { scanProcesses } from '@agent-hub/node-gateway';
import { createDevelopmentBrowserTarget } from './development-browser-target.ts';

test('single destination requires a live identity and verifies each accepted connection', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ah-browser-test-'));
  const listener = createServer((socket) => socket.on('data', (data) => socket.write(data)));
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const port = (listener.address() as AddressInfo).port;
  const identity = scanProcesses({ roots: [process.cwd()] }).find((item) => item.pid === process.pid)?.listeners?.find((item) => item.port === port)?.identity;
  assert.ok(identity);
  const socketPath = join(dir, 'target.sock');
  await assert.rejects(createDevelopmentBrowserTarget({ socketPath, port, listenerIdentity: 'invalid', onInvalid: () => {} }));
  let invalidated = false;
  const bridge = await createDevelopmentBrowserTarget({ socketPath, port, listenerIdentity: identity, onInvalid: () => { invalidated = true; } });
  try {
    // The guard checks that this UDS is listening and then disconnects without
    // sending data; it must not invalidate the selected development service.
    const probe = createConnection(socketPath);
    await once(probe, 'connect');
    probe.destroy();
    await once(probe, 'close');
    const client = createConnection(socketPath);
    await once(client, 'connect');
    client.write('hello');
    const [reply] = await once(client, 'data');
    assert.equal(reply.toString(), 'hello');
    assert.equal(invalidated, false);
    client.destroy();
    await once(client, 'close');
    await new Promise<void>((resolve) => listener.close(() => resolve()));
    const replacement = createServer();
    replacement.listen(port, '127.0.0.1');
    await once(replacement, 'listening');
    try {
      const denied = createConnection(socketPath);
      denied.on('error', () => {});
      await once(denied, 'close');
      assert.equal(invalidated, true);
    } finally {
      await new Promise<void>((resolve) => replacement.close(() => resolve()));
    }
  } finally {
    bridge.close();
    if (listener.listening) await new Promise<void>((resolve) => listener.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});
