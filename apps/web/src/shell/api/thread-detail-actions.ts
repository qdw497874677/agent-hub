import type { ThreadDetailsSubject } from '@agent-hub/contract';
import { call } from './http.ts';

export interface ProjectScripts {
  revision: number;
  scripts: { id: string; label: string; command?: string }[];
  canConfigure: boolean;
  canRun: boolean;
}
export interface ScriptResult {
  revision: number; scriptId: string; workerId: string; workspaceId: string;
  exitCode: number | null; timedOut: boolean; output: string;
}
export interface ThreadAutomation {
  id: string; name: string; cron: string; timeZone: string; enabled: boolean;
  nextRunAt: number | null;
  lastRun?: { at?: number; state: 'accepted' | 'running' | 'completed' | 'failed' | 'not-sent' | 'unknown' };
  capabilities: { pause: boolean; resume: boolean; run: boolean };
}
export interface ThreadAutomations {
  automations: ThreadAutomation[];
  capabilities: { create: boolean };
  selection?: { agentId: string; model: string };
}
const subjectPath = (subject: ThreadDetailsSubject) => `/api/${subject.kind === 'thread' ? 'threads' : 'sessions'}/${encodeURIComponent(subject.id)}/project-scripts`;
const automationsPath = (threadId: string) => `/api/threads/${encodeURIComponent(threadId)}/automations`;
function request<T>(path: string, accountId: string, signal: AbortSignal, method = 'GET', body?: unknown): Promise<T> {
  return call<T>(path, { signal, method, headers: { 'x-hub-expected-account': accountId }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
}
export const threadDetailActionsApi = {
  scripts: (subject: ThreadDetailsSubject, accountId: string, signal: AbortSignal) => request<ProjectScripts>(subjectPath(subject), accountId, signal),
  saveScripts: (subject: ThreadDetailsSubject, accountId: string, signal: AbortSignal, input: { revision: number; checks: string[] }) => request<ProjectScripts>(subjectPath(subject), accountId, signal, 'PUT', input),
  runScript: (subject: ThreadDetailsSubject, accountId: string, signal: AbortSignal, input: { revision: number; scriptId: string; workerId: string; workspaceId: string; bindingId?: string }) => request<ScriptResult>(`${subjectPath(subject)}/run`, accountId, signal, 'POST', input),
  automations: (threadId: string, accountId: string, signal: AbortSignal) => request<ThreadAutomations>(automationsPath(threadId), accountId, signal),
  createAutomation: (threadId: string, accountId: string, signal: AbortSignal, input: { name: string; prompt: string; cron: string; timeZone: string; selection: { agentId: string; model: string } }) => request<unknown>(automationsPath(threadId), accountId, signal, 'POST', input),
  setAutomation: (threadId: string, id: string, accountId: string, signal: AbortSignal, enabled: boolean) => request<unknown>(`${automationsPath(threadId)}/${encodeURIComponent(id)}`, accountId, signal, 'PATCH', { enabled }),
  runAutomation: (threadId: string, id: string, accountId: string, signal: AbortSignal, requestId: string) => request<unknown>(`${automationsPath(threadId)}/${encodeURIComponent(id)}/run`, accountId, signal, 'POST', { requestId })
};
