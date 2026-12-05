import { useEffect, useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Icon } from '../../atoms/icons.tsx';
import { newClientMessageId } from '../../atoms/pending-prompt.ts';
import { botsV2Api, RequestFailed, type BotV2View, type JournalEntryDto } from '../../shell/api.ts';
import { errorText } from '../../shell/admin/shared.tsx';
import { formatRoute } from '../../shell/route.ts';
import { BOTS_V2_KEY, PERMISSION_LABEL } from './shared.tsx';

type Block =
  | { kind: 'you'; key: number; text: string; author: string | null }
  | { kind: 'bot'; key: number; text: string }
  | { kind: 'tool'; key: number; name: string; ok: boolean | null }
  | { kind: 'end'; key: number; text: string; bad: boolean };

/** 把 journal 折成对话块：同一段回复的 text 片段合并，工具调用缩成一行。 */
export function foldJournal(entries: readonly JournalEntryDto[]): Block[] {
  const out: Block[] = [];
  for (const { seq, event } of entries) {
    const last = out[out.length - 1];
    if (event.kind === 'prompt') out.push({ kind: 'you', key: seq, text: event.text.replace(/^<bot-context>[\s\S]*?<\/bot-context>\n\n/, ''), author: event.author?.name ?? null });
    else if (event.kind === 'text' && !event.subagentId && event.textOrigin !== 'other') {
      if (last?.kind === 'bot') out[out.length - 1] = { ...last, text: last.text + event.delta };
      else out.push({ kind: 'bot', key: seq, text: event.delta });
    } else if (event.kind === 'tool_call' && !event.subagentId) out.push({ kind: 'tool', key: seq, name: event.name, ok: null });
    else if (event.kind === 'tool_result' && !event.subagentId) {
      const open = [...out].reverse().find((b): b is Extract<Block, { kind: 'tool' }> => b.kind === 'tool' && b.name === event.name && b.ok === null);
      if (open) out[out.indexOf(open)] = { ...open, ok: event.ok };
    } else if (event.kind === 'ended' && event.outcome !== 'done') out.push({ kind: 'end', key: seq, bad: true, text: event.outcomeUnknown ? '结果未确认' : ({ stopped: '已停止', interrupted: '已中断', failed: '这一轮失败了' } as const)[event.outcome] + (event.reason ? `：${event.reason}` : '') });
    else if (event.kind === 'diagnostic' && event.level === 'error') out.push({ kind: 'end', key: seq, bad: true, text: event.text });
  }
  return out;
}

function ChatLog({ entries, botName }: { entries: readonly JournalEntryDto[]; botName: string }) {
  const blocks = useMemo(() => foldJournal(entries), [entries]);
  return <div className="flex min-w-0 flex-col gap-3" data-testid="bot-chat-log" aria-live="polite">
    {blocks.map((b) => {
      if (b.kind === 'you') return <div key={b.key} className="flex justify-end"><div data-testid="bot-chat-you" className="max-w-[85%] whitespace-pre-wrap break-words rounded-[14px] bg-selected px-3.5 py-2 text-body text-primary">{b.text}</div></div>;
      if (b.kind === 'bot') return <div key={b.key} data-testid="bot-chat-bot" aria-label={`${botName} 的回复`} className="whitespace-pre-wrap break-words text-body leading-relaxed text-primary">{b.text}</div>;
      if (b.kind === 'tool') return <div key={b.key} className="flex min-w-0 items-center gap-1.5 whitespace-nowrap text-meta text-tertiary">
        <span className={b.ok === false ? 'text-rust' : b.ok ? 'text-[#2f7d4f]' : ''}>{b.ok === null ? '…' : b.ok ? '✓' : '✗'}</span>
        <code className="min-w-0 truncate rounded-[4px] bg-panel px-1 font-mono text-[12px] text-secondary">{b.name}</code></div>;
      return <p key={b.key} className={`break-words text-meta ${b.bad ? 'text-rust' : 'text-tertiary'}`}>{b.text}</p>;
    })}
  </div>;
}

/**
 * Home Chat（或一条已归档的对话）：读 v2 的 events 代理（谁能看由「谁能问」决定），
 * 发消息走 /api/v2/bots/:id/messages（幂等收据，和旧私聊同一套）。
 */
export function BotChat({ bot, chatId }: { bot: BotV2View; chatId: string | null }) {
  const client = useQueryClient();
  const chats = useQuery({ queryKey: [...BOTS_V2_KEY, 'chats', bot.botId], queryFn: () => botsV2Api.chats(bot.botId), refetchInterval: 5000 });
  const home = chats.data?.find((c) => c.kind === 'home' && c.archivedAt === null) ?? null;
  const target = chatId ? chats.data?.find((c) => c.id === chatId) ?? null : home;
  const readOnly = !!target && (target.archivedAt !== null || target.kind !== 'home');
  const [entries, setEntries] = useState<JournalEntryDto[]>([]);
  const seen = useRef<{ chat: string | null; after: number }>({ chat: null, after: 0 });
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const targetId = target?.id ?? null;

  useEffect(() => { setEntries([]); seen.current = { chat: targetId, after: 0 }; }, [targetId]);
  const events = useQuery({
    queryKey: [...BOTS_V2_KEY, 'events', bot.botId, targetId],
    enabled: !!targetId,
    refetchInterval: 1500,
    gcTime: 0,
    queryFn: async () => {
      const id = targetId!;
      const from = seen.current.chat === id ? seen.current.after : 0;
      const page = await botsV2Api.events(bot.botId, id, from);
      if (seen.current.chat !== id) return null;
      const fresh = page.entries.filter((e) => e.seq > from);
      if (fresh.length) {
        seen.current.after = fresh[fresh.length - 1]!.seq;
        setEntries((prev) => [...prev, ...fresh]);
      }
      return page.entries.length;
    }
  });
  useEffect(() => { scroller.current?.scrollTo({ top: scroller.current.scrollHeight }); }, [entries.length]);
  const running = useMemo(() => {
    const last = [...entries].reverse().find((e) => e.event.kind === 'prompt' || e.event.kind === 'ended');
    return last?.event.kind === 'prompt';
  }, [entries]);

  const send = async () => {
    const text = draft.trim();
    if (!text || sending) return;
    setSending(true); setStatus(null);
    try {
      const out = await botsV2Api.send(bot.botId, newClientMessageId(), text);
      setDraft('');
      await client.invalidateQueries({ queryKey: [...BOTS_V2_KEY] });
      if (!home || out.chatId !== home.id) await chats.refetch();
    } catch (e) {
      setStatus(e instanceof RequestFailed ? e.detail.message : `没发出去：${errorText(e)}。草稿还在。`);
    } finally { setSending(false); }
  };
  const fresh = async () => {
    await botsV2Api.newHome(bot.botId);
    setEntries([]); seen.current = { chat: null, after: 0 };
    await client.invalidateQueries({ queryKey: [...BOTS_V2_KEY] });
  };

  const empty = !targetId && !chats.isLoading;
  return <div className="flex min-h-0 flex-1 flex-col">
    <div ref={scroller} className="min-h-0 flex-1 overflow-y-auto px-3 py-4 lg:px-6">
      <div className="mx-auto flex w-full max-w-[720px] flex-col gap-3">
        {readOnly ? <p className="rounded-md border border-hair bg-panel px-3 py-2 text-meta text-secondary" data-testid="bot-chat-archived">{readOnlyText(target)}<a className="underline" href={formatRoute({ page: 'bot', botId: bot.botId })}>回到 Home</a></p> : null}
        {empty && bot.firstRun && bot.isOwner ? <div data-testid="bot-first-run" className="rounded-[12px] border border-hair bg-panel px-4 py-3">
          <p className="text-body text-primary">第一次见面</p>
          <p className="mt-1 text-sub text-secondary">告诉 {bot.displayName} 先做什么。它会当场做一小块，然后把自己的人设写进 SOUL.md，你随时可以改。</p>
        </div> : null}
        {empty && !bot.firstRun ? <p className="py-8 text-center text-sub text-tertiary" data-testid="bot-chat-empty">问 {bot.displayName} 点什么。新对话会重新读 SOUL 和记忆。</p> : null}
        {events.isError ? <p role="alert" className="text-meta text-rust">记录读取失败：{errorText(events.error)}</p> : null}
        <ChatLog entries={entries} botName={bot.displayName} />
        {running ? <p className="text-meta text-tertiary" data-testid="bot-chat-running">{bot.displayName} 正在处理…</p> : null}
      </div>
    </div>
    {readOnly ? null : <div className="shrink-0 px-3 pb-3 lg:px-6">
      <form className="mx-auto w-full max-w-[720px] rounded-[14px] border border-hair bg-card px-3 pb-2 pt-2.5 shadow-[0_1px_2px_rgba(0,0,0,0.04)]" onSubmit={(e) => { e.preventDefault(); void send(); }}>
        <label htmlFor="bot-composer" className="sr-only">问 {bot.displayName}</label>
        <textarea id="bot-composer" data-testid="bot-composer" rows={2} value={draft} maxLength={32000}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void send(); } }}
          placeholder={bot.canAsk ? `问 ${bot.displayName}…` : `你还不在 ${bot.displayName} 的提问名单里，发一句会请主人决定`}
          className="block max-h-48 min-h-[44px] w-full resize-none bg-transparent text-body text-primary outline-none placeholder:text-tertiary" />
        <div className="mt-1 flex min-w-0 items-center gap-1.5">
          <span className="min-w-0 truncate rounded-full border border-hair px-2 py-0.5 text-meta text-secondary" title="模型">{bot.launch.model || '默认模型'}</span>
          {bot.permission.locked ? <span data-testid="bot-approval-lock" title="名单里有别人，所有会话都要审批" className="flex shrink-0 items-center gap-1 rounded-full border border-hair px-2 py-0.5 text-meta text-secondary"><Icon name="shield" size={12} />要审批</span>
            : bot.permission.mode ? <span className="shrink-0 rounded-full border border-hair px-2 py-0.5 text-meta text-secondary">{PERMISSION_LABEL[bot.permission.mode]}</span> : null}
          {bot.canAsk && targetId ? <button type="button" data-testid="bot-new-chat" onClick={() => void fresh()} className="shrink-0 rounded-full px-2 py-0.5 text-meta text-tertiary hover:bg-hover hover:text-primary">新对话</button> : null}
          <button type="submit" aria-label="发送" data-testid="bot-send" disabled={!draft.trim() || sending}
            className="ml-auto grid size-[36px] shrink-0 place-items-center rounded-full bg-fg text-canvas disabled:opacity-30"><Icon name="arrow-up" size={16} /></button>
        </div>
      </form>
      {status ? <p role="status" data-testid="bot-chat-status" className="mx-auto mt-1.5 w-full max-w-[720px] break-words text-meta text-rust">{status}</p> : null}
    </div>}
  </div>;
}

/** 只读横幅：归档的、或者由渠道 / 自动化 / 群开的对话（回复会自己发回来源）。 */
function readOnlyText(chat: { kind: string; archivedAt: number | null; origin?: string | null } | null | undefined): string {
  if (!chat || chat.archivedAt !== null) return '这是已归档的对话，只能看。';
  if (chat.kind === 'thread') return '这是外部渠道的线程，回复会发回渠道；这里只能看。';
  if (chat.kind === 'automation' && chat.origin?.startsWith('routine:')) return '这是后台例行的对话（只读工具），这里只能看。';
  if (chat.kind === 'automation') return '这是自动化开的对话，这里只能看。';
  if (chat.kind === 'group') return '这是群里的对话，到群里去回复。';
  return '这条对话只能看。';
}
