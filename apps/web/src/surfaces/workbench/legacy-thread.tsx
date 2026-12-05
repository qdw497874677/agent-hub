import { useCallback, useEffect, useRef, useState } from 'react';
import { formatRoute } from '../../shell/route.ts';
import { threadRequest } from './thread-draft-storage.ts';
import { StandaloneThreadDetails } from './thread-details.tsx';

interface LegacyThread { threadId: string; projectId: string; sessionId: string; readOnly: true; canSend: false }
interface HistoricalEvent { cursor: number; seq: number; at: number; event: Record<string, unknown> }
interface Page { events: HistoricalEvent[]; hasMore: boolean; requireReindex: boolean }

const labels: Record<string, string> = { prompt: '你', text: '回复', thinking: '思考', tool_call: '工具调用', tool_result: '工具结果', artifact: '产物', ended: '本轮结束', diagnostic: '提示', context_usage: '上下文', compaction: '上下文整理', approval: '审批记录', subagent: '子会话', unavailable: '记录不可显示' };
function EventCard({ item }: { item: HistoricalEvent }) {
  const e = item.event;
  const kind = typeof e.kind === 'string' ? e.kind : 'unavailable';
  const details = [e.title, e.text, e.delta, e.detail, e.name, e.input, e.output, e.path, e.reason, e.decision, e.outcome, e.phase].filter((value): value is string => typeof value === 'string' && value.length > 0);
  return <article className="rounded-md border border-hair bg-panel px-4 py-3">
    <h2 className="text-meta text-tertiary">{labels[kind] ?? '历史记录'}</h2>
    {details.map((value, i) => <p key={i} className="mt-1 whitespace-pre-wrap break-words text-sub text-primary">{value}</p>)}
  </article>;
}

/** A separate read-only projection; mutations remain on the original session. */
export function LegacyThreadPage({ threadId }: { threadId: string }) {
  const [thread, setThread] = useState<LegacyThread | null>(null);
  const [events, setEvents] = useState<HistoricalEvent[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [requireReindex, setRequireReindex] = useState(false);
  const [state, setState] = useState<'loading' | 'ready' | 'more' | 'error'>('loading');
  const controller = useRef<AbortController | null>(null);
  const load = useCallback(async (after: number) => {
    controller.current?.abort();
    const request = new AbortController(); controller.current = request;
    setState(after ? 'more' : 'loading');
    if (!after) { setThread(null); setEvents([]); setHasMore(false); setRequireReindex(false); }
    try {
      const base = `/api/legacy-threads/${encodeURIComponent(threadId)}`;
      const detail = await threadRequest<{ thread?: LegacyThread }>(base, { signal: request.signal });
      if (request.signal.aborted) return;
      const value = detail.data.thread;
      if (detail.status !== 200 || !value || value.threadId !== threadId || !value.projectId || !value.sessionId || value.readOnly !== true || value.canSend !== false) throw new Error('unavailable');
      const page = await threadRequest<Page>(`${base}/events?after=${after}&limit=50`, { signal: request.signal });
      if (request.signal.aborted) return;
      if (page.status !== 200 || !Array.isArray(page.data.events) || typeof page.data.hasMore !== 'boolean' || typeof page.data.requireReindex !== 'boolean') throw new Error('unavailable');
      setThread(value);
      setEvents(previous => after ? [...previous, ...page.data.events] : page.data.events);
      setHasMore(page.data.hasMore); setRequireReindex(page.data.requireReindex); setState('ready');
    } catch {
      if (!request.signal.aborted) { setThread(null); setEvents([]); setHasMore(false); setRequireReindex(false); setState('error'); }
    }
  }, [threadId]);
  useEffect(() => {
    void load(0);
    const refresh = () => void load(0);
    window.addEventListener('focus', refresh);
    return () => { controller.current?.abort(); window.removeEventListener('focus', refresh); };
  }, [load]);
  return <StandaloneThreadDetails identity={`history:${threadId}`}
    header={<h1 className="text-body font-medium text-primary">历史对话</h1>}
    details={thread && <section aria-label="历史来源" className="space-y-1 py-4">
      <h3 className="text-sub font-semibold text-primary">历史来源</h3>
      <p className="text-sub text-secondary">原会话的只读记录，不是新的执行会话。</p>
      <a className="inline-flex min-h-11 items-center text-sub text-link underline" href={formatRoute({ page: 'project', projectId: thread.projectId, view: 'focus', sessionId: thread.sessionId })}>打开原会话</a>
    </section>}>
    <main className="min-h-0 flex-1 overflow-y-auto bg-canvas">
    <div className="mx-auto max-w-3xl space-y-4 p-4 sm:p-6">
      <header className="border-b border-hair pb-4"><p className="mt-1 text-sub text-secondary">只读记录。原会话中的工作和审批不受影响。</p>
        {thread ? <a className="mt-2 inline-flex min-h-11 items-center text-sub text-link underline" href={formatRoute({ page: 'project', projectId: thread.projectId, view: 'focus', sessionId: thread.sessionId })}>返回原会话</a> : null}
      </header>
      {state === 'loading' ? <p role="status" className="text-sub text-secondary">正在读取历史对话…</p> : null}
      {state === 'error' ? <p role="alert" className="text-sub text-secondary">历史对话不存在或无法读取。 <button className="text-link underline" onClick={() => void load(0)}>重试</button></p> : null}
      {events.map(item => <EventCard key={item.cursor} item={item} />)}
      {state === 'ready' && events.length === 0 && !requireReindex ? <p className="text-sub text-tertiary">暂无历史记录。</p> : null}
      {requireReindex ? <p role="status" className="text-sub text-secondary">部分历史尚未建立索引，请稍后重试。 <button className="text-link underline" onClick={() => void load(0)}>重新读取</button></p> : null}
      {hasMore ? <button type="button" className="min-h-11 text-sub text-link underline" disabled={state === 'more'} onClick={() => void load(events.at(-1)?.cursor ?? 0)}>{state === 'more' ? '正在读取…' : '加载更多'}</button> : null}
    </div>
  </main></StandaloneThreadDetails>;
}
