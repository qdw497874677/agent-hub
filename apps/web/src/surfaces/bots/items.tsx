import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { botsV2Api, type BotV2Item, type BotV2ItemStatus, type BotV2NeedsYou, type BotV2Pr, type BotV2View } from '../../shell/api.ts';
import { INPUT, SMALL, errorText } from '../../shell/admin/shared.tsx';
import { formatRoute } from '../../shell/route.ts';
import { BOTS_V2_KEY } from './shared.tsx';

export const ITEM_STATUS_LABEL: Record<BotV2ItemStatus, string> = { planned: '计划中', working: '在做', waiting: '在等', needs_you: '等你', done: '完成', canceled: '取消' };
const STATUS_TONE: Record<BotV2ItemStatus, string> = {
  planned: 'bg-panel text-secondary', working: 'bg-[#e8f0fb] text-[#2f5d9a]', waiting: 'bg-panel text-secondary',
  needs_you: 'bg-[#fbecd5] text-[#a15c07]', done: 'bg-[#e7f3ea] text-[#2f6b3d]', canceled: 'bg-panel text-tertiary'
};
const WORK_LABEL: Record<string, string> = { starting: '启动中', working: '在跑', idle: '这轮跑完', completed: '完成', failed: '失败', stopped: '已停' };

function useInvalidate() {
  const qc = useQueryClient();
  return () => void qc.invalidateQueries({ queryKey: BOTS_V2_KEY });
}

/** 「等你」里的一条：item 可以点选项或自己写一句；审批跳到会话；名单申请跳到设置。 */
export function NeedsYouCard({ bot, need }: { bot: BotV2View; need: BotV2NeedsYou }) {
  const [draft, setDraft] = useState('');
  const invalidate = useInvalidate();
  const answer = useMutation({ mutationFn: (text: string) => botsV2Api.updateItem(bot.botId, need.item!, { answer: text }), onSuccess: () => { setDraft(''); invalidate(); } });
  const link = need.kind === 'approval' && need.sessionId && need.projectId ? formatRoute({ page: 'project', projectId: need.projectId, view: 'focus', sessionId: need.sessionId })
    : need.kind === 'asker-request' ? formatRoute({ page: 'bot', botId: bot.botId, section: 'settings', settingsTab: 'askers' }) : null;
  return <div data-testid="bot-need" data-kind={need.kind} className="rounded-[10px] border border-[#efd9b4] bg-[#fdf6e9] px-3 py-2 text-sub">
    <div className="flex items-start gap-2">
      <span className="mt-1.5 size-2 shrink-0 rounded-full bg-[#d98a1c]" />
      <div className="min-w-0 flex-1">
        <p className="truncate font-medium text-primary">{need.title}</p>
        {need.text ? <p className="mt-0.5 whitespace-pre-wrap text-meta text-secondary">{need.text}</p> : null}
        {need.askedBy ? <p className="mt-0.5 text-meta text-[#8a5a0b]" data-testid="bot-need-asked-by">由 {need.askedBy} 提问</p> : null}
      </div>
      {link ? <a href={link} className="shrink-0 text-meta font-medium text-[#8a5a0b]" data-testid="bot-need-open">{need.kind === 'approval' ? '去审批 ›' : '去处理 ›'}</a> : null}
    </div>
    {need.kind === 'item' ? <div className="mt-2 flex flex-wrap items-center gap-2 pl-4">
      {(need.choices ?? []).map((c) => <button key={c} type="button" className={SMALL} data-testid="bot-need-choice" disabled={answer.isPending} onClick={() => answer.mutate(c)}>{c}</button>)}
      <form className="flex min-w-[180px] flex-1 gap-2" onSubmit={(e) => { e.preventDefault(); if (draft.trim()) answer.mutate(draft.trim()); }}>
        <input data-testid="bot-need-answer" className={`${INPUT} min-h-[32px] flex-1 py-1`} placeholder="自己写一句…" value={draft} onChange={(e) => setDraft(e.target.value)} />
        <button type="submit" className={SMALL} data-testid="bot-need-send" disabled={!draft.trim() || answer.isPending}>回复</button>
      </form>
      {answer.isError ? <p role="alert" className="w-full text-meta text-rust">{errorText(answer.error)}</p> : null}
    </div> : null}
  </div>;
}

export function NeedsYouList({ bot }: { bot: BotV2View }) {
  const needs = useQuery({ queryKey: [...BOTS_V2_KEY, 'needs-you'], queryFn: botsV2Api.needsYou, enabled: bot.isOwner, refetchInterval: 10_000 });
  const mine = (needs.data ?? []).filter((n) => n.botId === bot.botId);
  if (mine.length === 0) return null;
  return <section className="flex flex-col gap-2" data-testid="bot-needs">
    <h2 className="text-meta font-medium text-secondary">等你 {mine.length}</h2>
    {mine.map((n) => <NeedsYouCard key={n.id} bot={bot} need={n} />)}
  </section>;
}

const PR_STATE: Record<BotV2Pr['state'], [string, string]> = {
  open: ['开着', 'bg-[#e8f0fb] text-[#2f5d9a]'], draft: ['草稿', 'bg-panel text-secondary'], merged: ['已合并', 'bg-[#efe7fb] text-[#5b3a9a]'], closed: ['已关闭', 'bg-panel text-tertiary']
};
const PR_CHECKS: Record<string, [string, string]> = { passing: ['CI 通过', 'text-[#2f6b3d]'], failing: ['CI 挂了', 'text-rust'], pending: ['CI 在跑', 'text-tertiary'] };
const PR_REVIEW: Record<string, string> = { approved: '已批准', changes_requested: '要改', review_required: '待评审' };

/** 一个 PR：仓库#n、标题、状态、CI、评审（对齐 Orca 待办上的 PR 行）。 */
export function PrRow({ pr, compact = false }: { pr: BotV2Pr; compact?: boolean }) {
  const [label, tone] = PR_STATE[pr.state];
  return <a href={pr.url} target="_blank" rel="noreferrer" data-testid="bot-item-pr" data-state={pr.state} data-checks={pr.checks ?? ''} data-review={pr.review ?? ''}
    className="flex min-w-0 items-center gap-1.5 text-meta text-secondary hover:text-primary">
    <span className={`shrink-0 rounded-control px-1.5 ${tone}`}>{label}</span>
    <span className="shrink-0 font-mono">{compact ? `#${pr.number}` : `${pr.repo}#${pr.number}`}</span>
    {!compact && pr.title ? <span className="min-w-0 truncate">{pr.title}</span> : null}
    {pr.checks ? <span className={`shrink-0 ${PR_CHECKS[pr.checks]![1]}`}>{PR_CHECKS[pr.checks]![0]}</span> : null}
    {pr.review ? <span className="shrink-0 text-tertiary">{PR_REVIEW[pr.review]}</span> : null}
  </a>;
}

function ItemRow({ bot, item }: { bot: BotV2View; item: BotV2Item }) {
  const [open, setOpen] = useState(false);
  const detail = useQuery({ queryKey: [...BOTS_V2_KEY, 'item', bot.botId, item.number], queryFn: () => botsV2Api.item(bot.botId, item.number), enabled: open });
  const invalidate = useInvalidate();
  const set = useMutation({ mutationFn: (status: BotV2ItemStatus) => botsV2Api.updateItem(bot.botId, item.number, { status }), onSuccess: invalidate });
  const snooze = useMutation({ mutationFn: (days: number) => botsV2Api.updateItem(bot.botId, item.number, { snoozeDays: days }), onSuccess: invalidate });
  const closed = item.status === 'done' || item.status === 'canceled';
  const snoozed = item.snoozedUntil !== null && item.snoozedUntil > Date.now();
  const prs = detail.data?.prs ?? item.prs ?? [];
  return <li data-testid="bot-item" data-number={item.number} data-status={item.status} className="border-b border-hair">
    <button type="button" className="flex min-h-[48px] w-full items-center gap-2 text-left" aria-expanded={open} onClick={() => setOpen(!open)}>
      <span className="w-8 shrink-0 font-mono text-meta text-tertiary">#{item.number}</span>
      <span className={`min-w-0 flex-1 truncate text-sub ${closed ? 'text-tertiary line-through' : 'text-primary'}`}>{item.title}</span>
      {!open && (item.prs ?? []).length > 0 ? <span className="hidden shrink-0 sm:flex">{(item.prs ?? []).slice(0, 2).map((p) => <span key={`${p.repo}#${p.number}`} className="ml-1"><PrRow pr={p} compact /></span>)}</span> : null}
      {snoozed ? <span className="shrink-0 text-meta text-tertiary" data-testid="bot-item-snoozed">推迟到 {new Date(item.snoozedUntil!).toLocaleDateString()}</span> : null}
      {item.stale ? <span className="shrink-0 text-meta text-tertiary" data-testid="bot-item-stale">搁置</span> : null}
      {item.assignee === 'owner' ? <span className="shrink-0 text-meta text-[#8a5a0b]">转给你</span> : null}
      <span className={`shrink-0 rounded-control px-1.5 text-meta ${STATUS_TONE[item.status]}`}>{ITEM_STATUS_LABEL[item.status]}</span>
    </button>
    {open ? <div className="flex flex-col gap-2 pb-3 pl-10 text-meta text-secondary" data-testid="bot-item-detail">
      {item.description ? <p className="whitespace-pre-wrap">{item.description}</p> : null}
      {item.waitingOn ? <p>在等：{item.waitingOn}</p> : null}
      {item.doneMeans ? <p>做完的标准：{item.doneMeans}</p> : null}
      {item.question ? <p className="text-[#8a5a0b]">问你：{item.question}</p> : null}
      {prs.length > 0 ? <div className="flex flex-col gap-1" data-testid="bot-item-prs">{prs.map((p) => <PrRow key={`${p.repo}#${p.number}`} pr={p} />)}</div> : null}
      {(detail.data?.links ?? []).filter((l) => l.kind !== 'pr').map((l) => <p key={`${l.kind}:${l.ref}`} data-testid="bot-item-link">{l.kind === 'work' ? 'worker' : l.kind}：{/^https?:/.test(l.ref) ? <a className="underline" href={l.ref} target="_blank" rel="noreferrer">{l.ref}</a> : <span className="font-mono">{l.ref}</span>}</p>)}
      <ol className="flex flex-col gap-1" data-testid="bot-item-events">{(detail.data?.events ?? []).filter((e) => e.kind !== 'created' || e.data.from).map((e) => <li key={e.id} data-kind={e.kind} className="text-tertiary">
        {new Date(e.at).toLocaleString()} · {e.actor.startsWith('owner:') ? '你' : e.actor.startsWith('bot:') ? 'Bot' : '系统'} · {eventText(e)}</li>)}</ol>
      {!closed && bot.isOwner ? <div className="flex flex-wrap items-center gap-2">
        <button type="button" className={SMALL} onClick={() => set.mutate('done')} data-testid="bot-item-done">标为完成</button>
        <button type="button" className={SMALL} onClick={() => set.mutate('canceled')}>取消</button>
        {snoozed ? <button type="button" className={SMALL} data-testid="bot-item-unsnooze" onClick={() => snooze.mutate(0)}>现在就提醒</button>
          : <label className="flex items-center gap-1 text-meta text-tertiary">推迟<select aria-label="推迟几天" data-testid="bot-item-snooze" className={`${INPUT} min-h-[32px] w-auto py-0.5`} value="" onChange={(e) => { if (e.target.value) snooze.mutate(Number(e.target.value)); }}>
            <option value="">…</option><option value="1">1 天</option><option value="3">3 天</option><option value="7">7 天</option></select></label>}
      </div> : null}
    </div> : null}
  </li>;
}

const PR_CHANGE: Record<string, string> = { merged: '已合并', closed: '被关了', ci_failed: 'CI 挂了', ci_passed: 'CI 重新通过', changes_requested: '评审要求修改', approved: '评审通过', reopened: '重新打开' };
function eventText(e: { kind: string; data: Record<string, unknown> }): string {
  if (e.kind === 'status') return `${ITEM_STATUS_LABEL[e.data.from as BotV2ItemStatus] ?? e.data.from} → ${ITEM_STATUS_LABEL[e.data.to as BotV2ItemStatus] ?? e.data.to}${e.data.note ? `：${String(e.data.note)}` : ''}`;
  if (e.kind === 'comment') return String(e.data.text ?? '');
  if (e.kind === 'answer') return `回答：${String(e.data.answer ?? '')}`;
  if (e.kind === 'link') return e.data.kind === 'pr' ? `挂上 PR ${String(e.data.ref ?? '').replace(/^pr:/, '')}` : `链上 ${String(e.data.kind)}`;
  if (e.kind === 'snooze' || e.kind === 'snoozed') return `推迟 ${String(e.data.days)} 天`;
  if (e.kind === 'unsnoozed') return '取消推迟';
  if (e.kind === 'edited') return `改了${(e.data.fields as string[] | undefined ?? []).map((f) => (f === 'title' ? '标题' : f === 'description' ? '描述' : '完成标准')).join('、')}`;
  if (e.kind === 'reassigned') return e.data.accepted ? '接受了建议' : e.data.to === 'owner' ? '转给你' : `转给 ${String(e.data.to)}${e.data.item ? `（#${String(e.data.item)}）` : ''}`;
  if (e.kind === 'wait_ended') return `等的事结束了：${String(e.data.reason ?? '')}`;
  if (e.kind === 'pr') return `${String(e.data.repo)}#${String(e.data.number)} ${PR_CHANGE[String(e.data.change)] ?? String(e.data.change)}`;
  if (e.kind === 'created' && e.data.from) return `从 ${String(e.data.from)} 转来`;
  return e.kind;
}

/** 巡视提的建议：主人接受（变成它的待办）或不要（取消）。 */
function Suggestions({ bot, list }: { bot: BotV2View; list: readonly BotV2Item[] }) {
  const invalidate = useInvalidate();
  const accept = useMutation({ mutationFn: (n: number) => botsV2Api.updateItem(bot.botId, n, { accept: true }), onSuccess: invalidate });
  const drop = useMutation({ mutationFn: (n: number) => botsV2Api.updateItem(bot.botId, n, { status: 'canceled' }), onSuccess: invalidate });
  if (list.length === 0) return null;
  return <section className="flex flex-col gap-1" data-testid="bot-suggestions">
    <h2 className="text-meta font-medium text-secondary">建议 {list.length}</h2>
    {list.map((s) => <div key={s.uid} data-testid="bot-suggestion" className="flex min-h-[44px] items-center gap-2 border-b border-hair text-sub">
      <span className="min-w-0 flex-1"><span className="block truncate text-primary">{s.title}</span>{s.description ? <span className="block truncate text-meta text-tertiary">{s.description}</span> : null}</span>
      <button type="button" className={SMALL} data-testid="bot-suggestion-accept" onClick={() => accept.mutate(s.number)}>交给它</button>
      <button type="button" className={SMALL} onClick={() => drop.mutate(s.number)}>不要</button>
    </div>)}
  </section>;
}

/** #/b/<bot>/items：等你 + 待办 + 派出去的活。 */
export function BotItems({ bot }: { bot: BotV2View }) {
  const [all, setAll] = useState(false);
  const items = useQuery({ queryKey: [...BOTS_V2_KEY, 'items', bot.botId, all], queryFn: () => botsV2Api.items(bot.botId, all ? 'all' : 'open'), enabled: bot.isOwner, refetchInterval: 10_000 });
  const work = useQuery({ queryKey: [...BOTS_V2_KEY, 'work', bot.botId], queryFn: () => botsV2Api.work(bot.botId), enabled: bot.isOwner, refetchInterval: 10_000 });
  if (!bot.isOwner) return <p className="px-5 py-6 text-sub text-tertiary">只有主人能看待办。</p>;
  return <main className="min-h-0 flex-1 overflow-y-auto px-3 py-4 lg:px-6" data-testid="bot-items-page">
    <div className="mx-auto flex max-w-[720px] flex-col gap-6">
      <NeedsYouList bot={bot} />
      <Suggestions bot={bot} list={(items.data ?? []).filter((i) => i.assignee === 'suggestion' && i.status === 'planned')} />
      <section>
        <div className="flex items-center gap-2"><h2 className="flex-1 text-meta font-medium text-secondary">待办</h2>
          <label className="flex items-center gap-1.5 text-meta text-tertiary"><input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} data-testid="bot-items-all" />含已结束</label></div>
        {items.data?.length === 0 ? <p className="py-6 text-center text-sub text-tertiary">没有待办。{bot.displayName} 答应下来的事会出现在这里。</p> : null}
        <ul data-testid="bot-items">{(items.data ?? []).filter((i) => !(i.assignee === 'suggestion' && i.status === 'planned')).map((i) => <ItemRow key={i.uid} bot={bot} item={i} />)}</ul>
      </section>
      <section>
        <h2 className="text-meta font-medium text-secondary">派出去的活</h2>
        {work.data?.length === 0 ? <p className="py-6 text-center text-sub text-tertiary">还没派过 worker。</p> : null}
        <ul data-testid="bot-works">{(work.data ?? []).map((w) => <li key={w.id} data-testid="bot-work" className="flex min-h-[48px] items-center gap-2 border-b border-hair text-sub">
          <a href={formatRoute({ page: 'project', projectId: w.projectId, view: 'focus', sessionId: w.sessionId })} className="min-w-0 flex-1 truncate text-primary">{w.item ? <span className="mr-1.5 font-mono text-meta text-tertiary">#{w.item}</span> : null}{(w.report ?? '').split('\n')[0] || w.id}</a>
          {w.prUrl ? <a href={w.prUrl} target="_blank" rel="noreferrer" className="shrink-0 text-meta underline" data-testid="bot-work-pr">PR</a> : null}
          <span className="shrink-0 text-meta text-tertiary">{WORK_LABEL[w.state] ?? w.state}</span>
        </li>)}</ul>
      </section>
    </div>
  </main>;
}
