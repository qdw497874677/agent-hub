import { createConnection, createServer, type Socket } from 'node:net';
import { chmodSync } from 'node:fs';
import { verifyConnectedListener, verifyListenerIdentity } from '@agent-hub/node-gateway';

/** A single-destination bridge. No bytes cross to the listener until its accepted fd is verified. */
export async function createDevelopmentBrowserTarget(options: {
  socketPath: string;
  port: number;
  listenerIdentity: string;
  onInvalid: () => void;
}): Promise<{ close: () => void }> {
  const { socketPath, port, listenerIdentity, onInvalid } = options;
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !verifyListenerIdentity(port, listenerIdentity)) {
    throw new Error('invalid listener identity');
  }
  const sockets = new Set<Socket>();
  let closed = false;
  let invalid = false;
  const invalidate = (): void => {
    if (invalid || closed) return;
    invalid = true;
    close();
    onInvalid();
  };
  const track = (socket: Socket): void => {
    sockets.add(socket);
    socket.on('error', () => socket.destroy());
    socket.on('close', () => sockets.delete(socket));
  };
  const server = createServer({ pauseOnConnect: true }, (incoming) => {
    if (closed || sockets.size >= 128 || !verifyListenerIdentity(port, listenerIdentity)) {
      incoming.destroy();
      if (!closed && !verifyListenerIdentity(port, listenerIdentity)) invalidate();
      return;
    }
    track(incoming);
    const target = createConnection({ host: '127.0.0.1', port });
    target.pause();
    track(target);
    const timer = setTimeout(() => { incoming.destroy(); target.destroy(); }, 3_000);
    incoming.once('close', () => target.destroy());
    target.once('close', () => { clearTimeout(timer); incoming.destroy(); });
    target.once('connect', () => {
      if (incoming.destroyed || target.destroyed) return;
      void verifyConnectedListener(target, port, listenerIdentity).then((valid) => {
        clearTimeout(timer);
        if (closed || incoming.destroyed || target.destroyed) return;
        if (!valid) { incoming.destroy(); target.destroy(); invalidate(); return; }
        incoming.pipe(target);
        target.pipe(incoming);
        incoming.resume();
        target.resume();
      }).catch(() => { if (!closed && !incoming.destroyed && !target.destroyed) { incoming.destroy(); target.destroy(); invalidate(); } });
    });
  });
  function close(): void {
    if (closed) return;
    closed = true;
    for (const socket of sockets) socket.destroy();
    server.close();
  }
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => {
      server.removeListener('error', reject);
      try { chmodSync(socketPath, 0o600); resolve(); }
      catch (error) { close(); reject(error); }
    });
  });
  server.on('error', invalidate);
  return { close };
}
