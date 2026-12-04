import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { botsV2Api, type BotV2Item, type BotV2ItemStatus, type BotV2NeedsYou, type BotV2View } from '../../shell/api.ts';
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

function ItemRow({ bot, item }: { bot: BotV2View; item: BotV2Item }) {
  const [open, setOpen] = useState(false);
  const detail = useQuery({ queryKey: [...BOTS_V2_KEY, 'item', bot.botId, item.number], queryFn: () => botsV2Api.item(bot.botId, item.number), enabled: open });
  const invalidate = useInvalidate();
  const set = useMutation({ mutationFn: (status: BotV2ItemStatus) => botsV2Api.updateItem(bot.botId, item.number, { status }), onSuccess: invalidate });
  const snooze = useMutation({ mutationFn: () => botsV2Api.updateItem(bot.botId, item.number, { snoozeDays: 3 }), onSuccess: invalidate });
  const closed = item.status === 'done' || item.status === 'canceled';
  return <li data-testid="bot-item" data-number={item.number} data-status={item.status} className="border-b border-hair">
    <button type="button" className="flex min-h-[48px] w-full items-center gap-2 text-left" aria-expanded={open} onClick={() => setOpen(!open)}>
      <span className="w-8 shrink-0 font-mono text-meta text-tertiary">#{item.number}</span>
      <span className={`min-w-0 flex-1 truncate text-sub ${closed ? 'text-tertiary line-through' : 'text-primary'}`}>{item.title}</span>
      {item.stale ? <span className="shrink-0 text-meta text-tertiary" data-testid="bot-item-stale">搁置</span> : null}
      <span className={`shrink-0 rounded-control px-1.5 text-meta ${STATUS_TONE[item.status]}`}>{ITEM_STATUS_LABEL[item.status]}</span>
    </button>
    {open ? <div className="flex flex-col gap-2 pb-3 pl-10 text-meta text-secondary" data-testid="bot-item-detail">
      {item.waitingOn ? <p>在等：{item.waitingOn}</p> : null}
      {item.doneMeans ? <p>做完的标准：{item.doneMeans}</p> : null}
      {item.question ? <p className="text-[#8a5a0b]">问你：{item.question}</p> : null}
      {(detail.data?.links ?? []).map((l) => <p key={`${l.kind}:${l.ref}`} data-testid="bot-item-link">{l.kind === 'pr' ? 'PR' : l.kind === 'work' ? 'worker' : l.kind}：{/^https?:/.test(l.ref) ? <a className="underline" href={l.ref} target="_blank" rel="noreferrer">{l.ref}</a> : <span className="font-mono">{l.ref}</span>}</p>)}
      <ol className="flex flex-col gap-1">{(detail.data?.events ?? []).filter((e) => e.kind !== 'created').map((e) => <li key={e.id} className="text-tertiary">
        {new Date(e.at).toLocaleString()} · {e.actor.startsWith('owner:') ? '你' : e.actor.startsWith('bot:') ? 'Bot' : '系统'} · {eventText(e)}</li>)}</ol>
      {!closed && bot.isOwner ? <div className="flex flex-wrap gap-2">
        <button type="button" className={SMALL} onClick={() => set.mutate('done')} data-testid="bot-item-done">标为完成</button>
        <button type="button" className={SMALL} onClick={() => set.mutate('canceled')}>取消</button>
        <button type="button" className={SMALL} onClick={() => snooze.mutate()}>3 天后再提醒</button>
      </div> : null}
    </div> : null}
  </li>;
}

function eventText(e: { kind: string; data: Record<string, unknown> }): string {
  if (e.kind === 'status') return `${ITEM_STATUS_LABEL[e.data.from as BotV2ItemStatus] ?? e.data.from} → ${ITEM_STATUS_LABEL[e.data.to as BotV2ItemStatus] ?? e.data.to}${e.data.note ? `：${String(e.data.note)}` : ''}`;
  if (e.kind === 'comment') return String(e.data.text ?? '');
  if (e.kind === 'answer') return `回答：${String(e.data.answer ?? '')}`;
  if (e.kind === 'link') return `链上 ${String(e.data.kind)}`;
  if (e.kind === 'snooze') return `${String(e.data.days)} 天内不提醒`;
  return e.kind;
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
      <section>
        <div className="flex items-center gap-2"><h2 className="flex-1 text-meta font-medium text-secondary">待办</h2>
          <label className="flex items-center gap-1.5 text-meta text-tertiary"><input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} data-testid="bot-items-all" />含已结束</label></div>
        {items.data?.length === 0 ? <p className="py-6 text-center text-sub text-tertiary">没有待办。{bot.displayName} 答应下来的事会出现在这里。</p> : null}
        <ul data-testid="bot-items">{(items.data ?? []).map((i) => <ItemRow key={i.uid} bot={bot} item={i} />)}</ul>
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
