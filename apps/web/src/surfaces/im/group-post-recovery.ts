// Only opaque intent IDs are persisted; drafts live solely in volatile memory.
const storageKey = (accountId: string, groupId: string) => `group-post-recovery:${JSON.stringify([accountId, groupId])}`;
const drafts = new Map<string, string>();
const draftRevisions = new Map<string, number>();
const payloads = new Map<string, Record<string, { body: string; revision: number }>>();
const volatileIntents = new Map<string, string[]>();

// Volatile only: keep the draft through auth loss or a temporary access failure,
// never put message text in sessionStorage or another persistent store.
export function groupDraft(accountId: string, groupId: string): string {
  return drafts.get(storageKey(accountId, groupId)) ?? '';
}
export function saveGroupDraft(accountId: string, groupId: string, text: string): void {
  const key = storageKey(accountId, groupId);
  if (text) drafts.set(key, text); else drafts.delete(key);
  draftRevisions.set(key, (draftRevisions.get(key) ?? 0) + 1);
}
export function groupDraftRevision(accountId: string, groupId: string): number {
  return draftRevisions.get(storageKey(accountId, groupId)) ?? 0;
}
export function groupPayloads(accountId: string, groupId: string): Record<string, { body: string; revision: number }> {
  return { ...payloads.get(storageKey(accountId, groupId)) };
}
export function saveGroupPayloads(accountId: string, groupId: string, value: Record<string, { body: string; revision: number }>): void {
  const key = storageKey(accountId, groupId);
  if (Object.keys(value).length) payloads.set(key, value); else payloads.delete(key);
}

export function definitiveGroupPostRejection(error: unknown): boolean {
  return statusOf(error) === 400 || statusOf(error) === 403;
}

export function withGroupPostTimeout<T>(request: Promise<T>, timeoutMs = 8000): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Group post acknowledgement timed out')), timeoutMs);
    request.then((value) => { clearTimeout(timer); resolve(value); }, (error: unknown) => { clearTimeout(timer); reject(error); });
  });
}

export function loadGroupIntents(storage: Storage, accountId: string, groupId: string): string[] {
  const key = storageKey(accountId, groupId);
  const cached = volatileIntents.get(key);
  if (cached) return [...cached];
  try {
    const value: unknown = JSON.parse(storage.getItem(key) ?? '[]');
    return Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string' && id.length > 0) : [];
  } catch { return []; }
}

export function saveGroupIntents(storage: Storage, accountId: string, groupId: string, ids: string[]): void {
  volatileIntents.set(storageKey(accountId, groupId), [...ids]);
  try {
    if (ids.length) storage.setItem(storageKey(accountId, groupId), JSON.stringify(ids));
    else storage.removeItem(storageKey(accountId, groupId));
  } catch { /* Storage may be unavailable; the current tab can still recover in memory. */ }
}

export function groupLoadError(error: unknown, subject: string): string {
  if (statusOf(error) === 401) return '登录已失效，请重新登录';
  if (statusOf(error) === 403) return `没有权限查看${subject}`;
  return `${subject}加载失败，请检查连接后重试`;
}

export function isGroupAccessError(error: unknown): boolean {
  return statusOf(error) === 401 || statusOf(error) === 403;
}

function statusOf(error: unknown): unknown {
  return typeof error === 'object' && error !== null && 'status' in error ? error.status : undefined;
}
