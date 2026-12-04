import { createContext, useContext, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { AttentionAnnouncement, AttentionInbox, useAttention } from '../atoms/attention.tsx';
import { Icon, type IconName } from '../atoms/icons.tsx';
import { useGroupUnread } from '../atoms/messages-entry.tsx';
import { ghostControl, GhostButton } from '../ui/button.tsx';
import { useAccount } from './account-context.ts';
import { roleLabel, useLogout } from './auth.tsx';
import { useWide } from './device.ts';
import { DialogShell } from './dialog-shell.tsx';
import { useModalFocus } from './focus-trap.ts';
import { globalNavGroups, type GlobalNavItem } from './global-nav.ts';
import { NotificationList, useNotifications } from './market/notifications.tsx';
import { formatRoute, type Route } from './route.ts';
import { openSettings } from './settings-navigation.tsx';
import { useRoute } from './use-route.ts';
import { newThreadDraft } from '../surfaces/workbench/thread-draft-storage.ts';

type Panel = 'inbox' | 'messages' | 'more' | null;
type ShellContextValue = { openMenu(trigger: HTMLButtonElement): void; inboxOpen: boolean; panelOpen: boolean; attention: number; notifications: number; unread: number };
const ShellContext = createContext<ShellContextValue | null>(null);

/** 由窄屏页头提供唯一的全站入口，宽屏不挂载。 */
export function GlobalMenuButton() {
  const shell = useContext(ShellContext);
  const wide = useWide();
  const descriptionId = useId();
  if (wide || !shell) return null;
  const summary = `待处理 ${shell.attention}，站内通知未读 ${shell.notifications}，群聊未读 ${shell.unread}`;
  const hasUpdates = shell.attention > 0 || shell.notifications > 0 || shell.unread > 0;
  return <><GhostButton aria-label="全局菜单" aria-describedby={descriptionId} title={`全局菜单：${summary}`} aria-haspopup="dialog" aria-expanded={shell.panelOpen} data-testid="global-menu-button"
    className="relative grid size-[44px] shrink-0 place-items-center"
    onClick={(event) => shell.openMenu(event.currentTarget)}><Icon name="grid" size={18} />{hasUpdates ? <span aria-hidden data-testid="global-menu-updates" className="absolute right-[8px] top-[8px] size-[7px] rounded-full bg-danger" /> : null}</GhostButton><span id={descriptionId} className="sr-only">{summary}</span></>;
}

/** 首页和弹出的收件箱不能同时呈现可操作的同一份待办。 */
export function useShellInboxOpen() { return useContext(ShellContext)?.inboxOpen ?? false; }

const itemIcons: Record<string, IconName> = { memory: 'brain', market: 'package', machines: 'server', workspaces: 'folder', observe: 'activity', admin: 'shield', messages: 'chat', bots: 'bot' };
const row = 'flex min-h-[44px] w-full items-center gap-[10px] px-[10px] py-[6px] text-left text-body lg:[@media(pointer:fine)]:min-h-[34px]';
// t3 侧栏图标按钮：选中 / 展开只抬底色，不画竖条。
const railControl = 'relative flex min-h-[48px] w-[54px] flex-col items-center justify-center gap-[3px] pb-[4px] pt-[9px] text-[11px] leading-tight';

function MenuGroup({ label, children }: { label: string; children: ReactNode }) {
  return <section aria-label={label} className="border-t border-border pt-[5px]">
    <h3 className="px-[10px] pb-[2px] pt-[3px] text-meta font-medium text-fg-faint">{label}</h3>
    <div className="flex flex-col">{children}</div>
  </section>;
}

function MenuRow({ icon, children, trailing }: { icon: IconName; children: ReactNode; trailing?: ReactNode }) {
  return <>
    <Icon name={icon} className="shrink-0" />
    <span className="min-w-0 flex-1 wrap-anywhere font-medium">{children}</span>
    {trailing}
  </>;
}

function MenuCount({ children }: { children: ReactNode }) {
  return <span className="rounded-control bg-selected px-[5px] py-[2px] text-meta leading-tight text-fg-muted">{children}</span>;
}

/** 宽屏浮层贴住触发入口，不参与布局；模态焦点与现有对话框共用同一栈。 */
function RailDialog({ title, panel, trigger, onClose, children }: { title: string; panel: Exclude<Panel, null>; trigger: HTMLButtonElement | null; onClose(): void; children: ReactNode }) {
  const panelRef = useRef<HTMLDivElement>(null);
  const isTop = useModalFocus(panelRef);
  const [position, setPosition] = useState({ left: 76, top: 8 });
  useLayoutEffect(() => {
    const element = panelRef.current;
    if (!element || !trigger) return;
    const update = () => {
      const anchor = trigger.getBoundingClientRect();
      const rail = trigger.closest('aside')?.getBoundingClientRect();
      const height = element.getBoundingClientRect().height;
      const bottomLimit = Math.max(8, window.innerHeight - height - 8);
      setPosition({ left: (rail?.right ?? anchor.right) + 8, top: panel === 'more' ? bottomLimit : Math.max(8, Math.min(anchor.top, bottomLimit)) });
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(element);
    window.addEventListener('resize', update);
    return () => { observer.disconnect(); window.removeEventListener('resize', update); };
  }, [panel, trigger]);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && isTop()) { event.preventDefault(); onClose(); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isTop, onClose]);
  return createPortal(<div className="fixed inset-0 z-50" onClick={onClose} data-testid="shell-overlay">
    <div ref={panelRef} role="dialog" aria-modal="true" aria-label={title} tabIndex={-1} data-testid={`shell-panel-${panel}`}
      style={{ left: position.left, top: position.top }}
      className={`fixed max-h-[calc(100dvh-16px)] overflow-y-auto overscroll-contain rounded-overlay border border-border glass-overlay pop-in shadow-overlay outline-none ${panel === 'more' ? 'w-[min(286px,calc(100vw-92px))] p-[8px]' : 'w-[min(420px,calc(100vw-92px))] p-4'}`}
      onClick={(event) => event.stopPropagation()}>{children}</div>
  </div>, document.body);
}

export function WorkbenchShell({ route, onWorkbench, children }: { route: Route | null; onWorkbench(): void; children: ReactNode }) {
  const wide = useWide();
  const account = useAccount();
  const [, navigate] = useRoute();
  const [panel, setPanel] = useState<Panel>(null);
  const [tab, setTab] = useState<'attention' | 'notifications'>('attention');
  const trigger = useRef<HTMLButtonElement | null>(null);
  const attention = useAttention().data?.items.length ?? 0;
  const notifications = useNotifications().data?.unread ?? 0;
  const unread = useGroupUnread().data?.total ?? 0;
  const leave = useLogout();
  const groups = globalNavGroups(account?.clusterAdmin === true);
  const items = groups.flatMap((group) => group.items);
  const byId = (id: string) => items.find((item) => item.id === id);
  const close = () => setPanel(null);
  const open = (next: Panel, from: HTMLButtonElement) => { trigger.current = from; if (next === 'inbox') setTab('attention'); setPanel(next); };
  const routeKey = route ? formatRoute(route) : '';
  useEffect(() => { setPanel(null); }, [routeKey]);
  useEffect(() => { setPanel(null); }, [wide]);
  const atWorkbench = route === null || route.page === 'home' || route.page === 'project' || route.page === 'thread-drafts' || route.page === 'thread';
  const navLink = (item: GlobalNavItem | undefined, label?: string) => {
    if (!item) return null;
    const icon = itemIcons[item.id] ?? 'grid';
    return panel === 'more' ? <a key={item.id} href={item.href} data-testid={`nav-${item.id}`} aria-current={route?.page === item.page ? 'page' : undefined} className={`${ghostControl} ${row}`} onClick={close}>
      <MenuRow icon={icon} trailing={<Icon name="chevron-right" size={14} className="shrink-0 text-fg-faint" />}>{label ?? item.label}</MenuRow>
    </a> : <a key={item.id} href={item.href} data-testid={`nav-${item.id}`} className="flex min-h-11 w-full items-center gap-3 rounded-md px-3 text-left text-body text-secondary hover:bg-hover hover:text-primary" onClick={close}>
      <Icon name={icon} className="text-tertiary" /><span className="flex-1">{label ?? item.label}</span><Icon name="chevron-right" className="text-tertiary" />
    </a>;
  };
  const settings = () => {
    const durable = trigger.current ?? undefined;
    close();
    openSettings(navigate, null, durable);
  };
  const railButton = (id: Exclude<Panel, null>, label: string, icon: IconName, badge?: number) => <GhostButton
    data-testid={id === 'messages' ? 'messages-entry' : `shell-${id}`} aria-label={id === 'inbox' ? `收件箱（${attention} 待处理，${notifications} 条通知未读）` : badge ? `${label}（${badge} 条未读）` : label} title={label}
    aria-haspopup="dialog" aria-expanded={panel === id} onClick={(event) => open(id, event.currentTarget)}
    className={railControl}>
    <Icon name={icon} size={18} /><span>{label}</span>{badge ? <span data-testid={id === 'messages' ? 'messages-unread' : 'attention-count'} className="absolute right-0 top-0 min-w-[14px] rounded-full bg-danger px-[3px] text-center text-[10px] leading-[12px] text-bg">{badge > 99 ? '99+' : badge}</span> : null}{id === 'inbox' && notifications ? <span aria-hidden data-testid="notification-unread" className="absolute left-1 top-1 size-2 rounded-full bg-action" /> : null}
  </GhostButton>;
  const panelTitle = panel === 'inbox' ? '收件箱' : panel === 'messages' ? '消息' : '全局菜单';
  const panelContent = panel ? <div className={panel === 'more' ? 'pb-[4px] text-meta max-lg:px-[4px]' : 'pb-2 pt-1 text-meta'}>
        {panel === 'more' ? (
          <div className="flex items-center justify-between gap-2 px-[8px] lg:pb-[3px]">
            <h2 className="text-head font-semibold text-fg">更多功能</h2>
            <GhostButton aria-label="关闭" className="grid size-[44px] shrink-0 place-items-center lg:[@media(pointer:fine)]:size-[32px]" onClick={close}><Icon name="x" /></GhostButton>
          </div>
        ) : (
          <div className="mb-3 flex items-center justify-between px-2"><h2 className="text-head font-medium text-primary">{panelTitle}</h2><button type="button" aria-label="关闭" className="flex size-11 items-center justify-center rounded-md text-tertiary hover:bg-hover" onClick={close}><Icon name="x" /></button></div>
        )}
        {panel === 'inbox' ? <>
          <div role="tablist" aria-label="收件箱" className="mb-4 flex gap-4 border-b border-hair px-2">
            <button role="tab" aria-selected={tab === 'attention'} className={`border-b-2 pb-2 ${tab === 'attention' ? 'border-fg text-primary' : 'border-transparent text-tertiary'}`} onClick={() => setTab('attention')}>等我处理 {attention || ''}</button>
            <button role="tab" aria-selected={tab === 'notifications'} className={`border-b-2 pb-2 ${tab === 'notifications' ? 'border-fg text-primary' : 'border-transparent text-tertiary'}`} onClick={() => setTab('notifications')}>站内通知 {notifications || ''}</button>
          </div>
          {tab === 'attention' ? <AttentionInbox onOpen={(item) => { close(); navigate({ page: 'project', projectId: item.projectId, view: 'focus', sessionId: item.sessionId }, 'push', { fromHub: true, returnTo: window.location.hash }); }} /> : <NotificationList onNavigate={close} />}
        </> : panel === 'messages' ? <>{navLink(byId('messages'), '群聊')}{navLink(byId('bots'))}</> : <nav aria-label="更多功能" className="flex flex-col gap-[5px]">
          {!wide ? <div className="flex flex-col border-t border-border pt-[5px]">
            <GhostButton className={row} aria-current={atWorkbench ? 'page' : undefined} onClick={() => { close(); onWorkbench(); }}><MenuRow icon="layers">工作台</MenuRow></GhostButton>
            <GhostButton className={row} onClick={() => { if (account?.id) { close(); navigate({ page: 'thread-drafts', draftId: newThreadDraft(account.id) }); } }}><MenuRow icon="plus">新对话</MenuRow></GhostButton>
            <GhostButton className={row} onClick={() => { close(); navigate({ page: 'thread-drafts', draftId: null }); }}><MenuRow icon="chat">我的草稿</MenuRow></GhostButton>
            <GhostButton className={row} onClick={() => { setTab('attention'); setPanel('inbox'); }}>
              <MenuRow icon="queue" trailing={attention || notifications ? <span className="flex max-w-[70%] flex-wrap justify-end gap-[4px]">
                {attention ? <MenuCount>{attention} 待处理</MenuCount> : null}
                {notifications ? <MenuCount>{notifications} 通知未读</MenuCount> : null}
              </span> : undefined}>收件箱</MenuRow>
            </GhostButton>
            <GhostButton className={row} onClick={() => setPanel('messages')}><MenuRow icon="chat" trailing={unread ? <MenuCount>{unread} 未读</MenuCount> : undefined}>消息</MenuRow></GhostButton>
          </div> : null}
          {([['资源', ['memory', 'market']], ['环境', ['machines', 'workspaces']], ['排查', ['observe']]] as const).map(([label, ids]) => <MenuGroup key={label} label={label}>{ids.map((id) => navLink(byId(id)))}</MenuGroup>)}
          <MenuGroup label="系统">
            <GhostButton className={row} onClick={settings}><MenuRow icon="settings">设置</MenuRow></GhostButton>
            <a className={`${ghostControl} ${row}`} href="#/access" data-testid="menu-access" aria-current={route?.page === 'access' ? 'page' : undefined} onClick={close}><MenuRow icon="external">外部接入（MCP）</MenuRow></a>
            {navLink(byId('admin'))}
          </MenuGroup>
          {account ? <div className="border-t border-border pt-[7px]">
            <div className="px-[10px]">
              <p className="wrap-anywhere text-body font-medium text-fg">{account.displayName}</p>
              <p className="wrap-anywhere text-fg-muted">{account.email}</p>
              <p className="text-fg-faint">{account.clusterAdmin ? '集群管理员' : roleLabel(account.role)}</p>
            </div>
            <GhostButton className={`${row} mt-[3px] hover:text-danger disabled:opacity-40`} data-testid="menu-logout" disabled={leave.isPending} onClick={() => leave.mutate()}>退出登录</GhostButton>
          </div> : null}
        </nav>}
      </div> : null;
  return <ShellContext.Provider value={{ openMenu: (from) => open('more', from), inboxOpen: panel === 'inbox' && tab === 'attention', panelOpen: panel !== null, attention, notifications, unread }}>
    <div className="flex h-full min-h-0 min-w-0" data-testid="workbench-shell">
      {wide ? <aside aria-label="全局导航" data-testid="app-rail" className="flex w-[68px] shrink-0 flex-col items-center gap-[4px] border-r border-border bg-surface-1 py-[12px]">
        <div aria-hidden className="mb-[8px] grid size-[28px] place-items-center rounded-control bg-brand text-body font-semibold text-brand-fg shadow-xs">a</div>
        <GhostButton data-testid="shell-workbench" aria-label="工作台" title="工作台" aria-current={atWorkbench ? 'page' : undefined}
          className={railControl} onClick={onWorkbench}><Icon name="layers" size={18} />工作台</GhostButton>
        {railButton('inbox', '收件箱', 'queue', attention)}
        {railButton('messages', '消息', 'chat', unread)}
        <div className="mt-auto">{railButton('more', '更多', 'more')}</div>
      </aside> : null}
      <div className="min-h-0 min-w-0 flex-1">{children}</div>
      <AttentionAnnouncement count={attention} />
    </div>
    {panel ? wide ? <RailDialog title={panelTitle} panel={panel} trigger={trigger.current} onClose={close}>{panelContent}</RailDialog> : <DialogShell title={panelTitle} onClose={close} testId={`shell-panel-${panel}`}>{panelContent}</DialogShell> : null}
  </ShellContext.Provider>;
}
