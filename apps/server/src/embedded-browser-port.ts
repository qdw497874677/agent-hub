import type { ChildProcess } from 'node:child_process';
import { connect } from 'node:net';
import { isAbsolute } from 'node:path';
import { WebSocket } from 'ws';
import type { DevelopmentBrowserHost, DevelopmentBrowserPort } from './development-browser-bridge.ts';

/** Private parent/child channel. A gateway hello, hostname or "local" label is not
 * evidence that a service runs inside this Worker's process realm. */
export function createEmbeddedBrowserPort(viewerModule: Uint8Array, onGone: (workerId: string) => void) {
  type Waiting = { finish(result: { socketPath: string; token: string } | null): void };
  type Worker = { child: ChildProcess; workerId: string | null; waiting: Map<string, Waiting> };
  let current: Worker | undefined;
  const send = (worker: Worker, msg: Record<string, string | number>, onError?: () => void) => {
    try {
      if (!worker.child.connected) { onError?.(); return; }
      worker.child.send(msg, (error) => { if (error) onError?.(); });
    } catch { onError?.(); }
  };
  function forget(worker: Worker) {
    if (current !== worker) return;
    current = undefined;
    for (const pending of worker.waiting.values()) pending.finish(null);
    if (worker.workerId) onGone(worker.workerId);
  }
  function bind(child: ChildProcess) {
    if (current) forget(current);
    const worker: Worker = { child, workerId: null, waiting: new Map() };
    current = worker;
    child.once('disconnect', () => forget(worker));
    child.once('exit', () => forget(worker));
    child.on('message', (msg: unknown) => {
      if (current !== worker || !msg || typeof msg !== 'object') return;
      const data = msg as Record<string, unknown>;
      if (data.type === 'browser.ready') {
        if (typeof data.workerId === 'string' && data.workerId && data.workerId.length <= 256 && !worker.workerId) worker.workerId = data.workerId;
        return;
      }
      if (typeof data.tabId !== 'string' || !['browser.failed', 'browser.started'].includes(String(data.type))) return;
      const pending = worker.waiting.get(data.tabId);
      if (!pending) return;
      const valid = data.type === 'browser.started' && typeof data.socketPath === 'string' && isAbsolute(data.socketPath)
        && !data.socketPath.includes('\0') && Buffer.byteLength(data.socketPath) < 108
        && typeof data.token === 'string' && /^[A-Za-z0-9_-]{32,256}$/.test(data.token);
      pending.finish(valid ? { socketPath: data.socketPath as string, token: data.token as string } : null);
    });
  }
  const port: DevelopmentBrowserPort = {
    viewerModule,
    available: (selection) => !!current?.child.connected && current.workerId === selection.workerId && selection.openable,
    async start({ threadId, tabId, selection, signal }): Promise<DevelopmentBrowserHost> {
      const worker = current;
      if (!worker || !port.available(selection) || signal.aborted || worker.waiting.has(tabId)) throw new Error('Browser Worker unavailable');
      const close = () => send(worker, { type: 'browser.close', tabId });
      const result = await new Promise<{ socketPath: string; token: string } | null>((resolve) => {
        const abort = () => finish(null);
        const finish = (value: { socketPath: string; token: string } | null) => {
          signal.removeEventListener('abort', abort);
          worker.waiting.delete(tabId);
          resolve(value);
        };
        worker.waiting.set(tabId, { finish });
        signal.addEventListener('abort', abort, { once: true });
        send(worker, { type: 'browser.start', threadId, tabId, port: selection.port, listenerIdentity: selection.listenerIdentity }, abort);
      });
      if (!result || current !== worker || signal.aborted) { close(); throw new Error('Browser host did not start'); }
      let closed = false;
      return {
        close() { if (!closed) { closed = true; close(); } },
        connect({ interactive, query }) {
          if (closed || current !== worker || signal.aborted) throw new Error('Browser tab closed');
          const params = new URLSearchParams(query);
          params.set('threadId', threadId);
          params.set('tabId', tabId);
          params.set('interactive', String(interactive));
          // Only an authenticated response from our spawned child supplies this private
          // UDS; never use the URL, host, cookies or credentials from an incoming upgrade.
          return new WebSocket(`ws://localhost/api/preview-stream/ws?${params}`, {
            createConnection: () => connect({ path: result.socketPath }),
            headers: { Authorization: `Bearer ${result.token}` },
            maxPayload: 4 * 1024 * 1024, handshakeTimeout: 5000, perMessageDeflate: false, followRedirects: false,
          });
        },
      };
    },
  };
  return { port, bind, ready: (workerId: string) => !!current?.child.connected && current.workerId === workerId };
}
