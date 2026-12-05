import { randomBytes } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import type { DevelopmentBrowserCommand, DevelopmentBrowserEvent } from '@agent-hub/contract';
import type { DevelopmentBrowserPort, DevelopmentBrowserHost } from './development-browser-bridge.ts';

export const BROWSER_STREAM_WORKER_PATH = '/worker/browser-stream';

interface Transport {
  generation(workerId: string): string | null;
  send(workerId: string, generation: string, command: DevelopmentBrowserCommand): boolean;
  trusted(request: IncomingMessage): boolean;
}

// Opt-in by exact account and individually enrolled Worker, in addition to the
// ordinary live workspace/Worker ACLs. Bad configurations grant nobody access.
export function browserGrants(raw: string | null) {
  const grants = new Map<string, Set<string>>();
  const validId = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 256 && v !== '*' && !v.includes('\0');
  try {
    const list: unknown = JSON.parse(raw ?? '[]');
    if (!Array.isArray(list) || list.length > 1024) throw new Error();
    for (const item of list) {
      if (!item || typeof item !== 'object' || Object.keys(item).length !== 2 || !validId(item.userId) || !validId(item.workerId)) throw new Error();
      let users = grants.get(item.workerId);
      if (!users) { users = new Set(); grants.set(item.workerId, users); }
      users.add(item.userId);
    }
  } catch { grants.clear(); }
  return {
    assigned: (workerId: string) => grants.has(workerId),
    allows: (userId: string, workerId: string) => grants.get(workerId)?.has(userId) === true,
  };
}

type Tab = {
  readonly id: string; readonly worker: string; readonly generation: string;
  started(ok: boolean): void;
  close(): void;
};
type Ticket = { tab: Tab; finish(ws?: WebSocket): void };

/** The worker makes an outbound binary socket for each viewer. Its one-use
 * rendezvous secret is delivered only over the selected, authenticated control
 * generation. There is no network address, browser cookie, CDP or UDS in it. */
export function createRemoteDevelopmentBrowserPort(viewerModule: Uint8Array, transport: Transport) {
  const tabs = new Map<string, Tab>();
  const tickets = new Map<string, Ticket>();
  const sockets = new WebSocketServer({ noServer: true, clientTracking: false, maxPayload: 2 * 1024 * 1024, perMessageDeflate: false });
  let stopped = false;
  const current = (t: Tab) => !stopped && tabs.get(t.id) === t && transport.generation(t.worker) === t.generation;
  const send = (t: Tab, cmd: DevelopmentBrowserCommand) => current(t) && transport.send(t.worker, t.generation, cmd);
  const port: DevelopmentBrowserPort = {
    viewerModule,
    available: (s) => !stopped && s.openable && transport.generation(s.workerId) !== null,
    async start({ threadId, tabId, selection, signal }): Promise<DevelopmentBrowserHost> {
      const worker = selection.workerId, generation = transport.generation(worker);
      if (!generation || stopped || !selection.openable || signal.aborted || tabs.has(tabId) || tabs.size >= 16) throw new Error('浏览器宿主不可用');
      const peers = new Set<WebSocket>();
      let resolve!: (ok: boolean) => void;
      const result = new Promise<boolean>(r => { resolve = r; });
      const tab: Tab = { id: tabId, worker, generation, started: resolve, close() {
        if (tabs.get(tabId) !== tab) return;
        send(tab, { op: 'close', tabId });
        tabs.delete(tabId);
        signal.removeEventListener('abort', tab.close);
        for (const pending of tickets.values()) if (pending.tab === tab) pending.finish();
        for (const peer of peers) peer.terminate();
        peers.clear();
        resolve(false);
      } };
      tabs.set(tabId, tab);
      signal.addEventListener('abort', tab.close, { once: true });
      try {
        if (!send(tab, { op: 'start', threadId, tabId, port: selection.port, listenerIdentity: selection.listenerIdentity })
          || !await result || !current(tab)) throw new Error('机器未能启动该服务的浏览器');
      } catch (error) { tab.close(); throw error; }
      return {
        close: tab.close, isCurrent: () => current(tab),
        connect({ interactive, query, signal: peerSignal }) {
          return new Promise<WebSocket>((accept, reject) => {
            if (!current(tab) || peerSignal?.aborted || tickets.size >= 64) return reject(new Error('浏览器连接已失效'));
            const key = randomBytes(32).toString('hex');
            const abort = () => finish();
            const timer = setTimeout(abort, 5000); timer.unref();
            function finish(ws?: WebSocket) {
              if (!tickets.delete(key)) { ws?.terminate(); return; }
              clearTimeout(timer);
              peerSignal?.removeEventListener('abort', abort);
              if (!ws || !current(tab) || peerSignal?.aborted) { ws?.terminate(); reject(new Error('浏览器连接已失效')); return; }
              peers.add(ws);
              ws.once('close', () => peers.delete(ws));
              accept(ws);
            }
            tickets.set(key, { tab, finish });
            peerSignal?.addEventListener('abort', abort, { once: true });
            const dimension = (name: string, fallback: number) => {
              const n = Number(query.get(name));
              return Number.isInteger(n) && n > 0 && n <= 4096 ? n : fallback;
            };
            if (!send(tab, { op: 'attach', tabId, ticket: key, interactive, maxWidth: dimension('maxWidth', 1280), maxHeight: dimension('maxHeight', 800) })) abort();
          });
        },
      };
    },
  };
  return {
    port,
    event(workerId: string, generation: string, event: DevelopmentBrowserEvent) {
      if (event.op === 'ready') return;
      const tab = tabs.get(event.tabId);
      if (!tab || tab.worker !== workerId || tab.generation !== generation || !current(tab)) return;
      if (event.op === 'started') tab.started(true); else tab.close();
    },
    disconnected(workerId: string, generation: string) {
      for (const tab of tabs.values()) if (tab.worker === workerId && tab.generation === generation) tab.close();
    },
    attach(request: IncomingMessage, socket: Duplex, head: Buffer) {
      const reject = () => socket.destroy();
      const header = request.headers.authorization;
      if (stopped || request.url !== BROWSER_STREAM_WORKER_PATH || request.method !== 'GET' ||
          request.headers.origin !== undefined || request.headers.cookie !== undefined || !transport.trusted(request) ||
          typeof header !== 'string' || !/^Bearer [0-9a-f]{64}$/.test(header)) { reject(); return; }
      const pending = tickets.get(header.slice(7));
      if (!pending || !current(pending.tab)) { reject(); return; }
      try {
        sockets.handleUpgrade(request, socket, head, ws => {
          // Do not lose the first frame between the upgrade and the viewer
          // bridge's async continuation. The bridge resumes after wiring.
          ws.on('error', () => ws.terminate());
          ws.pause();
          pending.finish(ws);
        });
      } catch { pending.finish(); reject(); }
    },
    close() {
      for (const tab of tabs.values()) tab.close();
      stopped = true;
      sockets.close();
    },
  };
}
