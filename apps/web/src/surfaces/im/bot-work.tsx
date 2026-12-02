import { useQuery } from '@tanstack/react-query';
import { botWorkApi, RequestFailed, type BotWorkItemDto } from '../../shell/api.ts';
import { formatRoute } from '../../shell/route.ts';
import { errorText, SMALL } from '../../shell/admin/shared.tsx';

export const sources = { direct: '直接交办', task: '任务', group: '群', session: '会话' } as const;
export const deliveries = { queued: '已受理，等待投递', sending: '正在投递', delivered: '已投递', undelivered: '未投递', cancelled: '投递已取消', held: '投递暂缓', unknown: '投递状态未确认' } as const;
export const outcomes = { done: '本轮已结束', stopped: '本轮已停止', failed: '本轮失败', interrupted: '本轮已中断', unknown: '本轮结果未确认' } as const;

function WorkItem({ item, projectId }: { item: BotWorkItemDto; projectId: string }) {
  const session = formatRoute({ page: 'project', projectId, view: 'focus', sessionId: item.sessionId });
  const spawnSession = formatRoute({ page: 'project', projectId, view: 'focus', sessionId: item.sessionId, target: 'messages' });
  const runtimeSession = formatRoute({ page: 'project', projectId, view: 'focus', sessionId: item.sessionId, target: 'timeline' });
  const group = item.source.kind === 'group' ? formatRoute({ page: 'messages', projectId, groupId: item.source.id }) : null;
  const delivery = item.latestDelivery;
  return <li data-testid="bot-work-item" className="min-w-0 rounded-md border border-hair bg-panel p-3">
    <div className="flex min-w-0 flex-wrap items-baseline justify-between gap-2"><h3 className="text-body text-primary">{sources[item.source.kind]}</h3>{delivery ? <time className="text-meta text-tertiary" dateTime={new Date(delivery.updatedAt).toISOString()}>{new Date(delivery.updatedAt).toLocaleString()}</time> : null}</div>
    {item.source.label ? <p className="mt-1 line-clamp-2 break-words text-meta text-secondary" title={item.source.label}>{item.source.label}</p> : null}
    <details className="mt-1 text-meta text-tertiary"><summary className="cursor-pointer">标识</summary><span className="break-all">{item.source.kind === 'direct' ? '会话' : sources[item.source.kind]} ID：{item.source.id}</span></details>
    <p className="mt-2 text-meta text-secondary">{delivery ? deliveries[delivery.state] : '暂无投递回执'}{delivery?.outcome ? ` · ${outcomes[delivery.outcome]}` : ''}</p>
    {(item.pending ?? []).length ? <div data-testid="bot-work-pending" className="mt-2 rounded-sm border border-rust/60 p-2 text-meta text-primary"><p>待决定</p>{item.pending.includes('spawn') ? <a data-testid="bot-work-pending-spawn" href={spawnSession} className="flex min-h-[44px] items-center text-link underline">前往原会话详情 → 协作消息</a> : null}{item.pending.includes('runtime') ? <a data-testid="bot-work-pending-runtime" href={runtimeSession} className="flex min-h-[44px] items-center text-link underline">前往原会话时间线</a> : null}</div> : null}
    {item.artifacts.length ? <p className="mt-2 break-words text-meta text-secondary">产物：{item.artifacts.map((a) => a.label).join('、')}</p> : null}
    <div className="mt-2 flex flex-wrap gap-3"><a href={session} className="inline-flex min-h-[44px] items-center text-meta text-link underline">查看会话</a>{group ? <a href={group} className="inline-flex min-h-[44px] items-center text-meta text-link underline">查看来源群</a> : null}</div>
  </li>;
}

export function BotWork({ accountId, projectId, botId }: { accountId: string; projectId: string; botId: string }) {
  const work = useQuery({ queryKey: ['bot-work', accountId, projectId, botId], queryFn: () => botWorkApi.list(projectId, botId), gcTime: 0, retry: false, refetchInterval: 15_000 });
  return <section aria-label="工作记录" data-testid="bot-work" className="flex min-w-0 flex-col gap-3">
    <div><h3 className="text-body text-primary">工作记录</h3><p className="mt-1 text-meta text-tertiary">当前项目中你可查看的部分最近记录，不代表全部工作。</p></div>
    {work.isLoading ? <p className="text-meta text-tertiary">正在加载工作记录…</p> : null}
    {work.isError ? <p role="alert" className="break-words text-meta text-rust">{work.error instanceof RequestFailed && (work.error.status === 401 || work.error.status === 403) ? '无权查看工作记录' : '工作记录加载失败'}：{errorText(work.error)} <button type="button" className={`${SMALL} min-h-[44px]`} onClick={() => void work.refetch()}>重试</button></p> : null}
    {!work.isError && work.data && !work.data.items.length ? <p className="rounded-md border border-hair bg-panel p-4 text-meta text-secondary">没有可查看的最近工作记录。</p> : null}
    {!work.isError && work.data?.items.length ? <ul className="flex min-w-0 flex-col gap-2">{work.data.items.map((item) => <WorkItem key={item.sessionId} item={item} projectId={projectId} />)}</ul> : null}
  </section>;
}
