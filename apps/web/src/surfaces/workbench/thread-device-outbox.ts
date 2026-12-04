import { threadRequest, serial, type Body, type Draft, type Receipt } from './thread-draft-storage.ts';

export interface DeviceIntent { key: string; user: string; draftId: string; commandId: string; revision: number; body: Body; state: 'waiting' | 'claimed' | 'sent'; receipt?: Receipt }
const keyFor = (user: string, draftId: string) => JSON.stringify([user, draftId]);
function database(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('agent-hub-thread-device-outbox', 3);
    request.onupgradeneeded = () => {
      const store = request.result.objectStoreNames.contains('intents') ? request.transaction!.objectStore('intents') : request.result.createObjectStore('intents', { keyPath: 'key' });
      if (!store.indexNames.contains('user')) store.createIndex('user', 'user');
      if (!store.indexNames.contains('userState')) store.createIndex('userState', ['user', 'state']);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error('outbox unavailable'));
  });
}
async function change<T>(user: string, id: string, fn: (value: DeviceIntent | undefined, store: IDBObjectStore) => T): Promise<T> {
  const db = await database();
  try { return await new Promise<T>((resolve, reject) => {
    const tx = db.transaction('intents', 'readwrite'); const store = tx.objectStore('intents');
    const get = store.get(keyFor(user, id)); let result: T;
    get.onsuccess = () => { result = fn(get.result as DeviceIntent | undefined, store); };
    tx.oncomplete = () => resolve(result); tx.onerror = () => reject(tx.error); tx.onabort = () => reject(tx.error);
  }); } finally { db.close(); }
}
export const readIntent = (user: string, id: string) => change(user, id, value => value);
export async function listIntents(user: string): Promise<DeviceIntent[]> {
  const db = await database();
  try { return await new Promise((resolve, reject) => {
    const tx = db.transaction('intents', 'readonly');
    const index = tx.objectStore('intents').index('userState');
    const waiting = index.getAll(IDBKeyRange.only([user, 'waiting']), 100);
    const claimed = index.getAll(IDBKeyRange.only([user, 'claimed']), 100);
    tx.oncomplete = () => resolve([...waiting.result, ...claimed.result] as DeviceIntent[]);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  }); } finally { db.close(); }
}
export function notifyOutbox() {
  window.dispatchEvent(new Event('agent-hub:thread-outbox'));
  try { const channel = new BroadcastChannel('agent-hub-thread-outbox'); channel.postMessage('changed'); channel.close(); } catch { /* IndexedDB remains authoritative */ }
}
export function subscribeOutbox(listener: () => void) {
  window.addEventListener('agent-hub:thread-outbox', listener);
  let channel: BroadcastChannel | undefined;
  try { channel = new BroadcastChannel('agent-hub-thread-outbox'); channel.onmessage = listener; } catch { /* focus and online still refresh */ }
  return () => { window.removeEventListener('agent-hub:thread-outbox', listener); channel?.close(); };
}
export function freezeIntent(user: string, draftId: string, commandId: string, revision: number, body: Body) {
  return change(user, draftId, (value, store) => {
    if (value) return value;
    const intent: DeviceIntent = { key: keyFor(user, draftId), user, draftId, commandId, revision, body: structuredClone(body), state: 'waiting' };
    store.add(intent); return intent;
  });
}
export function withdrawIntent(user: string, id: string, commandId: string) {
  return change(user, id, (value, store) => {
    if (!value || value.state !== 'waiting' || value.commandId !== commandId) return false;
    store.delete(value.key); return true;
  });
}
export function claimIntent(user: string, id: string, commandId: string, revision: number) {
  return change(user, id, (value, store) => {
    if (!value || value.state !== 'waiting' || value.commandId !== commandId) return false;
    store.put({ ...value, revision, state: 'claimed' }); return true;
  });
}
export function forgetIntent(user: string, id: string, commandId: string) {
  return change(user, id, (value, store) => { if (value?.commandId === commandId) store.delete(value.key); });
}
async function recordReceipt(intent: DeviceIntent, receipt: Receipt) {
  const recorded = await change(intent.user, intent.draftId, (value, store) => {
    if (!value || value.state !== 'claimed' || value.commandId !== intent.commandId || value.revision !== intent.revision) return false;
    store.put({ ...value, state: 'sent', receipt }); return true;
  });
  if (recorded) notifyOutbox();
}
export const accountHeaders = (user: string) => ({ 'X-Hub-Expected-Account': user });
const path = (id: string) => `/api/me/thread-drafts/${encodeURIComponent(id)}`;
async function sameAccount(user: string, signal: AbortSignal) {
  const r = await threadRequest<{ user: { id: string; emailVerified: boolean } | null }>('/api/auth/state', { signal });
  return r.status === 200 && r.data.user?.id === user && r.data.user.emailVerified === true;
}
export type Prepare = { kind: 'ready'; revision: number } | { kind: 'conflict' | 'unavailable' | 'account' };
/** Sync only against the frozen base. Never overwrite a remote advanced revision. */
export async function prepareIntent(intent: DeviceIntent, signal: AbortSignal): Promise<Prepare> {
  try {
    if (!await sameAccount(intent.user, signal)) return { kind: 'account' };
    let r = await threadRequest<{ draft?: Draft }>(path(intent.draftId), { signal, headers: accountHeaders(intent.user) });
    if (r.status !== 200 && !(r.status === 404 && intent.revision === 0)) return { kind: r.status === 404 ? 'conflict' : 'unavailable' };
    let remote = r.data.draft;
    if (remote && (remote.acceptedRevision != null || remote.alternatives.length || (remote.revision !== intent.revision && !(remote.revision === intent.revision + 1 && serial(remote.body) === serial(intent.body))))) return { kind: 'conflict' };
    if (!remote || serial(remote.body) !== serial(intent.body)) {
      if (!await sameAccount(intent.user, signal)) return { kind: 'account' };
      const saved = await threadRequest<{ draft?: Draft }>(path(intent.draftId), { method: 'PUT', signal, headers: accountHeaders(intent.user), body: JSON.stringify({ baseRevision: intent.revision, body: intent.body }) });
      if (saved.status === 409) return { kind: 'conflict' };
      if (saved.status !== 200 || !saved.data.draft) return { kind: 'unavailable' };
      remote = saved.data.draft;
    }
    if (!await sameAccount(intent.user, signal)) return { kind: 'account' };
    r = await threadRequest<{ draft?: Draft }>(path(intent.draftId), { signal, headers: accountHeaders(intent.user) });
    const verified = r.data.draft;
    if (r.status !== 200 || !verified) return { kind: 'unavailable' };
    if (verified.revision !== remote.revision || verified.acceptedRevision != null || verified.alternatives.length || serial(verified.body) !== serial(intent.body)) return { kind: 'conflict' };
    return { kind: 'ready', revision: verified.revision };
  } catch { return { kind: 'unavailable' }; }
}
export async function verifyIntentAccount(intent: DeviceIntent, signal: AbortSignal) { try { return await sameAccount(intent.user, signal); } catch { return false; } }
export function matchingReceipt(receipt: Receipt | null | undefined, intent: DeviceIntent) {
  return !!receipt && receipt.draftId === intent.draftId && receipt.commandId === intent.commandId && receipt.revision === intent.revision;
}

export type ProcessResult = 'sent' | 'claimed' | 'conflict' | 'unavailable' | 'account' | 'gone';
const inFlight = new Map<string, Promise<ProcessResult>>();
/** Shared by the editor and root worker. A claim is durable before the only POST. */
export function processDeviceIntent(intent: DeviceIntent, signal: AbortSignal): Promise<ProcessResult> {
  const old = inFlight.get(intent.key);
  // Recheck after an overlapping attempt: connectivity may have returned while
  // the first request was failing. A claimed record can only be read, never POSTed again.
  if (old) return old.then(result => (result === 'unavailable' || result === 'account') && !signal.aborted ? processDeviceIntent(intent, signal) : result);
  const run = async (): Promise<ProcessResult> => {
    const current = await readIntent(intent.user, intent.draftId);
    if (!current || current.commandId !== intent.commandId) return 'gone';
    if (current.state === 'sent') return 'sent';
    if (current.state === 'claimed') {
      if (!await verifyIntentAccount(current, signal)) return 'account';
      try {
        const r = await threadRequest<{ receipt: Receipt | null }>(`${path(current.draftId)}/launch`, { signal, headers: accountHeaders(current.user) });
        if (r.status === 200 && matchingReceipt(r.data.receipt, current)) { await recordReceipt(current, r.data.receipt!); return 'sent'; }
      } catch { /* never retry a claimed POST */ }
      return 'claimed';
    }
    const prepared = await prepareIntent(current, signal);
    if (prepared.kind !== 'ready') return prepared.kind;
    if (!await verifyIntentAccount(current, signal) || signal.aborted) return 'account';
    if (!await claimIntent(current.user, current.draftId, current.commandId, prepared.revision)) return 'gone';
    const claimed: DeviceIntent = { ...current, revision: prepared.revision, state: 'claimed' };
    notifyOutbox();
    try {
      const r = await threadRequest<{ receipt?: Receipt }>('/api/threads/launch', { method: 'POST', signal, headers: accountHeaders(current.user), body: JSON.stringify({ draftId: current.draftId, commandId: current.commandId, revision: prepared.revision, ...current.body }) });
      // The server accepts another command's receipt only after comparing the full semantic payload.
      if (r.status === 202 && r.data.receipt?.draftId === current.draftId) { await recordReceipt(claimed, r.data.receipt); return 'sent'; }
    } catch { /* the POST outcome may be ambiguous */ }
    return 'claimed';
  };
  const locks = navigator.locks;
  // Normalize Web Locks' callback result: async/await assimilates the promise
  // on both browser implementations and the lock-free (IndexedDB claim) path.
  const operation = (async (): Promise<ProcessResult> =>
    locks ? await locks.request(`agent-hub-thread-outbox:${intent.key}`, run) : await run()
  )().finally(() => inFlight.delete(intent.key));
  inFlight.set(intent.key, operation);
  return operation;
}
