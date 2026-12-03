import { useContext, useEffect, useRef, useState } from 'react';
import { developmentServicesApi } from '../shell/api/development-services.ts';
import { call } from '../shell/api/http.ts';
import { DevelopmentLaunchScope, useDevelopmentLaunch } from './development-service-launch.ts';
import { safePreviewUrl } from './preview-workflow-model.ts';
import type { WorkspaceWebResource } from './workspace-resource.ts';
import { workspaceWebTarget, workspaceWebTitle } from './workspace-web-target.ts';

type ServiceSource = Extract<WorkspaceWebResource['source'], { kind: 'service' }>;

async function verifyService(source: ServiceSource): Promise<{ identity: boolean; available: boolean; browserAvailable: boolean }> {
  const { service } = await developmentServicesApi.service(source.serviceId);
  const identity = service.id === source.serviceId && service.workerId === source.workerId && service.workspaceId === source.workspaceId;
  return { identity, available: identity && service.openable, browserAvailable: identity && service.browserAvailable === true };
}

function ServiceDocument({ source }: { source: ServiceSource }) {
  const [status, setStatus] = useState<'checking' | 'available' | 'unavailable'>('checking');
  const [opening, setOpening] = useState(false);
  const [notice, setNotice] = useState('');
  const [externalAvailable, setExternalAvailable] = useState(false);
  const [browserAvailable, setBrowserAvailable] = useState(false);
  const [viewerScope, setViewerScope] = useState<string | null>(null);
  const launch = useDevelopmentLaunch();
  const scope = useContext(DevelopmentLaunchScope);
  const generation = useRef(0);
  const mounted = useRef(false);
  // A selected service gets one automatic attempt. Returning to its source is
  // deliberate: focus/online rechecks must never reopen it behind the user.
  const autoOpen = useRef(true);
  function recheck() {
    const current = ++generation.current;
    setStatus('checking');
    setNotice('');
    void verifyService(source).then((result) => {
      if (mounted.current && generation.current === current) {
        setStatus(result.identity && (result.available || result.browserAvailable) ? 'available' : 'unavailable');
        setExternalAvailable(result.available);
        setBrowserAvailable(result.browserAvailable);
        if (!result.browserAvailable) setViewerScope(null);
        else if (autoOpen.current) setViewerScope(scope);
        autoOpen.current = false;
      }
    }, () => {
      if (mounted.current && generation.current === current) { setStatus('unavailable'); setExternalAvailable(false); setBrowserAvailable(false); setViewerScope(null); autoOpen.current = false; }
    });
  }
  useEffect(() => {
    mounted.current = true;
    autoOpen.current = true;
    setViewerScope(null);
    setOpening(false);
    recheck();
    const onVisible = () => { if (document.visibilityState === 'visible') recheck(); };
    const onOnline = () => recheck();
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('online', onOnline);
    return () => {
      mounted.current = false;
      generation.current++;
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('online', onOnline);
    };
  }, [source.serviceId, source.workerId, source.workspaceId, scope]);

  async function open() {
    if (opening || status !== 'available' || !externalAvailable) return;
    setOpening(true); setNotice('');
    const current = generation.current;
    const request = launch();
    if (!request.popup) { setNotice('浏览器阻止了打开新窗口。'); setOpening(false); request.finish(); return; }
    try {
      const { available: valid } = await verifyService(source);
      if (!request.active()) return;
      if (generation.current !== current) { request.popup.close(); return; }
      if (!valid) { request.popup.close(); setStatus('unavailable'); setNotice('服务身份或打开权限已变化。'); return; }
      const result = await developmentServicesApi.open(source.serviceId);
      if (!request.active()) return;
      if (generation.current !== current) { request.popup.close(); return; }
      const url = result.state === 'ready' ? safePreviewUrl(result.url) : null;
      if (url) request.popup.location.replace(url);
      else { request.popup.close(); setNotice(result.state === 'pending' ? '服务正在准备，请稍后重新确认。' : '服务地址暂不可用。'); }
    } catch { if (request.active()) { request.popup.close(); if (generation.current === current) setNotice('打开结果未确认，请重新查看服务状态。'); } }
    finally { if (request.active()) setOpening(false); request.finish(); }
  }
  if (viewerScope === scope && browserAvailable && status !== 'unavailable') return <WorkspaceBrowserViewer serviceId={source.serviceId} onClose={() => setViewerScope(null)} />;
  return <WebCard title={source.name} subtitle={`${source.workerName} · ${source.workspaceName} · 开发服务`}>
    <p role="status" className="text-sub text-secondary">{status === 'checking' ? '正在确认服务身份…' : status === 'available' ? '服务身份已确认；页面响应未检查。' : '服务不可用或暂不支持打开。'}</p>
    <p className="text-sub text-tertiary">{browserAvailable ? externalAvailable ? '可在工作区连接服务，或在浏览器中打开。' : '可在工作区连接服务；暂不支持在浏览器中打开。' : '此标签不加载服务页面正文，也不支持内嵌。外开时会重新确认服务身份和权限。'}</p>
    {browserAvailable && status === 'available' ? <button type="button" data-testid="workspace-web-service-view" onClick={() => setViewerScope(scope)} className="min-h-[44px] self-start rounded border border-hair px-4 text-sub text-link hover:bg-hover">在工作区打开</button> : null}
    {status === 'unavailable' ? <button type="button" data-testid="workspace-web-service-retry" disabled={opening} onClick={recheck} className="min-h-[44px] self-start rounded border border-hair px-4 text-sub text-link hover:bg-hover disabled:opacity-50">重新检查状态</button> : null}
    <button type="button" data-testid="workspace-web-service-open" disabled={status !== 'available' || !externalAvailable || opening} onClick={() => void open()} className="min-h-[44px] self-start rounded border border-hair px-4 text-sub text-link hover:bg-hover disabled:opacity-50">{opening ? '正在打开…' : '在浏览器中打开 ↗'}</button>
    {notice ? <p role="status" className="text-sub text-secondary">{notice}</p> : null}
  </WebCard>;
}

type ViewerModule = { mount: (element: HTMLElement, options: { threadId: string; tabId: string; wsBase: string; httpBase: string; onFirstFrame: () => void; onDisconnected: () => void; onAccessRefused: () => void }) => () => void };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function WorkspaceBrowserViewer({ serviceId, onClose }: { serviceId: string; onClose: () => void }) {
  const container = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<'connecting' | 'reconnecting' | 'ready' | 'failed'>('connecting');
  useEffect(() => {
    let cancelled = false;
    let dispose: (() => void) | undefined;
    let tabId: string | undefined;
    const remove = (id: string) => { void call(`/api/development-services/browser-tabs/${encodeURIComponent(id)}`, { method: 'DELETE' }).catch(() => {}); };
    // StrictMode replays effects synchronously. Defer creation until that
    // replay has finished, so its discarded effect cannot issue a POST.
    void Promise.resolve().then(async () => {
      if (cancelled) return;
      try {
        const result = await call<{ tabId: unknown; threadId: unknown }>('/api/development-services/browser-tabs', { method: 'POST', body: JSON.stringify({ serviceId }) });
        if (typeof result.tabId !== 'string' || !uuid.test(result.tabId)) throw new Error('Invalid tab');
        tabId = result.tabId;
        if (cancelled) { remove(tabId); tabId = undefined; return; }
        if (typeof result.threadId !== 'string' || !uuid.test(result.threadId)) throw new Error('Invalid thread');
        const moduleUrl = '/api/development-services/browser-viewer/module.js';
        const module = await import(/* @vite-ignore */ moduleUrl) as ViewerModule;
        if (cancelled) return;
        if (!container.current || typeof module.mount !== 'function') throw new Error('Viewer unavailable');
        const path = `/api/development-services/browser-tabs/${encodeURIComponent(tabId)}/stream`;
        const httpBase = `${window.location.origin}${path}`;
        const wsBase = `${window.location.protocol === 'https:' ? 'wss:' : 'ws:'}//${window.location.host}${path}`;
        let refused = false;
        const unmount = module.mount(container.current, { tabId, threadId: result.threadId, httpBase, wsBase, onFirstFrame: () => { if (!cancelled && !refused) setState('ready'); }, onDisconnected: () => { if (!cancelled && !refused) setState(current => current === 'ready' ? 'reconnecting' : current); }, onAccessRefused: () => {
          if (cancelled) return;
          refused = true;
          setState('failed');
          dispose?.(); dispose = undefined;
          if (tabId) { remove(tabId); tabId = undefined; }
        } });
        if (refused || cancelled) unmount();
        else dispose = unmount;
      } catch {
        if (!cancelled) setState('failed');
        if (tabId) { remove(tabId); tabId = undefined; }
      }
    });
    return () => { cancelled = true; dispose?.(); if (tabId) { remove(tabId); tabId = undefined; } };
  }, [serviceId]);
  return <div className="flex min-h-0 flex-1 flex-col bg-panel" data-testid="workspace-browser-viewer">
    <div className="flex min-h-[48px] items-center justify-between gap-3 border-b border-hair px-4">
      <span role="status" className="text-sub text-secondary">{state === 'connecting' ? '正在连接，等待页面画面…' : state === 'reconnecting' ? '正在重新连接，等待新画面…' : state === 'ready' ? '页面已连接' : '连接失败，请返回来源后重试或在浏览器中打开。'}</span>
      <button type="button" data-testid="workspace-browser-back" className="min-h-[44px] shrink-0 text-sub text-link" onClick={onClose}>返回来源</button>
    </div>
    <div ref={container} className="flex min-h-0 flex-1" hidden={state === 'failed'} />
  </div>;
}

function WebCard({ title, subtitle, children }: { title: string; subtitle: string; children: React.ReactNode }) {
  return <div data-testid="workspace-web-document" className="min-h-0 flex-1 overflow-auto bg-panel p-4 sm:p-8"><section className="mx-auto flex max-w-xl flex-col gap-4 rounded border border-hair bg-card p-5 sm:p-6"><div><p className="mb-2 text-meta text-tertiary">网页 · 来源</p><h2 className="break-all text-lg font-semibold text-primary">{title}</h2><p className="mt-1 break-words text-meta text-secondary">{subtitle}</p></div>{children}</section></div>;
}

export function WorkspaceWebDocument({ resource }: { resource: WorkspaceWebResource }) {
  const source = resource.source;
  if (source.kind === 'service') return <ServiceDocument key={JSON.stringify([source.workerId, source.workspaceId, source.serviceId])} source={source} />;
  const href = workspaceWebTarget(source.href, typeof window === 'undefined' ? undefined : window.location.origin);
  return <WebCard title={workspaceWebTitle(source.href)} subtitle="普通网页">
    <p className="text-sub text-secondary">此标签不会加载网页正文，也不支持内嵌。可在浏览器中打开。</p>
    {href ? <a href={href} target="_blank" rel="noopener noreferrer nofollow" data-testid="workspace-web-link-open" className="inline-flex min-h-[44px] items-center self-start rounded border border-hair px-4 text-sub text-link hover:bg-hover">在浏览器中打开 ↗</a> : <p className="text-sub text-tertiary">此网页地址不可打开。</p>}
  </WebCard>;
}
