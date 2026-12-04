import { randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import type { Principal } from '@agent-hub/domain';
import { isEmailVerified } from '@agent-hub/domain';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import type { DevelopmentServiceSelection, createDevelopmentServices } from './development-services.ts';
import { loginTokenOf } from './terminal-bridge.ts';
import type { DevelopmentBrowserIngress } from './development-browser-ingress.ts';

export interface DevelopmentBrowserPort {
  readonly viewerModule: string | Uint8Array;
  available(selection: DevelopmentServiceSelection): boolean;
  start(input: { threadId: string; tabId: string; selection: DevelopmentServiceSelection; login: string; actor: Principal; signal: AbortSignal }): Promise<DevelopmentBrowserHost>;
}
export interface DevelopmentBrowserHost {
  connect(input: { interactive: boolean; query: URLSearchParams; signal: AbortSignal }): WebSocket | Promise<WebSocket>;
  isCurrent?(): boolean;
  close(): void;
}
export interface DevelopmentBrowserOptions {
  readonly port: DevelopmentBrowserPort;
  readonly directory: Pick<ReturnType<typeof createDevelopmentServices>, 'selectOpen'>;
  readonly authenticate: (token: string) => Promise<Principal | null>;
  readonly hubPort: number;
  readonly ingress?: DevelopmentBrowserIngress;
  readonly timeoutMs?: number;
  readonly maxTabs?: number;
  readonly maxPerUser?: number;
  readonly idleMs?: number;
  readonly frameIntervalMs?: number;
}
type Tab = { tabId: string; threadId: string; selection: DevelopmentServiceSelection; userId: string; login: string; abort: AbortController; host: DevelopmentBrowserHost | null; closed: boolean; ready: boolean; idleSince: number; reservations: number; controllerReserved: boolean; peers: Set<Peer> };
type InputFrame = { data: Buffer; move: boolean };
type Peer = { client: WebSocket; upstream: WebSocket; tab: Tab; login: string; interactive: boolean; queue: Promise<void>; bytes: number; closed: boolean; frameBusy: boolean; pendingFrame: RawData | null; frameTimer: ReturnType<typeof setTimeout> | null; awaitingAck: boolean; nextFrame: number; inputs: InputFrame[]; inputBatch: InputFrame[]; inputBytes: number; inputBusy: boolean; inputTimer: ReturnType<typeof setTimeout> | null; inputNext: number; ingressAt: number; ingressCount: number; ingressBytes: number };
const path = /^\/api\/development-services\/browser-tabs\/([0-9a-f-]+)\/stream\/ws$/;
const validPrincipal = (p: Principal | null): p is Principal => !!p && p.via === undefined && !!p.user.id && p.user.disabledAt === null && p.user.deletedAt === null && isEmailVerified(p.user);
const equalSelection = (a: DevelopmentServiceSelection, b: DevelopmentServiceSelection) => a.id === b.id && a.workerId === b.workerId && a.workspaceId === b.workspaceId && a.root === b.root && a.cwd === b.cwd && a.port === b.port && a.listenerIdentity === b.listenerIdentity && b.openable;

export function createDevelopmentBrowserBridge(options: DevelopmentBrowserOptions) {
  const tabs = new Map<string, Tab>();
  const tombstones = new Map<string, { userId: string; login: string }>();
  const pending = new Set<Tab>();
  const wss = new WebSocketServer({ noServer: true, maxPayload: 128 * 1024 });
  let stopped = false;
  const available = (selection: DevelopmentServiceSelection) => { try { return !stopped && selection.openable && options.port.available(selection) === true; } catch { return false; } };
  const dropPeer = (peer: Peer, code?: 4401 | 4404) => {
    if (peer.closed) return;
    peer.closed = true;
    if (peer.frameTimer) clearTimeout(peer.frameTimer);
    peer.frameTimer = null;
    peer.pendingFrame = null;
    if (peer.inputTimer) clearTimeout(peer.inputTimer);
    peer.inputTimer = null;
    peer.inputs = [];
    peer.inputBatch = [];
    peer.inputBytes = 0;
    peer.tab.peers.delete(peer);
    if (peer.interactive) peer.tab.controllerReserved = false;
    if (!peer.tab.peers.size && !peer.tab.reservations) peer.tab.idleSince = Date.now();
    if (code && peer.client.readyState === WebSocket.OPEN) {
      try {
        peer.client.close(code);
        const deadline = setTimeout(() => { try { peer.client.terminate(); } catch {} }, 1000);
        deadline.unref();
        peer.client.once('close', () => clearTimeout(deadline));
      } catch { try { peer.client.terminate(); } catch {} }
    } else { try { peer.client.terminate(); } catch { /* already gone */ } }
    try { peer.upstream.terminate(); } catch { /* already gone */ }
  };
  const closeTab = (tab: Tab, code: 4401 | 4404 = 4404) => {
    if (tab.closed) return;
    tab.closed = true;
    tab.abort.abort();
    tabs.delete(tab.tabId);
    tombstones.set(tab.tabId, { userId: tab.userId, login: tab.login });
    if (tombstones.size > 1024) tombstones.delete(tombstones.keys().next().value!);
    for (const peer of tab.peers) dropPeer(peer, code);
    try { tab.host?.close(); } catch { /* best effort */ }
  };
  async function validity(tab: Tab, login: string): Promise<'ok' | 'owner' | 'viewer'> {
    try {
      const current = () => !tab.closed && !stopped && tabs.get(tab.tabId) === tab && available(tab.selection) && (!tab.host?.isCurrent || tab.host.isCurrent());
      if (!current()) return 'owner';
      const owner = await options.authenticate(tab.login);
      if (!validPrincipal(owner) || owner.user.id !== tab.userId) return 'owner';
      const viewer = login === tab.login ? owner : await options.authenticate(login).catch(() => null);
      if (!current()) return 'owner';
      if (!validPrincipal(viewer) || viewer.user.id !== tab.userId) return 'viewer';
      const selection = await options.directory.selectOpen(owner, tab.selection.id);
      if (!selection || !equalSelection(tab.selection, selection)) return 'owner';
      // Reauthenticate after async listener/workspace checks; a revoked login must not release queued data.
      const ownerAgain = await options.authenticate(tab.login);
      if (!current() || !validPrincipal(ownerAgain) || ownerAgain.user.id !== tab.userId) return 'owner';
      const viewerAgain = login === tab.login ? ownerAgain : await options.authenticate(login).catch(() => null);
      if (!current()) return 'owner';
      return validPrincipal(viewerAgain) && viewerAgain.user.id === tab.userId ? 'ok' : 'viewer';
    } catch { return 'owner'; }
  }
  async function create(actor: Principal, login: string, serviceId: string): Promise<{ threadId: string; tabId: string } | null> {
    if (stopped || !login || !validPrincipal(actor) || pending.size + tabs.size >= (options.maxTabs ?? 16)) return null;
    // Reserve before any await: concurrent requests cannot evade quotas.
    const tab: Tab = { tabId: randomUUID(), threadId: randomUUID(), userId: actor.user.id, login, selection: null as unknown as DevelopmentServiceSelection, abort: new AbortController(), host: null, closed: false, ready: false, idleSince: Date.now(), reservations: 0, controllerReserved: false, peers: new Set() };
    if ([...pending, ...tabs.values()].filter((t) => t.userId === tab.userId).length >= (options.maxPerUser ?? 4)) return null;
    pending.add(tab);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const work = (async () => {
      const current = await options.authenticate(login);
      if (!validPrincipal(current) || current.user.id !== tab.userId || tab.closed) return null;
      const selection = await options.directory.selectOpen(current, serviceId);
      if (!selection || !available(selection) || tab.closed) return null;
      tab.selection = selection;
      tabs.set(tab.tabId, tab);
      // The reservation moves from pending to tabs; retain pending on an unresolved start after timeout.
      pending.delete(tab);
      const host = await options.port.start({ threadId: tab.threadId, tabId: tab.tabId, selection, login, actor: current, signal: tab.abort.signal });
      if (tab.closed || stopped) { try { host.close(); } catch {} return null; }
      tab.host = host;
      if (await validity(tab, login) !== 'ok') return null;
      tab.ready = true;
      tab.idleSince = Date.now();
      return { threadId: tab.threadId, tabId: tab.tabId };
    })();
    try {
      const timeout = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), options.timeoutMs ?? 15_000); });
      const result = await Promise.race([work, timeout]);
      if (!result) { closeTab(tab); pending.add(tab); void work.catch(() => null).finally(() => pending.delete(tab)); }
      return result;
    } catch { closeTab(tab); pending.delete(tab); return null; }
    finally { if (timer) clearTimeout(timer); if (!tab.closed) pending.delete(tab); }
  }
  function deliverFrame(peer: Peer): void {
    peer.frameTimer = null;
    void (async () => {
      const access = await validity(peer.tab, peer.login);
      if (peer.closed) return;
      if (access === 'owner') return closeTab(peer.tab, 4401);
      if (access === 'viewer') return dropPeer(peer, 4401);
      const frame = peer.pendingFrame;
      peer.pendingFrame = null;
      peer.frameBusy = false;
      if (!frame || peer.client.readyState !== WebSocket.OPEN || peer.client.bufferedAmount >= 4 * 1024 * 1024) return dropPeer(peer);
      peer.nextFrame = Date.now() + Math.max(500, options.frameIntervalMs ?? 500);
      peer.awaitingAck = true;
      peer.client.send(frame, { binary: true });
    })().catch(() => dropPeer(peer));
  }
  function scheduleInput(peer: Peer): void {
    if (peer.closed || peer.inputBusy || peer.inputTimer || !peer.inputs.length) return;
    const delay = peer.inputNext - Date.now();
    if (delay > 0) {
      peer.inputTimer = setTimeout(() => { peer.inputTimer = null; scheduleInput(peer); }, delay);
      peer.inputTimer.unref();
      return;
    }
    peer.inputBusy = true;
    peer.inputNext = Date.now() + 100;
    // Take a fixed batch before authorization; later arrivals cannot borrow it.
    peer.inputBatch = peer.inputs.splice(0, 32);
    peer.inputBytes -= peer.inputBatch.reduce((sum, frame) => sum + frame.data.length, 0);
    void (async () => {
      try {
        if (peer.closed) return;
        const access = await validity(peer.tab, peer.login);
        if (peer.closed) return;
        if (access === 'owner') return closeTab(peer.tab, 4401);
        if (access === 'viewer') return dropPeer(peer, 4401);
        if (peer.upstream.readyState !== WebSocket.OPEN || peer.client.readyState !== WebSocket.OPEN || peer.upstream.bufferedAmount >= 4 * 1024 * 1024) return dropPeer(peer);
        for (const frame of peer.inputBatch) {
          if (peer.closed || peer.client.readyState !== WebSocket.OPEN || peer.upstream.readyState !== WebSocket.OPEN || peer.upstream.bufferedAmount + frame.data.length > 4 * 1024 * 1024) return dropPeer(peer);
          peer.upstream.send(frame.data, { binary: false });
        }
      } catch { dropPeer(peer); }
      finally { peer.inputBatch = []; peer.inputBusy = false; scheduleInput(peer); }
    })();
  }
  function enqueue(peer: Peer, data: RawData, binary: boolean, fromClient: boolean) {
    const size = Buffer.isBuffer(data) ? data.length : Array.isArray(data) ? data.reduce((n, b) => n + b.length, 0) : data.byteLength;
    if (size > (fromClient ? 128 * 1024 : 2 * 1024 * 1024)) return dropPeer(peer);
    if (fromClient) {
      const now = Date.now();
      if (!binary && data.toString() === '{"type":"ack"}') {
        if (peer.awaitingAck && peer.upstream.readyState === WebSocket.OPEN) {
          peer.awaitingAck = false;
          peer.upstream.send(data, { binary: false });
        }
        return;
      }
      if (binary || !peer.interactive) return;
      // Never hold input waiting for a connection or replay it onto another one.
      if (peer.upstream.readyState !== WebSocket.OPEN) return dropPeer(peer);
      if (now - peer.ingressAt >= 1000) { peer.ingressAt = now; peer.ingressCount = 0; peer.ingressBytes = 0; }
      peer.ingressCount++;
      peer.ingressBytes += size;
      if (peer.ingressCount > 500 || peer.ingressBytes > 512 * 1024) return dropPeer(peer);
      let message: { type?: unknown; action?: unknown; button?: unknown; buttons?: unknown; modifiers?: unknown };
      try { message = JSON.parse(data.toString()); } catch { return; }
      const allowed = ['takeControl', 'releaseControl', 'dialog', 'viewport', 'mouse', 'wheel', 'key', 'text', 'resize', 'reload', 'stopLoading', 'probe', 'selectMenu'];
      if (!message || typeof message !== 'object' || typeof message.type !== 'string' || !allowed.includes(message.type)) return;
      const bytes = Buffer.from(data.toString());
      // Coalesce only unpressed hover with identical modifiers: never hide drag,
      // button transitions, or events that separate two movements.
      const move = message.type === 'mouse' && message.action === 'move' && message.button === 'none' && message.buttons === 0;
      const last = peer.inputs.at(-1);
      if (move && last?.move) {
        let oldModifiers: unknown;
        try { oldModifiers = JSON.parse(last.data.toString()).modifiers; } catch { /* impossible for admitted frame */ }
        if (oldModifiers === message.modifiers) {
          peer.inputBytes -= last.data.length;
          peer.inputs.pop();
        }
      }
      if (peer.inputs.length >= 128 || peer.inputBytes + bytes.length > 256 * 1024) return dropPeer(peer);
      peer.inputs.push({ data: bytes, move });
      peer.inputBytes += bytes.length;
      scheduleInput(peer);
      return;
    }
    if (!fromClient && !binary) {
      try {
        const type = JSON.parse(data.toString()).type;
        if (['fileChooser', 'fileChooserClosed', 'download', 'clipboard', 'popup'].includes(type)) return;
      } catch { return dropPeer(peer); }
    }
    if (!fromClient && binary) {
      // T3 sends one frame per ACK. A second outstanding frame violates that
      // protocol; fail closed rather than discard a potentially final frame.
      if (peer.frameBusy || peer.awaitingAck) return dropPeer(peer);
      peer.frameBusy = true;
      peer.pendingFrame = data;
      const delay = peer.nextFrame - Date.now();
      if (delay > 0) {
        peer.frameTimer = setTimeout(() => deliverFrame(peer), delay);
        peer.frameTimer.unref();
      } else deliverFrame(peer);
      return;
    }
    peer.bytes += size;
    if (peer.bytes > 4 * 1024 * 1024) return dropPeer(peer);
    peer.queue = peer.queue.then(async () => {
      if (peer.closed) return;
      const access = await validity(peer.tab, peer.login);
      if (peer.closed) return;
      if (access === 'owner') { closeTab(peer.tab, 4401); return; }
      if (access === 'viewer') { dropPeer(peer, 4401); return; }
      const target = fromClient ? peer.upstream : peer.client;
      if (!peer.closed && target.readyState === WebSocket.OPEN && target.bufferedAmount < 4 * 1024 * 1024) target.send(data, { binary });
      else dropPeer(peer);
    }).catch(() => dropPeer(peer)).finally(() => { peer.bytes -= size; });
  }
  const reject = (socket: Duplex) => { if (!socket.destroyed) socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'); };
  async function upgrade(request: IncomingMessage, socket: Duplex, head: Buffer) {
    const url = new URL(request.url ?? '/', 'http://hub');
    const match = path.exec(url.pathname);
    const host = `127.0.0.1:${options.hubPort}`;
    if (!match || (options.ingress ? !options.ingress.socket(request) : request.headers.host !== host || request.headers.origin !== `http://${host}` || request.headers['x-forwarded-host'] !== undefined || request.headers['x-forwarded-proto'] !== undefined)) return reject(socket);
    const tab = tabs.get(match[1]!);
    const login = options.ingress ? options.ingress.token(request.headers.cookie, options.ingress.remoteSocket(request)) : loginTokenOf(request.headers.cookie);
    if (!tab?.host || !tab.ready || !login || url.searchParams.getAll('threadId').length !== 1 || url.searchParams.getAll('tabId').length !== 1 || url.searchParams.get('threadId') !== tab.threadId || url.searchParams.get('tabId') !== tab.tabId) return reject(socket);
    const interactive = login === tab.login && url.searchParams.get('interactive') !== 'false';
    if (tab.peers.size + tab.reservations >= 4 || (interactive && tab.controllerReserved)) return reject(socket);
    tab.reservations++;
    if (interactive) tab.controllerReserved = true;
    let transferred = false;
    try {
    if (await validity(tab, login) !== 'ok') return reject(socket);
    const query = new URLSearchParams();
    for (const name of ['maxWidth', 'maxHeight']) {
      const raw = url.searchParams.get(name);
      if (raw && /^\d{1,4}$/.test(raw)) query.set(name, String(Math.max(1, Math.min(4096, Number(raw)))));
    }
    await new Promise<void>((resolve) => wss.handleUpgrade(request, socket, head, (client) => {
      void (async () => {
      if (tab.closed || !tab.host) { client.close(4404); return; }
      let result: WebSocket | Promise<WebSocket>;
      const connectAbort = new AbortController();
      try { result = tab.host.connect({ interactive, query, signal: connectAbort.signal }); } catch { client.terminate(); return; }
      let upstream: WebSocket;
      if (result instanceof Promise) {
        let cancelled = false;
        let wake!: () => void;
        const cancelledPromise = new Promise<null>((resolveCancel) => { wake = () => resolveCancel(null); });
        const cancel = () => { cancelled = true; connectAbort.abort(); wake(); try { client.terminate(); } catch {} };
        client.once('close', cancel); client.once('error', cancel);
        client.once('message', cancel);
        tab.abort.signal.addEventListener('abort', cancel, { once: true });
        const deadline = setTimeout(cancel, options.timeoutMs ?? 15_000); deadline.unref();
        try {
          const connected = await Promise.race([result, cancelledPromise]);
          if (!connected) { void result.then((late) => { try { late.terminate(); } catch {} }, () => {}); return; }
          upstream = connected;
          const access = await Promise.race([validity(tab, login), cancelledPromise]);
          if (cancelled || tab.closed || client.readyState !== WebSocket.OPEN || access !== 'ok') {
            try { upstream.terminate(); } catch {} cancel();
            if (access === 'owner') closeTab(tab, 4401);
            return;
          }
        } catch { cancel(); return; }
        finally { clearTimeout(deadline); client.off('close', cancel); client.off('error', cancel); client.off('message', cancel); tab.abort.signal.removeEventListener('abort', cancel); }
      } else upstream = result;
      const peer: Peer = { client, upstream, tab, login, interactive, queue: Promise.resolve(), bytes: 0, closed: false, frameBusy: false, pendingFrame: null, frameTimer: null, awaitingAck: false, nextFrame: 0, inputs: [], inputBatch: [], inputBytes: 0, inputBusy: false, inputTimer: null, inputNext: 0, ingressAt: Date.now(), ingressCount: 0, ingressBytes: 0 };
      tab.peers.add(peer);
      transferred = true;
      client.on('message', (data, binary) => enqueue(peer, data, binary, true));
      upstream.on('message', (data, binary) => enqueue(peer, data, binary, false));
      for (const ws of [client, upstream]) { ws.on('close', () => dropPeer(peer)); ws.on('error', () => dropPeer(peer)); }
      if (result instanceof Promise) upstream.resume();
      })().catch(() => { try { client.terminate(); } catch {} }).finally(resolve);
    }));
    } finally {
      tab.reservations--;
      if (!transferred && interactive) tab.controllerReserved = false;
      if (!tab.peers.size && !tab.reservations) tab.idleSince = Date.now();
    }
  }
  let checking = false;
  const timer = setInterval(() => {
    for (const tab of tabs.values()) if (tab.ready && !tab.peers.size && !tab.reservations && Date.now() - tab.idleSince >= (options.idleMs ?? 30_000)) closeTab(tab);
    if (checking) return;
    checking = true;
    void Promise.all([...tabs.values()].filter((tab) => tab.ready).map(async (tab) => { if (await validity(tab, tab.login) !== 'ok') closeTab(tab, 4401); })).finally(() => { checking = false; });
  }, 1000);
  timer.unref();
  return {
    available, create,
    async remove(login: string, tabId: string): Promise<boolean> {
      const actor = login ? await options.authenticate(login).catch(() => null) : null;
      if (!validPrincipal(actor)) return false;
      const tab = tabs.get(tabId);
      if (!tab) { const old = tombstones.get(tabId); return old?.userId === actor.user.id && old.login === login; }
      if (tab.userId !== actor.user.id || tab.login !== login) return false;
      closeTab(tab); return true;
    },
    attach(request: IncomingMessage, socket: Duplex, head: Buffer) { void upgrade(request, socket, head).catch(() => reject(socket)); },
    onWorkerGone(workerId: string) { for (const tab of tabs.values()) if (tab.selection.workerId === workerId) closeTab(tab); },
    onRevoked() { for (const tab of tabs.values()) closeTab(tab, 4401); for (const tab of pending) closeTab(tab, 4401); },
    close() { stopped = true; clearInterval(timer); for (const tab of tabs.values()) closeTab(tab); for (const tab of pending) closeTab(tab); wss.close(); },
  };
}
