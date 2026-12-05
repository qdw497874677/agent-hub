import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { botsV2Api, type BotV2Automation, type BotV2EventRule, type BotV2Trigger, type BotV2View } from '../../shell/api.ts';
import { INPUT, SMALL, errorText } from '../../shell/admin/shared.tsx';
import { BOTS_V2_KEY } from './shared.tsx';
import { BotRoutines } from './routines.tsx';

const PRIMARY = 'min-h-[40px] rounded-[8px] bg-fg px-3.5 text-sub font-medium text-canvas disabled:opacity-40';
const RUN_STATE: Record<string, string> = { waiting: '排队', delivered: '在跑', done: '完成', failed: '失败', timeout: '超时', skipped: '跳过', posting: '在发', posted: '已发' };
const EVERY = [{ v: 60, l: '每小时' }, { v: 1440, l: '每天' }, { v: 10080, l: '每周' }, { v: 15, l: '每 15 分钟' }];
const time = (at: number) => new Date(at).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });

/** Bot 的「自动化」区（ADR 0040 §9）：定时 / 间隔 / 事件 / 一次性；暂停、恢复、立即运行、最近 5 次、webhook 调用方式。 */
export function BotAutomations({ bot }: { bot: BotV2View }) {
  const key = [...BOTS_V2_KEY, 'automations', bot.botId];
  const list = useQuery({ queryKey: key, queryFn: () => botsV2Api.automations(bot.botId), refetchInterval: 10_000 });
  const [creating, setCreating] = useState(false);
  return <main className="min-h-0 flex-1 overflow-y-auto px-3 py-4 lg:px-6" data-testid="bot-automations-page">
    <div className="mx-auto flex max-w-[720px] flex-col gap-4">
      <div className="flex items-center gap-2">
        <p className="min-w-0 flex-1 text-meta text-tertiary">到点或有事时让 {bot.displayName} 自己做事。以主人身份跑，那一轮不写记忆。</p>
        {!creating ? <button type="button" className={SMALL} data-testid="bot-automation-new" onClick={() => setCreating(true)}>新建</button> : null}
      </div>
      {creating ? <AutomationForm bot={bot} onDone={() => setCreating(false)} /> : <Templates bot={bot} />}
      {list.isError ? <p role="alert" className="text-meta text-rust">{errorText(list.error)}</p> : null}
      {list.data?.length === 0 && !creating ? <p className="py-10 text-center text-sub text-tertiary">还没有自动化。</p> : null}
      <ul className="flex flex-col gap-2" data-testid="bot-automations">{(list.data ?? []).map((a) => <AutomationRow key={a.id} bot={bot} a={a} />)}</ul>
      <BotRoutines bot={bot} />
      <Channels bot={bot} />
    </div>
  </main>;
}

/** 内置模板：建出来是暂停的，看过再开。 */
function Templates({ bot }: { bot: BotV2View }) {
  const qc = useQueryClient();
  const list = useQuery({ queryKey: [...BOTS_V2_KEY, 'automation-templates'], queryFn: botsV2Api.automationTemplates, staleTime: Infinity });
  const make = useMutation({ mutationFn: (id: string) => botsV2Api.createFromTemplate(bot.botId, id), onSuccess: () => void qc.invalidateQueries({ queryKey: [...BOTS_V2_KEY, 'automations', bot.botId] }) });
  if (!bot.canManage || !list.data?.length) return null;
  return <div className="flex flex-col gap-1.5">
    <div className="flex flex-wrap items-center gap-1.5"><span className="text-meta text-tertiary">从模板：</span>
      {list.data.map((t) => <button key={t.id} type="button" className={SMALL} title={t.description} data-testid="bot-automation-template" data-template={t.id} disabled={make.isPending} onClick={() => make.mutate(t.id)}>{t.name}</button>)}</div>
    {make.isError ? <p role="alert" className="text-meta text-rust">{errorText(make.error)}</p> : null}
  </div>;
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
    {a.hook ? <HookBox bot={bot} a={a} /> : null}
    {error ? <p role="alert" className="mt-1 text-meta text-rust">{errorText(error)}</p> : null}
  </li>;
}

const GH_EVENTS: { v: string; l: string }[] = [
  { v: 'ci_failed', l: 'PR 检查失败' }, { v: 'ci_passed', l: 'PR 检查通过' }, { v: 'pr_opened', l: 'PR 开了' }, { v: 'pr_merged', l: 'PR 合并了' }, { v: 'pr_closed', l: 'PR 关了' }, { v: 'issue_opened', l: '新 issue' }
];
const SOURCE_LABEL: Record<string, string> = { github: 'GitHub', feishu: '飞书', fake: '假渠道', webhook: 'Webhook' };
const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
const list = (s: string) => s.split(/[,，\s]+/).map((x) => x.trim()).filter(Boolean);

/** 事件规则编辑（一条）：来源 + 事件 + 在哪 + 过滤。 */
function EventPicker({ sources, value, onChange }: { sources: readonly string[]; value: BotV2EventRule; onChange: (r: BotV2EventRule) => void }) {
  const set = (patch: Partial<BotV2EventRule>) => onChange({ ...value, ...patch });
  return <div className="flex flex-wrap gap-3" data-testid="bot-automation-event">
    <label className="flex flex-col gap-1 text-meta text-secondary">来源<select className={INPUT} data-testid="bot-automation-source" value={value.source}
      onChange={(e) => { const source = e.target.value as BotV2EventRule['source']; onChange({ source, event: source === 'github' ? 'ci_failed' : source === 'webhook' ? 'call' : 'message' }); }}>
      {sources.map((s) => <option key={s} value={s}>{SOURCE_LABEL[s] ?? s}</option>)}</select></label>
    {value.source === 'github' ? <>
      <label className="flex flex-col gap-1 text-meta text-secondary">事件<select className={INPUT} data-testid="bot-automation-gh-event" value={value.event} onChange={(e) => set({ event: e.target.value })}>{GH_EVENTS.map((o) => <option key={o.v} value={o.v}>{o.l}</option>)}</select></label>
      <label className="flex min-w-[160px] flex-1 flex-col gap-1 text-meta text-secondary">仓库<input className={INPUT} data-testid="bot-automation-repo" placeholder="owner/name" value={(value.in ?? []).join(', ')} onChange={(e) => set({ in: list(e.target.value) })} /></label>
    </> : null}
    {value.source === 'feishu' || value.source === 'fake' ? <label className="flex min-w-[160px] flex-1 flex-col gap-1 text-meta text-secondary">会话 id<input className={INPUT} data-testid="bot-automation-conv" placeholder="留空 = 全部" value={(value.in ?? []).join(', ')} onChange={(e) => set({ in: list(e.target.value) })} /></label> : null}
    {value.source !== 'webhook' ? <>
      <label className="flex min-w-[120px] flex-1 flex-col gap-1 text-meta text-secondary">包含文字<input className={INPUT} data-testid="bot-automation-contains" placeholder="可选" maxLength={100} value={value.textContains ?? ''} onChange={(e) => set({ textContains: e.target.value || undefined })} /></label>
      <label className="flex min-w-[120px] flex-1 flex-col gap-1 text-meta text-secondary">来自<input className={INPUT} placeholder="可选，逗号分隔" value={(value.from ?? []).join(', ')} onChange={(e) => { const from = list(e.target.value); set({ from: from.length ? from : undefined }); }} /></label>
    </> : <p className="self-end pb-2 text-meta text-tertiary">建好后在这条自动化上复制调用方式。</p>}
  </div>;
}

function AutomationForm({ bot, onDone }: { bot: BotV2View; onDone: () => void }) {
  const qc = useQueryClient();
  const chats = useQuery({ queryKey: [...BOTS_V2_KEY, 'chats', bot.botId], queryFn: () => botsV2Api.chats(bot.botId) });
  const options = useQuery({ queryKey: [...BOTS_V2_KEY, 'trigger-options', bot.botId], queryFn: () => botsV2Api.triggerOptions(bot.botId) });
  const sources = options.data?.events.sources ?? ['webhook'];
  const [name, setName] = useState('');
  const [prompt, setPrompt] = useState('');
  const [kind, setKind] = useState<'schedule' | 'every' | 'event' | 'once'>('schedule');
  const [preset, setPreset] = useState('weekdays');
  const [clock, setClock] = useState('09:00');
  const [weekday, setWeekday] = useState(1);
  const [cron, setCron] = useState('0 9 * * 1-5');
  const [every, setEvery] = useState(60);
  const [at, setAt] = useState('');
  const [waitEvent, setWaitEvent] = useState(false);
  const [rule, setRule] = useState<BotV2EventRule>({ source: 'webhook', event: 'call' });
  const [runsIn, setRunsIn] = useState('new');
  const [resultsTo, setResultsTo] = useState('chat');
  const [target, setTarget] = useState('');
  const [react, setReact] = useState(true);
  const trigger = (): BotV2Trigger => {
    if (kind === 'every') return { kind, everyMin: every };
    if (kind === 'schedule') return preset === 'custom' ? { kind, cron } : { kind, preset, at: clock, ...(preset === 'weekly' ? { weekday } : {}) };
    if (kind === 'event') return { kind, on: [rule] };
    return { kind, at: at ? new Date(at).getTime() : null, ...(waitEvent ? { on: [rule] } : {}) };
  };
  const results = resultsTo === 'issue' ? `issue:${target.trim()}` : resultsTo === 'channel' ? `channel:${target.trim()}` : resultsTo;
  const create = useMutation({
    mutationFn: () => botsV2Api.createAutomation(bot.botId, { name: name.trim(), prompt: prompt.trim(), runsIn, trigger: trigger(), resultsTo: runsIn.startsWith('group:') ? 'chat' : results, ...(resultsTo === 'home' ? { letBotReact: react } : {}) }),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: [...BOTS_V2_KEY, 'automations', bot.botId] }); onDone(); }
  });
  const hasEvent = kind === 'event' || (kind === 'once' && waitEvent);
  const ready = name.trim() && prompt.trim() && (kind !== 'once' || at || waitEvent) && (!(resultsTo === 'issue' || resultsTo === 'channel') || target.trim());
  return <form data-testid="bot-automation-form" className="flex flex-col gap-3 rounded-[10px] border border-hair p-3" onSubmit={(e) => { e.preventDefault(); if (ready) create.mutate(); }}>
    <label className="flex flex-col gap-1 text-meta text-secondary">名称<input className={INPUT} data-testid="bot-automation-name" maxLength={60} value={name} onChange={(e) => setName(e.target.value)} placeholder="比如：早上看一眼 CI" /></label>
    <label className="flex flex-col gap-1 text-meta text-secondary">到点对它说<textarea className={`${INPUT} min-h-[72px]`} data-testid="bot-automation-prompt" maxLength={4000} value={prompt} onChange={(e) => setPrompt(e.target.value)} /></label>
    <div className="flex flex-wrap gap-3">
      <label className="flex flex-col gap-1 text-meta text-secondary">什么时候<select className={INPUT} data-testid="bot-automation-kind" value={kind} onChange={(e) => setKind(e.target.value as typeof kind)}>
        <option value="schedule">定时</option><option value="every">间隔</option><option value="event">有事时</option><option value="once">一次</option></select></label>
      {kind === 'schedule' ? <>
        <label className="flex flex-col gap-1 text-meta text-secondary">频率<select className={INPUT} data-testid="bot-automation-preset" value={preset} onChange={(e) => setPreset(e.target.value)}>
          <option value="weekdays">工作日</option><option value="daily">每天</option><option value="weekly">每周</option><option value="hourly">每小时</option><option value="custom">自定义 cron</option></select></label>
        {preset === 'weekly' ? <label className="flex flex-col gap-1 text-meta text-secondary">周几<select className={INPUT} value={weekday} onChange={(e) => setWeekday(Number(e.target.value))}>{WEEKDAYS.map((w, i) => <option key={w} value={i}>{w}</option>)}</select></label> : null}
        {preset === 'custom' ? <label className="flex flex-col gap-1 text-meta text-secondary">cron<input className={`${INPUT} font-mono`} data-testid="bot-automation-cron" value={cron} onChange={(e) => setCron(e.target.value)} placeholder="分 时 日 月 周" /></label>
          : preset !== 'hourly' ? <label className="flex flex-col gap-1 text-meta text-secondary">几点<input type="time" className={INPUT} data-testid="bot-automation-clock" value={clock} onChange={(e) => setClock(e.target.value)} /></label> : null}
        <p className="self-end pb-2 text-meta text-tertiary" data-testid="bot-automation-tz">时区 {options.data?.timeZone ?? 'Asia/Shanghai'}</p>
      </> : null}
      {kind === 'every' ? <label className="flex flex-col gap-1 text-meta text-secondary">间隔<select className={INPUT} value={every} onChange={(e) => setEvery(Number(e.target.value))}>{EVERY.map((o) => <option key={o.v} value={o.v}>{o.l}</option>)}</select></label> : null}
      {kind === 'once' ? <>
        <label className="flex flex-col gap-1 text-meta text-secondary">{waitEvent ? '最晚' : '时间'}<input type="datetime-local" className={INPUT} data-testid="bot-automation-at" value={at} onChange={(e) => setAt(e.target.value)} /></label>
        <label className="flex items-center gap-1.5 self-end pb-2 text-meta text-secondary"><input type="checkbox" data-testid="bot-automation-wait" checked={waitEvent} onChange={(e) => setWaitEvent(e.target.checked)} />或者等某件事</label>
      </> : null}
    </div>
    {hasEvent ? <EventPicker sources={sources} value={rule} onChange={setRule} /> : null}
    <div className="flex flex-wrap gap-3">
      <label className="flex flex-col gap-1 text-meta text-secondary">在哪跑<select className={INPUT} data-testid="bot-automation-runs-in" value={runsIn} onChange={(e) => setRunsIn(e.target.value)}>
        <option value="new">每次新开对话</option><option value="main">固定一条对话</option>
        {(chats.data ?? []).filter((c) => c.kind === 'home' || c.kind === 'chat').map((c) => <option key={c.id} value={`chat:${c.id}`}>续在「{c.title ?? (c.kind === 'home' ? 'Home' : '对话')}」</option>)}
        {(options.data?.runsIn.groups ?? []).map((g) => <option key={g.id} value={`group:${g.id}`}>在群「{g.name}」里</option>)}
      </select></label>
      {!runsIn.startsWith('group:') ? <label className="flex flex-col gap-1 text-meta text-secondary">结果发到<select className={INPUT} data-testid="bot-automation-results-to" value={resultsTo} onChange={(e) => setResultsTo(e.target.value)}>
        <option value="chat">留在对话里</option><option value="home">转到 Home</option>
        {hasEvent && rule.source !== 'webhook' ? <option value="thread">回到原线程</option> : null}
        {sources.includes('github') ? <option value="issue">评论到 issue / PR</option> : null}
        {sources.includes('feishu') || sources.includes('fake') ? <option value="channel">发到渠道会话</option> : null}
        <option value="none">不提醒</option></select></label> : <p className="self-end pb-2 text-meta text-tertiary">结果贴在群里</p>}
      {resultsTo === 'issue' || resultsTo === 'channel' ? <label className="flex min-w-[160px] flex-1 flex-col gap-1 text-meta text-secondary">{resultsTo === 'issue' ? 'issue' : '渠道会话'}<input className={INPUT} data-testid="bot-automation-target" placeholder={resultsTo === 'issue' ? 'owner/name#12' : `${sources.includes('feishu') ? 'feishu' : 'fake'}:会话 id`} value={target} onChange={(e) => setTarget(e.target.value)} /></label> : null}
      {resultsTo === 'home' ? <label className="flex items-center gap-1.5 self-end pb-2 text-meta text-secondary"><input type="checkbox" data-testid="bot-automation-react" checked={react} onChange={(e) => setReact(e.target.checked)} />让它接着处理</label> : null}
    </div>
    {create.isError ? <p role="alert" className="text-meta text-rust">{errorText(create.error)}</p> : null}
    <div className="flex gap-2"><button type="submit" className={PRIMARY} data-testid="bot-automation-submit" disabled={!ready || create.isPending}>建好</button>
      <button type="button" className={SMALL} onClick={onDone}>取消</button></div>
  </form>;
}

/** webhook：主人点开才拿带密钥的调用方式；可以换密钥。 */
function HookBox({ bot, a }: { bot: BotV2View; a: BotV2Automation }) {
  const [shown, setShown] = useState<string | null>(null);
  const get = useMutation({
    mutationFn: (rotate: boolean) => botsV2Api.automationHook(bot.botId, a.id, rotate),
    onSuccess: (h) => {
      const cmd = `curl -X POST ${window.location.origin}${h.path} -H '${h.header}: ${h.key}' -d '事件内容'`;
      setShown(cmd);
      void navigator.clipboard?.writeText(cmd).catch(() => undefined);
    }
  });
  if (!bot.canManage) return null;
  return <div className="mt-2 flex flex-col gap-1">
    <div className="flex gap-1.5">
      <button type="button" className={SMALL} data-testid="bot-automation-hook" disabled={get.isPending} onClick={() => get.mutate(false)}>复制调用方式</button>
      {shown ? <button type="button" className={SMALL} disabled={get.isPending} onClick={() => { if (window.confirm('换密钥后旧的调用方式就失效了。')) get.mutate(true); }}>换密钥</button> : null}
    </div>
    {shown ? <code className="break-all rounded-[8px] bg-panel px-2 py-1.5 text-meta text-secondary" data-testid="bot-automation-hook-cmd">{shown}</code> : null}
    {get.isError ? <p role="alert" className="text-meta text-rust">{errorText(get.error)}</p> : null}
  </div>;
}

/** 渠道（ADR 0040 §10）：飞书 / GitHub 等绑到这个 Bot；名单里的渠道身份能在线程里问它。 */
function Channels({ bot }: { bot: BotV2View }) {
  const qc = useQueryClient();
  const key = [...BOTS_V2_KEY, 'channels', bot.botId];
  const list = useQuery({ queryKey: key, queryFn: () => botsV2Api.channels(bot.botId) });
  const sources = useQuery({ queryKey: [...BOTS_V2_KEY, 'channel-sources'], queryFn: botsV2Api.channelSources });
  const [source, setSource] = useState('');
  const [name, setName] = useState('');
  const [chatId, setChatId] = useState('');
  const picked = (sources.data ?? []).find((s) => s.id === (source || sources.data?.[0]?.id));
  const refresh = () => void qc.invalidateQueries({ queryKey: key });
  const create = useMutation({ mutationFn: () => botsV2Api.createChannel(bot.botId, { connector: picked!.id, kind: picked!.kinds[0]!, name: name.trim(), ...(chatId.trim() ? { params: { chatId: chatId.trim() } } : {}) }), onSuccess: () => { setName(''); setChatId(''); refresh(); } });
  const remove = useMutation({ mutationFn: (cid: string) => botsV2Api.removeChannel(bot.botId, cid), onSuccess: refresh });
  return <section className="flex flex-col gap-2 border-t border-hair pt-4" data-testid="bot-channels">
    <h2 className="text-meta font-medium text-secondary">渠道</h2>
    <p className="text-meta text-tertiary">外部线程里，名单内的渠道身份能问 {bot.displayName}（在「设置 · 谁能问」里加）；其他人只会收到一句「请找主人」。</p>
    <ul className="flex flex-col gap-1.5">{(list.data ?? []).map((c) => <li key={c.id} data-testid="bot-channel" className="flex min-h-[40px] items-center gap-2 rounded-[8px] border border-hair px-3 text-sub">
      <span className="min-w-0 flex-1 truncate text-primary">{c.name}</span><span className="text-meta text-tertiary">{c.connector}{typeof c.params.chatId === 'string' ? ` · ${c.params.chatId}` : ''}</span>
      <button type="button" className={SMALL} onClick={() => { if (window.confirm(`解绑「${c.name}」？`)) remove.mutate(c.id); }}>解绑</button></li>)}</ul>
    {(sources.data ?? []).length === 0 ? <p className="text-meta text-tertiary">这个 hub 还没接任何渠道。</p> : <form className="flex flex-wrap gap-2" onSubmit={(e) => { e.preventDefault(); if (picked && name.trim()) create.mutate(); }}>
      <select aria-label="渠道" className={`${INPUT} w-auto`} value={picked?.id ?? ''} onChange={(e) => setSource(e.target.value)}>{(sources.data ?? []).map((s) => <option key={s.id} value={s.id}>{s.label ?? s.id}</option>)}</select>
      <input aria-label="名称" data-testid="bot-channel-name" className={`${INPUT} min-w-[120px] flex-1`} placeholder="名称" maxLength={60} value={name} onChange={(e) => setName(e.target.value)} />
      <input aria-label="会话 id" className={`${INPUT} min-w-[120px] flex-1`} placeholder="会话 id（可选）" value={chatId} onChange={(e) => setChatId(e.target.value)} />
      <button type="submit" className={SMALL} data-testid="bot-channel-add" disabled={!picked || !name.trim() || create.isPending}>绑定</button></form>}
    {create.isError || remove.isError ? <p role="alert" className="text-meta text-rust">{errorText(create.error ?? remove.error)}</p> : null}
  </section>;
}
