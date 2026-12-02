import { useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, botConversationApi, RequestFailed, type BotRecordDto, type JournalEntryDto } from '../../shell/api.ts';
import { formatRoute } from '../../shell/route.ts';
import { INPUT, SMALL, errorText } from '../../shell/admin/shared.tsx';
import { newClientMessageId } from '../../atoms/pending-prompt.ts';

/** Journal entries are displayed as evidence, never inferred from a successful admission. */
function Journal({ entries }: { entries: readonly JournalEntryDto[] }) {
  const folded: JournalEntryDto[] = [];
  for (const entry of entries) {
    const last = folded[folded.length - 1];
    if (last?.event.kind === 'text' && entry.event.kind === 'text' && last.event.subagentId === entry.event.subagentId && last.event.textOrigin === entry.event.textOrigin) {
      folded[folded.length - 1] = { ...last, event: { ...last.event, delta: last.event.delta + entry.event.delta } };
    } else folded.push(entry);
  }
  return <div data-testid="bot-journal" className="flex min-w-0 flex-col gap-3" aria-live="polite">{folded.map(({ seq, event }) => {
    if (event.kind === 'prompt') return <div key={seq} className="min-w-0 rounded-md border border-hair bg-panel p-3"><p className="text-meta text-tertiary">{event.author?.name ?? '发起者未确认'}</p><p className="mt-1 whitespace-pre-wrap break-words text-body text-primary">{event.text}</p></div>;
    if (event.kind === 'text' && !event.subagentId && event.textOrigin !== 'other') return <div key={seq} className="min-w-0 rounded-md border border-hair bg-card p-3"><p className="text-meta text-tertiary">{event.textOrigin === 'main_assistant' ? 'Bot 回复' : '回复（来源未确认）'}</p><p className="mt-1 whitespace-pre-wrap break-words text-body text-primary">{event.delta}</p></div>;
    if (event.kind === 'ended') return <p key={seq} data-testid="bot-ended" className="break-words text-meta text-secondary">{event.outcomeUnknown ? '结果未确认' : ({ done: '本轮已结束', stopped: '本轮已停止', interrupted: '本轮已中断', failed: '本轮失败' } as const)[event.outcome]}{event.reason ? `：${event.reason}` : ''}</p>;
    if (event.kind === 'diagnostic' && event.level === 'error') return <p key={seq} className="break-words text-meta text-rust">{event.text}</p>;
    return null;
  })}</div>;
}

function pendingKey(accountId: string, projectId: string, botId: string) { return `bot-direct-pending:${JSON.stringify([accountId, projectId, botId])}`; }
function readPending(key: string): string | null { try { return sessionStorage.getItem(key); } catch { return null; } }
function savePending(key: string, id: string | null) { try { if (id) sessionStorage.setItem(key, id); else sessionStorage.removeItem(key); } catch { /* storage may be disabled */ } }

export function BotDirect({ accountId, projectId, projectName, bot, draft, setDraft }: { accountId: string; projectId: string; projectName: string; bot: BotRecordDto; draft: string; setDraft: (value: string) => void }) {
  const key = pendingKey(accountId, projectId, bot.id);
  const [pending, setPending] = useState<string | null>(() => readPending(key));
  const [sending, setSending] = useState(false);
  const [checking, setChecking] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const lock = useRef(false);
  const queryClient = useQueryClient();
  const scope = [accountId, projectId, bot.id];
  const view = useQuery({ queryKey: ['bot-direct-view', ...scope], queryFn: () => botConversationApi.view(projectId, bot.id), refetchInterval: 4000, gcTime: 0 });
  const sessionId = view.isError ? null : view.data?.sessionId ?? null;
  const journalKey = ['bot-direct-journal', ...scope, sessionId];
  const journal = useQuery({ queryKey: journalKey, queryFn: async () => {
    const previous = queryClient.getQueryData<JournalEntryDto[]>(journalKey) ?? [];
    const after = previous.at(-1)?.seq ?? 0;
    const next = await api.events(sessionId!, after);
    return [...previous, ...next.filter((entry) => entry.seq > after)];
  }, enabled: !!sessionId, refetchInterval: 2000, gcTime: 0 });
  const send = async () => {
    if (lock.current || !draft.trim() || !view.data?.canSend || view.isError || pending) return;
    lock.current = true; setSending(true); setMessage(null);
    let started = false;
    try {
      const requestId = newClientMessageId();
      setPending(requestId); savePending(key, requestId);
      started = true;
      await botConversationApi.send(projectId, bot.id, requestId, draft);
      setDraft(''); setPending(null); savePending(key, null); setMessage('已受理，正在等待后续记录。');
      await view.refetch();
    } catch (e) {
      if (!started) setMessage(`未能准备提交：${errorText(e)}。草稿已保留。`);
      else if (e instanceof RequestFailed && e.status >= 400 && e.status < 500 && e.status !== 408) {
        setPending(null); savePending(key, null); setMessage(`未能提交：${errorText(e)}`);
      } else setMessage('提交结果未确认。草稿已保留，请先核对受理记录；不会自动重发。');
    } finally { lock.current = false; setSending(false); }
  };
  const check = async () => {
    if (!pending || lock.current) return;
    lock.current = true; setChecking(true);
    try {
      const result = await botConversationApi.view(projectId, bot.id, pending);
      if (result.receipt) { setDraft(''); setPending(null); savePending(key, null); setMessage('服务端确认已受理；请查看后续记录。'); await view.refetch(); }
      else setMessage('服务端目前没有这次提交的记录。草稿仍保留；可继续核对，或放弃本次核对后自行决定是否重新提交。');
    } catch (e) { setMessage(`无法核对：${errorText(e)}。草稿仍保留。`); }
    finally { lock.current = false; setChecking(false); }
  };
  return <div className="flex min-w-0 flex-col gap-3" data-testid="bot-direct">
    <p className="break-words text-meta text-tertiary">项目：{projectName} · 这是项目会话，并非保密私聊。</p>
    {view.isLoading ? <p className="text-meta text-tertiary">正在查询会话…</p> : null}
    {view.isError ? <p role="alert" className="break-words text-meta text-rust">会话查询失败或权限已变化：{errorText(view.error)} <button type="button" className={SMALL} onClick={() => void view.refetch()}>重试</button></p> : null}
    {!view.isError && view.data ? <>
      {view.data.placement ? <p className="break-all text-meta text-tertiary">工作区 ID：{view.data.placement.workspaceId} · 机器：{view.data.placement.workerId}</p> : null}
      {!view.data.canSend ? <p role="status" className="text-meta text-rust">当前不能交办，请检查项目授权和工作目录。</p> : null}
      {!sessionId ? <p className="rounded-md border border-hair bg-panel p-4 text-meta text-secondary">还没有会话。提交交办后才会创建。</p> : <>
        <a href={formatRoute({ page: 'project', projectId, view: 'focus', sessionId })} className="self-start break-words text-meta text-secondary underline">在工作台查看详细记录</a>
        {journal.isError ? <p role="alert" className="text-meta text-rust">记录加载失败：{errorText(journal.error)}</p> : journal.isLoading ? <p className="text-meta text-tertiary">正在加载记录…</p> : <Journal entries={journal.data ?? []} />}
      </>}
      <form className="flex min-w-0 flex-col gap-2" onSubmit={(e) => { e.preventDefault(); void send(); }}>
        <label htmlFor="bot-direct-draft" className="text-meta text-secondary">交办或继续</label>
        <textarea id="bot-direct-draft" data-testid="bot-direct-draft" className={`${INPUT} min-h-28 w-full`} maxLength={32000} value={draft} disabled={!!pending} onChange={(e) => setDraft(e.target.value)} placeholder="告诉这位成员要做什么" />
        <div className="flex flex-wrap gap-2"><button data-testid="bot-direct-send" className={`${SMALL} min-h-[44px]`} type="submit" disabled={!draft.trim() || sending || !!pending || !view.data.canSend}>{sending ? '提交中…' : '提交交办'}</button>
          {pending && !sending ? <><button data-testid="bot-direct-check" type="button" className={`${SMALL} min-h-[44px]`} disabled={checking} onClick={() => void check()}>{checking ? '核对中…' : '核对受理记录'}</button><button type="button" className={`${SMALL} min-h-[44px]`} disabled={checking} onClick={() => { setPending(null); savePending(key, null); setMessage('已停止核对。请确认此前提交结果后再决定是否重新提交。'); }}>停止核对</button></> : null}</div>
      </form>
      {pending && !sending ? <p className="text-meta text-secondary">有一次提交结果待核对。刷新后不会保留正文，也不会自动重发。</p> : null}
    </> : null}
    {message ? <p role="status" data-testid="bot-direct-status" className="break-words text-meta text-secondary">{message}</p> : null}
  </div>;
}
