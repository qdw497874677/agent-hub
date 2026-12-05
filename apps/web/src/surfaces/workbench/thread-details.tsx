import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import './thread-details.css';

/** Identity is separate from visibility: a dialog opened on one execution never carries into another. */
export function useThreadDetails(identity: string) {
  const [opened, setOpened] = useState<string | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const id = useId();
  const open = opened === identity;
  useEffect(() => { setOpened(null); }, [identity]);
  const close = useCallback(() => {
    setOpened(null);
    trigger.current?.focus({ preventScroll: true });
  }, []);
  return { id, trigger, open, close, toggle: () => setOpened(current => current === identity ? null : identity) };
}
type DetailsControl = ReturnType<typeof useThreadDetails>;

export function ThreadDetailsButton({ control, compact = false }: { control: DetailsControl; compact?: boolean }) {
  return <button type="button" ref={control.trigger} aria-label="对话详情" title="对话详情" aria-expanded={control.open}
    aria-controls={control.open ? control.id : undefined} onPointerDown={e => e.stopPropagation()} onClick={control.toggle}
    className={`thread-details-trigger flex min-h-11 min-w-11 shrink-0 items-center justify-center gap-1.5 rounded-sm px-2 text-sub hover:bg-hover focus-visible:outline-ring ${control.open ? 'bg-card text-primary' : 'text-secondary'}`}>
    <svg aria-hidden="true" width="17" height="17" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.4">
      <path strokeLinecap="round" d="M4 5h.01M8 5h8M4 10h.01M8 10h8M4 15h.01M8 15h8" strokeWidth="2" />
    </svg>
    {!compact && <span>对话详情</span>}
  </button>;
}

export function ThreadDetailsPanel({ control, inline, children }: { control: DetailsControl; inline: boolean; children: ReactNode }) {
  const panel = useRef<HTMLElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const [anchor, setAnchor] = useState({ top: 46, right: 8 });
  useLayoutEffect(() => {
    const node = panel.current, trigger = control.trigger.current, host = node?.parentElement;
    if (!node || !trigger || !host || inline) return;
    const position = () => {
      const bounds = host.getBoundingClientRect(), action = trigger.getBoundingClientRect();
      const top = Math.max(8, action.bottom - bounds.top + 3);
      const right = Math.max(8, Math.min(bounds.right - action.right, bounds.width - Math.min(352, bounds.width - 16) - 8));
      setAnchor({ top, right });
    };
    position();
    const observer = new ResizeObserver(position);
    observer.observe(host); observer.observe(trigger);
    return () => observer.disconnect();
  }, [inline, control.trigger]);
  useLayoutEffect(() => { closeRef.current?.focus({ preventScroll: true }); }, []);
  useEffect(() => {
    function escape(event: KeyboardEvent) {
      const node = panel.current;
      if (event.defaultPrevented || event.key !== 'Escape' || !node) return;
      const target = event.target instanceof Element ? event.target : null;
      // Another sheet/menu in a portal (or nested action) owns its own dismissal.
      const dialog = target?.closest('[role="dialog"], [role="alertdialog"], [role="menu"]');
      if (dialog && dialog !== node || !node.parentElement?.contains(target)) return;
      event.preventDefault(); control.close();
    }
    function outside(event: PointerEvent) {
      const target = event.target;
      if (!inline && target instanceof Element && !panel.current?.contains(target) && !control.trigger.current?.contains(target)
        && !target.closest('[role="dialog"], [role="menu"], [role="alertdialog"]')) control.close();
    }
    document.addEventListener('keydown', escape);
    document.addEventListener('pointerdown', outside);
    return () => { document.removeEventListener('keydown', escape); document.removeEventListener('pointerdown', outside); };
  }, [inline, control.close, control.trigger]);
  return <aside ref={panel} id={control.id} role={inline ? 'complementary' : 'dialog'} aria-label="对话详情"
    style={inline ? undefined : { top: anchor.top, right: anchor.right, maxHeight: `min(72dvh, calc(100% - ${anchor.top + 8}px))` }}
    className={`thread-details-panel flex min-h-0 flex-col bg-panel ${inline ? 'w-[340px] shrink-0 border-l border-hair' : 'absolute z-30 w-[352px] max-w-[calc(100%-16px)] rounded-overlay border border-hair shadow-lg'}`}>
    <div className="flex min-h-12 shrink-0 items-center gap-3 border-b border-hair pl-4 pr-1">
      <h2 className="flex-1 text-body font-semibold text-primary">对话详情</h2>
      <button type="button" aria-label="关闭对话详情" ref={closeRef} onClick={control.close} className="size-11 rounded-sm text-lg text-secondary hover:bg-hover">×</button>
    </div>
    <div className="min-h-0 overflow-y-auto overscroll-contain px-4">{children}</div>
  </aside>;
}

/** Standalone Thread routes don't mount the project workbench merely to measure chat width. */
export function StandaloneThreadDetails({ identity, header, children, details }: { identity: string; header: ReactNode; children: ReactNode; details?: ReactNode }) {
  const host = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const control = useThreadDetails(identity);
  useLayoutEffect(() => {
    if (!host.current) return;
    const observer = new ResizeObserver(([entry]) => setWidth(entry?.contentRect.width ?? 0));
    observer.observe(host.current);
    return () => observer.disconnect();
  }, []);
  return <div ref={host} className="relative flex h-full min-h-0 min-w-0 flex-1">
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <header className="flex min-h-12 shrink-0 items-center gap-3 border-b border-hair px-3">
        {header}<span className="flex-1" />{details && <ThreadDetailsButton control={control} compact={width < 600} />}
      </header>
      {children}
    </div>
    {control.open && details && <ThreadDetailsPanel control={control} inline={width >= 900}>{details}</ThreadDetailsPanel>}
  </div>;
}
