import { useContext, useEffect, useRef, useState } from 'react';
import { developmentServicesApi } from '../shell/api/development-services.ts';
import { DevelopmentLaunchScope, useDevelopmentLaunch } from './development-service-launch.ts';
import { safePreviewUrl } from './preview-workflow-model.ts';
import type { WorkspaceWebResource } from './workspace-resource.ts';
import { workspaceWebTarget, workspaceWebTitle } from './workspace-web-target.ts';

type ServiceSource = Extract<WorkspaceWebResource['source'], { kind: 'service' }>;

async function verifyService(source: ServiceSource): Promise<boolean> {
  const { service } = await developmentServicesApi.service(source.serviceId);
  return service.id === source.serviceId && service.workerId === source.workerId && service.workspaceId === source.workspaceId && service.openable;
}

function ServiceDocument({ source }: { source: ServiceSource }) {
  const [status, setStatus] = useState<'checking' | 'available' | 'unavailable'>('checking');
  const [opening, setOpening] = useState(false);
  const [notice, setNotice] = useState('');
  const launch = useDevelopmentLaunch();
  const scope = useContext(DevelopmentLaunchScope);
  const generation = useRef(0);
  const mounted = useRef(false);
  function recheck() {
    const current = ++generation.current;
    setStatus('checking');
    setNotice('');
    void verifyService(source).then((available) => {
      if (mounted.current && generation.current === current) setStatus(available ? 'available' : 'unavailable');
    }, () => {
      if (mounted.current && generation.current === current) setStatus('unavailable');
    });
  }
  useEffect(() => {
    mounted.current = true;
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
    if (opening || status !== 'available') return;
    setOpening(true); setNotice('');
    const current = generation.current;
    const request = launch();
    if (!request.popup) { setNotice('浏览器阻止了打开新窗口。'); setOpening(false); request.finish(); return; }
    try {
      const valid = await verifyService(source);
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
  return <WebCard title={source.name} subtitle={`${source.workerName} · ${source.workspaceName} · 开发服务`}>
    <p role="status" className="text-sub text-secondary">{status === 'checking' ? '正在确认服务身份…' : status === 'available' ? '服务身份已确认；页面响应未检查。' : '服务不可用或暂不支持外开。'}</p>
    <p className="text-sub text-tertiary">此标签不加载服务页面正文，也不支持内嵌。外开时会重新确认服务身份和权限。</p>
    {status === 'unavailable' ? <button type="button" data-testid="workspace-web-service-retry" disabled={opening} onClick={recheck} className="min-h-[44px] self-start rounded border border-hair px-4 text-sub text-link hover:bg-hover disabled:opacity-50">重新检查状态</button> : null}
    <button type="button" data-testid="workspace-web-service-open" disabled={status !== 'available' || opening} onClick={() => void open()} className="min-h-[44px] self-start rounded border border-hair px-4 text-sub text-link hover:bg-hover disabled:opacity-50">{opening ? '正在打开…' : '在浏览器中打开 ↗'}</button>
    {notice ? <p role="status" className="text-sub text-secondary">{notice}</p> : null}
  </WebCard>;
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
