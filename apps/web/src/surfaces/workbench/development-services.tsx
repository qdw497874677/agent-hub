import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { useQueries, useQuery } from '@tanstack/react-query';
import { developmentServicesApi, type DevelopmentService, type DevelopmentGroup } from '../../shell/api/development-services.ts';
import { previewFeedbackPath, safePreviewUrl } from '../../atoms/preview-workflow-model.ts';
import { developmentManualPort, developmentServiceLabels, orderDevelopmentWorkers } from '../../atoms/development-service-model.ts';
import { DevelopmentLaunchScope, useDevelopmentLaunch } from '../../atoms/development-service-launch.ts';
import { PreviewPanel } from '../../atoms/preview-panel.tsx';
import { PreviewWorkflowAction } from '../../atoms/preview-workflow.tsx';
import { Sheet } from '../../shell/dialog-shell.tsx';
import { useNarrow } from '../../shell/device.ts';
import { useOpenWorkspaceResource } from '../../atoms/workspace-resource-context.ts';

interface ReferenceHandler { workspaceId: string | null; sessionId: string; defaultPort: number | null; append: (id: string, path?: string, note?: string) => void; feedback: (text: string) => void }
interface ContextValue { open: boolean; setOpen: (open: boolean) => void; register: (handler: ReferenceHandler | null) => void; workspaceId?: string | null }
const Context = createContext<ContextValue | null>(null);
export const useDevelopmentServices = () => useContext(Context);

export function DevelopmentServicesHost({ accountId, workspaceId, workspacePath, workerId, sessionId, forceSheet = false, children }: { forceSheet?: boolean; accountId: string; workspaceId?: string | null; workspacePath?: string | null; workerId?: string | null; sessionId?: string | null; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const [handler, setHandler] = useState<ReferenceHandler | null>(null);
  const register = useCallback((value: ReferenceHandler | null) => setHandler(value), []);
  useEffect(() => { setOpen(false); }, [accountId, workspaceId, workerId, sessionId]);
  const current = handler && handler.workspaceId === (workspaceId ?? null) && handler.sessionId === sessionId ? handler : null;
  return <DevelopmentLaunchScope.Provider value={JSON.stringify([accountId, workspaceId, workerId, sessionId])}><Context.Provider value={{ open, setOpen, register, workspaceId }}><div className="flex min-h-0 min-w-0 flex-1">{children}{open ? <DevelopmentServicesPanel key={`${accountId}:${workspaceId}:${workerId}:${sessionId}`} accountId={accountId} workspaceId={workspaceId} workspacePath={workspacePath} workerId={workerId} sessionId={sessionId} handler={current} forceSheet={forceSheet} onClose={() => setOpen(false)} /> : null}</div></Context.Provider></DevelopmentLaunchScope.Provider>;
}
export function DevelopmentServicesButton({ onOpen, inPicker = false }: { onOpen?: () => void; inPicker?: boolean }) {
  const context = useDevelopmentServices();
  if (!context) return null;
  return <button type="button" data-testid="development-services-trigger" aria-expanded={context.open} onClick={() => { context.setOpen(!context.open); onOpen?.(); }} onPointerDown={(event) => event.stopPropagation()} className={inPicker ? 'min-h-[44px] w-full border-b border-hair px-3 text-left text-sub text-link hover:bg-hover' : 'min-h-[44px] shrink-0 rounded-sm px-2 text-meta text-sage hover:bg-hover'}>开发服务</button>;
}

function ServiceRow({ service, workerId, workspaceId, current, onOpen, onView, onReference, opening }: { service: DevelopmentService; workerId: string; workspaceId: string | null; current: boolean; opening: boolean; onOpen: (service: DevelopmentService) => void; onView?: () => void; onReference?: ReferenceHandler['append'] }) {
  const [expanded, setExpanded] = useState(false);
  const [checking, setChecking] = useState(false);
  const [result, setResult] = useState('');
  const [path, setPath] = useState('/');
  const [note, setNote] = useState('');
  const generation = useRef(0);
  useEffect(() => () => { generation.current++; }, [service.id]);
  const labels = developmentServiceLabels(service);
  async function check() {
    if (!service.id || checking) return;
    const seq = ++generation.current;
    setChecking(true); setResult('');
    try {
      const reply = await developmentServicesApi.service(service.id);
      if (generation.current !== seq) return;
      const item = reply.service;
      setResult(item.id === service.id && item.workerId === workerId && item.workspaceId === workspaceId ? '已确认原服务仍可识别；页面响应未检查。' : '无法确认原服务身份；页面响应未检查。');
    } catch { if (generation.current === seq) setResult('无法确认原服务是否仍可用；页面响应未检查。'); }
    finally { if (generation.current === seq) setChecking(false); }
  }
  return <div className="mb-2 rounded border border-hair bg-card px-3 py-2" data-testid="development-service-row" data-service-id={service.id ?? ''}>
    <div className="flex min-w-0 items-start gap-2"><div className="min-w-0 flex-1"><p className="truncate text-sub font-semibold text-primary" title={labels.title}>{labels.title}</p><p className="text-meta text-tertiary">{labels.subtitle ? `${labels.subtitle} · ` : ''}已发现监听 · 页面响应未检查</p></div></div>
    <div className="flex flex-wrap items-center gap-2">{workspaceId !== null && service.id && service.openable ? <button type="button" data-testid="development-service-open" data-service-id={service.id} disabled={opening} className="min-h-[44px] text-meta text-link disabled:opacity-50" onClick={() => onOpen(service)}>打开 ↗</button> : <span className="py-2 text-meta text-tertiary">当前连接暂不可打开</span>}{onView ? <button type="button" data-testid="development-service-view-tab" className="min-h-[44px] text-meta text-link" onClick={onView}>在标签中查看</button> : null}{service.id ? <button type="button" data-testid="development-service-details" aria-expanded={expanded} className="min-h-[44px] text-meta text-link" onClick={() => setExpanded(!expanded)}>检查详情 {expanded ? '⌃' : '⌄'}</button> : null}</div>
    {expanded && service.id ? <div className="space-y-2 border-t border-hair pt-2"><label className="block text-meta text-secondary">页面路径（仅用于反馈）<input data-testid="development-service-feedback-path" value={path} onChange={(event) => setPath(event.target.value)} className="mt-1 min-h-[44px] w-full rounded border border-hair bg-panel px-2 text-body text-primary" /></label><button type="button" data-testid="development-service-check" className="min-h-[44px] text-meta text-link disabled:opacity-50" disabled={checking} onClick={() => void check()}>{checking ? '正在确认服务…' : '检查服务身份'}</button><p role="status" data-testid="development-service-check-result" className="text-meta text-secondary">{result || '可确认服务身份；不会检查页面响应。'}</p>{current && onReference ? <><label className="block text-meta text-secondary">复现说明<textarea data-testid="development-service-feedback-note" value={note} onChange={(event) => setNote(event.target.value)} className="mt-1 min-h-[64px] w-full rounded border border-hair bg-panel px-2 py-1 text-body text-primary" placeholder="发生了什么？" /></label>{previewFeedbackPath(path) === null ? <p role="alert" className="text-meta text-rust">请输入以单个 / 开头的页面路径，不要填写网址。</p> : null}<button type="button" data-testid="development-service-bring-to-chat" disabled={previewFeedbackPath(path) === null} className="min-h-[44px] text-meta text-link disabled:opacity-50" onClick={() => { const safe = previewFeedbackPath(path); if (safe === null) { setResult('请输入以单个 / 开头的页面路径。'); return; } onReference(service.id!, safe, note); }}>带回会话</button></> : null}</div> : null}
  </div>;
}

function DevelopmentServicesPanel({ accountId, workspaceId, workspacePath, workerId, sessionId, handler, forceSheet, onClose }: { accountId: string; workspaceId?: string | null; workspacePath?: string | null; workerId?: string | null; sessionId?: string | null; handler: ReferenceHandler | null; forceSheet: boolean; onClose: () => void }) {
  const narrow = useNarrow();
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set(workerId ? [workerId] : []));
  const [opening, setOpening] = useState<string | null>(null);
  const [notice, setNotice] = useState('');
  const [port, setPort] = useState('');
  const [path, setPath] = useState('/');
  const [manualOpen, setManualOpen] = useState(false);
  const [legacyOpen, setLegacyOpen] = useState(false);
  const launch = useDevelopmentLaunch();
  const openResource = useOpenWorkspaceResource();
  const workers = useQuery({ queryKey: ['development-services', accountId, 'workers'], queryFn: developmentServicesApi.workers, retry: false, staleTime: 0, refetchInterval: 15000 });
  const list = orderDevelopmentWorkers(workers.isError ? [] : workers.data?.workers ?? [], workerId);
  const details = useQueries({ queries: list.map((worker) => ({ queryKey: ['development-services', accountId, 'worker', worker.id], queryFn: () => developmentServicesApi.worker(worker.id), enabled: expanded.has(worker.id) && worker.state === 'online', retry: false, staleTime: 0, refetchInterval: expanded.has(worker.id) && worker.state === 'online' ? 15000 : false })) });
  const currentIndex = list.findIndex((worker) => worker.id === workerId);
  const currentWorker = list[currentIndex];
  const currentDetail = details[currentIndex];
  const manualAvailable = !!workerId && currentWorker?.state === 'online' && !currentDetail?.isError && currentDetail?.data?.state === 'ready' && currentDetail.data.manualAvailable === true;
  async function openService(service: DevelopmentService, expectedWorkerId: string, expectedWorkspaceId: string) {
    if (!service.id || opening) return;
    setOpening(service.id); setNotice('');
    const request = launch(); const popup = request.popup;
    if (!popup) { setNotice('浏览器阻止了打开新窗口。'); setOpening(null); request.finish(); return; }
    try { const { service: fresh } = await developmentServicesApi.service(service.id); if (!request.active()) return; if (fresh.id !== service.id || fresh.workerId !== expectedWorkerId || fresh.workspaceId !== expectedWorkspaceId || !fresh.openable) { popup.close(); setNotice('服务身份或打开权限已变化。'); return; } const result = await developmentServicesApi.open(service.id); if (!request.active()) return; const url = result.state === 'ready' ? safePreviewUrl(result.url) : null; if (url) popup.location.replace(url); else { popup.close(); setNotice(result.state === 'pending' ? '服务正在准备，请稍后重新确认。' : '服务地址暂不可用。'); } }
    catch { if (request.active()) { popup?.close(); setNotice('打开结果未确认，请重新查看服务状态后再操作。'); } }
    finally { if (request.active()) setOpening(null); request.finish(); }
  }
  async function openManual() {
    const numericPort = developmentManualPort(port); const safePath = previewFeedbackPath(path);
    if (!workspaceId || !workerId || !manualAvailable || opening) return;
    if (numericPort === null || safePath === null) { setNotice('请输入 1024–65535 的端口和以单个 / 开头的页面路径。'); return; }
    setOpening('manual'); setNotice(''); const request = launch(); const popup = request.popup;
    try { const result = await developmentServicesApi.manual(workerId, workspaceId, numericPort, safePath); if (!request.active()) return; const url = result.state === 'ready' ? safePreviewUrl(result.url) : null; if (url && popup) popup.location.replace(url); else { popup?.close(); setNotice(result.state === 'pending' ? '服务正在准备，请查看服务状态后手动确认。' : url ? '浏览器阻止了打开新窗口。' : '服务地址暂不可用。'); } }
    catch { if (request.active()) { popup?.close(); setNotice('打开结果未确认，请查看服务状态后手动确认。'); } }
    finally { if (request.active()) setOpening(null); request.finish(); }
  }
  const renderGroup = (group: DevelopmentGroup, id: string) => <div key={group.workspaceId ?? 'unassigned'} data-testid="development-services-group" data-workspace-id={group.workspaceId ?? ''} className="mb-3"><div className="mb-1 flex min-w-0 items-center gap-2 text-meta text-secondary"><span className="truncate" title={group.name}>{group.workspaceId === null ? '未归属工作目录' : group.name}</span>{id === workerId && group.workspaceId && group.workspaceId === workspaceId ? <span className="shrink-0 text-sage">当前工作目录</span> : null}</div>{group.services.length === 0 ? <p className="text-meta text-tertiary">没有发现开发服务。</p> : group.services.map((service, index) => <ServiceRow key={service.id ?? `${service.port}:${index}`} service={service} workerId={id} workspaceId={group.workspaceId} current={id === workerId && group.workspaceId === workspaceId} opening={!!opening} onOpen={(item) => { if (group.workspaceId) void openService(item, id, group.workspaceId); }} onView={openResource && service.id && group.workspaceId ? () => { openResource({ kind: 'web', source: { kind: 'service', workerId: id, workspaceId: group.workspaceId!, serviceId: service.id!, name: developmentServiceLabels(service).title, workspaceName: group.name, workerName: list.find((worker) => worker.id === id)?.name ?? id } }); onClose(); } : undefined} onReference={handler ? (serviceId, feedbackPath, note) => { handler.append(serviceId, feedbackPath, note); onClose(); } : undefined} />)}</div>;
  const currentGroups = currentDetail?.data?.groups ?? [];
  const own = currentGroups.find((group) => group.workspaceId === workspaceId && workspaceId);
  const otherOwn = currentGroups.filter((group) => group !== own);
  const content = <div className="min-h-0 overflow-y-auto p-4" data-testid="development-services-content">
    <div className="mb-3 flex items-center justify-between gap-2"><p className="text-meta text-tertiary">按机器和工作目录查看</p><button type="button" data-testid="development-services-refresh" className="min-h-[44px] min-w-[44px] text-meta text-link" onClick={() => { void workers.refetch(); details.forEach((detail, index) => { if (expanded.has(list[index]!.id) && list[index]!.state === 'online') void detail.refetch(); }); }}>刷新</button></div>
    <section data-testid="development-services-current"><h3 className="mb-2 text-meta font-semibold text-secondary">当前工作目录</h3>{!workspaceId || !workerId ? <p className="text-meta text-tertiary">当前没有可确认的单个工作目录。</p> : workers.isPending ? <p role="status" className="text-meta text-tertiary">正在读取机器…</p> : workers.isError ? <p role="alert" className="text-meta text-secondary">机器读取失败，请刷新重试。</p> : !currentWorker ? <p className="text-meta text-tertiary">当前机器不可访问。</p> : currentWorker.state === 'offline' || currentDetail?.data?.state === 'offline' ? <p className="text-meta text-tertiary">机器离线，暂时无法查看服务。</p> : currentDetail?.isPending ? <p role="status" className="text-meta text-tertiary">正在读取服务…</p> : currentDetail?.isError ? <p role="alert" className="text-meta text-secondary">服务读取失败，请刷新重试。</p> : currentDetail?.data?.state === 'unavailable' ? <p className="text-meta text-tertiary">此机器暂不支持开发服务。</p> : own ? <><p className="mb-2 text-meta text-tertiary">{currentWorker.name} · 当前机器</p>{renderGroup(own, currentWorker.id)}</> : <p className="text-meta text-tertiary">没有发现开发服务。可在终端启动后刷新。</p>}
    {workspaceId && workerId ? <div className="mt-2">{manualAvailable ? <><button type="button" aria-expanded={manualOpen} data-testid="development-service-manual-toggle" className="min-h-[44px] text-left text-sub text-link" onClick={() => setManualOpen(!manualOpen)}>手动输入端口 {manualOpen ? '⌃' : '⌄'}</button>{manualOpen ? <div className="space-y-2"><p className="break-all text-meta text-tertiary">只检查当前工作目录 {workspacePath ?? workspaceId} 的监听端口，不支持任意主机。</p><label className="block text-meta text-secondary">端口<input data-testid="development-service-manual-port" type="number" min="1024" max="65535" value={port} onChange={(event) => setPort(event.target.value)} className="mt-1 min-h-[44px] w-full rounded border border-hair bg-card px-2 text-body text-primary" /></label><label className="block text-meta text-secondary">页面路径<input data-testid="development-service-manual-path" value={path} onChange={(event) => setPath(event.target.value)} className="mt-1 min-h-[44px] w-full rounded border border-hair bg-card px-2 text-body text-primary" /></label><button type="button" data-testid="development-service-manual-open" disabled={!!opening} className="min-h-[44px] text-sub text-link disabled:opacity-50" onClick={() => void openManual()}>确认并打开 ↗</button></div> : null}</> : <p data-testid="development-service-manual-unavailable" className="py-2 text-meta text-tertiary">当前连接暂不支持手动打开。</p>}</div> : null}</section>
    <details data-testid="development-services-other" className="mt-4 border-t border-hair"><summary className="min-h-[44px] cursor-pointer py-3 text-sub font-semibold text-primary">其他机器和工作目录</summary>{otherOwn.length && currentWorker ? <div><p className="mb-2 text-meta text-secondary">{currentWorker.name} · 当前机器</p>{otherOwn.map((group) => renderGroup(group, currentWorker.id))}</div> : null}{list.filter((worker) => worker.id !== workerId).map((worker) => { const index = list.findIndex((item) => item.id === worker.id); const detail = details[index]; const isOpen = expanded.has(worker.id); return <section key={worker.id} data-testid="development-services-worker" data-worker-id={worker.id} className="border-t border-hair"><button type="button" data-testid="development-services-worker-toggle" aria-expanded={isOpen} className="flex min-h-[48px] w-full items-center gap-2 text-left text-sub" onClick={() => setExpanded((old) => { const next = new Set(old); if (next.has(worker.id)) next.delete(worker.id); else next.add(worker.id); return next; })}><span>{isOpen ? '⌄' : '›'}</span><span className="flex-1">{worker.name}</span><span className="text-meta text-tertiary">{worker.state === 'offline' ? '离线' : '在线'}</span></button>{isOpen ? <div className="pl-4">{worker.state === 'offline' || detail?.data?.state === 'offline' ? <p className="text-meta text-tertiary">机器离线，暂时无法查看服务。</p> : detail?.isPending ? <p role="status" className="text-meta text-tertiary">正在读取服务…</p> : detail?.isError ? <button type="button" className="min-h-[44px] text-meta text-link" onClick={() => void detail.refetch()}>读取失败，重试</button> : detail?.data?.state === 'unavailable' ? <p className="text-meta text-tertiary">此机器暂不支持开发服务。</p> : detail?.data?.groups.length ? detail.data.groups.map((group) => renderGroup(group, worker.id)) : <p className="text-meta text-tertiary">没有发现开发服务。</p>}</div> : null}</section>; })}{!otherOwn.length && list.every((worker) => worker.id === workerId) ? <p className="text-meta text-tertiary">没有其他可访问的机器或目录。</p> : null}</details>
    {sessionId ? <details data-testid="development-services-legacy" className="mt-2 border-t border-hair" onToggle={(event) => setLegacyOpen(event.currentTarget.open)}><summary data-testid="development-services-legacy-toggle" className="min-h-[44px] cursor-pointer py-3 text-sub font-semibold text-primary">此会话的已有链接</summary>{legacyOpen ? <><p className="text-meta text-tertiary">这些会话链接与开发服务分开管理，不自动匹配。</p><PreviewWorkflowAction nestedInSheet={narrow || forceSheet} sessionId={sessionId} onFeedback={handler ? (text) => { handler.feedback(text); onClose(); } : undefined} /><PreviewPanel embedded sessionId={sessionId} active defaultPort={handler?.defaultPort ?? null} /></> : null}</details> : null}
    {notice ? <p role="status" className="mt-3 text-meta text-secondary">{notice}</p> : null}
  </div>;
  if (narrow || forceSheet) return <Sheet title="开发服务" testId="development-services-panel" onClose={onClose}>{content}</Sheet>;
  return <aside aria-label="开发服务" data-testid="development-services-panel" className="flex w-[365px] max-w-[45%] min-w-0 shrink-0 flex-col border-l border-hair bg-panel"><div className="flex min-h-[52px] items-center border-b border-hair px-4"><h2 className="flex-1 text-body font-semibold text-primary">开发服务</h2><button type="button" aria-label="关闭开发服务" className="min-h-[44px] min-w-[44px] text-xl text-secondary" onClick={onClose}>×</button></div>{content}</aside>;
}
