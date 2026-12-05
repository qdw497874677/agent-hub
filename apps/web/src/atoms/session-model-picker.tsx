import { pickerModelDisplay } from './model-choice.ts';
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { Popover as BasePopover } from '@base-ui/react/popover';
import { coarsePointer } from '../shell/device.ts';
import { Icon } from './icons.tsx';
import { SessionAgentMark } from './session-agent-mark.tsx';

export interface SessionModelRow {
  readonly id: string;
  readonly label: string;
  readonly source: string;
  readonly keywords?: readonly string[];
  readonly detail?: string;
  readonly unavailable?: string;
  /** Disabled while eligibility is being checked, rather than known unavailable. */
  readonly checking?: boolean;
  /** Shared explanation for cross-source actions, including explicit new-session fallback. */
  readonly sourceNotice?: string;
  readonly newSession?: boolean;
  readonly select: () => void;
}

export interface SessionModelScope {
  readonly id: string;
  readonly label: string;
  readonly rows: readonly SessionModelRow[];
  readonly notice?: { readonly text: string; readonly detail?: string; readonly warning?: boolean };
  readonly unavailable?: boolean;
}

export interface SessionModelPickerProps {
  readonly current: SessionModelScope;
  readonly currentModel: string;
  readonly startupModel?: string;
  /** Draft intent, never a runtime observation. Empty string follows the session model. */
  readonly draftModel?: string;
  readonly freshness: { readonly agent: boolean; readonly model: boolean };
  readonly onOpenChange?: (open: boolean) => void;
  readonly next?: { readonly text: string; readonly target: string };
  readonly alternatives: readonly SessionModelScope[];
  readonly catalogNotice?: SessionModelScope['notice'];
  readonly pending: boolean;
  readonly className?: string;
  readonly disabled?: boolean;
  readonly onOpen?: () => void;
}

const FOCUS = 'focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring';

type Panel = typeof import('./session-model-picker-panel.tsx');
let loadedPanel: Panel | undefined;
let panelRequest: Promise<Panel> | undefined;

function loadPanel() {
  return panelRequest ??= import('./session-model-picker-panel.tsx').then((module) => {
    loadedPanel = module;
    return module;
  }, (error: unknown) => {
    panelRequest = undefined;
    throw error;
  });
}

function preloadPanel() {
  if (!loadedPanel) void loadPanel().catch(() => undefined);
}

function visible(element: HTMLElement | null | undefined): element is HTMLElement {
  if (!element?.isConnected || element.checkVisibility?.() === false
    || element.closest('[inert]') || element.matches(':disabled')) return false;
  const { top, right, bottom, left, width, height } = element.getBoundingClientRect();
  const clip = element.closest('.react-flow')?.getBoundingClientRect();
  const viewport = window.visualViewport;
  const x = viewport?.offsetLeft ?? 0, y = viewport?.offsetTop ?? 0;
  return width > 0 && height > 0 && bottom > Math.max(y, clip?.top ?? y) && right > Math.max(x, clip?.left ?? x)
    && top < Math.min(y + (viewport?.height ?? innerHeight), clip?.bottom ?? Infinity)
    && left < Math.min(x + (viewport?.width ?? innerWidth), clip?.right ?? Infinity);
}

function fallbackFocus(scope?: Element | null) {
  const local = scope?.querySelector<HTMLElement>('[data-model-picker-focus-fallback]');
  if (visible(local)) return local;
  return [...document.querySelectorAll<HTMLElement>('[data-testid="view-switch"] [aria-pressed="true"], [aria-label="全局菜单"]')]
    .find(visible);
}

export function SessionModelPicker({ current, currentModel, startupModel, draftModel, freshness, onOpenChange, next, alternatives, catalogNotice, pending, className = '', disabled, onOpen }: SessionModelPickerProps) {
  const [open, setOpen] = useState(false);
  const [touch, setTouch] = useState(false);
  const [module, setModule] = useState(loadedPanel);
  const [loadFailed, setLoadFailed] = useState(false);
  const loadStatusId = useId();
  const actions = useRef<BasePopover.Root.Actions>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const origin = useRef<Element | null>(null);
  const anchorVisible = useRef(true);
  const selection = useRef<SessionModelRow | null>(null);
  const { title, short, status: modelStatus } = pickerModelDisplay(currentModel, draftModel, (model) => current.rows.find((row) => row.id === model)?.label ?? model, freshness.model, startupModel);
  const observation = draftModel && (currentModel || startupModel) ? `；${currentModel ? (freshness.model ? '当前模型' : '最近报告的模型，当前未确认') : '启动设置，未确认'} ${currentModel || startupModel}` : '';
  const agentStatus = freshness.agent ? '会话 Agent，运行中' : '会话 Agent';
  const Body = module?.PickerPanel;
  const Content = module?.PopoverContent;
  const loading = open && !module;
  const loadStatus = loading ? '正在载入模型选择器…'
    : loadFailed ? '模型选择器未载入。请先保留草稿，再刷新页面重试。' : '';

  useEffect(() => { onOpenChange?.(open); return () => onOpenChange?.(false); }, [open, onOpenChange]);

  useLayoutEffect(() => {
    if (!loading) return;
    if (disabled) { setOpen(false); return; }
    let active = true;
    const leave = () => setOpen(false);
    const focusMoved = (event: FocusEvent) => { if (event.target !== trigger.current) leave(); };
    document.addEventListener('focusin', focusMoved);
    window.addEventListener('blur', leave);
    // Import can outlive this intent or composer. Its result never opens a picker.
    void loadPanel().then(
      (ready) => {
        if (!active) return;
        if (visible(trigger.current)) setModule(ready);
        else setOpen(false);
      },
      () => { if (active) { setLoadFailed(true); setOpen(false); } },
    );
    return () => {
      active = false;
      document.removeEventListener('focusin', focusMoved);
      window.removeEventListener('blur', leave);
    };
  }, [loading, disabled]);

  useLayoutEffect(() => {
    if (open || panel.current) return;
    // Before the lazy Popup exists, there is no exit transition to release the Portal.
    // Keep the touch backdrop through the dismissing gesture, not through the next tap.
    const frame = requestAnimationFrame(() => actions.current?.unmount());
    return () => cancelAnimationFrame(frame);
  }, [open]);

  useLayoutEffect(() => {
    const anchor = trigger.current;
    if (!open || !anchor) return;
    const scope = origin.current;
    // Base UI handles positioning; this observer only dismisses if the canvas anchor is clipped away.
    const observer = new IntersectionObserver(([entry]) => {
      if (entry?.isIntersecting) return;
      anchorVisible.current = false;
      setOpen(false);
    });
    observer.observe(anchor);
    return () => {
      observer.disconnect();
      queueMicrotask(() => {
        if (anchor.isConnected || document.activeElement !== document.body) return;
        fallbackFocus(scope)?.focus({ preventScroll: true });
      });
    };
  }, [open]);

  const focusTarget = () => anchorVisible.current && visible(trigger.current) ? trigger.current : fallbackFocus(origin.current);

  return <BasePopover.Root actionsRef={actions} open={open} onOpenChange={(nextOpen, details) => {
    if (nextOpen) {
      if (selection.current) { details.cancel(); return; }
      onOpen?.();
      anchorVisible.current = true;
      origin.current = trigger.current?.closest('[data-model-picker-focus-scope]') ?? null;
      setTouch('pointerType' in details.event && details.event.pointerType === 'touch');
      setLoadFailed(false);
      if (loadedPanel && !module) setModule(loadedPanel);
    }
    setOpen(nextOpen);
  }} onOpenChangeComplete={(isOpen) => {
    if (isOpen) return;
    const row = selection.current;
    selection.current = null;
    if (!row) return;
    // Present confirmation only after the picker releases focus. The existing dialog captures
    // this target so cancelling it returns to the same composer, not to an unmounted list item.
    focusTarget()?.focus({ preventScroll: true });
    row.select();
  }}>
    <BasePopover.Trigger ref={trigger} type="button" className={`flex min-w-0 items-center gap-1.5 text-left max-md:min-h-[44px] max-md:min-w-[44px] [@media(pointer:coarse)]:min-h-[44px] [@media(pointer:coarse)]:min-w-[44px] ${FOCUS} ${className}`}
      data-testid="session-model-trigger"
      aria-label={`Agent 与模型：${agentStatus} ${current.label} · ${modelStatus}${title ? ` ${title}` : ''}${observation}${pending ? '（切换中…）' : ''}`}
      aria-busy={pending || loading || undefined} aria-describedby={loadStatus ? loadStatusId : undefined} disabled={disabled}
      title={loadStatus || `${agentStatus}：${current.label} · ${modelStatus}${title ? `：${title}` : ''}${observation}`}
      onPointerEnter={(event) => { if (event.pointerType === 'mouse') preloadPanel(); }}
      onPointerDown={preloadPanel}
      onKeyDown={(event) => { if (loading && event.key === 'Tab') setOpen(false); }}
      onClick={(event) => event.stopPropagation()} onDoubleClick={(event) => event.stopPropagation()}>
      <span className="flex shrink-0"><SessionAgentMark agentId={current.id} size={14} /></span>
      <span className={`min-w-0 flex-1 truncate ${loadFailed ? 'text-warning' : ''}`}>{loadFailed ? '未载入' : short}</span>
      {!draftModel && !freshness.model && title ? <span className="shrink-0 text-tertiary">{currentModel ? '上次' : '启动设置'}</span> : null}
      {pending ? <span title="正在切换" className="shrink-0 text-warning"><Icon name="activity" size={13} /></span> : null}
      {loadFailed ? <Icon name="warning" size={12} className="shrink-0 text-warning" />
        : loading ? <Icon name="activity" size={12} className="shrink-0 text-secondary" />
        : <Icon name="chevron-down" size={12} className="shrink-0 text-tertiary" />}
    </BasePopover.Trigger>
    <span id={loadStatusId} role="status" className="sr-only">{loadStatus}</span>
    <BasePopover.Portal>
      {/* The same transparent mask consumes an outside touch while the panel is downloading. */}
      <BasePopover.Backdrop aria-hidden data-touch={touch || undefined}
        className="pointer-events-none fixed inset-0 z-[70] touch-none data-[touch]:pointer-events-auto [@media(pointer:coarse)]:pointer-events-auto"
        onClick={(event) => event.stopPropagation()} />
      {Content && Body && <Content ref={panel} aria-label="选择 Agent 与模型" data-testid="session-model-picker"
        initialFocus={(type) => ((type !== 'touch' && (type === 'keyboard' || !coarsePointer())) && search.current) || panel.current}
        finalFocus={() => anchorVisible.current && visible(trigger.current) ? true : fallbackFocus(origin.current)}
        className="grid w-[min(410px,calc(100vw-16px),var(--available-width))] grid-cols-[50px_minmax(0,1fr)] overflow-hidden"
        onClick={(event) => event.stopPropagation()} onDoubleClick={(event) => event.stopPropagation()}>
        <Body key={current.id} current={current} currentModel={currentModel} draftModel={draftModel} freshness={freshness} next={next}
          alternatives={alternatives} catalogNotice={catalogNotice} search={search}
          close={() => setOpen(false)} select={(row) => {
            if (selection.current) return;
            selection.current = row;
            setOpen(false);
          }} />
      </Content>}
    </BasePopover.Portal>
  </BasePopover.Root>;
}
