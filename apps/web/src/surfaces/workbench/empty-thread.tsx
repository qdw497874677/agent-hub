import { useEffect, useRef, useState } from 'react';
import type { EmptyThreadDto } from '@agent-hub/contract';
import { newClientMessageId } from '../../atoms/pending-prompt.ts';
import { threadRequest } from './thread-draft-storage.ts';

type Attempt = { messageId: string; text: string; accepted?: boolean };
const attemptKey = (accountId: string, threadId: string) => `agent-hub.first-turn:${encodeURIComponent(accountId)}:${encodeURIComponent(threadId)}`;
const draftKey = (accountId: string, threadId: string) => `agent-hub.empty-thread-draft:${encodeURIComponent(accountId)}:${encodeURIComponent(threadId)}`;
function readAttempt(key: string): Attempt | null {
  try {
    const value = JSON.parse(localStorage.getItem(key) ?? 'null') as Attempt | null;
    return value && typeof value.messageId === 'string' && typeof value.text === 'string' ? value : null;
  } catch { return null; }
}
type FirstTurnReceipt = { threadId: string; turnId: string; deliveryId: string; state: 'accepted' };
type ForkConsent = { threadId: string; source: { threadId?: string | null; sessionId: string; turn: number; endedSeq: number; agentId: string; model: string }; target: { agentId: string; model: string }; allowedByPolicy: boolean; consent: 'granted' | 'required'; contextState: string };
const record = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const nonempty = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;
function isReceipt(receipt: unknown, threadId: string): receipt is FirstTurnReceipt {
  return record(receipt) && receipt.threadId === threadId && receipt.state === 'accepted' && nonempty(receipt.turnId) && nonempty(receipt.deliveryId);
}
function isForkConsent(value: unknown, thread: EmptyThreadDto): value is ForkConsent {
  if (!record(value) || !record(value.source) || !record(value.target)) return false;
  const s = value.source, t = value.target;
  return value.threadId === thread.threadId && (s.threadId == null || nonempty(s.threadId)) && nonempty(s.sessionId)
    && typeof s.turn === 'number' && Number.isSafeInteger(s.turn) && s.turn > 0 && typeof s.endedSeq === 'number' && Number.isSafeInteger(s.endedSeq) && s.endedSeq > 0
    && nonempty(s.agentId) && nonempty(s.model) && t.agentId === thread.agentId && t.model === thread.model
    && typeof value.allowedByPolicy === 'boolean' && (value.consent === 'granted' || value.consent === 'required') && nonempty(value.contextState);
}

export function EmptyThread({ thread, accountId, onAccepted }: { thread: EmptyThreadDto; accountId: string; onAccepted: () => void }) {
  return <EmptyThreadContent key={JSON.stringify([accountId, thread.threadId, thread.context, thread.canSend])} thread={thread} accountId={accountId} onAccepted={onAccepted} />;
}

function EmptyThreadContent({ thread, accountId, onAccepted }: { thread: EmptyThreadDto; accountId: string; onAccepted: () => void }) {
  const key = attemptKey(accountId, thread.threadId);
  const draft = draftKey(accountId, thread.threadId);
  const [attempt, setAttempt] = useState(() => readAttempt(key));
  const [text, setText] = useState(() => {
    try { return readAttempt(key)?.text ?? localStorage.getItem(draft) ?? ''; } catch { return ''; }
  });
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [draftSaved, setDraftSaved] = useState(true);
  const inFlight = useRef(false);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const base = `/api/threads/${encodeURIComponent(thread.threadId)}/first-turn`;
  const headers = { 'X-Hub-Expected-Account': accountId };
  const isFork = thread.context === 'fork';
  const [consent, setConsent] = useState<ForkConsent | null>(null);
  const [consentBusy, setConsentBusy] = useState(isFork && thread.canSend);
  const [consentError, setConsentError] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const consentInFlight = useRef(false);
  const consentBase = `/api/threads/${encodeURIComponent(thread.threadId)}/fork-consent`;
  async function loadConsent(signal?: AbortSignal) {
    const response = await threadRequest<unknown>(consentBase, { headers, signal });
    if (response.status !== 200 || !isForkConsent(response.data, thread)) throw new Error('consent unavailable');
    return response.data;
  }
  useEffect(() => {
    if (!isFork || !thread.canSend) return;
    const controller = new AbortController();
    void loadConsent(controller.signal).then((value) => { if (!controller.signal.aborted) { setConsent(value); setConsentError(''); } }).catch(() => { if (!controller.signal.aborted) { setConsent(null); setConsentError('无法读取历史授权，请重试。'); } }).finally(() => { if (!controller.signal.aborted) setConsentBusy(false); });
    return () => controller.abort();
  }, [accountId, thread.threadId, isFork, thread.canSend]);
  async function refreshConsent() {
    if (consentInFlight.current) return;
    consentInFlight.current = true; setConsentBusy(true); setConsent(null); setConfirmed(false); setConsentError('');
    try { const value = await loadConsent(); if (alive.current) setConsent(value); }
    catch { if (alive.current) setConsentError('无法读取历史授权，请重试。'); }
    finally { consentInFlight.current = false; if (alive.current) setConsentBusy(false); }
  }
  async function approveConsent() {
    if (consentInFlight.current || !consent || !consent.allowedByPolicy || consent.consent !== 'required' || !confirmed) return;
    consentInFlight.current = true; setConsentBusy(true); setConsentError('');
    try {
      const response = await threadRequest<unknown>(consentBase, { method: 'POST', headers, body: JSON.stringify({ confirm: true }) });
      if (response.status !== 200 || !record(response.data) || response.data.approved !== true) throw new Error('not confirmed');
      const value = await loadConsent();
      if (alive.current) { setConsent(value); setConfirmed(false); if (value.consent !== 'granted' || !value.allowedByPolicy) setConsentError('授权尚未确认，请核对后重试。'); }
    } catch { if (alive.current) { setConsent(null); setConfirmed(false); setConsentError('授权未确认，请重新读取后核对；草稿已保留。'); } }
    finally { consentInFlight.current = false; if (alive.current) setConsentBusy(false); }
  }
  const maySend = thread.canSend && (!isFork || (!!consent && consent.allowedByPolicy && consent.consent === 'granted' && !consentBusy));

  function accepted(current: Attempt) {
    const next = { ...current, accepted: true };
    try { localStorage.setItem(key, JSON.stringify(next)); localStorage.removeItem(draft); } catch { /* current page remains locked */ }
    if (alive.current) { setAttempt(next); setNotice('首条消息已受理，正在读取对话。'); onAccepted(); }
  }
  async function send() {
    if (inFlight.current || attempt || !maySend || !text.trim()) return;
    const existing = readAttempt(key);
    if (existing) { setAttempt(existing); setText(existing.text); setNotice('已有待核对的首条消息，请先核对原请求。'); return; }
    const current = { messageId: newClientMessageId(), text };
    // Persist the original attempt before making any potentially effective request.
    try { localStorage.setItem(key, JSON.stringify(current)); } catch { setNotice('无法保存发送记录，请检查浏览器存储后再试。'); return; }
    setAttempt(current);
    setBusy(true);
    inFlight.current = true;
    setNotice('');
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 12000);
    try {
      const response = await threadRequest<{ receipt?: unknown }>(base, { method: 'POST', headers, signal: controller.signal, body: JSON.stringify(current) });
      if (response.status === 401 || response.status === 403 || response.status === 404) { setConsent(null); setConfirmed(false); }
      if (response.status === 202 && isReceipt(response.data.receipt, thread.threadId)) accepted(current);
      else setNotice('发送结果未确认，请核对原请求；不会自动重复发送。');
    } catch { setNotice('发送结果未确认，请核对原请求；不会自动重复发送。'); }
    finally { window.clearTimeout(timer); inFlight.current = false; setBusy(false); }
  }
  async function recheck() {
    if (!attempt || inFlight.current) return;
    if (attempt.accepted) { onAccepted(); return; }
    inFlight.current = true;
    setBusy(true);
    try {
      const response = await threadRequest<{ receipt: unknown }>(`${base}/receipts/${encodeURIComponent(attempt.messageId)}`, { headers });
      if (response.status === 401 || response.status === 403 || response.status === 404) { setConsent(null); setConfirmed(false); }
      if (response.status === 200 && isReceipt(response.data.receipt, thread.threadId)) accepted(attempt);
      else setNotice('仍未确认原请求的结果，不会重复发送。请稍后再核对。');
    } catch { setNotice('无法核对原请求，不会重复发送。请稍后再试。'); }
    finally { inFlight.current = false; setBusy(false); }
  }
  return <div className="flex h-full min-h-0 flex-col">
    <header className="flex min-h-[52px] items-center gap-4 border-b border-hair px-4">
      <a href="#/" className="text-sub text-link">返回首页</a>
      <h1 className="min-w-0 truncate text-body font-medium text-primary">{thread.title || '新对话'}</h1>
    </header>
    <main className="flex min-h-0 flex-1 flex-col overflow-y-auto px-4">
      <div className="mx-auto flex w-full max-w-3xl flex-1 flex-col justify-end pb-5 pt-10">
        <div className="mb-8 text-center"><h2 className="text-head font-medium text-primary">开始对话</h2><p className="mt-2 text-sub text-tertiary">发送第一条消息后开始执行。</p><p className="mt-2 text-meta text-tertiary">{thread.agentId} · {thread.model}</p></div>
        {!thread.canSend && <p className="mb-3 text-sub text-secondary">你可以查看此对话，但没有发送权限。</p>}
        {isFork && thread.canSend && <section aria-label="分叉历史授权" className="mb-4 rounded-control border border-hair bg-panel p-4 text-sub text-secondary">
          <h3 className="text-body font-medium text-primary">发送历史前需要确认</h3>
          <p className="mt-2">此对话尚未执行。发送首条消息时会交接可见历史，不是完整的原生副本。过长内容会裁剪，不携带附件正文或工具内部状态。</p>
          {consentBusy && <p role="status" className="mt-2">正在核对历史授权…</p>}
          {consent && <div className="mt-3 space-y-2 break-words">
            <p>来源：{consent.source.threadId ? `对话 ${consent.source.threadId}` : `会话 ${consent.source.sessionId}`} · {consent.source.agentId} · {consent.source.model}</p>
            <p>截止第 {consent.source.turn} 轮（结束序号 {consent.source.endedSeq}）</p>
            <p>接收：{consent.target.agentId} · {consent.target.model}</p>
            {!consent.allowedByPolicy ? <p role="alert">当前策略不允许发送这段历史，无法开始对话。</p> : consent.consent === 'granted' ? <p role="status">历史授权已确认，可以发送首条消息。</p> : <>
              <label className="flex min-h-[44px] items-center gap-3"><input type="checkbox" className="size-5 shrink-0" checked={confirmed} disabled={consentBusy} onChange={(event) => setConfirmed(event.target.checked)} /><span>我同意将上述历史发送给此目标 Agent。</span></label>
              <button type="button" className="min-h-[44px] rounded-control border border-hair px-4 text-primary disabled:opacity-40" disabled={!confirmed || consentBusy} onClick={() => void approveConsent()}>确认授权</button>
            </>}
          </div>}
          {consentError && <div role="alert" className="mt-2"><p>{consentError}</p><button type="button" className="min-h-11 text-link underline" disabled={consentBusy} onClick={() => void refreshConsent()}>重新读取授权</button></div>}
        </section>}
        <form onSubmit={(event) => { event.preventDefault(); void send(); }} className="rounded-control border border-hair bg-panel p-3">
          <textarea aria-label="消息" value={text} onChange={(event) => { const next = event.target.value; setText(next); try { localStorage.setItem(draft, next); setDraftSaved(true); } catch { setDraftSaved(false); } }} disabled={!thread.canSend || !!attempt} placeholder="输入第一条消息…" rows={4} className="w-full resize-y bg-transparent text-body text-primary outline-none disabled:opacity-60" />
          <div className="flex justify-end"><button type="submit" disabled={!maySend || !!attempt || busy || !text.trim()} className="min-h-11 rounded-control bg-action px-4 text-sub text-action-fg disabled:opacity-40">发送</button></div>
        </form>
        {!draftSaved && <p role="alert" className="mt-2 text-sub text-rust">无法保存本设备草稿，离开页面可能丢失文字。</p>}
        {(notice || attempt) && <div className="mt-3 text-sub text-secondary"><p role={attempt && !attempt.accepted ? 'alert' : 'status'}>{notice || (attempt?.accepted ? '首条消息已受理，请重新读取对话。' : '发送结果未确认，请核对原请求；不会自动重复发送。')}</p>{attempt && <button type="button" disabled={busy} onClick={() => void recheck()} className="min-h-11 text-link underline underline-offset-2">{attempt.accepted ? '重新读取对话' : '核对发送结果'}</button>}</div>}
      </div>
    </main>
  </div>;
}

/** Only rendered after the same Thread is freshly authorized as non-empty. */
export function EmptyThreadDraftNotice({ accountId, threadId }: { accountId: string; threadId: string }) {
  const key = attemptKey(accountId, threadId);
  const draft = draftKey(accountId, threadId);
  const [saved, setSaved] = useState(() => {
    const attempt = readAttempt(key);
    if (attempt?.accepted) return null;
    try { const text = attempt?.text ?? localStorage.getItem(draft); return text?.trim() ? { text, attempted: !!attempt } : null; } catch { return null; }
  });
  const [copied, setCopied] = useState(false);
  if (!saved) return null;
  return <aside role="status" className="shrink-0 border-b border-hair bg-panel px-4 py-3 text-sub text-secondary">
    <p>{saved.attempted ? '本设备的首条消息结果尚未确认，请核对对话内容；不会自动重发。' : '这个对话已有消息，本设备未发送的文字仍在这里。'}</p>
    <textarea readOnly aria-label="本设备保留的文字" value={saved.text} rows={2} className="mt-2 w-full resize-y rounded-control border border-hair bg-transparent p-2 text-body text-primary" />
    <div className="flex flex-wrap gap-4"><button type="button" className="min-h-11 text-link underline" onClick={() => { void navigator.clipboard.writeText(saved.text).then(() => setCopied(true)).catch(() => setCopied(false)); }}>{copied ? '已复制' : '复制文字'}</button><button type="button" className="min-h-11 text-link underline" onClick={() => setSaved(null)}>收起</button></div>
  </aside>;
}
