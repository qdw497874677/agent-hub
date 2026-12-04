import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { TerminalPanel } from '../../atoms/terminal-panel.tsx';
import { newClientMessageId } from '../../atoms/pending-prompt.ts';
import { api, RequestFailed, sessionGroupId, type CanvasDto, type SessionDto, type WorkspaceDto } from '../../shell/api.ts';
import { workdirTerminalPath } from '../../shell/api/hub.ts';
import { Sheet } from '../../shell/dialog-shell.tsx';
import { useWorkspaceViews } from './workspace-chooser.tsx';
import { eligibleWorkdir, terminalErrorText, terminalPollInterval, workdirLabels, workdirSessionLabel } from './workdir-model.ts';
import { SessionTabCreate } from './session-tab-create.tsx';
import { DevelopmentServicesButton, DevelopmentServicesHost } from './development-services.tsx';
import { useCoordinators } from '../../shell/coordinators.ts';
import { useNarrow } from '../../shell/device.ts';
import { WorkspaceResourceContext } from '../../atoms/workspace-resource-context.ts';
import { workspaceResourceKey, type WorkspaceResource } from '../../atoms/workspace-resource.ts';
import { WorkspaceFileDocument } from '../../atoms/workspace-file-document.tsx';
import { WorkspaceWebDocument } from '../../atoms/workspace-web-document.tsx';
import { LoopbackServiceContext, type LoopbackResult } from '../../atoms/loopback-service-context.ts';
import { resolveLoopbackService } from '../../atoms/loopback-service-resolver.ts';
import { developmentServicesApi } from '../../shell/api/development-services.ts';

type Tab = { kind: 'session' | 'terminal' | 'legacy'; id: string; workspaceId?: string; taskId?: string | null; workerId?: string | null; accountId?: string };
type Layout = { tabs: Tab[]; selected: string | null; closing: string[]; closed: string[]; pendingCreate: string | null; pendingWorkspaceId?: string | null };
type ResourceTab = { key: string; resource: WorkspaceResource; revealNonce: number; source: string | null };
type ResourceState = { owner: string; tabs: ResourceTab[]; selected: string | null };
const resourceTitle = (resource: WorkspaceResource) => resource.kind === 'file' ? resource.path.split('/').pop() || resource.path : resource.source.kind === 'service' ? resource.source.name : (() => { try { return new URL(resource.source.href).hostname; } catch { return '网页'; } })();
const resourceDetail = (resource: WorkspaceResource) => resource.kind === 'file' ? `${resource.member ? `${resource.member} · ` : ''}${resource.path}` : resource.source.kind === 'service' ? `${resource.source.workerName} · ${resource.source.workspaceName}` : '';
function ResourceTabItem({ tab, active, origin, onSelect, onClose }: { tab: ResourceTab; active: boolean; origin: string; onSelect: () => void; onClose: () => void }) {
  const title = resourceTitle(tab.resource);
  const detail = [resourceDetail(tab.resource), origin].filter(Boolean).join(' · ');
  return <div className={`flex min-w-0 shrink-0 items-center border-b-2 ${active ? 'border-ring bg-selected text-primary' : 'border-transparent text-secondary'}`}>
    <button type="button" data-testid="session-tab-item" title={detail || title} aria-label={detail ? `${title}，${detail}` : title} aria-current={active ? 'page' : undefined} className="min-h-[44px] max-w-48 rounded-md px-2 text-left text-sub hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring" onClick={onSelect}>
      <span className="block truncate">{title}</span>{detail && detail !== title ? <span className="block max-w-44 truncate text-meta text-tertiary" dir="rtl">{detail}</span> : null}
    </button>
    <button type="button" data-testid="workspace-resource-close" aria-label={`关闭 ${detail || title}`} className="min-h-[44px] min-w-[44px] rounded-md text-tertiary hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring" onClick={onClose}>×</button>
  </div>;
}
function ResourceActions({ resource, returnLabel, canSplit, split, onBack, onSplit }: { resource: WorkspaceResource; returnLabel: string; canSplit: boolean; split: boolean; onBack: () => void; onSplit: () => void }) {
  const detail = resourceDetail(resource);
  return <div className="flex min-h-[44px] items-center gap-2 border-b border-hair px-2">
    <button type="button" data-testid="workspace-resource-back" className="min-h-[44px] rounded-md px-2 text-sub text-link hover:bg-hover" onClick={onBack}>{returnLabel}</button>
    {canSplit ? <button type="button" data-testid="workspace-resource-split" aria-pressed={split} className="min-h-[44px] rounded-md px-2 text-sub text-link hover:bg-hover" onClick={onSplit}>{split ? '仅看资源' : '与会话并排'}</button> : null}
    {detail ? <span className="min-w-0 truncate text-meta text-tertiary" title={detail}>{detail}</span> : null}
  </div>;
}
const keyOf = (tab: Tab) => `${tab.kind}:${tab.id}`;
function persistentLayout(layout: Layout): Layout {
  const tabs = layout.tabs.filter((tab) => tab.kind === 'session' || tab.kind === 'terminal');
  return { ...layout, tabs, selected: tabs.some((tab) => keyOf(tab) === layout.selected) ? layout.selected : tabs[0] ? keyOf(tabs[0]) : null };
}
function initial(key: string, sessionId: string | null, legacyKey?: string): Layout {
  try {
    const raw = JSON.parse(localStorage.getItem(key) ?? (legacyKey ? localStorage.getItem(legacyKey) : null) ?? 'null') as Layout | null;
    if (raw && Array.isArray(raw.tabs)) return { tabs: raw.tabs.filter((t) => t && (t.kind === 'session' || t.kind === 'terminal') && typeof t.id === 'string'), selected: typeof raw.selected === 'string' ? raw.selected : null, closing: Array.isArray(raw.closing) ? raw.closing.filter((x) => typeof x === 'string') : [], closed: Array.isArray(raw.closed) ? raw.closed.filter((x) => typeof x === 'string') : [], pendingCreate: typeof raw.pendingCreate === 'string' ? raw.pendingCreate : null, pendingWorkspaceId: typeof raw.pendingWorkspaceId === 'string' ? raw.pendingWorkspaceId : legacyKey ? JSON.parse(legacyKey.slice(legacyKey.indexOf('[')))[2] : null };
  } catch { /* optional storage */ }
  return { tabs: sessionId ? [{ kind: 'session', id: sessionId }] : [], selected: sessionId ? `session:${sessionId}` : null, closing: [], closed: [], pendingCreate: null };
}

/** One local open-view set per host. Host keys must be stable for the lifetime of a canvas window. */
export function SessionDocumentTabs({ accountId, canvas, scopeKey, initialSessionId, anchorSessionId, workspace, onSession, onBack, onNewSessionCreated, onRefresh, renderSession, sessionUnavailable, standaloneActions, standaloneGlobalNav, standaloneProjectNav, worktreeAction }: {
  accountId: string; canvas: CanvasDto; scopeKey: string; initialSessionId: string | null; workspace?: WorkspaceDto;
  anchorSessionId?: string;
  onSession: (id: string | null) => void; onBack?: () => void; onNewSessionCreated: (session: SessionDto) => void;
  renderSession: (id: string, navigation: ReactNode) => ReactNode;
  sessionUnavailable?: ReactNode | ((id: string) => ReactNode);
  standaloneActions?: ReactNode;
  standaloneGlobalNav?: ReactNode;
  standaloneProjectNav?: ReactNode;
  onRefresh: () => void;
  worktreeAction?: ReactNode;
}) {
  const storage = `agent-hub.session-document-tabs:${JSON.stringify([accountId, canvas.project.id, scopeKey])}`;
  const [layout, setLayout] = useState(() => {
    const saved = initial(storage, initialSessionId, workspace ? `agent-hub.workdir-tabs:${JSON.stringify([accountId, canvas.project.id, workspace.id])}` : undefined);
    if (!initialSessionId) return saved;
    const tab: Tab = { kind: 'session', id: initialSessionId };
    return { ...saved, tabs: saved.tabs.some((item) => keyOf(item) === keyOf(tab)) ? saved.tabs : [...saved.tabs, tab], selected: keyOf(tab) };
  });
  const resourceOwner = JSON.stringify([accountId, canvas.project.id, scopeKey]);
  const [resourceState, setResourceState] = useState<ResourceState>(() => ({ owner: resourceOwner, tabs: [], selected: null }));
  const resources = resourceState.owner === resourceOwner ? resourceState.tabs : [];
  const selectedResource = resourceState.owner === resourceOwner ? resourceState.selected : null;
  const [splitResource, setSplitResource] = useState(false);
  const openResource = (resource: WorkspaceResource) => {
    const key = workspaceResourceKey(resource);
    setResourceState((old) => {
      const current = old.owner === resourceOwner ? old.tabs : [];
      const existing = current.find((tab) => tab.key === key);
      const source = layout.tabs.some((tab) => keyOf(tab) === layout.selected) ? layout.selected : null;
      const item = { key, resource, revealNonce: (existing?.revealNonce ?? 0) + 1, source };
      return { owner: resourceOwner, tabs: existing ? current.map((tab) => tab.key === key ? item : tab) : [...current, item], selected: key };
    });
    setMenu(null);
  };
  useEffect(() => { setResourceState((old) => old.owner === resourceOwner ? old : { owner: resourceOwner, tabs: [], selected: null }); setSplitResource(false); }, [resourceOwner]);
  const returnToSource = (tab: ResourceTab | undefined) => {
    setResourceState((old) => old.owner === resourceOwner ? { ...old, selected: null } : old);
    const sourceTab = layout.tabs.find((item) => keyOf(item) === tab?.source) ?? layout.tabs.find((item) => keyOf(item) === layout.selected) ?? layout.tabs[0];
    if (sourceTab) {
      setLayout((old) => ({ ...old, selected: keyOf(sourceTab) }));
      onSession(sourceTab.kind === 'session' ? sourceTab.id : null);
    } else onSession(null);
  };
  const [menu, setMenu] = useState<'add' | 'tabs' | null>(null);
  const [creatingSession, setCreatingSession] = useState(false);
  const [uncertainSession, setUncertainSession] = useState(false);
  const [creatingTerminal, setCreatingTerminal] = useState(false);
  const [error, setError] = useState('');
  const [legacyAvailability, setLegacyAvailability] = useState<'idle' | 'checking' | 'available' | 'unavailable' | 'error'>('idle');
  const [legacyCheckedSession, setLegacyCheckedSession] = useState<string | null>(null);
  const [legacyCheckedAccount, setLegacyCheckedAccount] = useState<string | null>(null);
  const [legacyRetry, setLegacyRetry] = useState(0);
  const [attachedLegacy, setAttachedLegacy] = useState<string | null>(null);
  const [legacyNotice, setLegacyNotice] = useState('');
  const menuRef = useRef<HTMLDivElement>(null);
  const hostRef = useRef<HTMLDivElement>(null);
  const [hostWidth, setHostWidth] = useState(0);
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const observer = new ResizeObserver(([entry]) => setHostWidth(entry?.contentRect.width ?? 0));
    observer.observe(host);
    return () => observer.disconnect();
  }, []);
  // 365px 服务面板旁至少留出 768px 会话区，避免停靠后入口切进窄屏菜单。
  const forceServicesSheet = hostWidth > 0 && hostWidth < 1140;
  const compact = hostWidth > 0 && hostWidth < 768;
  // #289：触控底部抽屉只留给手机宽度（视口 <768）；桌面上标签/新建都是贴着触发按钮的局部弹层。
  const sheetMenus = useNarrow();
  const lastInput = useRef(initialSessionId);
  const terminalLock = useRef(false);
  const views = useWorkspaceViews(canvas.project.id);
  const { ids: coordinatorIds } = useCoordinators(canvas.project.id);
  const source = canvas.sessions.find((s) => s.id === (anchorSessionId ?? initialSessionId));
  const activeSession = layout.tabs.find((t) => keyOf(t) === layout.selected && t.kind === 'session');
  const currentSource = canvas.sessions.find((s) => s.id === activeSession?.id) ?? source;
  const selectedTab = layout.tabs.find((t) => keyOf(t) === layout.selected);
  const targetWorkspaceId = selectedTab?.kind === 'terminal' ? selectedTab.workspaceId ?? workspace?.id : !sessionGroupId(currentSource) ? currentSource?.workspaceId ?? workspace?.id : undefined;
  const targetTaskId = selectedTab?.kind === 'terminal' ? selectedTab.taskId : currentSource?.taskId;
  const canvasWorkdir = canvas.workspaces.find((item) => item.id === targetWorkspaceId && !item.groupId && item.workerId === currentSource?.workerId && item.projectId === canvas.project.id);
  const workdir = (views.data ?? []).find(({ workspace: item, ownerProjectId }) => item.id === targetWorkspaceId && !item.groupId && (eligibleWorkdir(item, ownerProjectId, canvas.project.id) || (item.kind === 'temporary' && item.projectId === canvas.project.id && item.ownerTaskId === targetTaskId && (item.state === 'ready' || item.state === 'kept'))))?.workspace ?? (workspace && workspace.id === targetWorkspaceId && !workspace.groupId ? workspace : undefined) ?? canvasWorkdir;
  const projectId = canvas.project.id;
  // Never infer the chat's scope from the host's fallback workspace or anchor.
  const loopbackScope = activeSession && currentSource?.id === activeSession.id && !sessionGroupId(currentSource) && currentSource.workspaceId && currentSource.workerId && workdir?.id === currentSource.workspaceId && workdir.workerId === currentSource.workerId && workdir.projectId === projectId
    ? { workerId: currentSource.workerId, workspaceId: currentSource.workspaceId } : null;
  const sourceIsVisible = !selectedResource || (splitResource && hostWidth >= 1140 && resources.some((tab) => tab.key === selectedResource && tab.source === layout.selected));
  const loopbackToken = JSON.stringify([resourceOwner, layout.selected, selectedResource, sourceIsVisible, loopbackScope]);
  const loopbackCurrent = useRef<string | null>(null);
  const loopbackGeneration = useRef(0);
  useLayoutEffect(() => {
    loopbackCurrent.current = loopbackToken;
    return () => { loopbackCurrent.current = null; loopbackGeneration.current++; };
  }, [loopbackToken]);
  const resolveLoopback = async (port: number): Promise<LoopbackResult> => {
    if (!loopbackScope || !sourceIsVisible) return { message: '当前会话没有可确认的机器和工作目录，无法打开开发服务。', retry: false };
    const token = loopbackToken;
    const generation = ++loopbackGeneration.current;
    const result = await resolveLoopbackService(developmentServicesApi, loopbackScope.workerId, loopbackScope.workspaceId, port);
    if (loopbackCurrent.current !== token || loopbackGeneration.current !== generation) return { message: '会话或选择已变化，请回到原会话重试。', retry: true };
    if ('error' in result) return result.error;
    openResource(result.resource);
    return null;
  };
  const query = useQuery({ queryKey: ['workdir-terminals', accountId, projectId, workdir?.id], queryFn: () => api.workdirTerminals(projectId, workdir!.id), enabled: !!workdir, retry: false, refetchInterval: (q) => terminalPollInterval(q.state.error instanceof RequestFailed ? q.state.error.status : undefined, q.state.data, !!layout.pendingCreate || layout.closing.length > 0 || creatingTerminal, q.state.status === 'error') });
  const terminals = query.isError ? [] : query.data?.terminals ?? [];
  // Only sessions and independent terminals are persisted; resources and legacy shells are ephemeral.
  useEffect(() => { try { localStorage.setItem(storage, JSON.stringify(persistentLayout(layout))); } catch { /* storage optional */ } }, [storage, layout]);
  const legacySource = activeSession ? canvas.sessions.find((s) => s.id === activeSession.id) : undefined;
  useEffect(() => {
    let cancelled = false;
    setLegacyAvailability('idle'); setLegacyCheckedSession(null); setLegacyCheckedAccount(null);
    if (menu !== 'add' || !legacySource || layout.pendingCreate || (workdir && (query.isFetching || (!query.data && !query.isError))) || (!query.isError && query.data?.available === true)) return;
    setLegacyAvailability('checking');
    void api.legacyTerminalAvailability(legacySource.id).then((result) => { if (!cancelled) { setLegacyCheckedSession(legacySource.id); setLegacyCheckedAccount(accountId); setLegacyAvailability(result.available === true ? 'available' : 'unavailable'); } }, () => { if (!cancelled) setLegacyAvailability('error'); });
    return () => { cancelled = true; };
  }, [menu, accountId, legacySource?.id, workdir?.id, query.data?.available, query.isError, query.isFetching, layout.pendingCreate, legacyRetry]);
  useEffect(() => {
    if (initialSessionId === lastInput.current) return;
    lastInput.current = initialSessionId;
    if (!initialSessionId) return;
    const tab: Tab = { kind: 'session', id: initialSessionId };
    // Host callbacks echo the selected session back as input. Only a different
    // session is external navigation; the echo must not dismiss a resource.
    if (layout.selected === keyOf(tab)) return;
    setResourceState((old) => ({ ...old, selected: null }));
    setLayout((old) => ({ ...old, tabs: old.tabs.some((t) => keyOf(t) === keyOf(tab)) ? old.tabs : [...old.tabs, tab], selected: keyOf(tab) }));
  }, [initialSessionId]);
  useEffect(() => {
    if (!query.data || query.isError) return;
    setLayout((old) => {
      const closing = [...new Set([...old.closing, ...query.data!.terminals.filter((t) => t.state === 'closing').map((t) => t.id)])];
      const ended = new Set(query.data!.terminals.filter((t) => t.state === 'ended' && closing.includes(t.id)).map((t) => t.id));
      const tabs = old.tabs.filter((t) => t.kind !== 'terminal' || !ended.has(t.id));
      for (const terminal of query.data!.terminals) if (terminal.state !== 'ended' && !old.closed.includes(terminal.id) && !tabs.some((t) => t.kind === 'terminal' && t.id === terminal.id)) tabs.push({ kind: 'terminal', id: terminal.id, workspaceId: workdir?.id, taskId: targetTaskId });
      const next = { ...old, tabs, closing: closing.filter((id) => !ended.has(id)), closed: [...new Set([...old.closed, ...ended])], selected: old.selected && !tabs.some((t) => keyOf(t) === old.selected) ? (tabs[0] ? keyOf(tabs[0]) : null) : old.selected };
      return JSON.stringify(next) === JSON.stringify(old) ? old : next;
    });
  }, [query.data, query.isError]);
  useEffect(() => {
    if (!workdir || !query.data || query.isError) return;
    for (const id of layout.closing) { const item = query.data.terminals.find((t) => t.id === id); if (item && item.state !== 'ended' && item.state !== 'closing') void api.closeWorkdirTerminal(projectId, workdir.id, id).then(() => query.refetch(), () => undefined); }
  }, [query.dataUpdatedAt, query.isError, layout.closing, projectId, workdir?.id]);
  const focusMenuTrigger = (which: 'add' | 'tabs') => requestAnimationFrame(() => menuRef.current?.querySelector<HTMLButtonElement>(`[data-testid="${which === 'add' ? 'session-tab-add' : 'session-tab-trigger'}"]`)?.focus());
  useEffect(() => {
    if (menu === null || sheetMenus) return;
    const open = menu;
    // 打开后焦点进弹层第一个可用项；Esc 关掉并把焦点还给触发按钮，点外面只关不抢焦点。
    requestAnimationFrame(() => menuRef.current?.querySelector<HTMLElement>('[data-menu-popover] button:not([disabled])')?.focus());
    const key = (event: KeyboardEvent) => { if (event.key === 'Escape') { event.stopPropagation(); setMenu(null); focusMenuTrigger(open); } };
    const pointer = (event: PointerEvent) => { if (!menuRef.current?.contains(event.target as Node)) setMenu(null); };
    document.addEventListener('keydown', key, true); document.addEventListener('pointerdown', pointer);
    return () => { document.removeEventListener('keydown', key, true); document.removeEventListener('pointerdown', pointer); };
  }, [menu, sheetMenus]);
  const selected = layout.tabs.find((t) => keyOf(t) === layout.selected);
  useEffect(() => { if (selected?.kind !== 'legacy') setAttachedLegacy(null); }, [selected?.kind, selected?.id]);
  useEffect(() => {
    setLayout((old) => {
      const tabs = old.tabs.filter((tab) => tab.kind !== 'legacy' || tab.accountId === accountId);
      return tabs.length === old.tabs.length ? old : { ...old, tabs, selected: tabs.some((tab) => keyOf(tab) === old.selected) ? old.selected : tabs[0] ? keyOf(tabs[0]) : null };
    });
  }, [accountId]);
  const onSessionRef = useRef(onSession);
  onSessionRef.current = onSession;
  const resourceSelectionRef = useRef(selectedResource);
  resourceSelectionRef.current = selectedResource;
  useEffect(() => { if (!resourceSelectionRef.current) onSessionRef.current(selected?.kind === 'session' ? selected.id : null); }, [selected?.kind, selected?.id]);
  const select = (tab: Tab) => { setResourceState((old) => ({ ...old, selected: null })); if (layout.selected !== keyOf(tab)) setAttachedLegacy(null); setLayout((old) => ({ ...old, selected: keyOf(tab) })); setMenu(null); onSession(tab.kind === 'session' ? tab.id : null); };
  const addSession = (id: string) => { setResourceState((old) => ({ ...old, selected: null })); setAttachedLegacy(null); const tab: Tab = { kind: 'session', id }; setLayout((old) => ({ ...old, tabs: old.tabs.some((t) => keyOf(t) === keyOf(tab)) ? old.tabs : [...old.tabs, tab], selected: keyOf(tab) })); setMenu(null); onSession(id); };
  const close = async (tab: Tab) => {
    setMenu(null);
    if (tab.kind === 'session' || tab.kind === 'legacy') {
      if (tab.kind === 'legacy') { if (attachedLegacy === tab.id) setAttachedLegacy(null); setLegacyNotice('已断开会话终端，进程是否退出无法确认'); }
      const tabs = layout.tabs.filter((t) => keyOf(t) !== keyOf(tab));
      const next = layout.selected === keyOf(tab) ? tabs[0] : selected;
      setLayout((old) => ({ ...old, tabs: old.tabs.filter((t) => keyOf(t) !== keyOf(tab)), selected: old.selected === keyOf(tab) ? (next ? keyOf(next) : null) : old.selected }));
      if (!selectedResource && layout.selected === keyOf(tab)) onSession(next?.kind === 'session' ? next.id : null);
      return;
    }
    const target = tab.workspaceId ?? workspace?.id;
    if (!target) { setError('终端所属工作目录不可确认，无法关闭'); return; }
    setLayout((old) => ({ ...old, closing: [...new Set([...old.closing, tab.id])] }));
    try { await api.closeWorkdirTerminal(projectId, target, tab.id); setError(''); } catch { setError('关闭待确认，请稍后核对终端状态'); }
    void query.refetch();
  };
  const createTerminal = async () => {
    if (canCreateLegacy && legacySource) {
      const tab: Tab = { kind: 'legacy', id: legacySource.id, workerId: legacySource.workerId, accountId };
      setLayout((old) => ({ ...old, tabs: old.tabs.some((t) => keyOf(t) === keyOf(tab)) ? old.tabs : [...old.tabs, tab], selected: keyOf(tab) }));
      setResourceState((old) => ({ ...old, selected: null }));
      setAttachedLegacy(tab.id); setMenu(null); setError(''); setLegacyNotice(''); onSession(null); return;
    }
    if (!workdir || query.isError || query.data?.available !== true || terminalLock.current) return;
    if (layout.pendingCreate && layout.pendingWorkspaceId !== workdir.id) { setError('请先回到原工作目录确认上次创建'); return; }
    terminalLock.current = true; setCreatingTerminal(true); setMenu(null); setError('');
    const requestId = layout.pendingCreate ?? newClientMessageId();
    try { localStorage.setItem(storage, JSON.stringify(persistentLayout({ ...layout, pendingCreate: requestId, pendingWorkspaceId: workdir.id }))); } catch { /* storage optional */ }
    setLayout((old) => ({ ...old, pendingCreate: requestId, pendingWorkspaceId: workdir.id }));
    try {
      const terminal = await api.createWorkdirTerminal(projectId, workdir.id, requestId);
      setLayout((old) => ({ ...old, pendingCreate: null, pendingWorkspaceId: null, tabs: [...old.tabs.filter((t) => keyOf(t) !== `terminal:${terminal.id}`), { kind: 'terminal', id: terminal.id, workspaceId: workdir.id, taskId: targetTaskId }], selected: `terminal:${terminal.id}` }));
      setResourceState((old) => ({ ...old, selected: null }));
      onSession(null); void query.refetch();
    } catch { setError('创建结果未确认，请重试；重试不会重复创建'); }
    finally { terminalLock.current = false; setCreatingTerminal(false); }
  };
  const groupId = sessionGroupId(currentSource);
  const peers = groupId ? canvas.sessions.filter((s) => sessionGroupId(s) === groupId && s.workerId === currentSource?.workerId) : currentSource?.workspaceId ? canvas.sessions.filter((s) => !sessionGroupId(s) && s.workspaceId === currentSource.workspaceId && s.workerId === currentSource.workerId) : workspace ? canvas.sessions.filter((s) => !sessionGroupId(s) && s.workspaceId === workspace.id && s.workerId === workspace.workerId) : [];
  const unopened = peers.filter((s) => !layout.tabs.some((t) => t.kind === 'session' && t.id === s.id));
  const labelItem = (tab: Tab) => tab.kind === 'legacy' ? { id: tab.id, title: '会话终端' } : tab.kind === 'terminal' ? { id: tab.id, title: terminals.find((t) => t.id === tab.id)?.title || '终端' } : workdirSessionLabel(tab.id, canvas.sessions.find((s) => s.id === tab.id), canvas.tasks.find((t) => t.id === canvas.sessions.find((s) => s.id === tab.id)?.taskId), coordinatorIds.has(tab.id));
  const labels = workdirLabels(layout.tabs.map(labelItem));
  const label = (tab: Tab) => labels[layout.tabs.findIndex((t) => keyOf(t) === keyOf(tab))] ?? labelItem(tab).title;
  const itemAttrs = (tab: Tab) => tab.kind === 'session' ? { 'data-session-id': tab.id } : tab.kind === 'legacy' ? { 'data-legacy-session-id': tab.id } : { 'data-terminal-id': tab.id };
  const canCreateLegacy = menu === 'add' && !!legacySource && legacyCheckedSession === legacySource.id && legacyCheckedAccount === accountId && legacyAvailability === 'available' && !layout.pendingCreate && (!workdir || (!query.isFetching && (query.isError || query.data?.available === false)));
  const checkingLegacy = !error && !!legacySource && !layout.pendingCreate && !(workdir && !query.isError && query.data?.available === true) && (legacyAvailability === 'checking' || legacyAvailability === 'idle');
  const unavailable = !workdir ? '当前会话没有可用于独立终端的单个工作目录' : query.isError ? terminalErrorText(query.error instanceof RequestFailed ? query.error.status : undefined) : query.data?.available === false ? query.data.reason || '独立终端不可用' : null;
  const terminal = selected?.kind === 'terminal' ? terminals.find((t) => t.id === selected.id) : undefined;
  const list = (hideActiveLabel: boolean) => <>{layout.tabs.map((tab) => {
    const currentSession = !selectedResource && hideActiveLabel && tab.kind === 'session' && layout.selected === keyOf(tab);
    return <div key={keyOf(tab)} className={`flex min-w-0 shrink-0 items-center border-b-2 ${!selectedResource && layout.selected === keyOf(tab) ? 'border-ring bg-selected text-primary' : 'border-transparent text-secondary'}`}>{!currentSession ? <button type="button" data-testid="session-tab-item" {...itemAttrs(tab)} aria-current={!selectedResource && layout.selected === keyOf(tab) ? 'page' : undefined} className="min-h-[44px] max-w-40 truncate rounded-md px-2 text-left text-sub hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring" onClick={() => select(tab)}>{label(tab)}{tab.kind === 'terminal' && layout.closing.includes(tab.id) ? ' · 关闭待确认' : ''}</button> : null}<button type="button" data-testid="session-tab-close" {...itemAttrs(tab)} aria-label={currentSession ? '关闭当前会话标签' : `${tab.kind === 'legacy' ? '断开' : '关闭'}${label(tab)}`} className="min-h-[44px] min-w-[44px] rounded-md text-tertiary hover:bg-hover hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring" onClick={() => void close(tab)}>×</button></div>;
  })}{resources.map((tab) => <ResourceTabItem key={tab.key} tab={tab} active={selectedResource === tab.key} origin={(() => { const sourceTab = layout.tabs.find((item) => keyOf(item) === tab.source); return tab.resource.kind === 'file' && sourceTab ? label(sourceTab) : ''; })()} onSelect={() => { setResourceState((old) => ({ ...old, selected: tab.key })); setMenu(null); }} onClose={() => {
    if (selectedResource === tab.key) returnToSource(tab);
    setResourceState((old) => ({ ...old, tabs: old.tabs.filter((item) => item.key !== tab.key), selected: old.selected === tab.key ? null : old.selected }));
    setMenu(null);
    requestAnimationFrame(() => menuRef.current?.querySelector<HTMLButtonElement>('[data-testid="session-tab-trigger"]')?.focus());
  }} />)}</>;
  const addContents = <><button type="button" data-testid="session-tab-new-session" className="min-h-[44px] w-full px-3 text-left text-sub hover:bg-hover" disabled={uncertainSession} onClick={() => { setMenu(null); setCreatingSession(true); }}>新建会话</button><button type="button" data-testid="session-tab-new-terminal" disabled={creatingTerminal || !(workdir && query.data?.available === true && !query.isError) && !canCreateLegacy} className="min-h-[44px] w-full px-3 text-left text-sub hover:bg-hover disabled:opacity-50" onClick={() => void createTerminal()}>{layout.pendingCreate ? '确认上次创建' : '新建终端'}</button>{worktreeAction ? <div className="border-t border-hair px-1">{worktreeAction}</div> : null}{uncertainSession ? <p role="status" className="px-3 py-2 text-meta text-tertiary">创建结果待确认，请查看项目会话列表。</p> : null}{checkingLegacy ? <p role="status" className="px-3 py-2 text-meta text-tertiary">正在确认会话终端是否可用…</p> : null}{!error && legacyAvailability === 'error' ? <button type="button" className="min-h-[44px] px-3 text-left text-meta text-link" onClick={() => setLegacyRetry((n) => n + 1)}>无法确认会话终端，重试</button> : null}{error || (!checkingLegacy && legacyAvailability !== 'error' && !canCreateLegacy && unavailable) ? <p role="status" className="px-3 py-2 text-meta text-tertiary">{error || unavailable}</p> : null}</>;
  const navigation = (hideActiveLabel: boolean) => <div ref={menuRef} data-testid="session-document-tabs" className="relative flex min-w-0 shrink items-center gap-1">
    {!compact && workdir && selected?.kind !== 'session' ? <DevelopmentServicesButton /> : null}
    {!compact ? <div className="flex min-w-0 overflow-x-auto">{list(hideActiveLabel)}</div> : null}
    <button type="button" data-testid="session-tab-trigger" aria-label={`切换标签，共 ${layout.tabs.length + resources.length} 个`} aria-expanded={menu === 'tabs'} className="min-h-[44px] min-w-[44px] shrink-0 rounded-md text-meta text-secondary hover:bg-hover hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring" onClick={() => setMenu(menu === 'tabs' ? null : 'tabs')}>{layout.tabs.length + resources.length} ▾</button>
    {<button type="button" data-testid="session-tab-add" aria-label="新建标签" aria-expanded={menu === 'add'} className="min-h-[44px] min-w-[44px] shrink-0 rounded-md text-lg text-secondary hover:bg-hover hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring" onClick={() => { setLegacyAvailability('idle'); setMenu(menu === 'add' ? null : 'add'); }}>＋</button>}
    {menu === 'add' ? sheetMenus ? <Sheet title="新建标签" testId="session-tab-add-sheet" onClose={() => { setMenu(null); focusMenuTrigger('add'); }}>{addContents}</Sheet> : <div data-menu-popover role="dialog" aria-label="新建标签" data-testid="session-tab-add-menu" className="absolute right-0 top-full z-40 w-64 rounded-md border border-hair bg-panel p-1 shadow-lg">{addContents}</div> : null}
    {menu === 'tabs' ? sheetMenus ? <Sheet title="打开的标签" testId="session-tab-picker" onClose={() => { setMenu(null); focusMenuTrigger('tabs'); }}>{compact && workdir && selected?.kind !== 'session' ? <DevelopmentServicesButton inPicker onOpen={() => setMenu(null)} /> : null}<div className="flex flex-col">{list(false)}</div><p className="border-t border-hair px-3 pt-3 text-meta text-tertiary">打开已有会话</p>{unopened.length ? unopened.map((s) => <button type="button" key={s.id} data-testid="session-tab-open-existing" data-session-id={s.id} onClick={() => addSession(s.id)} className="block min-h-[44px] w-full truncate px-3 text-left text-sub hover:bg-hover">{labelItem({ kind: 'session', id: s.id }).title}</button>) : <p className="px-3 py-2 text-meta text-tertiary">当前范围没有其他会话</p>}</Sheet> : <div data-menu-popover role="dialog" aria-label="打开的标签" data-testid="session-tab-picker" className="absolute right-0 top-full z-40 max-h-[min(70vh,480px)] w-72 max-w-[calc(100vw-16px)] overflow-y-auto overscroll-contain rounded-md border border-hair bg-panel p-1 shadow-lg">{compact && workdir && selected?.kind !== 'session' ? <DevelopmentServicesButton inPicker onOpen={() => setMenu(null)} /> : null}<div className="flex flex-col">{list(false)}</div><p className="border-t border-hair px-3 pt-3 text-meta text-tertiary">打开已有会话</p>{unopened.length ? unopened.map((s) => <button type="button" key={s.id} data-testid="session-tab-open-existing" data-session-id={s.id} onClick={() => addSession(s.id)} className="block min-h-[44px] w-full truncate px-3 text-left text-sub hover:bg-hover">{labelItem({ kind: 'session', id: s.id }).title}</button>) : <p className="px-3 py-2 text-meta text-tertiary">当前范围没有其他会话</p>}</div> : null}
  </div>;
  const standaloneHeader = <header className="flex min-h-[48px] items-center gap-2 border-b border-hair bg-panel px-2 window-drag-handle">{standaloneProjectNav}{standaloneGlobalNav}{onBack ? <button type="button" onClick={onBack} className="min-h-[44px] min-w-[44px] rounded-md hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring" aria-label="返回">←</button> : null}{compact ? <span className="min-w-0 flex-1 truncate text-sub text-primary">{selectedResource ? resourceTitle(resources.find((tab) => tab.key === selectedResource)!.resource) : selected ? label(selected) : '打开的标签'}</span> : null}{navigation(false)}{standaloneActions}</header>;
  const renderedSession = selected?.kind === 'session' ? renderSession(selected.id, selectedResource ? null : navigation(true)) : null;
  const sessionContent = renderedSession ? <LoopbackServiceContext.Provider value={{ resolve: resolveLoopback, cancel: () => { loopbackGeneration.current++; } }}>{renderedSession}</LoopbackServiceContext.Provider> : null;
  const unavailableContent = selected?.kind === 'session' ? (typeof sessionUnavailable === 'function' ? sessionUnavailable(selected.id) : sessionUnavailable) : null;
  const resource = resources.find((tab) => tab.key === selectedResource);
  const resourceSource = layout.tabs.find((tab) => keyOf(tab) === resource?.source) ?? layout.tabs.find((tab) => keyOf(tab) === layout.selected) ?? layout.tabs[0];
  const returnLabel = resourceSource?.kind === 'session' ? '返回会话' : resourceSource ? '返回终端' : '返回工作区';
  const canSplitResource = !!resource && hostWidth >= 1140 && selected?.kind === 'session' && keyOf(selected) === resource.source;
  const showSideBySide = canSplitResource && splitResource;
  return <WorkspaceResourceContext.Provider value={openResource}><div ref={hostRef} className="flex min-h-0 min-w-0 flex-1"><DevelopmentServicesHost accountId={accountId} workspaceId={workdir?.id} workspacePath={workdir?.path} workerId={workdir?.workerId} sessionId={selected?.kind === 'session' ? selected.id : null} forceSheet={forceServicesSheet}><div className="flex min-h-0 min-w-0 flex-1 flex-col">{resource ? <>{standaloneHeader}<ResourceActions resource={resource.resource} returnLabel={returnLabel} canSplit={canSplitResource} split={splitResource} onBack={() => returnToSource(resource)} onSplit={() => setSplitResource((value) => !value)} /></> : null}<div className="flex min-h-0 min-w-0 flex-1"><div className="flex min-h-0 min-w-0 flex-1 flex-col" style={resource && !showSideBySide ? { display: 'none' } : undefined}>{selected?.kind === 'session' ? sessionContent ?? <>{!resource ? standaloneHeader : null}{unavailableContent ?? <div role="status" className="p-6 text-sub text-tertiary">正在读取会话…</div>}</> : <>{!resource ? standaloneHeader : null}{selected?.kind === 'legacy' && selected.accountId === accountId ? <div className="flex min-h-0 flex-1 flex-col"><p role="status" className="border-b border-hair px-3 py-2 text-meta text-tertiary">会话终端：关闭标签只会断开连接，无法确认进程退出。</p>{attachedLegacy === selected.id ? <TerminalPanel key={`${accountId}:legacy:${selected.id}`} sessionId={selected.id} workerId={selected.workerId ?? null} active /> : <div className="p-6 text-sub text-tertiary"><p>连接已断开，进程状态无法确认。</p><button type="button" className="min-h-[44px] text-link" onClick={() => setAttachedLegacy(selected.id)}>重新连接会话终端</button></div>}</div> : terminal && !query.isError ? terminal.state === 'ended' ? <div className="p-6 text-sub text-tertiary">终端已结束</div> : terminal.state === 'closing' || layout.closing.includes(terminal.id) ? <div className="p-6 text-sub text-tertiary">关闭待确认</div> : terminal.state === 'pending' ? <div className="p-6 text-sub text-tertiary">终端启动待确认</div> : workdir && (query.data?.available || query.data?.reason === '工作目录终端未启用') ? <TerminalPanel key={`${accountId}:${terminal.id}`} sessionId={terminal.id} workerId={workdir.workerId} active socketPath={`${workdirTerminalPath(projectId, workdir.id)}/${encodeURIComponent(terminal.id)}/socket`} /> : <div role="status" className="p-6 text-tertiary">{unavailable}</div> : selected?.kind === 'terminal' ? <div role="status" className="p-6 text-tertiary">{error || unavailable || '终端状态暂不可用'}</div> : <div className="flex flex-1 items-center justify-center p-6 text-sub text-tertiary">用右上角的 ＋ 新建会话或终端。</div>}</>}</div>{resource ? <div key={resource.key} data-testid="workspace-resource-view" className="flex min-h-0 min-w-0 flex-1 flex-col overflow-auto border-l border-hair">{resource.resource.kind === 'file' ? <WorkspaceFileDocument resource={resource.resource} revealNonce={resource.revealNonce} /> : <WorkspaceWebDocument resource={resource.resource} />}</div> : null}</div>{legacyNotice ? <div role="status" className="border-t border-hair px-3 py-2 text-meta text-tertiary">{legacyNotice}<button type="button" aria-label="关闭提示" className="ml-2 min-h-[44px] px-2" onClick={() => setLegacyNotice('')}>×</button></div> : null}{creatingSession ? <SessionTabCreate canvas={canvas} source={currentSource} workspace={workdir} onUncertain={() => { setUncertainSession(true); onRefresh(); }} onClose={() => setCreatingSession(false)} onCreated={(session) => { setCreatingSession(false); onNewSessionCreated(session); addSession(session.id); }} /> : null}</div></DevelopmentServicesHost></div></WorkspaceResourceContext.Provider>;
}
