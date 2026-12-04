import { newClientMessageId } from '../../atoms/pending-prompt.ts';

export interface Body { text: string; projectId: string | null; workerId: string | null; workspaceId: string | null; agentId: string | null; model: string | null; options: Record<string, string>; attachmentIds: string[] }
export interface Draft { draftId: string; revision: number; acceptedRevision: number | null; body: Body; updatedAt: number; alternatives: { id: string; body: Body }[] }
export interface Receipt { draftId: string; commandId: string; revision: number; sessionId: string; threadId: string }
export interface Local { draftId: string; body: Body; revision: number; synced: string; updatedAt: number; conflict?: Draft; pending?: { commandId: string; revision: number; body: Body; rejected?: boolean } }
export const empty = (projectId: string | null = null): Body => ({ text: '', projectId, workerId: null, workspaceId: null, agentId: null, model: null, options: {}, attachmentIds: [] });
const key = (user: string) => `agent-hub.thread-drafts.v1:${encodeURIComponent(user)}`;
export const serial = (body: Body) => JSON.stringify({ ...body, options: Object.fromEntries(Object.entries(body.options).sort(([a], [b]) => a.localeCompare(b))) });
export function read(user: string): Local[] { try { const value: unknown = JSON.parse(localStorage.getItem(key(user)) ?? '[]'); return Array.isArray(value) ? value : []; } catch { return []; } }
export function write(user: string, draft: Local) { try { localStorage.setItem(key(user), JSON.stringify([draft, ...read(user).filter((d) => d.draftId !== draft.draftId)])); } catch { /* keep the in-memory copy */ } }
export function remove(user: string, id: string) { try { localStorage.setItem(key(user), JSON.stringify(read(user).filter((d) => d.draftId !== id))); } catch { /* storage unavailable */ } }
export function newThreadDraft(user: string, projectId: string | null = null): string {
  const draftId = `draft_${newClientMessageId()}`;
  write(user, { draftId, body: empty(projectId), revision: 0, synced: serial(empty(projectId)), updatedAt: Date.now() });
  return draftId;
}
function csrf() { return decodeURIComponent(document.cookie.match(/(?:^|;\s*)hub_csrf=([^;]*)/)?.[1] ?? ''); }
export async function threadRequest<T>(path: string, init?: RequestInit): Promise<{ status: number; data: T }> {
  const headers = new Headers(init?.headers);
  if (!headers.has('content-type')) headers.set('content-type', 'application/json');
  if (init?.method && init.method.toUpperCase() !== 'GET') headers.set('x-hub-csrf', csrf());
  const response = await fetch(path, { ...init, credentials: 'same-origin', cache: 'no-store', headers });
  if (response.status === 401) window.dispatchEvent(new Event('agent-hub:unauthorized'));
  const data = await response.json().catch(() => ({})) as T;
  if (response.status === 403 && headers.has('x-hub-expected-account') && (data as { error?: { message?: string } }).error?.message === '当前登录账号已变化，请返回原账号继续') window.dispatchEvent(new CustomEvent('agent-hub:thread-account-changed', { detail: headers.get('x-hub-expected-account') }));
  return { status: response.status, data };
}
