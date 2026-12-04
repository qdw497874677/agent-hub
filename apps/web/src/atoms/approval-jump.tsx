import { useEffect, useState, type RefObject } from 'react';
import type { Block } from './live.ts';
import { useApprovalAnswer } from './approval-answer.ts';

type ApprovalBlock = Extract<Block, { kind: 'approval' }>;

/**
 * 待审批条（参照 t3code 的输入框审批面板，designs/02-approval-bar-actions.md）：
 * 审批卡片滚出视野时，在输入框上方给出命令和「允许 / 拒绝」，可以直接回答。
 * 提交、防重复、核对结果和卡片共用 approval-store：两处同时点也只发一次。
 * 卡片在视野里时不重复显示；不抢焦点，Alt+Y / Alt+N 只在输入框或这条里生效。
 */
export function ApprovalBar({ host, blocks, sessionId, accountId }: { host: RefObject<HTMLElement | null>; blocks: readonly ApprovalBlock[]; sessionId: string; accountId: string | null }) {
  const [now, setNow] = useState(() => Date.now());
  const pending = blocks.filter((block) => block.resolved === null && (block.expiresAt === null || block.expiresAt > now));
  const timed = pending.some((block) => block.expiresAt !== null);
  useEffect(() => {
    if (!timed) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [timed]);
  const first = pending[0];
  if (!first || accountId === null) return null;
  return <PendingApproval key={first.id} host={host} block={first} more={pending.length - 1} sessionId={sessionId} accountId={accountId} now={now} />;
}

function PendingApproval({ host, block, more, sessionId, accountId, now }: { host: RefObject<HTMLElement | null>; block: ApprovalBlock; more: number; sessionId: string; accountId: string; now: number }) {
  const state = useApprovalAnswer(accountId, sessionId, block.id);
  const [card, setCard] = useState<HTMLElement | null>(null);
  const [away, setAway] = useState(false);
  useEffect(() => {
    const find = () => {
      const element = host.current?.querySelector<HTMLElement>(`[data-testid="msg-approval"][data-approval-id="${CSS.escape(block.id)}"]`) ?? null;
      setCard((current) => current === element ? current : element);
    };
    find();
    const timer = window.setInterval(find, 1_000);
    return () => window.clearInterval(timer);
  }, [host, block.id]);
  useEffect(() => {
    // 卡片不在页面上（比如在别的页签）也算看不到
    if (card === null || typeof IntersectionObserver === 'undefined') { setAway(card === null); return; }
    const observer = new IntersectionObserver(([entry]) => setAway(entry !== undefined && !entry.isIntersecting), { threshold: 0.5 });
    observer.observe(card);
    return () => observer.disconnect();
  }, [card]);
  const resolved = state.checkedResolution;
  const open = resolved === null && state.submitted === null && !state.uncertain;
  const answer = (decision: 'allow' | 'deny') => { if (open && state.busy === null) void state.answer(decision); };
  useEffect(() => {
    if (!away || !open) return;
    const onKey = (event: KeyboardEvent) => {
      if (!event.altKey || event.metaKey || event.ctrlKey || event.shiftKey || event.isComposing) return;
      const decision = event.code === 'KeyY' ? 'allow' : event.code === 'KeyN' ? 'deny' : null;
      if (!decision) return;
      const target = event.target instanceof HTMLElement ? event.target : null;
      if (!target?.closest('[data-testid="composer-editor"], [data-testid="approval-bar"]') || !host.current?.contains(target)) return;
      event.preventDefault();
      answer(decision);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  });
  if (!away || resolved !== null || state.accessDenied) return null;
  const left = block.expiresAt === null ? null : Math.max(0, Math.ceil((block.expiresAt - now) / 1000));
  const jump = () => {
    if (!card) return;
    const smooth = !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    card.scrollIntoView({ block: 'center', behavior: smooth ? 'smooth' : 'auto' });
    card.querySelector<HTMLElement>('[data-testid="approval-allow"], [data-testid="approval-check"]')?.focus({ preventScroll: true });
  };
  const button = 'min-h-[44px] rounded-sm border px-3 disabled:opacity-50 md:min-h-8';
  return (
    <div role="group" aria-label="需要你批准" data-testid="approval-bar" data-state={state.submitted !== null ? 'submitted' : state.uncertain ? 'unknown' : 'open'} className="mb-1.5 flex flex-col gap-1.5 rounded-sm border-l-2 border-ochre bg-ochre/10 px-3 py-2 text-meta text-primary">
      <div className="flex items-center gap-2">
        <span className="font-medium text-ochre">需要你批准</span>
        {left !== null && open ? <span className="text-tertiary" data-testid="approval-bar-countdown">{left} 秒</span> : null}
        <span className="flex-1" />
        {more > 0 ? <span className="text-tertiary">还有 {more} 条</span> : null}
        <button type="button" data-testid="approval-jump-go" className="min-h-[44px] text-link underline underline-offset-2 md:min-h-0" onClick={jump}>在记录里看</button>
      </div>
      <pre className="line-clamp-2 whitespace-pre-wrap break-words font-mono text-secondary">{block.title || '（运行时没说要做什么）'}</pre>
      {open ? (
        <div className="flex gap-2">
          <button type="button" data-testid="approval-bar-allow" aria-keyshortcuts="Alt+Y" title="Alt+Y" className={`${button} border-rule bg-card-raised font-medium hover:bg-card`} disabled={state.busy !== null} onClick={() => answer('allow')}>
            {state.busy === 'allow' ? '发送中…' : '允许（仅这一次）'}
          </button>
          <button type="button" data-testid="approval-bar-deny" aria-keyshortcuts="Alt+N" title="Alt+N" className={`${button} border-rust text-rust hover:bg-rust/10`} disabled={state.busy !== null} onClick={() => answer('deny')}>
            {state.busy === 'deny' ? '发送中…' : '拒绝'}
          </button>
        </div>
      ) : state.submitted !== null ? (
        <p role="status" className="text-secondary" data-testid="approval-bar-submitted">已提交，等待结果确认</p>
      ) : (
        <p role="status" className="text-secondary">提交结果待确认 · <button type="button" className="text-link underline underline-offset-2" disabled={state.checking} onClick={() => void state.check()}>{state.checking ? '正在核对…' : '核对会话记录'}</button></p>
      )}
      {state.error && open ? <p role="alert" className="text-rust">{state.error}</p> : null}
    </div>
  );
}
