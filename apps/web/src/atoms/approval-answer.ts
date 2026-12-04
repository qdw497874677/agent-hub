import { useMemo, useSyncExternalStore } from 'react';
import { api, RequestFailed } from '../shell/api.ts';
import { call } from '../shell/api/http.ts';
import { approvalKey, approvalStore, type ApprovalDeps, type ApprovalState, type Decision } from './approval-store.ts';

/** 卡片和审批条共用：按 (账号, 会话, 审批 id) 读写同一份提交状态。 */
export function approvalDeps(sessionId: string, approvalId: string): ApprovalDeps {
  return {
    submit: (decision) => call<{ requested: true }>(`/api/sessions/${encodeURIComponent(sessionId)}/approvals/${encodeURIComponent(approvalId)}`, { method: 'POST', body: JSON.stringify({ decision }) }, 202),
    events: () => api.events(sessionId),
    isAuthError: (cause) => cause instanceof RequestFailed && (cause.status === 401 || cause.status === 403),
    // Only the route's own input validation is definitely before dispatch. Gateway errors
    // can also be 4xx, so status alone cannot establish that the runtime was not reached.
    invalidDecision: (cause) => cause instanceof RequestFailed && cause.status === 400 && cause.detail.code === 'invalid' && cause.message === 'decision 是 allow 或 deny' ? cause.message : null,
    isGone: (cause) => cause instanceof RequestFailed && cause.status === 409
  };
}

export function useApprovalAnswer(accountId: string, sessionId: string, approvalId: string): ApprovalState & { answer: (decision: Decision) => Promise<void>; check: () => Promise<void> } {
  const key = approvalKey(accountId, sessionId, approvalId);
  const state = useSyncExternalStore(
    (listener) => approvalStore.subscribe(key, listener),
    () => approvalStore.get(key)
  );
  const actions = useMemo(() => {
    const deps = approvalDeps(sessionId, approvalId);
    return { answer: (decision: Decision) => approvalStore.answer(key, decision, deps), check: () => approvalStore.check(key, approvalId, deps) };
  }, [key, sessionId, approvalId]);
  return { ...state, ...actions };
}
