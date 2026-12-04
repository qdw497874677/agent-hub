import { connect } from 'node:net';
import { WebSocket, type RawData } from 'ws';
import { developmentBrowserCommandSchema, type DevelopmentBrowserCommand, type DevelopmentBrowserEvent } from '@agent-hub/contract';
import { createDevelopmentBrowserRuntime, prepareDevelopmentBrowser, DEVELOPMENT_BROWSER_TAB_LIMIT } from './development-browser.ts';

const MAX_FRAME = 4 * 1024 * 1024;
const MAX_BUFFER = 8 * 1024 * 1024;
const MAX_STREAMS = 32;
const MAX_QUEUED_FRAMES = 128;

/** Only individually enrolled standalone Workers with a secure configured origin can advertise. */
export function developmentBrowserStreamUrl(url: string, credential: string, localSecret: string, sharedToken = ''): string | undefined {
  if (!/^ahw_[A-Za-z0-9_-]+$/.test(credential) || credential.startsWith('ahw_pair_') || localSecret || sharedToken) return undefined;
  try {
    const parsed = new URL(url);
    if (parsed.username || parsed.password || (parsed.protocol !== 'wss:' && !(parsed.protocol === 'ws:' && (parsed.hostname === '127.0.0.1' || parsed.hostname === '[::1]')))) return undefined;
    // WHATWG normalizes alternative IPv4 notations: reject those in the original authority.
    if (parsed.protocol === 'ws:' && !/^ws:\/\/(?:127\.0\.0\.1|\[::1\])(?::\d+)?(?:[/?#]|$)/i.test(url)) return undefined;
    parsed.pathname = '/worker/browser-stream'; parsed.search = ''; parsed.hash = '';
    return parsed.toString();
  } catch { return undefined; }
}

export function createRemoteDevelopmentBrowser(url: string, dependencies: {
  prepare?: typeof prepareDevelopmentBrowser;
  createRuntime?: typeof createDevelopmentBrowserRuntime;
  provision?: Promise<void>;
} = {}) {
  let generation = 0;
  let runtime: ReturnType<typeof createDevelopmentBrowserRuntime> | undefined;
  let send: ((event: DevelopmentBrowserEvent) => boolean) | undefined;
  const tabs = new Map<string, { threadId: string; socketPath: string; token: string }>();
  const pending = new Map<string, string>();
  const streams = new Map<() => void, string>();
  const tickets = new Set<string>();
  let preparation: AbortController | undefined;
  const disconnect = () => {
    generation++;
    send = undefined;
    preparation?.abort(); preparation = undefined;
    for (const close of streams.keys()) close();
    streams.clear(); tickets.clear(); tabs.clear(); pending.clear(); runtime?.stop(); runtime = undefined;
  };
  return {
    connected(nextSend: (event: DevelopmentBrowserEvent) => boolean) {
      disconnect();
      const current = generation;
      send = nextSend;
      if (process.platform !== 'linux' || !process.getuid || process.getuid() === 0 || !process.geteuid || process.geteuid() === 0) return;
      const controller = new AbortController(); preparation = controller;
      void (async () => {
        if (dependencies.provision) await dependencies.provision;
        if (controller.signal.aborted) return undefined;
        return (dependencies.prepare ?? prepareDevelopmentBrowser)(controller.signal);
      })().then((root) => {
        if (!root || current !== generation || !send) return;
        preparation = undefined;
        runtime = (dependencies.createRuntime ?? createDevelopmentBrowserRuntime)(root, (tabId, result) => {
          if (current !== generation || !send) return;
          if (result) {
            const threadId = pending.get(tabId);
            if (!threadId) { runtime?.close(tabId); return; }
            tabs.set(tabId, { threadId, ...result });
          } else {
            for (const [close, streamTabId] of streams) if (streamTabId === tabId) close();
            tabs.delete(tabId);
          }
          pending.delete(tabId);
          if (!send(result ? { op: 'started', tabId } : { op: 'failed', tabId })) disconnect();
        }, true);
        if (!send({ op: 'ready' })) disconnect();
      }).catch(() => {});
    },
    command(command: DevelopmentBrowserCommand) {
      if (!runtime || !send || !developmentBrowserCommandSchema.safeParse(command).success) return;
      if (command.op === 'close' && typeof command.tabId === 'string') {
        for (const [close, tabId] of streams) if (tabId === command.tabId) close();
        pending.delete(command.tabId); tabs.delete(command.tabId); runtime.close(command.tabId); return;
      }
      if (command.op === 'start') {
        const { tabId, threadId, listenerIdentity, port } = command;
        if (typeof tabId !== 'string' || !tabId || tabId.length > 256 || typeof threadId !== 'string' || !threadId || threadId.length > 256 || typeof listenerIdentity !== 'string' || !/^[0-9a-f]{64}$/.test(listenerIdentity) || !Number.isInteger(port) || port < 1024 || port > 65535 || pending.has(tabId) || tabs.has(tabId) || pending.size + tabs.size >= DEVELOPMENT_BROWSER_TAB_LIMIT) {
          if (typeof tabId === 'string' && tabId.length <= 256) send({ op: 'failed', tabId });
          return;
        }
        pending.set(tabId, threadId); runtime.start({ tabId, threadId, listenerIdentity, port }); return;
      }
      if (command.op !== 'attach') return;
      const { tabId, ticket, interactive, maxWidth, maxHeight } = command;
      const tab = tabs.get(tabId);
      if (!tab || typeof ticket !== 'string' || !/^[0-9a-f]{64}$/.test(ticket) || tickets.has(ticket) || streams.size >= MAX_STREAMS || typeof interactive !== 'boolean' || !Number.isInteger(maxWidth) || maxWidth < 1 || maxWidth > 4096 || !Number.isInteger(maxHeight) || maxHeight < 1 || maxHeight > 4096) return;
      tickets.add(ticket);
      const query = new URLSearchParams({ threadId: tab.threadId, tabId, interactive: String(interactive), maxWidth: String(maxWidth), maxHeight: String(maxHeight) });
      const local = new WebSocket(`ws://localhost/api/preview-stream/ws?${query}`, { createConnection: () => connect({ path: tab.socketPath }), headers: { Authorization: `Bearer ${tab.token}` }, maxPayload: MAX_FRAME, handshakeTimeout: 5000, perMessageDeflate: false, followRedirects: false });
      let remote: WebSocket | undefined;
      let closed = false;
      const queued: Array<{ data: RawData; binary: boolean; size: number }> = [];
      let queuedSize = 0;
      // The Hub consumes each ticket once; this set only prevents concurrent duplicates.
      const close = () => { if (closed) return; closed = true; streams.delete(close); tickets.delete(ticket); queued.length = 0; queuedSize = 0; local.terminate(); remote?.terminate(); };
      streams.set(close, tabId);
      local.on('error', close); local.on('close', close);
      local.once('open', () => {
        local.pause();
        if (closed) return;
        remote = new WebSocket(url, { headers: { Authorization: `Bearer ${ticket}` }, maxPayload: MAX_FRAME, handshakeTimeout: 5000, perMessageDeflate: false, followRedirects: false, rejectUnauthorized: true });
        remote.on('error', close); remote.on('close', close);
        const forward = (to: WebSocket, data: RawData, binary: boolean) => {
          const size = Array.isArray(data) ? data.reduce((sum, part) => sum + part.length, 0) : data.byteLength;
          if (to.readyState !== WebSocket.OPEN || to.bufferedAmount + size > MAX_BUFFER) { close(); return; }
          to.send(data, { binary }, (error) => { if (error) close(); });
        };
        local.on('message', (data, binary) => {
          if (!remote) { close(); return; }
          if (remote.readyState === WebSocket.OPEN) { forward(remote, data, binary); return; }
          const size = Array.isArray(data) ? data.reduce((sum, part) => sum + part.length, 0) : data.byteLength;
          if (queued.length >= MAX_QUEUED_FRAMES || queuedSize + size > MAX_BUFFER) { close(); return; }
          queued.push({ data, binary, size }); queuedSize += size;
        });
        remote.on('message', (data, binary) => forward(local, data, binary));
        remote.once('open', () => {
          if (closed || !remote) return;
          for (const frame of queued) { forward(remote, frame.data, frame.binary); if (closed) return; }
          queued.length = 0; queuedSize = 0; local.resume();
        });
      });
    },
    disconnected() { pending.clear(); disconnect(); },
  };
}
