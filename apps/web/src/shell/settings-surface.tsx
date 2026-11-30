import { useEffect, useId, useRef, type MouseEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Icon, type IconName } from '../atoms/icons.tsx';
import { ghostControl, GhostButton } from '../ui/button.tsx';
import { useModalFocus } from './focus-trap.ts';
import { parseSettingsRoute } from './settings-route.ts';

export interface SettingsGroup {
  readonly label: string;
  readonly note?: string;
  readonly items: readonly SettingsItem[];
}

export interface SettingsItem {
  readonly label: string;
  readonly href: string;
  readonly description?: string;
  readonly external?: boolean;
}

const sectionIcons: Record<string, IconName> = {
  account: 'pencil', devices: 'monitor', tokens: 'shield', theme: 'sun', display: 'panel',
  general: 'folder', defaults: 'bot', context: 'file', code: 'terminal', cleanup: 'wrench', assets: 'package',
  'default-models': 'bot', manage: 'shield'
};

function directoryIcon(item: SettingsItem): IconName {
  if (item.external) return item.href === '#/admin/settings' ? 'shield' : 'external';
  const target = parseSettingsRoute(item.href.slice(2).split('/')).target;
  if (!target) return 'settings';
  return target.scope === 'providers' ? 'server' : sectionIcons[target.section] ?? 'settings';
}

const backControl = 'flex min-h-[44px] items-center gap-[7px] px-[10px] text-body font-medium';

function SettingsDirectory({ groups, activeHref, onNavigate }: {
  groups: readonly SettingsGroup[];
  activeHref: string | null;
  onNavigate: (href: string) => void;
}) {
  function navigate(event: MouseEvent<HTMLAnchorElement>, item: SettingsItem) {
    if (item.external || event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    onNavigate(item.href);
  }

  return (
    <nav aria-label="设置分类" className="flex flex-col gap-[10px]">
      {groups.map((group) => (
        <section key={group.label} aria-label={group.label} className="border-t border-border pt-[8px] first:border-t-0 first:pt-0">
          <div className="mb-[4px] px-[10px]">
            <h2 className="text-meta font-semibold text-fg-faint">{group.label}</h2>
            {group.note ? <p className="mt-[2px] wrap-anywhere text-meta text-fg-muted">{group.note}</p> : null}
          </div>
          <ul className="flex flex-col gap-[2px]">
            {group.items.map((item) => {
              const active = activeHref === item.href;
              return (
                <li key={item.href}>
                  <a
                    href={item.href}
                    onClick={(event) => navigate(event, item)}
                    aria-label={item.label}
                    aria-current={active ? 'page' : undefined}
                    className={`${ghostControl} relative flex min-h-[44px] items-center gap-[9px] px-[10px] py-[6px] text-body md:[@media(pointer:fine)]:min-h-[34px] aria-[current=page]:before:absolute aria-[current=page]:before:inset-y-[8px] aria-[current=page]:before:left-0 aria-[current=page]:before:w-[2px] aria-[current=page]:before:rounded-full aria-[current=page]:before:bg-fg`}
                  >
                    <Icon name={directoryIcon(item)} className="shrink-0" />
                    <span className="min-w-0 flex-1 wrap-anywhere">
                      <span className={`block ${active ? 'font-semibold' : 'font-medium'}`}>{item.label}</span>
                      {item.description ? <span className="mt-0.5 block text-meta font-normal text-fg-muted">{item.description}</span> : null}
                    </span>
                    <Icon name={item.external ? 'external' : 'chevron-right'} size={14} className={`shrink-0 text-fg-faint ${item.external ? '' : 'md:hidden'}`} />
                  </a>
                </li>
              );
            })}
          </ul>
        </section>
      ))}
    </nav>
  );
}

export function SettingsSurface({ groups, activeHref, title, scope, onNavigate, onBack, onClose, children }: {
  groups: readonly SettingsGroup[];
  activeHref: string | null;
  title: string;
  scope?: string;
  onNavigate: (href: string) => void;
  onBack: () => void;
  onClose: () => void;
  children?: ReactNode;
}) {
  const panelRef = useRef<HTMLDivElement>(null);
  const mainRef = useRef<HTMLElement>(null);
  const previousHref = useRef(activeHref);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const headingId = useId();
  const isTop = useModalFocus(panelRef);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || !isTop()) return;
      event.preventDefault();
      event.stopPropagation();
      closeRef.current();
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [isTop]);

  useEffect(() => {
    if (previousHref.current === activeHref) return;
    previousHref.current = activeHref;
    const main = mainRef.current;
    if (!main) return;
    main.scrollTop = 0;
    main.focus({ preventScroll: true });
  }, [activeHref]);

  const directory = activeHref === null;
  return createPortal(
    <div className="fixed inset-0 z-50 flex items-stretch justify-center bg-black/55 sm:p-4 lg:p-6">
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={headingId}
        tabIndex={-1}
        data-testid="settings-surface"
        className="flex h-full w-full max-w-[1180px] overflow-hidden bg-surface-1 text-fg outline-none sm:rounded-overlay sm:border sm:border-border-strong sm:shadow-overlay"
      >
        <aside className="hidden w-[210px] shrink-0 flex-col border-r border-border bg-bg md:flex lg:w-[228px]">
          <div className="flex min-h-[58px] shrink-0 items-center gap-[9px] border-b border-border px-[18px] text-head font-semibold">
            <Icon name="settings" className="text-fg-muted" /> 设置
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-[10px]">
            <SettingsDirectory groups={groups} activeHref={activeHref} onNavigate={onNavigate} />
          </div>
          <div className="border-t border-border p-[10px]">
            <GhostButton onClick={onClose} className={`${backControl} w-full`}>
              <Icon name="chevron-left" className="shrink-0" /> 返回应用
            </GhostButton>
          </div>
        </aside>

        <div className="flex min-w-0 flex-1 flex-col" style={{ paddingTop: 'env(safe-area-inset-top)', paddingBottom: 'env(safe-area-inset-bottom)' }}>
          <header className="shrink-0 border-b border-border bg-surface-1">
            <div className="mx-auto flex min-h-[58px] w-full max-w-[860px] items-center gap-[6px] px-[10px] py-[6px] md:px-8">
              {directory ? null : (
                <GhostButton onClick={onBack} aria-label="返回设置目录" className="grid size-[44px] shrink-0 place-items-center md:hidden">
                  <Icon name="chevron-left" size={20} />
                </GhostButton>
              )}
              <div className="min-w-0 flex-1 wrap-anywhere">
                {scope ? <p className="text-meta text-fg-muted">{scope}</p> : null}
                <h1 id={headingId} className="text-head font-semibold leading-tight md:text-title">{directory ? '设置' : title}</h1>
              </div>
              <GhostButton onClick={onClose} className={`${backControl} shrink-0 justify-center border border-border md:hidden`}>返回应用</GhostButton>
            </div>
          </header>
          <main ref={mainRef} tabIndex={-1} data-testid="settings-scroll" className="min-h-0 flex-1 overflow-y-auto overscroll-contain outline-none">
            <div className="mx-auto w-full max-w-[860px] px-4 py-[14px] sm:px-6 md:px-8 md:py-6">
              {directory ? (
                <>
                  <div className="md:hidden"><SettingsDirectory groups={groups} activeHref={activeHref} onNavigate={onNavigate} /></div>
                  <section className="hidden max-w-2xl md:block" aria-label="设置概览">
                    <p className="text-body text-fg-muted">从左侧选择设置项，查看和修改对应的设置。</p>
                    <div className="mt-[20px] grid gap-x-[28px] gap-y-[18px] lg:grid-cols-2">
                      {groups.filter((group) => group.items.length > 0).map((group) => (
                        <div key={group.label} className="border-t border-border pt-[10px] wrap-anywhere">
                          <h2 className="text-body font-semibold text-fg">{group.label}</h2>
                          {group.note ? <p className="mt-1 break-words text-meta text-fg-muted">{group.note}</p> : null}
                          <p className="mt-2 text-body leading-relaxed text-fg-muted">{group.items.map((item) => item.label).join(' · ')}</p>
                        </div>
                      ))}
                    </div>
                  </section>
                </>
              ) : null}
              <div hidden={directory}>{children}</div>
            </div>
          </main>
        </div>
      </div>
    </div>,
    document.body
  );
}
