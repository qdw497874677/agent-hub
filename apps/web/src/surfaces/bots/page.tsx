import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, botsV2Api, teamApi, type BotV2Color, type BotV2PermissionMode, type BotV2View } from '../../shell/api.ts';
import { useAccount } from '../../shell/account-context.ts';
import { DANGER, INPUT, SMALL, errorText } from '../../shell/admin/shared.tsx';
import { AppShell, PageHeader } from '../../shell/page-shell.tsx';
import { formatRoute } from '../../shell/route.ts';
import { useRoute } from '../../shell/use-route.ts';
import { useWide } from '../../shell/device.ts';
import { useWorkers } from '../../shell/workers.tsx';
import { BotChat } from './chat.tsx';
import { BOT_SETTINGS_TABS, type BotSettingsTab } from './manifest.ts';
import { AVATAR_BG, AVATAR_COLORS, BOTS_V2_KEY, BotAvatar, PERMISSION_LABEL, runtimeLabel, useBotsV2Enabled, useBotsV2List } from './shared.tsx';
import { BotsSidebarSection } from './sidebar.tsx';
import { BotItems } from './items.tsx';
import { BotAutomations } from './automations.tsx';
import { BotGroupsSidebarSection } from './groups.tsx';

const PRIMARY = 'min-h-[40px] rounded-[8px] bg-fg px-3.5 text-sub font-medium text-canvas disabled:opacity-40';
const LABEL = 'flex flex-col gap-1 text-meta text-secondary';

function Rail() {
  return <aside className="hidden w-[248px] shrink-0 overflow-y-auto border-r border-hair px-2 py-2 lg:block" aria-label="Bot 列表"><BotsSidebarSection /><BotGroupsSidebarSection /></aside>;
}

export function BotPage({ botId, chatId, section, settingsTab }: { botId: string | null; chatId?: string; section?: 'new' | 'settings' | 'items' | 'automations'; settingsTab?: BotSettingsTab }) {
  const enabled = useBotsV2Enabled();
  const flag = useQuery({ queryKey: ['bots-v2-flag'], enabled: false });
  if (!enabled) {
    return <AppShell testId="bot-page"><PageHeader title="Bot" />
      <main className="px-5 py-6 text-sub text-secondary">{flag.isFetching ? '正在读取…' : <>新版 Bot 还没有在这个 hub 上打开。<a className="underline" href="#/bots">去旧的 Bot 页</a></>}</main></AppShell>;
  }
  return <AppShell testId="bot-page">
    <div className="flex min-h-0 flex-1">
      <Rail />
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        {section === 'new' ? <CreateBot /> : botId ? <BotMain botId={botId} chatId={chatId ?? null} section={section} settingsTab={settingsTab ?? 'basic'} /> : <BotIndex />}
      </div>
    </div>
  </AppShell>;
}

function BotIndex() {
  const list = useBotsV2List();
  const wide = useWide();
  return <>
    <PageHeader title="Bot" actions={<a href="#/b/new" data-testid="bot-index-new" className={`${PRIMARY} inline-flex items-center`}>新建 Bot</a>} />
    <main className="min-h-0 flex-1 overflow-y-auto px-3 py-4 lg:px-6">
      {list.data?.length === 0 ? <div className="mx-auto max-w-[560px] py-10 text-center">
        <p className="text-head text-primary">还没有 Bot</p>
        <p className="mt-1 text-sub text-secondary">Bot 是替你常驻的协调者：记得你交代过的事，代码活交给 worker，做完回来告诉你。</p>
      </div> : null}
      {wide && (list.data?.length ?? 0) > 0 ? <p className="py-10 text-center text-sub text-tertiary">从左边选一个 Bot。</p> : null}
      {!wide ? <ul className="flex flex-col gap-1" data-testid="bot-index">{(list.data ?? []).map((bot) => <li key={bot.botId}>
        <a href={formatRoute({ page: 'bot', botId: bot.botId })} className="flex min-h-[56px] items-center gap-3 rounded-[10px] px-2 hover:bg-hover">
          <BotAvatar name={bot.displayName} color={bot.avatar.color} size={32} muted={bot.paused || !bot.canAsk} />
          <span className="min-w-0 flex-1"><span className="block truncate text-body text-primary">{bot.displayName}</span><span className="block truncate text-meta text-tertiary">@{bot.handle}{bot.paused ? ' · 已暂停' : !bot.canAsk ? ' · 不能问' : ''}</span></span>
          {bot.needsYou > 0 ? <span className="rounded-control bg-[#fbecd5] px-1.5 text-meta text-[#a15c07]">{bot.needsYou}</span> : null}
        </a></li>)}</ul> : null}
    </main>
  </>;
}

function BotMain({ botId, chatId, section, settingsTab }: { botId: string; chatId: string | null; section?: 'new' | 'settings' | 'items' | 'automations'; settingsTab: BotSettingsTab }) {
  const view = useQuery({ queryKey: [...BOTS_V2_KEY, 'bot', botId], queryFn: () => botsV2Api.get(botId), refetchInterval: 10_000 });
  const projects = useQuery({ queryKey: ['projects'], queryFn: api.projects });
  if (view.isError) return <><PageHeader title="Bot" parent={{ label: 'Bot', href: '#/b' }} /><p role="alert" className="px-5 py-6 text-sub text-rust">{errorText(view.error)}</p></>;
  const bot = view.data;
  if (!bot) return <><PageHeader title="Bot" parent={{ label: 'Bot', href: '#/b' }} /><p className="px-5 py-6 text-sub text-tertiary">正在读取…</p></>;
  const homeProject = projects.data?.find((p) => p.id === bot.homeProjectId)?.name ?? (bot.homeProjectId ? '项目' : null);
  const subtitle = [`@${bot.handle}`, homeProject ? `家：${homeProject}` : '未设家', runtimeLabel(bot.runtime), bot.launch.model || null].filter(Boolean).join(' · ');
  const title = <span className="flex min-w-0 items-center gap-2.5" data-testid="bot-title">
    <BotAvatar name={bot.displayName} color={bot.avatar.color} size={28} muted={bot.paused} />
    <span className="min-w-0"><span className="block truncate leading-tight">{bot.displayName}</span><span className="block truncate text-meta font-normal leading-tight text-tertiary">{subtitle}</span></span>
  </span>;
  const tabs = [
    { id: 'chat', label: '对话', href: formatRoute({ page: 'bot', botId }), testId: 'bot-tab-chat' },
    ...(bot.isOwner ? [{ id: 'items', label: '待办', href: formatRoute({ page: 'bot', botId, section: 'items' }), testId: 'bot-tab-items' }] : []),
    ...(bot.canManage || bot.isOwner ? [{ id: 'automations', label: '自动化', href: formatRoute({ page: 'bot', botId, section: 'automations' }), testId: 'bot-tab-automations' }] : []),
    ...(bot.canManage || bot.isOwner ? [{ id: 'settings', label: '设置', href: formatRoute({ page: 'bot', botId, section: 'settings', settingsTab: 'basic' }), testId: 'bot-tab-settings' }] : [])
  ];
  return <>
    <PageHeader title={title} parent={{ label: 'Bot', href: '#/b' }} tabs={tabs} activeTab={section === 'settings' ? 'settings' : section === 'items' ? 'items' : section === 'automations' ? 'automations' : 'chat'} tabsLabel="Bot 分页" />
    {!bot.home.ok && section !== 'settings' ? <p role="status" data-testid="bot-home-problem" className="border-b border-hair bg-[#fdf6e9] px-4 py-2 text-meta text-[#8a5a0b]">{bot.home.reason}</p> : null}
    {bot.paused && section !== 'settings' ? <p role="status" className="border-b border-hair bg-panel px-4 py-2 text-meta text-secondary">已暂停：不会接新消息。</p> : null}
    {section === 'settings' ? <BotSettings bot={bot} tab={settingsTab} /> : section === 'items' ? <BotItems bot={bot} /> : section === 'automations' ? <BotAutomations bot={bot} /> : <><NeedsYouStrip bot={bot} /><BotChat bot={bot} chatId={chatId} /></>}
  </>;
}

function NeedsYouStrip({ bot }: { bot: BotV2View }) {
  const needs = useQuery({ queryKey: [...BOTS_V2_KEY, 'needs-you'], queryFn: botsV2Api.needsYou, enabled: bot.isOwner, refetchInterval: 10_000 });
  const mine = (needs.data ?? []).filter((n) => n.botId === bot.botId);
  if (mine.length === 0) return null;
  const first = mine[0]!;
  const href = first.kind === 'asker-request' ? formatRoute({ page: 'bot', botId: bot.botId, section: 'settings', settingsTab: 'askers' }) : formatRoute({ page: 'bot', botId: bot.botId, section: 'items' });
  return <a href={href} data-testid="bot-needs-strip"
    className="mx-3 mt-3 flex items-center gap-2 rounded-[10px] border border-[#efd9b4] bg-[#fdf6e9] px-3 py-2 text-meta text-[#8a5a0b] lg:mx-auto lg:w-full lg:max-w-[720px]">
    <span className="size-2 rounded-full bg-[#d98a1c]" /><span className="min-w-0 flex-1 truncate">等你 {mine.length} · {mine[0]!.title}</span><span className="shrink-0 font-medium">去处理 ›</span></a>;
}

function CreateBot() {
  const [, navigate] = useRoute();
  const client = useQueryClient();
  const workers = useWorkers();
  const projects = useQuery({ queryKey: ['projects'], queryFn: api.projects });
  const workspaces = useQuery({ queryKey: ['team-workspaces'], queryFn: api.teamWorkspaces });
  const runtimes = useMemo(() => {
    const ids = new Set<string>();
    for (const w of workers.list) if (w.state === 'online') for (const id of w.agentIds ?? []) ids.add(id);
    return [...ids];
  }, [workers.list]);
  const [displayName, setDisplayName] = useState('');
  const [handle, setHandle] = useState('');
  const [color, setColor] = useState<BotV2Color>('amber');
  const [purpose, setPurpose] = useState('');
  const [projectId, setProjectId] = useState('');
  const [workdirId, setWorkdirId] = useState('');
  const [runtime, setRuntime] = useState('');
  const [model, setModel] = useState('');
  const [template, setTemplate] = useState('blank');
  const templates = useQuery({ queryKey: ['bot-templates'], queryFn: botsV2Api.botTemplates, staleTime: Infinity });
  const autoNames = useQuery({ queryKey: ['automation-templates'], queryFn: botsV2Api.automationTemplates, staleTime: Infinity });
  const pick = (id: string) => {
    setTemplate(id);
    const tpl = templates.data?.find((x) => x.id === id);
    if (!tpl || id === 'blank') return;
    setDisplayName(tpl.displayName); setHandle(tpl.handle); setColor(tpl.color); setPurpose(tpl.purpose);
  };
  const chosen = templates.data?.find((x) => x.id === template);
  const project = projectId || projects.data?.[0]?.id || '';
  const agent = runtime || runtimes[0] || '';
  const workdirs = (workspaces.data ?? []).filter((w) => w.workspace.kind === 'long_lived' && w.projects.some((p) => p.id === project));
  const create = useMutation({
    mutationFn: () => botsV2Api.create({ handle, displayName: displayName.trim(), color, purpose: purpose.trim(), runtime: agent, ...(model.trim() ? { model: model.trim() } : {}), homeProjectId: project, homeWorkdirId: workdirId || null, ...(template !== 'blank' ? { template } : {}) }),
    onSuccess: async (bot) => { await client.invalidateQueries({ queryKey: [...BOTS_V2_KEY] }); navigate({ page: 'bot', botId: bot.botId }); }
  });
  const handleOk = /^[a-z0-9][a-z0-9_-]{0,39}$/.test(handle);
  return <>
    <PageHeader title="新建 Bot" parent={{ label: 'Bot', href: '#/b' }} />
    <main className="min-h-0 flex-1 overflow-y-auto px-3 py-4 lg:px-6">
      <form data-testid="bot-create" className="mx-auto flex max-w-[560px] flex-col gap-4" onSubmit={(e) => { e.preventDefault(); if (handleOk && displayName.trim() && project && agent) create.mutate(); }}>
        {templates.data?.length ? <div className="flex flex-col gap-2">
          <span className="text-meta text-secondary">从模板开始</span>
          <div data-testid="bot-create-templates" className="grid grid-cols-2 gap-2 sm:grid-cols-3" role="radiogroup" aria-label="模板">
            {templates.data.map((x) => <button key={x.id} type="button" role="radio" aria-checked={template === x.id} data-testid={`bot-template-${x.id}`} onClick={() => pick(x.id)}
              className={`flex flex-col items-start gap-0.5 rounded-md border px-3 py-2 text-left ${template === x.id ? 'border-fg bg-surface-2' : 'border-border hover:bg-surface-2'}`}>
              <span className="text-body">{x.name}</span><span className="text-meta text-tertiary">{x.description}</span></button>)}
          </div>
          {chosen?.automations.length ? <p data-testid="bot-create-template-autos" className="text-meta text-tertiary">会一起建好（先暂停，去「自动化」里打开）：{chosen.automations.map((a) => autoNames.data?.find((t) => t.id === a)?.name ?? a).join('、')}</p> : null}
        </div> : null}
        <div className="flex items-center gap-3">
          <BotAvatar name={displayName || '?'} color={color} size={44} />
          <div className="flex flex-wrap gap-1.5" role="radiogroup" aria-label="颜色">
            {AVATAR_COLORS.map((c) => <button key={c} type="button" role="radio" aria-checked={color === c} aria-label={c} onClick={() => setColor(c)}
              className={`size-[28px] rounded-full border-2 ${color === c ? 'border-fg' : 'border-transparent'}`} style={{ background: AVATAR_BG[c] }} />)}
          </div>
        </div>
        <label className={LABEL}>名字<input data-testid="bot-create-name" className={INPUT} maxLength={40} placeholder="比如：审阅员" value={displayName} onChange={(e) => setDisplayName(e.target.value)} /></label>
        <label className={LABEL}><span>@id <span className="text-tertiary">建好不能改；小写字母、数字、- _</span></span>
          <input data-testid="bot-create-handle" className={`${INPUT} font-mono`} maxLength={40} placeholder="reviewer" value={handle} onChange={(e) => setHandle(e.target.value.toLowerCase())} />
          {handle && !handleOk ? <span className="text-rust">@id 格式不对</span> : null}</label>
        <label className={LABEL}><span>一句话用途 <span className="text-tertiary">会写进 SOUL.md 的第一句，首次对话时它会补全</span></span>
          <textarea data-testid="bot-create-purpose" className={`${INPUT} min-h-20`} maxLength={500} placeholder="帮我审 PR，挑出安全问题" value={purpose} onChange={(e) => setPurpose(e.target.value)} /></label>
        <div className="grid gap-3 sm:grid-cols-2">
          <label className={LABEL}>家（项目）<select data-testid="bot-create-project" className={INPUT} value={project} onChange={(e) => { setProjectId(e.target.value); setWorkdirId(''); }}>
            {(projects.data ?? []).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select></label>
          <label className={LABEL}>工作目录<select data-testid="bot-create-workdir" className={INPUT} value={workdirId} onChange={(e) => setWorkdirId(e.target.value)}>
            <option value="">项目默认</option>{workdirs.map((w) => <option key={w.workspace.id} value={w.workspace.id}>{w.workspace.path}</option>)}</select></label>
          <label className={LABEL}>运行时<select data-testid="bot-create-runtime" className={INPUT} value={agent} onChange={(e) => setRuntime(e.target.value)}>
            {runtimes.length === 0 ? <option value="">没有在线的运行时</option> : null}{runtimes.map((id) => <option key={id} value={id}>{runtimeLabel(id)}</option>)}</select></label>
          <label className={LABEL}>模型<input data-testid="bot-create-model" className={INPUT} placeholder="默认模型" value={model} onChange={(e) => setModel(e.target.value)} /></label>
        </div>
        <p className="text-meta text-tertiary">Bot 以你的权限干活。默认只有你能问它；在设置里可以加别人，加了之后它的所有会话都要审批。</p>
        {create.isError ? <p role="alert" className="text-meta text-rust">{errorText(create.error)}</p> : null}
        <div><button type="submit" data-testid="bot-create-submit" className={PRIMARY} disabled={!handleOk || !displayName.trim() || !project || !agent || create.isPending}>{create.isPending ? '正在建…' : '建好，开始聊'}</button></div>
      </form>
    </main>
  </>;
}

const TIME_ZONES = ['Asia/Shanghai', 'Asia/Tokyo', 'Asia/Singapore', 'Europe/London', 'Europe/Berlin', 'America/New_York', 'America/Los_Angeles', 'UTC'];
const TAB_LABEL: Record<BotSettingsTab, string> = { basic: '基本', soul: '人设与记忆', askers: '谁能问', home: '家与模型' };

function BotSettings({ bot, tab }: { bot: BotV2View; tab: BotSettingsTab }) {
  return <main className="min-h-0 flex-1 overflow-y-auto px-3 py-4 lg:px-6">
    <div className="mx-auto flex max-w-[720px] flex-col gap-4 lg:flex-row lg:gap-8">
      <nav aria-label="设置分区" className="flex shrink-0 gap-1 overflow-x-auto lg:w-[140px] lg:flex-col">
        {BOT_SETTINGS_TABS.map((t) => <a key={t} href={formatRoute({ page: 'bot', botId: bot.botId, section: 'settings', settingsTab: t })} data-testid={`bot-settings-${t}`} aria-current={tab === t ? 'page' : undefined}
          className="shrink-0 whitespace-nowrap rounded-control px-2.5 py-1.5 text-sub text-secondary hover:bg-hover aria-[current=page]:bg-selected aria-[current=page]:text-primary">{TAB_LABEL[t]}</a>)}
      </nav>
      <div className="min-w-0 flex-1">
        {tab === 'basic' ? <BasicSettings bot={bot} /> : tab === 'soul' ? <SoulSettings bot={bot} /> : tab === 'askers' ? <AskerSettings bot={bot} /> : <HomeSettings bot={bot} />}
      </div>
    </div>
  </main>;
}

function usePatch(bot: BotV2View) {
  const client = useQueryClient();
  return useMutation({ mutationFn: (patch: Parameters<typeof botsV2Api.patch>[1]) => botsV2Api.patch(bot.botId, patch), onSuccess: () => client.invalidateQueries({ queryKey: [...BOTS_V2_KEY] }) });
}

function BasicSettings({ bot }: { bot: BotV2View }) {
  const patch = usePatch(bot);
  const [, navigate] = useRoute();
  const client = useQueryClient();
  const [name, setName] = useState(bot.displayName);
  const remove = useMutation({ mutationFn: () => botsV2Api.remove(bot.botId), onSuccess: async () => { await client.invalidateQueries({ queryKey: [...BOTS_V2_KEY] }); navigate({ page: 'bot', botId: null }); } });
  return <div className="flex flex-col gap-4">
    <label className={LABEL}>名字<div className="flex gap-2"><input className={INPUT} value={name} maxLength={40} onChange={(e) => setName(e.target.value)} disabled={!bot.canManage} />
      <button type="button" className={SMALL} disabled={!bot.canManage || !name.trim() || name === bot.displayName} onClick={() => patch.mutate({ displayName: name.trim() })}>保存</button></div></label>
    <div className={LABEL}>颜色<div className="flex gap-1.5">{AVATAR_COLORS.map((c) => <button key={c} type="button" aria-label={c} disabled={!bot.canManage} onClick={() => patch.mutate({ color: c })}
      className={`size-[28px] rounded-full border-2 ${bot.avatar.color === c ? 'border-fg' : 'border-transparent'}`} style={{ background: AVATAR_BG[c] }} />)}</div></div>
    <p className="text-meta text-tertiary">@{bot.handle} · 主人：{bot.ownerName}</p>
    <label className="flex items-center gap-2 text-sub text-primary"><input type="checkbox" data-testid="bot-paused" checked={bot.paused} disabled={!bot.canManage} onChange={(e) => patch.mutate({ paused: e.target.checked })} />暂停（不接新消息）</label>
    <label className={LABEL}>时区<select className={INPUT} data-testid="bot-timezone" disabled={!bot.canManage} value={bot.settings.timeZone ?? 'Asia/Shanghai'} onChange={(e) => patch.mutate({ settings: { timeZone: e.target.value } })}>
      {[...new Set([bot.settings.timeZone ?? 'Asia/Shanghai', ...TIME_ZONES])].map((z) => <option key={z} value={z}>{z}</option>)}</select>
      <span className="text-tertiary">定时自动化和后台例行按这个时区的钟点跑。</span></label>
    <label className={LABEL}>待办多久没动算搁置<select className={INPUT} data-testid="bot-stale-days" disabled={!bot.canManage} value={bot.settings.itemsStaleDays === null ? 'never' : String(bot.settings.itemsStaleDays)}
      onChange={(e) => patch.mutate({ settings: { itemsStaleDays: e.target.value === 'never' ? null : Number(e.target.value) as 3 | 5 | 7 | 14 } })}>
      {[3, 5, 7, 14].map((d) => <option key={d} value={d}>{d} 天</option>)}<option value="never">从不</option></select></label>
    <label className="flex items-center gap-2 text-sub text-primary"><input type="checkbox" data-testid="bot-notify-needs-you" checked={bot.settings.notifications.needsYou} disabled={!bot.canManage}
      onChange={(e) => patch.mutate({ settings: { notifications: { ...bot.settings.notifications, needsYou: e.target.checked } } })} />侧栏显示「等你」数字</label>
    {patch.isError ? <p role="alert" className="text-meta text-rust">{errorText(patch.error)}</p> : null}
    {bot.canManage ? <div className="border-t border-hair pt-4"><button type="button" className={DANGER} onClick={() => { if (window.confirm(`删除 ${bot.displayName}？它的对话会归档，授权一起撤掉。`)) remove.mutate(); }}>删除这个 Bot</button></div> : null}
  </div>;
}

function DocEditor({ bot, path, title, hint }: { bot: BotV2View; path: string; title: string; hint: string }) {
  const client = useQueryClient();
  const doc = useQuery({ queryKey: [...BOTS_V2_KEY, 'doc', bot.botId, path], queryFn: () => botsV2Api.doc(bot.botId, path) });
  const history = useQuery({ queryKey: [...BOTS_V2_KEY, 'history', bot.botId, path], queryFn: () => botsV2Api.history(bot.botId, path) });
  const [draft, setDraft] = useState<string | null>(null);
  const body = draft ?? doc.data?.body ?? '';
  const refresh = async () => { setDraft(null); await client.invalidateQueries({ queryKey: [...BOTS_V2_KEY] }); };
  const save = useMutation({ mutationFn: () => botsV2Api.saveDoc(bot.botId, path, body, doc.data?.version ?? 0), onSuccess: refresh });
  const restore = useMutation({ mutationFn: (version: number) => botsV2Api.restore(bot.botId, path, version), onSuccess: refresh });
  const who = (by: string) => by === 'migration' ? '迁移' : by.startsWith('bot:') ? bot.displayName : by.startsWith('owner:') ? '你' : by;
  return <section className="flex flex-col gap-2" data-testid={`bot-doc-${path}`}>
    <div className="flex items-baseline gap-2"><h2 className="text-sub font-medium text-primary">{title}</h2><span className="text-meta text-tertiary">{hint}</span>
      {doc.data ? <span className="ml-auto text-meta text-tertiary">v{doc.data.version} · {who(doc.data.updatedBy)}</span> : null}</div>
    <textarea data-testid={`bot-doc-editor-${path}`} className={`${INPUT} min-h-44 font-mono text-[13px]`} value={body} onChange={(e) => setDraft(e.target.value)} />
    <div className="flex flex-wrap items-center gap-2">
      <button type="button" className={SMALL} data-testid={`bot-doc-save-${path}`} disabled={draft === null || save.isPending} onClick={() => save.mutate()}>保存</button>
      {draft !== null ? <button type="button" className={SMALL} onClick={() => setDraft(null)}>放弃修改</button> : null}
      {save.isError ? <span role="alert" className="text-meta text-rust">{errorText(save.error)}</span> : null}
    </div>
    {(history.data?.length ?? 0) > 1 ? <details className="text-meta text-secondary"><summary className="cursor-pointer text-tertiary">历史 {history.data!.length} 版</summary>
      <ul className="mt-1 flex flex-col gap-1">{history.data!.map((h) => <li key={h.version} className="flex items-center gap-2"><span className="tabular-nums">v{h.version}</span><span className="text-tertiary">{who(h.updatedBy)} · {new Date(h.updatedAt).toLocaleString()}</span>
        {h.version !== doc.data?.version ? <button type="button" className={`${SMALL} ml-auto`} onClick={() => restore.mutate(h.version)}>恢复这一版</button> : null}</li>)}</ul></details> : null}
  </section>;
}

function SoulSettings({ bot }: { bot: BotV2View }) {
  if (!bot.isOwner) return <p className="text-sub text-secondary">只有主人能看和改 {bot.displayName} 的人设与记忆。</p>;
  return <div className="flex flex-col gap-6">
    <DocEditor bot={bot} path="SOUL.md" title="SOUL.md" hint="它是谁、怎么干活" />
    <DocEditor bot={bot} path="MEMORY.md" title="MEMORY.md" hint="长期事实，一行一条" />
  </div>;
}

function AskerSettings({ bot }: { bot: BotV2View }) {
  const client = useQueryClient();
  const account = useAccount();
  const team = useQuery({ queryKey: ['team'], queryFn: teamApi.team, enabled: bot.canManage });
  const needs = useQuery({ queryKey: [...BOTS_V2_KEY, 'needs-you'], queryFn: botsV2Api.needsYou, enabled: bot.isOwner });
  const [pick, setPick] = useState('');
  const [channelId, setChannelId] = useState('');
  const done = () => client.invalidateQueries({ queryKey: [...BOTS_V2_KEY] });
  const add = useMutation({ mutationFn: (subject: string) => botsV2Api.addAsker(bot.botId, subject), onSuccess: () => { setPick(''); return done(); } });
  const addChannel = useMutation({ mutationFn: (subject: string) => botsV2Api.addAsker(bot.botId, subject, 'channel', subject), onSuccess: () => { setChannelId(''); return done(); } });
  const remove = useMutation({ mutationFn: (a: { kind: string; subject: string }) => botsV2Api.removeAsker(bot.botId, a.kind, a.subject), onSuccess: done });
  const resolve = useMutation({ mutationFn: ({ id, approve }: { id: string; approve: boolean }) => botsV2Api.resolveRequest(bot.botId, id, approve), onSuccess: done });
  const listed = new Set(bot.askers.map((a) => a.subject));
  const candidates = (team.data?.members ?? []).filter((m) => m.id !== bot.ownerUserId && !listed.has(m.id) && m.id !== account?.id);
  const requests = (needs.data ?? []).filter((n) => n.botId === bot.botId);
  return <div className="flex flex-col gap-4" data-testid="bot-askers">
    <p className="text-sub text-secondary">默认只有主人 {bot.ownerName} 能问。名单里的人能问它，它以主人的权限替他们干活。</p>
    {bot.permission.locked ? <p data-testid="bot-askers-locked" className="rounded-[8px] border border-hair bg-panel px-3 py-2 text-meta text-secondary">名单里有别人，所以 {bot.displayName} 的所有会话都强制要审批（{PERMISSION_LABEL.ask}）。</p> : null}
    {!bot.canApprove ? <p className="text-meta text-rust">这个运行时或权限档位不能审批，不能添加其他提问者。</p> : null}
    {requests.length > 0 ? <section className="flex flex-col gap-2"><h2 className="text-sub font-medium text-primary">等你决定</h2>
      {requests.map((r) => <div key={r.id} data-testid="bot-asker-request" className="rounded-[10px] border border-[#efd9b4] bg-[#fdf6e9] px-3 py-2">
        <p className="text-sub text-primary">{r.title}</p><p className="mt-0.5 line-clamp-2 text-meta text-secondary">“{r.text}”</p>
        <div className="mt-2 flex gap-2"><button type="button" className={SMALL} data-testid="bot-asker-approve" onClick={() => resolve.mutate({ id: r.id, approve: true })}>同意，加进名单</button>
          <button type="button" className={SMALL} onClick={() => resolve.mutate({ id: r.id, approve: false })}>不同意</button></div></div>)}</section> : null}
    <section className="flex flex-col gap-1"><h2 className="text-sub font-medium text-primary">名单</h2>
      <ul className="flex flex-col">
        <li className="flex min-h-[40px] items-center gap-2 border-b border-hair text-sub"><span className="min-w-0 flex-1 truncate text-primary">{bot.ownerName}</span><span className="text-meta text-tertiary">主人</span></li>
        {bot.askers.map((a) => <li key={a.subject} data-testid="bot-asker" className="flex min-h-[40px] items-center gap-2 border-b border-hair text-sub">
          <span className="min-w-0 flex-1 truncate text-primary">{a.label}</span>{a.kind === 'channel' ? <span className="text-meta text-tertiary">渠道</span> : null}
          {bot.canManage ? <button type="button" className={SMALL} onClick={() => remove.mutate(a)}>移出</button> : null}</li>)}
      </ul>
    </section>
    {bot.canManage ? <div className="flex gap-2"><select aria-label="团队成员" data-testid="bot-asker-pick" className={INPUT} value={pick} onChange={(e) => setPick(e.target.value)}>
      <option value="">选一个团队成员…</option>{candidates.map((m) => <option key={m.id} value={m.id}>{m.displayName}</option>)}</select>
      <button type="button" className={SMALL} disabled={!pick || !bot.canApprove} onClick={() => add.mutate(pick)}>加入</button></div> : null}
    {bot.canManage ? <div className="flex gap-2"><input aria-label="渠道身份" data-testid="bot-asker-channel" className={INPUT} value={channelId} placeholder="渠道身份，如 feishu:default:ou_xxx" onChange={(e) => setChannelId(e.target.value)} />
      <button type="button" className={SMALL} data-testid="bot-asker-channel-add" disabled={!/^[a-z0-9-]+:[^:\s]+:\S+$/.test(channelId.trim()) || !bot.canApprove} onClick={() => addChannel.mutate(channelId.trim())}>加入</button></div> : null}
    {add.isError || addChannel.isError || remove.isError || resolve.isError ? <p role="alert" className="text-meta text-rust">{errorText(add.error ?? addChannel.error ?? remove.error ?? resolve.error)}</p> : null}
  </div>;
}

function homeText(bot: BotV2View, projects: readonly { id: string; name: string }[]): string {
  const home = bot.home;
  if (!home.ok) return home.reason;
  return `${projects.find((p) => p.id === home.projectId)?.name ?? home.projectId} · ${home.root}`;
}

function HomeSettings({ bot }: { bot: BotV2View }) {
  const patch = usePatch(bot);
  const projects = useQuery({ queryKey: ['projects'], queryFn: api.projects });
  const [model, setModel] = useState(bot.launch.model ?? '');
  const modes: (BotV2PermissionMode | '')[] = ['', 'ask', 'accept_edits', 'auto', 'full'];
  return <div className="flex flex-col gap-4">
    <div className={LABEL}>家<p className="text-sub text-primary" data-testid="bot-home">{homeText(bot, projects.data ?? [])}</p></div>
    <label className={LABEL}>家所在的项目<select className={INPUT} value={bot.homeProjectId ?? ''} disabled={!bot.canManage} onChange={(e) => patch.mutate({ homeProjectId: e.target.value, homeWorkdirId: null })}>
      <option value="" disabled>选一个项目</option>{(projects.data ?? []).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select></label>
    <p className="text-meta text-tertiary">运行时：{runtimeLabel(bot.runtime)}。换家或换运行时后，下一条消息会进新的 Home Chat。</p>
    <label className={LABEL}>模型<div className="flex gap-2"><input className={INPUT} value={model} placeholder="默认模型" disabled={!bot.canManage} onChange={(e) => setModel(e.target.value)} />
      <button type="button" className={SMALL} disabled={!bot.canManage || model === (bot.launch.model ?? '')} onClick={() => patch.mutate({ model: model.trim() || null })}>保存</button></div></label>
    <label className={LABEL}>权限<select data-testid="bot-permission" className={INPUT} disabled={!bot.canManage || bot.permission.locked} value={bot.permission.locked ? 'ask' : bot.permissionMode ?? ''}
      onChange={(e) => patch.mutate({ permissionMode: (e.target.value || null) as BotV2PermissionMode | null })}>
      {modes.map((m) => <option key={m} value={m}>{m ? PERMISSION_LABEL[m] : '跟会话默认'}</option>)}</select>
      {bot.permission.locked ? <span className="text-tertiary">名单里有别人，锁定为「要审批」。</span> : null}</label>
    {patch.isError ? <p role="alert" className="text-meta text-rust">{errorText(patch.error)}</p> : null}
  </div>;
}
