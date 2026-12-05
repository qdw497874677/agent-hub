import { useCallback, useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { newClientMessageId } from '../../atoms/pending-prompt.ts';
import { useAccount } from '../../shell/account-context.ts';
import type { ThreadIdentity } from '../../shell/app.tsx';
import { managedRequest, usableSteer, steerReceiptMatches, type SteerAvailability, type SteerIntent, type SteerReceipt } from './managed-thread-steer.ts';
import { choiceKey, ManagedComposer, ManagedTimeline, type ManagedChoice, type ManagedEvent } from './managed-thread-view.tsx';
import { ManagedThreadApproval } from './managed-thread-approval.tsx';
import { ThreadCollaboration } from './thread-collaboration.tsx';
import { newThreadDraft } from './thread-draft-storage.ts';
import { formatRoute } from '../../shell/route.ts';
import { openForkFromComposer } from '../../shell/api/thread-open.ts';

type Intent = { messageId: string; text: string; selection: { agentId: string; model: string }; disclosure: 'only-this' | 'with-history'; usePreviousConsent?: true };
type Receipt = { threadId: string; turnId: string; messageId: string; ordinal: number; state: 'queued' | 'granted' | 'completed' | 'not-sent'; reason?: string; bindingId?: string; sessionId?: string; deliveryId?: string };
type Saved = { steerPending?: SteerIntent | null; text: string; pending: Intent | null; consentConflict?: boolean; receipt?: Receipt | null; receipts?: Receipt[]; notSent?: string };
type Page = { events: ManagedEvent[]; nextCursor: number; hasMore: boolean };
type TurnTiming = { active?: { turnId: string; startedAt: number }; latestCompleted?: { turnId: string; startedAt: number; endedAt: number; cursor?: number } };
const empty: Saved = { text: '', pending: null };

/** The unified journal and composer are bound to Thread identity, not to the active Session. */
export function ManagedThreadChat({ thread }: { thread: ThreadIdentity }) {
  const account = useAccount();
  return account?.id ? <ManagedThreadChatForAccount key={`${account.id}:${thread.threadId}`} accountId={account.id} thread={thread} /> : null;
}

function ManagedThreadChatForAccount({ thread, accountId }: { thread: ThreadIdentity; accountId: string }) {
  const queries = useQueryClient();
  const base = `/api/threads/${encodeURIComponent(thread.threadId)}`;
  const storageKey = `agent-hub.managed-compose.v1:${encodeURIComponent(accountId)}:${encodeURIComponent(thread.threadId)}`;
  const [saved, setSaved] = useState<Saved>(() => {
    try { const data = JSON.parse(localStorage.getItem(storageKey) ?? 'null') as Saved | null; if (!data || typeof data.text !== 'string') return empty; return data.pending && data.receipt?.state === 'queued' && data.receipt.turnId ? { ...data, text: data.text === data.pending.text ? '' : data.text, pending: null, receipts: [...(data.receipts ?? []), data.receipt], receipt: null } : data; } catch { return empty; }
  });
  const savedRef = useRef(saved);
  const [choices, setChoices] = useState<ManagedChoice[]>([]);
  const [selected, setSelected] = useState('');
  const [disclosure, setDisclosure] = useState<'' | 'only-this' | 'with-history' | 'approved'>('');
  const [confirmedTarget, setConfirmedTarget] = useState('');
  const [consentRejected, setConsentRejected] = useState(false);
  const [events, setEvents] = useState<ManagedEvent[]>([]);
  const [cursor, setCursor] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [timing, setTiming] = useState<TurnTiming>({});
  const [choiceError, setChoiceError] = useState('');
  const [status, setStatus] = useState(saved.steerPending ? '上次补充结果待核对，原请求已保留。' : saved.pending ? '上次提交结果待核对，原请求已保留。' : saved.receipt?.state === 'queued' || saved.receipts?.length ? '有消息已受理，等待执行结果。可以继续写下一条。' : '');
  // Confirmed writes are announced once; the timeline is their durable home.
  // A queued, uncertain, or denied write still needs a visible explanation.
  useEffect(() => {
    if (status !== '消息已受理，运行结果见对话记录。' && status !== '已受理，等待运行结果。' && status !== '已接收补充，运行结果见对话记录。') return;
    const timer = window.setTimeout(() => setStatus(previous => previous === status ? '' : previous), 2400);
    return () => window.clearTimeout(timer);
  }, [status]);
  const [busy, setBusy] = useState(false);
  const [denied, setDenied] = useState(false);
  const [availability, setAvailability] = useState<SteerAvailability | null>(null);
  const [recoverableSteer, setRecoverableSteer] = useState(false);
  const preferenceKey = `agent-hub.thread-send-mode.v1:${encodeURIComponent(accountId)}`;
  const [preference, setPreference] = useState<'queue' | 'steer'>(() => { try { return localStorage.getItem(preferenceKey) === 'steer' ? 'steer' : 'queue'; } catch { return 'queue'; } });
  const alive = useRef(false);
  const controller = useRef(new AbortController());
  const loadingRef = useRef(false);
  const busyRef = useRef(false);
  const cursorRef = useRef(0);
  const choicesVersion = useRef(0);
  const onDenied = useCallback(() => { alive.current = false; setDenied(true); controller.current.abort(); choicesVersion.current++; setEvents([]); setChoices([]); setSelected(''); setAvailability(null); setTiming({}); savedRef.current = empty; setSaved(empty); }, []);
  const request = useCallback(async <T,>(path: string, init?: RequestInit) => {
    const response = await managedRequest<T>(accountId, path, init);
    if (response.status === 403 && alive.current && !init?.signal?.aborted) {
      if (path.startsWith(`${base}/events?`)) onDenied();
      else {
        // A refused write, receipt lookup or model choice isn't a history ACL.
        // Re-read current identity instead of discarding an authorized timeline.
        try {
          const access=await managedRequest<{thread?:ThreadIdentity}>(accountId,base,{signal:controller.current.signal});
          if (alive.current && !init?.signal?.aborted) {
            if (access.status===403 || access.status===404) onDenied();
            else if (access.status===200 && access.data.thread?.threadId===thread.threadId)
              void queries.invalidateQueries({queryKey:['thread',accountId,thread.threadId]});
          }
        } catch { /* the refusal stands; a network error is not a new read grant */ }
      }
    }
    return response;
  }, [accountId, base, onDenied, queries, thread.threadId]);
  const persist = useCallback((value: Saved) => {
    try { localStorage.setItem(storageKey, JSON.stringify(value)); } catch { setStatus('无法保存原请求，请检查浏览器存储后重试。'); return false; }
    savedRef.current = value; setSaved(value); return true;
  }, [storageKey]);
  const loadChoices = useCallback(async () => {
    const version = ++choicesVersion.current;
    try {
      const response = await request<{ choices: ManagedChoice[] }>(`${base}/choices`, { signal: controller.current.signal });
      if (!alive.current || choicesVersion.current !== version) return;
      if (response.status !== 200 || !Array.isArray(response.data.choices)) throw new Error();
      const valid = response.data.choices.filter(c => typeof c.agentId === 'string' && typeof c.model === 'string' && typeof c.label === 'string');
      setChoices(valid); setChoiceError('');
      const active = choiceKey({ agentId: thread.agentId, model: thread.model });
      setSelected(current => valid.some(c => choiceKey(c) === current) ? current : valid.some(c => choiceKey(c) === active) ? active : '');
    } catch { if (alive.current && choicesVersion.current === version) { setChoices([]); setSelected(''); setChoiceError('无法读取可选 Agent，请重试。'); } }
  }, [request, base, thread.agentId, thread.model]);
  const loadEvents = useCallback(async (after: number, reset = false) => {
    if (loadingRef.current) return;
    loadingRef.current = true; setLoading(true);
    try {
      const response = await request<Page>(`${base}/events?after=${after}`, { signal: controller.current.signal });
      if (!alive.current) return;
      if (response.status !== 200 || !Array.isArray(response.data.events) || !Number.isSafeInteger(response.data.nextCursor)) throw new Error();
      setEvents(previous => reset ? response.data.events : [...previous, ...response.data.events.filter(e => !previous.some(p => p.cursor === e.cursor))]);
      cursorRef.current = response.data.nextCursor; setCursor(response.data.nextCursor); setHasMore(response.data.hasMore === true); setError(null);
    } catch { if (alive.current) { setEvents([]); cursorRef.current = 0; setCursor(0); setHasMore(false); setError('对话记录读取失败或已无权访问。'); } }
    finally { loadingRef.current = false; if (alive.current) setLoading(false); }
  }, [request, base]);
  useEffect(() => {
    if (denied) return;
    alive.current = true; controller.current = new AbortController(); void loadEvents(0, true);
    const timer = window.setInterval(() => { if (alive.current && !loadingRef.current) void loadEvents(cursorRef.current); }, 4000);
    return () => { alive.current = false; controller.current.abort(); window.clearInterval(timer); };
  }, [loadEvents, denied]);
  useEffect(() => { if (!denied && thread.canSend) void loadChoices(); else { choicesVersion.current++; setChoices([]); setSelected(''); setChoiceError(''); } }, [loadChoices, denied, thread.canSend]);
  useEffect(() => {
    if (denied) return;
    let active = true;
    let version = 0;
    const abort = new AbortController();
    const refresh = async () => {
      const current = ++version;
      try {
        const response = await request<TurnTiming>(`${base}/turn-timing`, { signal: abort.signal, cache: 'no-store' });
        if (!active || current !== version) return;
        const value = response.status === 200 ? response.data : {};
        const validStart = (v: unknown): v is { turnId: string; startedAt: number } => !!v && typeof v === 'object' && typeof (v as { turnId?: unknown }).turnId === 'string' && Number.isSafeInteger((v as { startedAt?: unknown }).startedAt) && Number((v as { startedAt: number }).startedAt) >= 0;
        const running = validStart(value.active) ? value.active : undefined;
        const finished = validStart(value.latestCompleted) && Number.isSafeInteger(value.latestCompleted?.endedAt) && value.latestCompleted!.endedAt >= value.latestCompleted!.startedAt ? value.latestCompleted : undefined;
        setTiming({ ...(running ? { active: running } : {}), ...(finished ? { latestCompleted: finished } : {}) });
      } catch { if (active && current === version) setTiming({}); }
    };
    void refresh();
    const timer = window.setInterval(() => void refresh(), 4000);
    return () => { active = false; abort.abort(); window.clearInterval(timer); };
  }, [base, denied, request]);
  useEffect(() => {
    if (denied || !thread.canSend) { setAvailability(null); return; }
    let active = true;
    const abort = new AbortController();
    const refresh = async () => {
      try {
        const response = await request<SteerAvailability>(`${base}/steer`, { signal: abort.signal });
        if (active) setAvailability(response.status === 200 && typeof response.data.available === 'boolean' ? response.data : null);
      } catch { if (active) setAvailability(null); }
    };
    void refresh();
    const timer = window.setInterval(() => void refresh(), 4000);
    return () => { active = false; abort.abort(); window.clearInterval(timer); };
  }, [request, base, thread.bindingId, thread.agentId, thread.model, thread.canSend, denied]);
  useEffect(() => {
    if (denied || (!thread.canSend && !(savedRef.current.receipts?.length))) return;
    const checkReceipts = async () => {
      for (const receipt of savedRef.current.receipts ?? []) {
        try {
          const response = await request<{ receipt: Receipt | null }>(`${base}/turns/receipts/${encodeURIComponent(receipt.messageId)}`, { signal: controller.current.signal });
          if (!alive.current) return;
          const next = response.status === 200 ? response.data.receipt : null;
          if (!next || next.messageId !== receipt.messageId || next.threadId !== thread.threadId || next.turnId !== receipt.turnId || !['queued', 'granted', 'completed', 'not-sent'].includes(next.state)) continue;
          if (!persist({ ...savedRef.current, receipts: (savedRef.current.receipts ?? []).filter(item => item.messageId !== receipt.messageId).concat(next.state === 'queued' ? [next] : []), ...(next.state === 'not-sent' ? { notSent: typeof next.reason === 'string' ? next.reason : '消息未发送。' } : {}) })) continue;
          if (next.state === 'not-sent') setStatus('');
          else if (next.state !== 'queued') { setStatus('消息已受理，运行结果见对话记录。'); void queries.invalidateQueries({ queryKey: ['thread', accountId, thread.threadId] }); }
        } catch { /* keep receipt until it can be checked */ }
      }
    };
    void checkReceipts();
    const timer = window.setInterval(() => void checkReceipts(), 4000);
    return () => window.clearInterval(timer);
  }, [request, base, thread.threadId, thread.canSend, accountId, persist, queries, denied]);
  const accept = (receipt: Receipt | null | undefined, intent: Intent) => {
    if (!receipt || receipt.threadId !== thread.threadId || receipt.messageId !== intent.messageId || !receipt.turnId || !['queued', 'granted', 'completed', 'not-sent'].includes(receipt.state)) return false;
    if (receipt.state === 'not-sent') {
      if (!persist({ ...savedRef.current, pending: null, consentConflict: false, receipt: null, notSent: typeof receipt.reason === 'string' ? receipt.reason : '消息未发送，原文已保留。' })) return false;
      setStatus('');
      return true;
    }
    if (receipt.state === 'queued') { if (!persist({ ...savedRef.current, text: savedRef.current.text === intent.text ? '' : savedRef.current.text, pending: null, consentConflict: false, receipt: null, receipts: [...(savedRef.current.receipts ?? []).filter(item => item.messageId !== receipt.messageId), receipt] })) return false; setStatus('已受理，等待执行结果。可以继续写下一条。'); }
    else {
      if (receipt.state === 'granted' && (!receipt.bindingId || !receipt.sessionId || !receipt.deliveryId)) return false;
      if (!persist({ ...savedRef.current, text: savedRef.current.text === intent.text ? '' : savedRef.current.text, pending: null, consentConflict: false, receipt: null })) return false; setStatus('已受理，等待运行结果。');
      void queries.invalidateQueries({ queryKey: ['thread', accountId, thread.threadId] });
      void loadEvents(cursorRef.current);
    }
    return true;
  };
  const check = async () => {
    const intent = savedRef.current.pending; if (!intent || busyRef.current) return;
    busyRef.current = true; setBusy(true); setStatus('正在核对结果…');
    try {
      const response = await request<{ receipt: Receipt | null }>(`${base}/turns/receipts/${encodeURIComponent(intent.messageId)}`, { signal: controller.current.signal });
      if (!alive.current) return;
      if (response.status === 200 && response.data.receipt === null && savedRef.current.consentConflict) { if (persist({ ...savedRef.current, pending: null, consentConflict: false })) { setStatus('原请求未受理，请重新确认分享范围。'); setConsentRejected(true); setDisclosure(''); setConfirmedTarget(''); void loadChoices(); } }
      else if (response.status === 200 && response.data.receipt === null) setStatus('尚未查到结果；原请求已保留，不会自动再次提交。');
      else if (response.status !== 200 || !accept(response.data.receipt, intent)) setStatus('无法确认结果，原请求已保留。');
    } catch { if (alive.current) setStatus(navigator.onLine ? '核对失败，原请求已保留。' : '当前离线，原请求已保留。'); }
    finally { busyRef.current = false; if (alive.current) setBusy(false); }
  };
  const submit = async (intent: Intent) => {
    if (busyRef.current || !thread.canSend || !persist({ ...savedRef.current, pending: intent })) return;
    busyRef.current = true; setBusy(true); setStatus('正在提交…');
    try {
      const response = await request<{ receipt?: Receipt }>(`${base}/turns`, { method: 'POST', signal: controller.current.signal, body: JSON.stringify(intent) });
      if (!alive.current) return;
      if (response.status === 409 && intent.usePreviousConsent) { persist({ ...savedRef.current, consentConflict: true }); setConsentRejected(true); setStatus('历史分享授权可能已变化，请先核对原请求是否受理。'); }
      else if ((response.status !== 200 && response.status !== 202) || !accept(response.data.receipt, intent)) setStatus('提交结果未确认，原请求已保留；请先核对。');
    } catch { if (alive.current) setStatus(navigator.onLine ? '提交结果未知，原请求已保留；请先核对。' : '当前离线，提交结果未知，原请求已保留。'); }
    finally { busyRef.current = false; if (alive.current) setBusy(false); }
  };
  const acceptSteer = (receipt: SteerReceipt | null | undefined, intent: SteerIntent) => {
    if (!steerReceiptMatches(receipt, thread.threadId, intent) || receipt.state !== 'accepted') return false;
    if (!persist({ ...savedRef.current, text: savedRef.current.text === intent.text ? '' : savedRef.current.text, steerPending: null })) return false;
    setStatus('已接收补充，运行结果见对话记录。');
    void loadEvents(cursorRef.current);
    return true;
  };
  const checkSteer = async () => {
    const intent = savedRef.current.steerPending; if (!intent || busyRef.current) return;
    busyRef.current = true; setBusy(true); setStatus('正在核对补充结果…');
    try {
      const response = await request<{ receipt: SteerReceipt | null }>(`${base}/steer/receipts/${encodeURIComponent(intent.messageId)}`, { signal: controller.current.signal });
      if (!alive.current) return;
      if (response.status === 200 && acceptSteer(response.data.receipt, intent)) return;
      setRecoverableSteer(response.status === 200 && steerReceiptMatches(response.data.receipt, thread.threadId, intent) && response.data.receipt.state === 'not_sent');
      setStatus(response.status === 403 ? '当前账号无权核对，原文已保留。' : steerReceiptMatches(response.data.receipt, thread.threadId, intent) && response.data.receipt.state === 'not_sent' ? '补充未发送；原文已保留，不会自动改为排队。' : '补充结果尚未确认，原文已保留，不会自动重发。');
    } catch { if (alive.current) setStatus('核对失败，原文已保留。'); }
    finally { busyRef.current = false; if (alive.current) setBusy(false); }
  };
  const submitSteer = async (intent: SteerIntent) => {
    if (busyRef.current || !thread.canSend || !persist({ ...savedRef.current, steerPending: intent })) return;
    setRecoverableSteer(false);
    busyRef.current = true; setBusy(true); setStatus('正在提交补充…');
    try {
      const response = await request<{ receipt: SteerReceipt | null }>(`${base}/steer`, { method: 'POST', signal: controller.current.signal, body: JSON.stringify(intent) });
      if (!alive.current) return;
      if ((response.status === 200 || response.status === 202) && acceptSteer(response.data.receipt, intent)) return;
      setStatus(response.status === 403 ? '当前账号无权发送，原文已保留。' : '补充结果未确认，原文已保留；请核对结果。');
    } catch { if (alive.current) setStatus('补充结果未知，原文已保留；请核对结果。'); }
    finally { busyRef.current = false; if (alive.current) setBusy(false); }
  };
  const target = choices.find(c => choiceKey(c) === selected);
  const recoverSteer = () => {
    const current = savedRef.current; const pending = current.steerPending;
    if (!recoverableSteer || !pending) return;
    if (current.text && current.text !== pending.text) { setStatus('当前草稿已有内容，原文仍保留，未覆盖草稿。'); return; }
    if (persist({ ...current, text: current.text || pending.text, steerPending: null })) { setRecoverableSteer(false); setStatus('原文已取回，尚未发送。'); }
  };
  const steerReady = usableSteer(availability, target, thread);
  const changedTarget = !!target && (target.agentId !== thread.agentId || target.model !== thread.model);
  const mode = preference === 'steer' && !changedTarget ? 'steer' : 'queue';
  const setMode = (value: 'queue' | 'steer') => { if (value === 'steer' && !steerReady) return; setPreference(value); try { localStorage.setItem(preferenceKey, value); } catch { /* preference is optional */ } };
  const changed = changedTarget;
  const confirmationKey = `${thread.bindingId ?? ''}:${selected}`;
  const effectiveDisclosure = changed ? (target?.historyAvailable ? confirmedTarget === confirmationKey ? disclosure === 'approved' && !target.historyApproved ? '' : disclosure : target.historyApproved && !consentRejected ? 'approved' : '' : 'only-this') : 'only-this';
  if (denied) return <p role="alert" className="p-4 text-sub text-secondary">当前账号无法访问此对话。</p>;
  return <div className="flex min-h-0 flex-1 flex-col" data-testid="managed-thread-chat">
    <ThreadCollaboration threadId={thread.threadId} accountId={accountId} onDenied={onDenied} />
    <div className="min-h-0 flex-1 overflow-y-auto"><ManagedTimeline onQuote={thread.canSend && !saved.pending && !saved.steerPending && !busy ? text => { const quoted = text.split("\n").map(line => `> ${line}`).join("\n"); persist({ ...savedRef.current, text: `${savedRef.current.text}${savedRef.current.text ? "\n\n" : ""}${quoted}\n\n` }); document.getElementById("managed-message")?.focus(); } : undefined} accountId={accountId} events={events} timing={timing} completedEvent={timing.latestCompleted && Number.isSafeInteger(timing.latestCompleted.cursor) && timing.latestCompleted.cursor! > 0 ? { turnId: timing.latestCompleted.turnId, cursor: timing.latestCompleted.cursor! } : undefined} sourceLabel={item => item.agentId ? `${item.agentId}${item.model ? ` · ${item.model}` : ''}` : null} hasMore={hasMore} loading={loading} error={error} onMore={() => void loadEvents(cursor)} onRetry={() => void loadEvents(0, true)} approval={row => accountId ? <ManagedThreadApproval key={`${row.cursor}:${JSON.stringify(row.action)}`} threadId={thread.threadId} accountId={accountId} row={row} onDenied={onDenied} /> : null} /></div>
    {choiceError ? <p role="alert" className="mx-auto w-full max-w-3xl px-4 text-meta text-rust">{choiceError} <button className="underline" onClick={() => void loadChoices()}>重试</button></p> : null}
    {saved.notSent ? <p role="status" className="mx-auto w-full max-w-3xl px-4 text-sub text-secondary">消息未发送。{saved.notSent} <button type="button" className="min-h-[44px] text-link underline" onClick={() => { const { notSent: _notSent, ...rest } = savedRef.current; persist(rest); }}>知道了</button></p> : null}
    {!thread.canSend && status ? <p role="status" className="mx-auto w-full max-w-3xl px-4 text-sub text-secondary">{status}</p> : null}
    {!thread.canSend ? <p className="mx-auto w-full max-w-3xl px-4 py-2 text-sub text-secondary">此对话为只读。</p> : <ManagedComposer commandHost={{ onNew: async () => { window.location.hash = formatRoute({ page: "thread-drafts", draftId: newThreadDraft(accountId, thread.projectId) }); }, onFork: () => openForkFromComposer(accountId, { kind: "thread", id: thread.threadId }) }} onCommandError={setStatus} choices={choices} selected={selected} onSelect={value => { setSelected(value); setDisclosure(''); setConfirmedTarget(''); setConsentRejected(false); }} text={saved.text} onText={text => { persist({ ...savedRef.current, text }); }} disabled={!target || !!choiceError} sendBlocked={!effectiveDisclosure || (mode === 'steer' && !steerReady)} busy={busy} pending={!!saved.pending || !!saved.steerPending} mode={mode} steerAvailable={steerReady} onMode={setMode} recoverable={recoverableSteer && !!saved.steerPending} onRecover={recoverSteer} status={status} disclosure={changed ? <fieldset className="mb-3 border-t border-hair pt-2 text-sub text-secondary"><legend className="sr-only">分享范围</legend><p className="mb-2">发送给 {target?.label}。新 Agent 不会自动继承历史或授权。</p>{target?.historyAvailable ? <><label className="mr-4 inline-flex min-h-11 items-center gap-2"><input type="radio" name="thread-disclosure" checked={confirmedTarget === confirmationKey && disclosure === 'only-this'} onChange={() => { setDisclosure('only-this'); setConfirmedTarget(confirmationKey); }} />仅发送本条</label><label className="inline-flex min-h-11 items-center gap-2"><input type="radio" name="thread-disclosure" checked={confirmedTarget === confirmationKey && disclosure === 'with-history'} onChange={() => { setDisclosure('with-history'); setConfirmedTarget(confirmationKey); }} />同时分享当前可用历史</label>{target.historyApproved ? <label className="inline-flex min-h-11 items-center gap-2"><input type="radio" name="thread-disclosure" checked={effectiveDisclosure === 'approved'} onChange={() => { setDisclosure('approved'); setConfirmedTarget(confirmationKey); }} />使用已确认的历史分享范围</label> : null}<p className="text-meta">分享范围以提交时的历史为准，不包含之后的回复。</p></> : <p>仅发送本条；当前不能分享历史。</p>}</fieldset> : undefined} onSend={() => { if (target && mode === 'steer' && steerReady) { void submitSteer({ messageId: `msg_${newClientMessageId()}`, text: saved.text, selection: { agentId: target.agentId, model: target.model }, expectedTurnId: availability.turnId }); return; } if (target && effectiveDisclosure) void submit({ messageId: `msg_${newClientMessageId()}`, text: saved.text, selection: { agentId: target.agentId, model: target.model }, disclosure: effectiveDisclosure === 'approved' ? 'with-history' : effectiveDisclosure, ...(effectiveDisclosure === 'approved' ? { usePreviousConsent: true as const } : {}) }); }} onCheck={() => void (saved.steerPending ? checkSteer() : check())} />}
  </div>;
}
