import { useEffect, useRef, useState, type ReactNode } from 'react';
import { LogMarkdown } from '../../atoms/log-markdown.tsx';

/** Values displayed here must come from the Thread's authorized choices. */
export interface ManagedChoice { agentId: string; model: string; label: string; historyAvailable: boolean; historyApproved?: boolean }
export interface ApprovalAction { bindingId: string; approvalId: string; turnId: string; deliveryId: string; sourceSeq: number }
export interface ManagedEvent { cursor: number; bindingId?: string; sessionId?: string; sourceSeq?: number; at: number; agentId?: string; model?: string; event: Record<string, unknown>; action?: ApprovalAction }
export const choiceKey = (choice: Pick<ManagedChoice, 'agentId' | 'model'>) => JSON.stringify([choice.agentId, choice.model]);

const labels: Record<string, string> = { prompt: '消息', steer: '补充当前轮', text: '回复', thinking: '思考', tool_call: '工具调用', tool_result: '工具结果', artifact: '产物', ended: '本轮结束', diagnostic: '提示', context_usage: '上下文', compaction: '上下文整理', approval: '审批记录', subagent: '子会话', unavailable: '记录不可显示' };

/** Timing is an authorized server projection; a cursor association must be independently proven. */
export interface ManagedTurnTiming {
  active?: { turnId: string; startedAt: number };
  latestCompleted?: { turnId: string; startedAt: number; endedAt: number };
}

function duration(startedAt: number, endedAt: number): string | null {
  if (!Number.isSafeInteger(startedAt) || !Number.isSafeInteger(endedAt) || startedAt < 0 || endedAt < startedAt) return null;
  const seconds = Math.floor((endedAt - startedAt) / 1000);
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor(seconds / 60) % 60;
  const rest = seconds % 60;
  return hours ? `${hours}:${String(minutes).padStart(2, '0')}:${String(rest).padStart(2, '0')}` : `${minutes}:${String(rest).padStart(2, '0')}`;
}

/** Local ticking is isolated from the timeline and composer; server polling owns the actual state. */
function ManagedActiveTurn({ startedAt }: { startedAt: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [startedAt]);
  const elapsed = duration(startedAt, now);
  return <div className="flex min-h-8 items-center gap-2 text-meta text-secondary">
    <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-current" />
    <span>运行中</span>{elapsed !== null ? <span className="inline-block min-w-[8ch] tabular-nums">· 已用时 {elapsed}</span> : null}
  </div>;
}

/** Event origin is never inferred from the currently selected draft recipient. */
export function ManagedTimeline({ events, sourceLabel, accountId, hasMore, loading, error, onMore, onRetry, approval, timing, completedEvent }: {
  events: readonly ManagedEvent[];
  sourceLabel: (event: ManagedEvent) => string | null;
  accountId: string;
  hasMore: boolean;
  loading: boolean;
  error: string | null;
  onMore: () => void;
  onRetry: () => void;
  approval?: (event: ManagedEvent) => ReactNode;
  timing?: ManagedTurnTiming;
  /** Only pass a cursor when it is proven to be the ended event for this exact turn. */
  completedEvent?: { turnId: string; cursor: number };
}) {
  const groups: ManagedEvent[] = [];
  let boundary = false;
  for (const item of events) {
    const kind = item.event.kind;
    if (kind === 'ended') {
      boundary = true;
      if (timing?.latestCompleted?.turnId === completedEvent?.turnId && item.cursor === completedEvent?.cursor) groups.push(item);
      continue;
    }
    if (kind === 'context_usage') continue;
    const previous = groups.at(-1);
    if (!boundary && (kind === 'text' || kind === 'thinking') && typeof item.bindingId === 'string' && previous?.event.kind === kind && previous.bindingId === item.bindingId && previous.event.subagentId === item.event.subagentId && typeof previous.event.delta === 'string' && typeof item.event.delta === 'string') {
      groups[groups.length - 1] = { ...previous, event: { ...previous.event, delta: previous.event.delta + item.event.delta } };
    } else groups.push(item);
    boundary = false;
  }
  return <section aria-label="对话记录" className="mx-auto flex w-full max-w-3xl flex-col gap-3 px-4 py-5 sm:px-6">
    {groups.map(item => {
      const event = item.event;
      const kind = typeof event.kind === 'string' ? event.kind : 'unavailable';
      const details = [event.title, event.text, event.delta, event.detail, event.name, event.input, event.output, event.path, event.reason, event.decision, event.outcome, event.phase].filter((value): value is string => typeof value === 'string' && value.length > 0);
      const origin = sourceLabel(item);
      const author = event.author && typeof event.author === 'object' ? event.author as { id?: unknown; name?: unknown } : null;
      const authorLabel = author && typeof author.id === 'string' && author.id === accountId ? '你' : author && typeof author.name === 'string' && author.name.trim() ? author.name : '发送者';
      if (kind === 'ended') {
        const completed = timing?.latestCompleted;
        const elapsed = completed ? duration(completed.startedAt, completed.endedAt) : null;
        return elapsed === null ? null : <p key={item.cursor} className="min-h-8 text-meta text-tertiary tabular-nums">本轮结束 · 用时 {elapsed}</p>;
      }
      if (kind === 'turn-not-sent') return <p key={item.cursor} role="status" className="text-meta text-secondary">{authorLabel}的排队消息未发送。{event.reason === 'author-or-environment-unavailable' ? '参与资格或执行环境已变化。' : null}</p>;
      if (kind === 'tool_call' || kind === 'tool_result') return <details key={item.cursor} className="text-meta text-secondary"><summary className="cursor-pointer">{labels[kind]}{typeof event.name === 'string' ? ` · ${event.name}` : ''}</summary>{details.slice(1).map((value, i) => <pre key={i} className="whitespace-pre-wrap break-words">{value}</pre>)}</details>;
      return <article key={item.cursor} className="rounded-md border border-hair bg-panel px-4 py-3">
        <h2 className="text-meta text-tertiary">{kind === 'prompt' ? authorLabel : labels[kind] ?? '记录'}{origin && kind !== 'prompt' ? ` · ${origin}` : ''}</h2>
        {details.map((value, i) => kind === 'text' ? <LogMarkdown key={i} body={value} className="mt-1 break-words text-chat text-primary" /> : <p key={i} className="mt-1 whitespace-pre-wrap break-words text-sub text-primary">{value}</p>)}
        {kind === 'approval' ? approval?.(item) : null}
      </article>;
    })}
    {timing?.active ? <ManagedActiveTurn key={timing.active.turnId} startedAt={timing.active.startedAt} /> : null}
    {loading ? <p role="status" className="text-sub text-secondary">正在读取对话…</p> : null}
    {error ? <p role="alert" className="text-sub text-secondary">{error} <button type="button" className="text-link underline" onClick={onRetry}>重试</button></p> : null}
    {!loading && !error && events.length === 0 ? <p className="text-sub text-tertiary">暂无对话记录。</p> : null}
    {hasMore && !error ? <button type="button" className="min-h-11 self-start text-sub text-link underline" disabled={loading} onClick={onMore}>加载更多</button> : null}
  </section>;
}

/** The owner supplies frozen send/retry handlers; this component never sends on selection. */
export function ManagedComposer({ choices, selected, onSelect, text, onText, disabled, sendBlocked, busy, pending, status, disclosure, onSend, onCheck, mode, steerAvailable, onMode, recoverable, onRecover }: {
  choices: readonly ManagedChoice[];
  selected: string;
  onSelect: (value: string) => void;
  text: string;
  onText: (value: string) => void;
  disabled: boolean;
  sendBlocked: boolean;
  busy: boolean;
  pending: boolean;
  status: string;
  disclosure?: ReactNode;
  onSend: () => void;
  onCheck: () => void;
  mode: 'queue' | 'steer';
  steerAvailable: boolean;
  onMode: (mode: 'queue' | 'steer') => void;
  recoverable: boolean;
  onRecover: () => void;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const timer = useRef<number | null>(null);
  const longPressed = useRef(false);
  const clearTimer = () => { if (timer.current !== null) window.clearTimeout(timer.current); timer.current = null; };
  useEffect(() => () => clearTimer(), []);
  return <div className="mx-auto w-full max-w-3xl px-4 pb-4 sm:px-6">
    <div className="rounded-md border border-hair bg-panel p-3" onKeyDown={event => { if (event.altKey && event.key === 'ArrowDown' && !busy && !pending) { event.preventDefault(); setMenuOpen(true); } if (event.key === 'Escape') setMenuOpen(false); }}>
      <div className="mb-2 flex flex-wrap items-center gap-2 text-sub text-secondary">
        <label htmlFor="managed-recipient">下一条发送给</label>
        <select id="managed-recipient" className="min-h-11 max-w-full rounded-control border border-hair bg-canvas px-2 text-primary" value={selected} disabled={disabled || busy || pending || choices.length === 0} onChange={event => { setMenuOpen(false); onSelect(event.target.value); }}>
          <option value="">选择 Agent 和模型</option>
          {choices.map(choice => <option key={choiceKey(choice)} value={choiceKey(choice)}>{choice.label} · {choice.model}</option>)}
        </select>
      </div>
      <label className="sr-only" htmlFor="managed-message">继续对话</label>
      <textarea id="managed-message" maxLength={32000} className="min-h-20 w-full resize-y bg-transparent text-body text-primary outline-none" placeholder="继续这段对话…" value={text} disabled={disabled || busy || pending} onChange={event => onText(event.target.value)} />
      {disclosure}
      <div className="flex flex-wrap items-center justify-between gap-2"><p role="status" className="text-meta text-secondary">{status}</p><div className="flex gap-2">
        {pending ? <><button type="button" className="min-h-11 px-3 text-sub text-link underline" disabled={busy} onClick={onCheck}>核对结果</button>{recoverable ? <button type="button" className="min-h-11 px-3 text-sub text-link underline" disabled={busy} onClick={onRecover}>取回原文</button> : null}</> : <>
          <div className="relative">
            <button type="button" aria-label="发送方式" aria-expanded={menuOpen} title="发送方式（Alt+↓）" className="min-h-11 rounded-control border border-hair px-3 text-sub text-secondary" disabled={disabled || busy} onClick={() => setMenuOpen(open => !open)}>{mode === 'steer' ? steerAvailable ? '补充当前轮' : '补充不可用' : '排队'} ▾</button>
            {menuOpen ? <div role="group" aria-label="选择发送方式" className="absolute bottom-full right-0 z-20 mb-2 w-52 rounded-md border border-hair bg-panel p-1 shadow-lg">
              <button type="button" aria-pressed={mode === 'queue'} className="min-h-11 w-full rounded-control px-3 text-left text-sub hover:bg-canvas" onClick={() => { onMode('queue'); setMenuOpen(false); }}>排队发送{mode === 'queue' ? ' ✓' : ''}</button>
              <button type="button" aria-pressed={mode === 'steer'} disabled={!steerAvailable} className="min-h-11 w-full rounded-control px-3 text-left text-sub hover:bg-canvas disabled:opacity-40" onClick={() => { onMode('steer'); setMenuOpen(false); }}>补充当前轮{!steerAvailable ? '（不可用）' : mode === 'steer' ? ' ✓' : ''}</button>
            </div> : null}
          </div>
          <button type="button" className="min-h-11 rounded-control bg-fg px-4 text-sub text-bg disabled:opacity-40" disabled={disabled || sendBlocked || busy || !selected || !text.trim()} onPointerDown={event => { if (event.pointerType !== 'touch') return; longPressed.current = false; clearTimer(); timer.current = window.setTimeout(() => { longPressed.current = true; setMenuOpen(true); }, 500); }} onPointerUp={clearTimer} onPointerCancel={() => { clearTimer(); longPressed.current = false; }} onPointerLeave={clearTimer} onContextMenu={event => event.preventDefault()} onClick={event => { if (event.detail === 0) longPressed.current = false; if (longPressed.current) { longPressed.current = false; return; } onSend(); }}>{mode === 'steer' ? '补充' : '发送'}</button>
        </>}
      </div></div>
    </div>
  </div>;
}
