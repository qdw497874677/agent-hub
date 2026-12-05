import { useEffect, useRef, useState } from 'react';
import type { ApprovalAction, ManagedEvent } from './managed-thread-view.tsx';
import { managedRequest } from './managed-thread-steer.ts';

const validId = (value: unknown): value is string => typeof value === 'string' && /^[a-zA-Z0-9_.:-]{1,128}$/.test(value);
const valid = (a: ApprovalAction | undefined): a is ApprovalAction => !!a && validId(a.bindingId) && validId(a.approvalId) && validId(a.turnId) && validId(a.deliveryId) && Number.isSafeInteger(a.sourceSeq) && a.sourceSeq > 0;
const same = (a: ApprovalAction, b: ApprovalAction | undefined) => valid(b) && a.bindingId === b.bindingId && a.approvalId === b.approvalId && a.turnId === b.turnId && a.deliveryId === b.deliveryId && a.sourceSeq === b.sourceSeq;

/** Authority is the server-projected proof for this exact source, never the selected recipient. */
export function ManagedThreadApproval({ threadId, accountId, row, onDenied }: { threadId: string; accountId: string; row: ManagedEvent; onDenied: () => void }) {
  const action = row.action;
  const expiresAt = row.event.expiresAt;
  const key = `agent-hub.thread-approval.v1:${encodeURIComponent(accountId)}:${encodeURIComponent(threadId)}:${encodeURIComponent(JSON.stringify(action ?? null))}`;
  const [state, setState] = useState<'ready' | 'checking' | 'unavailable' | 'forwarded' | 'unknown'>(() => {
    try { const saved = localStorage.getItem(key); if (saved === 'forwarded' || saved === 'unknown') return saved; } catch { return 'unavailable'; }
    return 'checking';
  });
  const [now, setNow] = useState(Date.now());
  const alive = useRef(false);
  const locked = useRef(false);
  const postController = useRef<AbortController | null>(null);
  const base = `/api/threads/${encodeURIComponent(threadId)}`;
  useEffect(() => {
    alive.current = true;
    const controller = new AbortController();
    let busy = false;
    const refresh = async () => {
      setNow(Date.now());
      if (!valid(action) || row.event.phase !== 'request' || typeof expiresAt !== 'number' || !Number.isSafeInteger(row.cursor) || row.cursor <= 0 || expiresAt <= Date.now()) { setState(s => s === 'forwarded' || s === 'unknown' ? s : 'unavailable'); return; }
      if (busy || locked.current) return;
      busy = true;
      try {
        const response = await managedRequest<{ events?: ManagedEvent[] }>(accountId, `${base}/events?after=${row.cursor - 1}&limit=1`, { signal: controller.signal });
        if (!alive.current || controller.signal.aborted || locked.current) return;
        if (response.status === 403) { onDenied(); return; }
        const page = response.data;
        if (!alive.current || controller.signal.aborted) return;
        const current = page.events?.find(item => item.cursor === row.cursor);
        const allowed = response.status === 200 && current?.event.kind === 'approval' && current.event.phase === 'request' && typeof current.event.expiresAt === 'number' && current.event.expiresAt === expiresAt && current.event.expiresAt > Date.now() && same(action, current.action);
        setState(s => s === 'forwarded' || s === 'unknown' ? s : allowed ? 'ready' : 'unavailable');
      } catch { if (alive.current && !controller.signal.aborted && !locked.current) setState(s => s === 'forwarded' || s === 'unknown' ? s : 'unavailable'); }
      finally { busy = false; }
    };
    void refresh();
    const timer = window.setInterval(() => void refresh(), 4000);
    return () => { alive.current = false; controller.abort(); postController.current?.abort(); window.clearInterval(timer); };
  }, [accountId, base, expiresAt, row.cursor, row.event.phase, action?.bindingId, action?.approvalId, action?.turnId, action?.deliveryId, action?.sourceSeq, onDenied]);

  const respond = async (decision: 'allow' | 'deny') => {
    if (locked.current || state !== 'ready' || !valid(action) || typeof expiresAt !== 'number' || expiresAt <= Date.now()) return;
    // Persist the uncertainty before dispatch so reload cannot replay an in-flight action.
    try { localStorage.setItem(key, 'unknown'); } catch { setState('unavailable'); return; }
    locked.current = true; setState('unknown');
    try {
      postController.current = new AbortController();
      const response = await managedRequest(accountId, `${base}/bindings/${encodeURIComponent(action.bindingId)}/approvals/${encodeURIComponent(action.approvalId)}`, { method: 'POST', signal: postController.current.signal, body: JSON.stringify({ decision, sourceSeq: action.sourceSeq, turnId: action.turnId, deliveryId: action.deliveryId }) });
      if (response.status === 403) {
        if (!alive.current || postController.current.signal.aborted) return;
        try { localStorage.removeItem(key); } catch { /* fail closed */ }
        setState('unavailable');
        const access = await managedRequest<{ thread?: { threadId?: string } }>(accountId, base, { signal: postController.current.signal });
        if (!alive.current || postController.current.signal.aborted) return;
        if (access.status === 403 || access.status === 404) onDenied();
        return;
      }
      if (response.status === 202) { try { localStorage.setItem(key, 'forwarded'); } catch { /* unknown remains safe */ } if (alive.current) setState('forwarded'); }
      else if (alive.current) setState('unknown');
    } catch { if (alive.current) setState('unknown'); }
  };
  if (!valid(action) || row.event.phase !== 'request') return null;
  const ready = state === 'ready' && typeof expiresAt === 'number' && expiresAt > now;
  return <div className="mt-3 text-sub text-secondary">
    {ready ? <div className="flex gap-2"><button type="button" className="min-h-11 rounded-control bg-fg px-3 text-bg" onClick={() => void respond('allow')}>允许</button><button type="button" className="min-h-11 rounded-control border border-hair px-3" onClick={() => void respond('deny')}>拒绝</button></div> : <p role="status">{state === 'forwarded' ? '决定已转发，等待运行结果。' : state === 'unknown' ? '转发结果未知，不会自动重试。' : state === 'checking' ? '正在核对审批…' : '此审批不可操作或已过期。'}</p>}
  </div>;
}
