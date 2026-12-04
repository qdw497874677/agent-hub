import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Icon } from '../../atoms/icons.tsx';
import { botGroupsV2Api, type BotV2Group, type BotV2ReplyMode } from '../../shell/api.ts';
import { INPUT, SMALL, errorText } from '../../shell/admin/shared.tsx';
import { AppShell, PageHeader } from '../../shell/page-shell.tsx';
import { formatRoute } from '../../shell/route.ts';
import { useRoute } from '../../shell/use-route.ts';
import { BotAvatar, useBotsV2Enabled, useBotsV2List } from './shared.tsx';
import { BotsSidebarSection } from './sidebar.tsx';

export const GROUPS_V2_KEY = ['bots-v2', 'groups'] as const;
const MODE_LABEL = { bot: '指定 Bot 回', all: '所有人', mentions: '只回被 @ 的' } as const;
const PRIMARY = 'min-h-[40px] rounded-[8px] bg-fg px-3.5 text-sub font-medium text-canvas disabled:opacity-40';
const rowBase = 'flex min-h-[44px] w-full min-w-0 items-center gap-2 rounded-control px-2 text-left text-sub outline-none hover:bg-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring lg:pointer-fine:min-h-[30px]';

export function useBotGroups(enabled = true) {
  return useQuery({ queryKey: GROUPS_V2_KEY, queryFn: botGroupsV2Api.list, enabled, refetchInterval: 15_000 });
}

/** 侧栏「群」：团队级群（ADR 0040 §8）。 */
export function BotGroupsSidebarSection({ onNavigate }: { onNavigate?: () => void }) {
  const enabled = useBotsV2Enabled();
  const groups = useBotGroups(enabled);
  const [route] = useRoute();
  if (!enabled) return null;
  const active = route?.page === 'bot-group' ? route.groupId : null;
  return <section aria-label="群" data-testid="sidebar-bot-groups" className="mt-1 pt-1">
    <div className="flex items-center px-2 py-1">
      <h2 className="min-w-0 flex-1 text-meta font-medium text-fg-faint">群</h2>
      <a href={formatRoute({ page: 'bot-group', groupId: null })} onClick={onNavigate} aria-label="建群" title="建群" data-testid="sidebar-bot-group-new"
        className="grid size-[44px] place-items-center rounded-control text-tertiary hover:bg-hover hover:text-primary lg:pointer-fine:size-6"><Icon name="plus" size={14} /></a>
    </div>
    {(groups.data ?? []).map((g) => <a key={g.id} href={formatRoute({ page: 'bot-group', groupId: g.id })} onClick={onNavigate} data-testid="sidebar-bot-group"
      aria-current={active === g.id ? 'page' : undefined} className={`${rowBase} text-secondary aria-[current=page]:bg-selected aria-[current=page]:text-primary`}>
      <span className="grid size-5 shrink-0 place-items-center rounded-[5px] bg-panel text-meta text-tertiary">#</span>
      <span className="min-w-0 flex-1 truncate">{g.name}</span>
      {g.held ? <span className="text-meta text-[#a15c07]">停</span> : null}
    </a>)}
  </section>;
}

export function BotGroupPage({ groupId }: { groupId: string | null }) {
  const enabled = useBotsV2Enabled();
  if (!enabled) return <AppShell testId="bot-group-page"><PageHeader title="群" /><main className="px-5 py-6 text-sub text-secondary">新版 Bot 还没有在这个 hub 上打开。</main></AppShell>;
  return <AppShell testId="bot-group-page">
    <div className="flex min-h-0 flex-1">
      <aside className="hidden w-[248px] shrink-0 overflow-y-auto border-r border-hair px-2 py-2 lg:block" aria-label="Bot 列表"><BotsSidebarSection /><BotGroupsSidebarSection /></aside>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">{groupId ? <GroupRoom groupId={groupId} /> : <CreateGroup />}</div>
    </div>
  </AppShell>;
}

function CreateGroup() {
  const bots = useBotsV2List();
  const [, navigate] = useRoute();
  const qc = useQueryClient();
  const [name, setName] = useState('');
  const [members, setMembers] = useState<string[]>([]);
  const [mode, setMode] = useState<'bot' | 'all' | 'mentions'>('bot');
  const [lead, setLead] = useState('');
  const askable = (bots.data ?? []).filter((b) => b.canAsk);
  const replyMode: BotV2ReplyMode = mode === 'bot' ? { kind: 'bot', botId: lead || members[0] || '' } : { kind: mode };
  const create = useMutation({
    mutationFn: () => botGroupsV2Api.create({ name: name.trim(), members, replyMode }),
    onSuccess: (g) => { void qc.invalidateQueries({ queryKey: GROUPS_V2_KEY }); navigate({ page: 'bot-group', groupId: g.id }); }
  });
  return <>
    <PageHeader title="建群" parent={{ label: 'Bot', href: '#/b' }} />
    <main className="min-h-0 flex-1 overflow-y-auto px-4 py-5">
      <form className="mx-auto flex max-w-[560px] flex-col gap-4" data-testid="bot-group-create" onSubmit={(e) => { e.preventDefault(); if (name.trim() && members.length) create.mutate(); }}>
        <label className="flex flex-col gap-1 text-meta text-secondary">群名<input data-testid="bot-group-name" className={INPUT} maxLength={40} value={name} onChange={(e) => setName(e.target.value)} placeholder="比如：发版" /></label>
        <fieldset className="flex flex-col gap-1"><legend className="mb-1 text-meta text-secondary">成员（你能问的 Bot）</legend>
          {askable.map((b) => <label key={b.botId} className="flex min-h-[40px] items-center gap-2 text-sub text-primary">
            <input type="checkbox" data-testid="bot-group-member" checked={members.includes(b.botId)} onChange={(e) => setMembers(e.target.checked ? [...members, b.botId] : members.filter((m) => m !== b.botId))} />
            <BotAvatar name={b.displayName} color={b.avatar.color} size={20} />{b.displayName}<span className="text-meta text-tertiary">@{b.handle}</span></label>)}
        </fieldset>
        <label className="flex flex-col gap-1 text-meta text-secondary">回复方式<select data-testid="bot-group-mode" className={INPUT} value={mode} onChange={(e) => setMode(e.target.value as typeof mode)}>
          <option value="bot">指定 Bot 回（像主持人）</option><option value="all">所有人</option><option value="mentions">只回被 @ 的</option></select></label>
        {mode === 'bot' ? <label className="flex flex-col gap-1 text-meta text-secondary">谁来回<select className={INPUT} value={lead || members[0] || ''} onChange={(e) => setLead(e.target.value)}>
          {members.map((id) => <option key={id} value={id}>{askable.find((b) => b.botId === id)?.displayName ?? id}</option>)}</select></label> : null}
        {create.isError ? <p role="alert" className="text-meta text-rust">{errorText(create.error)}</p> : null}
        <div><button type="submit" className={PRIMARY} data-testid="bot-group-submit" disabled={!name.trim() || members.length === 0 || create.isPending}>建群</button></div>
      </form>
    </main>
  </>;
}

function GroupRoom({ groupId }: { groupId: string }) {
  const qc = useQueryClient();
  const group = useQuery({ queryKey: [...GROUPS_V2_KEY, groupId], queryFn: () => botGroupsV2Api.get(groupId), refetchInterval: 15_000 });
  const posts = useQuery({ queryKey: [...GROUPS_V2_KEY, groupId, 'posts'], queryFn: () => botGroupsV2Api.posts(groupId), refetchInterval: 2_000 });
  const [draft, setDraft] = useState('');
  const end = useRef<HTMLDivElement | null>(null);
  const refresh = () => void qc.invalidateQueries({ queryKey: GROUPS_V2_KEY });
  const send = useMutation({ mutationFn: (text: string) => botGroupsV2Api.send(groupId, `g${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, text), onSuccess: () => { setDraft(''); refresh(); } });
  const patch = useMutation({ mutationFn: (p: Parameters<typeof botGroupsV2Api.patch>[1]) => botGroupsV2Api.patch(groupId, p), onSuccess: refresh });
  const count = posts.data?.posts.length ?? 0;
  useEffect(() => { end.current?.scrollIntoView({ block: 'end' }); }, [count]);
  const g: BotV2Group | undefined = group.data;
  if (group.isError) return <><PageHeader title="群" parent={{ label: 'Bot', href: '#/b' }} /><p role="alert" className="px-5 py-6 text-sub text-rust">{errorText(group.error)}</p></>;
  if (!g) return <><PageHeader title="群" parent={{ label: 'Bot', href: '#/b' }} /><p className="px-5 py-6 text-sub text-tertiary">正在读取…</p></>;
  const lead = g.replyMode.kind === 'bot' ? g.memberViews.find((m) => m.botId === (g.replyMode as { botId: string }).botId) : null;
  const title = <span className="min-w-0"><span className="block truncate leading-tight"># {g.name}</span>
    <span className="block truncate text-meta font-normal leading-tight text-tertiary">{g.memberViews.map((m) => `@${m.handle}`).join(' ')} · {MODE_LABEL[g.replyMode.kind]}{lead ? `：${lead.displayName}` : ''} · 房间 {g.room}</span></span>;
  return <>
    <PageHeader title={title} parent={{ label: 'Bot', href: '#/b' }} actions={<span className="flex gap-2">
      <select aria-label="回复方式" data-testid="bot-group-mode-switch" className={`${INPUT} min-h-[32px] w-auto py-0 text-meta`} value={g.replyMode.kind}
        onChange={(e) => { const k = e.target.value as 'bot' | 'all' | 'mentions'; patch.mutate({ replyMode: k === 'bot' ? { kind: 'bot', botId: g.members[0]! } : { kind: k } }); }}>
        <option value="bot">指定 Bot 回</option><option value="all">所有人</option><option value="mentions">只回被 @ 的</option></select>
      <button type="button" className={`${SMALL} whitespace-nowrap`} data-testid="bot-group-new-room" onClick={() => patch.mutate({ newRoom: true })}>新房间</button></span>} />
    {g.held ? <p role="status" data-testid="bot-group-held" className="flex items-center gap-2 border-b border-hair bg-[#fdf6e9] px-4 py-2 text-meta text-[#8a5a0b]">
      <span className="min-w-0 flex-1">{g.held}</span><button type="button" className={SMALL} onClick={() => patch.mutate({ resume: true })}>继续</button></p> : null}
    <main className="min-h-0 flex-1 overflow-y-auto px-3 py-4 lg:px-6">
      <ol className="mx-auto flex max-w-[720px] flex-col gap-3" data-testid="bot-group-posts">
        {(posts.data?.posts ?? []).map((p) => {
          const bot = p.author.startsWith('bot:') ? g.memberViews.find((m) => `bot:${m.botId}` === p.author) : null;
          if (p.author === 'system') return <li key={p.id} data-testid="bot-group-post" data-author="system" className="text-center text-meta text-tertiary">{p.text}</li>;
          return <li key={p.id} data-testid="bot-group-post" data-author={bot ? 'bot' : 'user'} className="flex gap-2.5">
            {bot ? <BotAvatar name={bot.displayName} color={bot.avatar.color} size={28} /> : <span className="grid size-7 shrink-0 place-items-center rounded-full bg-panel text-meta text-secondary">{p.authorName.slice(0, 1)}</span>}
            <div className="min-w-0 flex-1"><p className="text-meta text-tertiary">{bot ? bot.displayName : p.authorName}{bot ? <span className="ml-1">@{bot.handle}</span> : null}</p>
              <p className="whitespace-pre-wrap break-words text-body text-primary">{p.text}</p></div>
          </li>;
        })}
        {count === 0 ? <li className="py-10 text-center text-sub text-tertiary">还没有帖子。{g.replyMode.kind === 'mentions' ? '这个群只回被 @ 的。' : ''}</li> : null}
      </ol>
      <div ref={end} />
    </main>
    <form className="border-t border-hair px-3 py-3 lg:px-6" onSubmit={(e) => { e.preventDefault(); if (draft.trim()) send.mutate(draft.trim()); }}>
      <div className="mx-auto flex max-w-[720px] gap-2">
        <textarea data-testid="bot-group-input" rows={1} className={`${INPUT} min-h-[44px] flex-1 resize-none`} placeholder={`发到 #${g.name}，@ 某个 Bot 叫它`} value={draft}
          onChange={(e) => setDraft(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); if (draft.trim()) send.mutate(draft.trim()); } }} />
        <button type="submit" className={PRIMARY} data-testid="bot-group-send" disabled={!draft.trim() || send.isPending}>发送</button>
      </div>
      {send.isError ? <p role="alert" className="mx-auto mt-1 max-w-[720px] text-meta text-rust">{errorText(send.error)}</p> : null}
    </form>
  </>;
}
