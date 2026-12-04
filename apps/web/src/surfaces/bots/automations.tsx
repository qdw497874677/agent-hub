import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { botsV2Api, type BotV2Automation, type BotV2View } from '../../shell/api.ts';
import { INPUT, SMALL, errorText } from '../../shell/admin/shared.tsx';
import { BOTS_V2_KEY } from './shared.tsx';

const PRIMARY = 'min-h-[40px] rounded-[8px] bg-fg px-3.5 text-sub font-medium text-canvas disabled:opacity-40';
const RUN_STATE: Record<string, string> = { waiting: '排队', delivered: '在跑', done: '完成', failed: '失败', timeout: '超时', skipped: '跳过', posting: '在发', posted: '已发' };
const EVERY = [{ v: 60, l: '每小时' }, { v: 1440, l: '每天' }, { v: 10080, l: '每周' }, { v: 15, l: '每 15 分钟' }];
const time = (at: number) => new Date(at).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });

/** Bot 的「自动化」区（ADR 0040 §9）：定时 / 一次性；暂停、恢复、立即运行、最近 5 次。 */
export function BotAutomations({ bot }: { bot: BotV2View }) {
  const key = [...BOTS_V2_KEY, 'automations', bot.botId];
  const list = useQuery({ queryKey: key, queryFn: () => botsV2Api.automations(bot.botId), refetchInterval: 10_000 });
  const [creating, setCreating] = useState(false);
  return <main className="min-h-0 flex-1 overflow-y-auto px-3 py-4 lg:px-6" data-testid="bot-automations-page">
    <div className="mx-auto flex max-w-[720px] flex-col gap-4">
      <div className="flex items-center gap-2">
        <p className="min-w-0 flex-1 text-meta text-tertiary">到点让 {bot.displayName} 自己做事。以主人身份跑，那一轮不写记忆。</p>
        {!creating ? <button type="button" className={SMALL} data-testid="bot-automation-new" onClick={() => setCreating(true)}>新建</button> : null}
      </div>
      {creating ? <AutomationForm bot={bot} onDone={() => setCreating(false)} /> : null}
      {list.isError ? <p role="alert" className="text-meta text-rust">{errorText(list.error)}</p> : null}
      {list.data?.length === 0 && !creating ? <p className="py-10 text-center text-sub text-tertiary">还没有自动化。</p> : null}
      <ul className="flex flex-col gap-2" data-testid="bot-automations">{(list.data ?? []).map((a) => <AutomationRow key={a.id} bot={bot} a={a} />)}</ul>
    </div>
  </main>;
}

function AutomationRow({ bot, a }: { bot: BotV2View; a: BotV2Automation }) {
  const qc = useQueryClient();
  const refresh = () => void qc.invalidateQueries({ queryKey: [...BOTS_V2_KEY, 'automations', bot.botId] });
  const toggle = useMutation({ mutationFn: () => botsV2Api.patchAutomation(bot.botId, a.id, { enabled: !a.enabled }), onSuccess: refresh });
  const run = useMutation({ mutationFn: () => botsV2Api.runAutomation(bot.botId, a.id), onSuccess: refresh });
  const remove = useMutation({ mutationFn: () => botsV2Api.removeAutomation(bot.botId, a.id), onSuccess: refresh });
  const error = toggle.error ?? run.error ?? remove.error;
  return <li data-testid="bot-automation" data-enabled={a.enabled ? '1' : '0'} className="rounded-[10px] border border-hair px-3 py-2.5">
    <div className="flex items-start gap-2">
      <span className={`mt-1.5 size-2 shrink-0 rounded-full ${a.enabled ? 'bg-[#3f8f5a]' : 'bg-fg-faint'}`} aria-hidden />
      <div className="min-w-0 flex-1">
        <p className="truncate text-sub font-medium text-primary">{a.name}</p>
        <p className="truncate text-meta text-tertiary">{a.summary}{a.enabled && a.nextRunAt ? ` · 下次 ${time(a.nextRunAt)}` : ''}</p>
        {!a.enabled && a.pausedReason ? <p className="text-meta text-[#8a5a0b]" data-testid="bot-automation-paused">{a.pausedReason}</p> : null}
        <p className="mt-1 line-clamp-2 whitespace-pre-wrap text-meta text-secondary">{a.prompt}</p>
      </div>
      <div className="flex shrink-0 gap-1.5">
        <button type="button" className={SMALL} data-testid="bot-automation-run" disabled={!a.enabled || run.isPending} onClick={() => run.mutate()}>运行</button>
        <button type="button" className={SMALL} data-testid="bot-automation-toggle" onClick={() => toggle.mutate()}>{a.enabled ? '暂停' : '恢复'}</button>
        <button type="button" className={SMALL} aria-label="删除" onClick={() => { if (window.confirm(`删掉「${a.name}」？`)) remove.mutate(); }}>删</button>
      </div>
    </div>
    {a.runs.length > 0 ? <ol className="mt-2 flex flex-wrap gap-1.5" aria-label="最近运行">{a.runs.map((r) => {
      return <li key={r.id} data-testid="bot-automation-run-row" data-state={r.state} title={r.reason ?? undefined}
        className={`rounded-full px-2 py-0.5 text-meta ${r.state === 'failed' || r.state === 'timeout' ? 'bg-[#fbeaea] text-rust' : r.state === 'done' ? 'bg-panel text-secondary' : 'bg-[#fdf6e9] text-[#8a5a0b]'}`}>{time(r.at)} {RUN_STATE[r.state] ?? r.state}</li>;
    })}</ol> : null}
    {error ? <p role="alert" className="mt-1 text-meta text-rust">{errorText(error)}</p> : null}
  </li>;
}

function AutomationForm({ bot, onDone }: { bot: BotV2View; onDone: () => void }) {
  const qc = useQueryClient();
  const chats = useQuery({ queryKey: [...BOTS_V2_KEY, 'chats', bot.botId], queryFn: () => botsV2Api.chats(bot.botId) });
  const [name, setName] = useState('');
  const [prompt, setPrompt] = useState('');
  const [kind, setKind] = useState<'every' | 'once'>('every');
  const [every, setEvery] = useState(1440);
  const [at, setAt] = useState('');
  const [runsIn, setRunsIn] = useState('new');
  const create = useMutation({
    mutationFn: () => botsV2Api.createAutomation(bot.botId, { name: name.trim(), prompt: prompt.trim(), runsIn, trigger: kind === 'every' ? { kind, everyMin: every } : { kind, at: new Date(at).getTime() } }),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: [...BOTS_V2_KEY, 'automations', bot.botId] }); onDone(); }
  });
  const ready = name.trim() && prompt.trim() && (kind === 'every' || at);
  return <form data-testid="bot-automation-form" className="flex flex-col gap-3 rounded-[10px] border border-hair p-3" onSubmit={(e) => { e.preventDefault(); if (ready) create.mutate(); }}>
    <label className="flex flex-col gap-1 text-meta text-secondary">名称<input className={INPUT} data-testid="bot-automation-name" maxLength={60} value={name} onChange={(e) => setName(e.target.value)} placeholder="比如：早上看一眼 CI" /></label>
    <label className="flex flex-col gap-1 text-meta text-secondary">到点对它说<textarea className={`${INPUT} min-h-[72px]`} data-testid="bot-automation-prompt" maxLength={4000} value={prompt} onChange={(e) => setPrompt(e.target.value)} /></label>
    <div className="flex flex-wrap gap-3">
      <label className="flex flex-col gap-1 text-meta text-secondary">什么时候<select className={INPUT} data-testid="bot-automation-kind" value={kind} onChange={(e) => setKind(e.target.value as 'every' | 'once')}><option value="every">定时</option><option value="once">一次</option></select></label>
      {kind === 'every' ? <label className="flex flex-col gap-1 text-meta text-secondary">间隔<select className={INPUT} value={every} onChange={(e) => setEvery(Number(e.target.value))}>{EVERY.map((o) => <option key={o.v} value={o.v}>{o.l}</option>)}</select></label>
        : <label className="flex flex-col gap-1 text-meta text-secondary">时间<input type="datetime-local" className={INPUT} data-testid="bot-automation-at" value={at} onChange={(e) => setAt(e.target.value)} /></label>}
      <label className="flex flex-col gap-1 text-meta text-secondary">在哪跑<select className={INPUT} data-testid="bot-automation-runs-in" value={runsIn} onChange={(e) => setRunsIn(e.target.value)}>
        <option value="new">每次新开对话</option><option value="main">固定一条对话</option>
        {(chats.data ?? []).filter((c) => c.kind === 'home' || c.kind === 'chat').map((c) => <option key={c.id} value={`chat:${c.id}`}>续在「{c.title ?? (c.kind === 'home' ? 'Home' : '对话')}」</option>)}
      </select></label>
    </div>
    {create.isError ? <p role="alert" className="text-meta text-rust">{errorText(create.error)}</p> : null}
    <div className="flex gap-2"><button type="submit" className={PRIMARY} data-testid="bot-automation-submit" disabled={!ready || create.isPending}>建好</button>
      <button type="button" className={SMALL} onClick={onDone}>取消</button></div>
  </form>;
}
