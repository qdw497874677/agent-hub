import { useState, type ReactNode } from 'react';
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import type { ThreadDetailsDto, ThreadDetailsInclude, ThreadDetailsRelation, ThreadDetailsRepo, ThreadDetailsSubject } from '@agent-hub/contract';
import { formatRoute } from '../../shell/route.ts';
import { localTime } from '../../shell/local-time.ts';
import { FilesBrowser, type FilesTab } from '../../atoms/files-browser.tsx';
import { safePreviewUrl } from '../../atoms/preview-workflow-model.ts';
import { useDevelopmentLaunch } from '../../atoms/development-service-launch.ts';
import { developmentServicesApi } from '../../shell/api/development-services.ts';
import { useOpenWorkspaceResource, WorkspaceResourceContext } from '../../atoms/workspace-resource-context.ts';
import { threadRequest } from './thread-draft-storage.ts';
import { ThreadAutomationSection, ThreadScriptSection } from './thread-detail-actions.tsx';

const action = 'inline-flex min-h-11 items-center rounded-sm text-left text-sub text-link hover:underline focus-visible:outline-ring';
const secondary = 'break-words text-meta text-secondary';
const optional: Record<ThreadDetailsInclude, string> = { tasks: '任务', limits: '用量限制', context: '上下文', load: '机器负载' };
const fields = Object.keys(optional) as ThreadDetailsInclude[];
type Env = NonNullable<ThreadDetailsDto['environment']>;
type Destination = { tab: FilesTab; sessionId: string; workspaceId: string | null; member: string | null };
type Props = {
  subject: ThreadDetailsSubject; accountId: string; sessionId: string; bindingId?: string;
  /** Host must confirm the exact destination; it never switches the execution binding. */
  onBrowse?: (target: Destination) => boolean;
  onWorkspace?: () => void;
  onServices?: () => void;
  onSessionChanges?: () => void;
  sessionChangeCount?: number;
  onSessionDetails?: () => void;
};

function Group({ title, children }: { title: string; children: ReactNode }) {
  return <section aria-label={title} className="space-y-1 border-b border-hair py-3">
    <h3 className="text-sub font-semibold text-primary">{title}</h3>{children}
  </section>;
}
const relationNames = { parent: '父会话', fork: '直接分叉', transfer: '直接接续', 'active-agent': '活跃子代理', 'previous-agent': '曾用子代理', 'side-chat': '侧聊' } as const;
const states: Record<string, string> = { running: '运行中', active: '活跃', idle: '空闲', done: '已完成', completed: '已完成', failed: '失败', waiting: '等待中', stopped: '已停止', pending: '待处理', ready: '就绪', blocked: '受阻', open: '开放', cancelled: '已取消' };
function RelationList({ rows }: { rows: ThreadDetailsRelation[] }) {
  return <ul>{rows.map(r => <li key={`${r.kind}/${r.sessionId}`} className="flex min-h-11 items-center justify-between gap-2">
    <a className={`${action} min-w-0 break-all`} href={formatRoute({ page: 'project', projectId: r.projectId, view: 'focus', sessionId: r.sessionId })}>{r.label}</a>
    <span className="shrink-0 text-meta text-tertiary">{states[r.status] ?? r.status}</span>
  </li>)}</ul>;
}
function Relations({ rows }: { rows: ThreadDetailsRelation[] }) {
  return <>{Object.entries(relationNames).map(([kind, title]) => {
    const list = rows.filter(r => r.kind === kind);
    if (!list.length) return null;
    return kind === 'previous-agent' ? <details key={kind} className="border-b border-hair py-1">
      <summary className="min-h-11 cursor-pointer content-center text-sub font-semibold">{title}（{list.length}）</summary><RelationList rows={list}/>
    </details> : <Group key={kind} title={title}><RelationList rows={list}/></Group>;
  })}</>;
}

const repoState = { preparing: '正在准备', failed: '准备失败', unavailable: 'Git 状态暂不可用', 'not-git': '非 Git 目录', ready: '' };
function Repo({ repo, browse }: { repo: ThreadDetailsRepo; browse: (tab: FilesTab) => void }) {
  const url = safePreviewUrl(repo.pr?.url ?? null);
  return <div className="space-y-1 pt-2">
    <h4 className="break-all text-sub font-medium">{repo.name}</h4>
    {repoState[repo.state] && <p className={secondary}>{repoState[repo.state]}</p>}
    {repo.branch !== undefined && <p className={secondary}>当前分支：<code>{repo.branch ?? '分离 HEAD'}</code></p>}
    {repo.base && <p className={secondary}>{repo.base.source === 'pr' ? 'PR 基准' : '仓库基准'}：<code>{repo.base.branch}</code>
      {repo.base.changedFiles !== undefined && <> · 相对基准改动 {repo.base.changedFiles} 个文件</>}</p>}
    {repo.uncommitted !== undefined && <p className={secondary}>未提交改动：{repo.uncommitted} 个文件</p>}
    {repo.pr && url && <a className={action} href={url} target="_blank" rel="noopener noreferrer">PR #{repo.pr.number} · {{ open: '开放', closed: '已关闭', merged: '已合并' }[repo.pr.state]} ↗</a>}
    {repo.state !== 'preparing' && repo.state !== 'failed' && <div className="flex gap-4">
      <button type="button" className={action} onClick={() => browse('files')}>浏览文件</button>
      {repo.state === 'ready' && <button type="button" className={action} onClick={() => browse('changes')}>查看改动</button>}
    </div>}
  </div>;
}
function DevService({ service, environment }: { service: NonNullable<ThreadDetailsDto['services']>[number]; environment: Env }) {
  const openResource = useOpenWorkspaceResource();
  const launch = useDevelopmentLaunch(JSON.stringify([environment.bindingId, environment.sessionId, service.id]));
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  async function open() {
    if (!service.openable || busy) return;
    if (openResource) {
      openResource({ kind: 'web', source: { kind: 'service', serviceId: service.id, name: service.name, workerId: service.workerId,
        workspaceId: service.workspaceId, workerName: environment.workerLabel ?? service.workerId, workspaceName: service.workspaceId } });
      return;
    }
    const request = launch();
    setBusy(true); setMessage('');
    try {
      const result = await developmentServicesApi.open(service.id);
      if (!request.active()) return;
      const url = result.state === 'ready' ? safePreviewUrl(result.url) : null;
      if (url && request.popup) request.popup.location.replace(url);
      else { request.popup?.close(); setMessage(result.state === 'pending' ? '服务正在准备，请稍后再试。' : '未能打开服务。'); }
    } catch { if (request.active()) { request.popup?.close(); setMessage('服务未能打开，请重新核对状态。'); } }
    finally { if (request.active()) setBusy(false); request.finish(); }
  }
  return <div><div className="flex min-h-11 items-center justify-between gap-2"><span className={secondary}>{service.name} · :{service.port}</span>
    {service.openable && <button type="button" className={action} disabled={busy} onClick={() => void open()}>打开服务</button>}</div>{message && <p role="status" className={secondary}>{message}</p>}</div>;
}

function readPrefs(key: string): ThreadDetailsInclude[] {
  try { const data: unknown = JSON.parse(localStorage.getItem(key) ?? '[]'); return Array.isArray(data) ? fields.filter(f => data.includes(f)) : []; }
  catch { return []; }
}
function bytes(n: number) { return `${(n / 1024 ** 3).toLocaleString(undefined, { maximumFractionDigits: 1 })} GiB`; }
/** A group root / non-anchor binding is not a member of the currently open document.
 * Keep both the file cache and Git review/navigation scope separate from the anchored member. */
function BoundFiles({ target, environment }: { target: Destination; environment: Env }) {
  const [client] = useState(() => new QueryClient());
  return <QueryClientProvider client={client}><WorkspaceResourceContext.Provider value={null}>
    <FilesBrowser sessionId={target.sessionId} workspaceId={target.workspaceId} member={target.member} status="" tab={target.tab} compact
      pinnedScope={{ executionRoot: environment.root, executionWorkspaceId: environment.workspaceId ?? null, workerId: environment.workerId }}/>
  </WorkspaceResourceContext.Provider></QueryClientProvider>;
}
export function ThreadDetailsBody(props: Props) {
  return <BoundBody key={JSON.stringify([props.accountId, props.subject, props.sessionId, props.bindingId])} {...props} />;
}
function BoundBody({ accountId, subject, sessionId, bindingId, onBrowse, onWorkspace, onServices, onSessionChanges, sessionChangeCount, onSessionDetails }: Props) {
  const prefKey = `agent-hub.thread-details.items.v1:${encodeURIComponent(accountId)}`;
  const [include, setInclude] = useState(() => readPrefs(prefKey));
  const [editingItems, setEditingItems] = useState(false);
  const [destination, setDestination] = useState<Destination | null>(null);
  const query = useQuery({
    queryKey: ['thread-details', accountId, subject.kind, subject.id, sessionId, bindingId, include],
    queryFn: async ({ signal }) => {
      const suffix = include.length ? `?include=${include.join(',')}` : '';
      const { status, data } = await threadRequest<ThreadDetailsDto>(`/api/${subject.kind === 'thread' ? 'threads' : 'sessions'}/${encodeURIComponent(subject.id)}/details${suffix}`,
        { signal, headers: { 'X-Hub-Expected-Account': accountId } });
      if (status !== 200 || data.subject?.kind !== subject.kind || data.subject.id !== subject.id
        || data.environment && (data.environment.sessionId !== sessionId || bindingId && data.environment.bindingId !== bindingId)
        || subject.kind === 'thread' && data.automationThreadId && data.automationThreadId !== subject.id) throw new Error('unavailable');
      return data;
    },
    gcTime: 0, staleTime: 0, retry: false, refetchInterval: 15_000, refetchOnWindowFocus: 'always'
  });
  if (query.isPending) return <p role="status" className={`${secondary} py-4`}>正在读取对话详情…</p>;
  if (query.isError || !query.data) return <p role="status" className={`${secondary} py-3`}>无法读取当前对话详情。 <button type="button" className={action} onClick={() => void query.refetch()}>重试</button></p>;
  const d = query.data, env = d.environment;
  const browse = (tab: FilesTab, repo?: ThreadDetailsRepo) => {
    if (!env) return;
    // Passing the explicit workspace ID even for a single repo is valid: Files ignores member for single-repo Sessions.
    const target = { sessionId: env.sessionId, workspaceId: repo?.workspaceId ?? env.workspaceId ?? null, member: repo?.workspaceId ?? null, tab };
    if (!onBrowse?.(target)) setDestination(target);
  };
  if (destination && env?.sessionId === destination.sessionId && (!destination.member || d.repositories?.some(r => r.workspaceId === destination.member))) {
    return <div><button type="button" className={action} onClick={() => setDestination(null)}>← 返回详情</button><div className="flex h-[50dvh] min-h-48 flex-col">
      <BoundFiles key={JSON.stringify([destination, env.root, env.workspaceId, env.workerId])} target={destination} environment={env}/>
    </div></div>;
  }
  return <>
    {env && <Group title="工作环境">
      <p className={secondary}>执行目录</p><p className="break-all font-mono text-sub text-primary">{env.root}</p>
      {(env.workerLabel || env.workerId) && <p className={secondary}>机器：{env.workerLabel ?? env.workerId}</p>}
      <button className={action} type="button" onClick={() => browse('files')}>在 Hub 中查看文件</button>
      {onWorkspace && <div><button type="button" className={action} onClick={onWorkspace}>查看工作区</button></div>}
      {onSessionChanges && <div><button type="button" className={action} onClick={onSessionChanges}>查看会话改动{sessionChangeCount !== undefined && ` · ${sessionChangeCount} 个文件`}</button></div>}
    </Group>}
    {!!d.repositories?.length && env && <Group title="仓库与 Git">
      {d.repositories.length > 1 && <p className={secondary}>浏览其他仓库不会切换当前执行目录。</p>}
      {d.repositories.map(repo => <Repo key={repo.workspaceId} repo={repo} browse={tab => browse(tab, repo)} />)}
    </Group>}
    {env && d.scripts && <ThreadScriptSection subject={subject} accountId={accountId} environment={env} repositories={d.repositories ?? []}/>}
    {!!d.services?.length && env && <Group title="开发服务">{d.services.map(s => <DevService key={s.id} service={s} environment={env}/>)}</Group>}
    {env && onServices && <button type="button" className={action} onClick={onServices}>打开开发服务工作台</button>}
    {d.automationThreadId && <ThreadAutomationSection threadId={d.automationThreadId} accountId={accountId}/>}
    {d.relations && <Relations rows={d.relations}/>}
    {include.includes('tasks') && !!d.tasks?.length && <Group title="任务">{d.tasks.map((t, i) => <p key={i} className={secondary}>{t.label} · {states[t.status] ?? t.status}</p>)}</Group>}
    {include.includes('limits') && !!d.limits?.length && <Group title="用量限制">{d.limits.map((l, i) => <p key={i} className={secondary}>{l.label}：剩余 {l.remaining}{l.total !== undefined && ` / ${l.total}`}{l.resetsAt !== undefined && ` · ${localTime(l.resetsAt)} 重置`}</p>)}</Group>}
    {include.includes('context') && d.context && <Group title="上下文"><p className={secondary}>{d.context.usedTokens !== null && `已使用 ${d.context.usedTokens.toLocaleString()} · `}窗口 {d.context.windowTokens.toLocaleString()} tokens</p></Group>}
    {include.includes('load') && d.load && <Group title="机器负载">
      {d.load.cpuPercent !== null && <p className={secondary}>CPU：{d.load.cpuPercent}%</p>}
      {d.load.memoryUsedBytes !== undefined && <p className={secondary}>内存：{bytes(d.load.memoryUsedBytes)}{d.load.memoryTotalBytes !== undefined && ` / ${bytes(d.load.memoryTotalBytes)}`}</p>}
      {d.load.diskUsedBytes !== undefined && <p className={secondary}>磁盘：{bytes(d.load.diskUsedBytes)}{d.load.diskTotalBytes !== undefined && ` / ${bytes(d.load.diskTotalBytes)}`}</p>}
      <p className={secondary}>采样于 {localTime(d.load.at)}</p>
    </Group>}
    {onSessionDetails && <button type="button" className={action} onClick={onSessionDetails}>会话记录与消息</button>}
    {!env && !d.relations?.length && !onSessionDetails && <p className={`${secondary} py-3`}>{subject.kind === 'thread' ? '当前对话' : '暂无可显示的对话详情'}</p>}
    {env && <details open={editingItems} onToggle={e => setEditingItems(e.currentTarget.open)} className="border-t border-hair py-1"><summary className="min-h-11 cursor-pointer content-center text-meta text-secondary">自定义显示项目</summary>
      {fields.map(f => <label key={f} className="thread-details-option flex min-h-11 items-center gap-2 text-sub"><input type="checkbox" checked={include.includes(f)} onChange={e => {
        const next = fields.filter(k => k === f ? e.target.checked : include.includes(k));
        try { localStorage.setItem(prefKey, JSON.stringify(next)); } catch { /* private mode */ }
        setInclude(next);
      }}/><span aria-hidden="true" className="thread-details-checkmark hidden"/>{optional[f]}</label>)}
    </details>}
  </>;
}
