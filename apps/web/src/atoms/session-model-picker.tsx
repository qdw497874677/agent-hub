import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { useNarrow } from '../shell/device.ts';
import { useModalFocus } from '../shell/focus-trap.ts';

export interface SessionModelRow {
  readonly id: string;
  readonly label: string;
  readonly source: string;
  readonly keywords?: readonly string[];
  readonly detail?: string;
  readonly unavailable?: string;
  readonly newSession?: boolean;
  readonly select: () => void;
}

export interface SessionModelScope {
  readonly id: string;
  readonly label: string;
  readonly rows: readonly SessionModelRow[];
  readonly note?: string;
  readonly unavailable?: boolean;
}

interface Props {
  readonly current: SessionModelScope;
  readonly currentModel: string;
  readonly next?: string;
  readonly alternatives: readonly SessionModelScope[];
  readonly catalogNote?: string;
  readonly pending: boolean;
  readonly className?: string;
  readonly disabled?: boolean;
}

const FOCUS = 'focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring';
const UNKNOWN = '当前模型未确认';

export function SessionModelPicker({ current, currentModel, next, alternatives, catalogNote, pending, className = '', disabled }: Props) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const id = useId();
  const title = current.rows.find((row) => row.id === currentModel)?.label ?? currentModel;
  const short = title.slice(title.lastIndexOf('/') + 1) || UNKNOWN;
  const close = useCallback(() => {
    setOpen(false);
    trigger.current?.focus({ preventScroll: true });
  }, []);
  return <>
    <button ref={trigger} type="button" className={`flex min-w-0 items-center justify-between gap-1 text-left ${FOCUS} ${className}`}
      data-testid="session-model-trigger" aria-haspopup="dialog" aria-expanded={open} aria-controls={open ? id : undefined}
      aria-label={`Agent 与模型：${current.label} · ${title || UNKNOWN}${pending ? '（切换中…）' : ''}`}
      aria-busy={pending || undefined} disabled={disabled}
      title={`${current.label} · ${title || UNKNOWN}`}
      onClick={(event) => { event.stopPropagation(); if (open) close(); else setOpen(true); }}
      onDoubleClick={(event) => event.stopPropagation()}>
      <span className="min-w-0 truncate">{current.label} · {short}{pending ? ' · 切换中…' : ''}</span>
      <span aria-hidden className="shrink-0 text-tertiary">▾</span>
    </button>
    {open ? createPortal(<PickerPanel key={current.id} id={id} current={current} currentModel={currentModel} next={next}
      alternatives={alternatives} catalogNote={catalogNote} pending={pending} trigger={trigger} close={close} />, document.body) : null}
  </>;
}

function ModalTabOrder({ panel }: { panel: RefObject<HTMLElement | null> }) {
  useModalFocus(panel, { initial: false, restore: false });
  return null;
}

function PickerPanel({ id, current, currentModel, next, alternatives, catalogNote, trigger, close }: Props & {
  id: string;
  trigger: RefObject<HTMLButtonElement | null>;
  close: () => void;
}) {
  const mobile = useNarrow();
  const panel = useRef<HTMLElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const results = useRef<HTMLDivElement>(null);
  const [browsingId, setBrowsingId] = useState(current.id);
  const [query, setQuery] = useState('');
  const chosen = alternatives.find((scope) => scope.id === browsingId);
  const scope = chosen ?? current;
  const filter = (browsingId === scope.id ? query : '').trim().toLowerCase();
  const rows = scope.rows.filter((row) => !filter || [row.label, row.source, row.id, ...(row.keywords ?? [])].some((text) => text.toLowerCase().includes(filter)));
  const active = current.rows.find((row) => row.id === currentModel);

  useLayoutEffect(() => {
    // On phones opening the sheet must not summon the keyboard.
    (mobile ? panel.current : search.current)?.focus({ preventScroll: true });
  }, [mobile]);
  useLayoutEffect(() => { if (results.current) results.current.scrollTop = 0; }, [filter, scope.id]);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      close();
    };
    const outside = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!panel.current?.contains(target) && !trigger.current?.contains(target)) close();
    };
    document.addEventListener('keydown', onKey, true);
    if (!mobile) document.addEventListener('pointerdown', outside, true);
    return () => {
      document.removeEventListener('keydown', onKey, true);
      document.removeEventListener('pointerdown', outside, true);
    };
  }, [close, mobile, trigger]);

  const geometry = usePickerGeometry(trigger, mobile);
  const clear = () => { setQuery(''); search.current?.focus(); };
  return <>
    {mobile ? <><div aria-hidden className="fixed inset-0 z-[70] bg-black/45" onPointerDown={close} /><ModalTabOrder panel={panel} /></> : null}
    <section ref={panel} id={id} role="dialog" aria-modal={mobile || undefined} aria-labelledby={`${id}-heading`} tabIndex={-1}
      data-testid="session-model-picker" style={geometry}
      className={`fixed z-[71] flex flex-col overflow-hidden border border-strong bg-overlay text-primary shadow-overlay outline-none ${mobile ? 'rounded-t-xl pb-[env(safe-area-inset-bottom)]' : 'rounded-lg'}`}
      onClick={(event) => event.stopPropagation()} onDoubleClick={(event) => event.stopPropagation()}>
      <header className="flex shrink-0 items-center justify-between gap-2 border-b border-hair px-3">
        <h2 id={`${id}-heading`} className="text-sub font-semibold">选择 Agent 与模型</h2>
        <button type="button" aria-label="关闭" onClick={close} className={`grid size-[44px] shrink-0 place-items-center rounded-sm text-lg text-secondary hover:bg-hover hover:text-primary ${FOCUS}`}>×</button>
      </header>
      <div className={`grid min-h-0 flex-1 ${mobile ? 'grid-rows-[auto_minmax(0,1fr)]' : 'grid-cols-[10rem_minmax(0,1fr)]'}`}>
        <div role="group" aria-label="浏览 Agent"
          className={mobile ? 'flex min-w-0 gap-1 overflow-x-auto overscroll-x-contain border-b border-hair px-2 py-1' : 'min-h-0 space-y-1 overflow-y-auto overscroll-contain border-r border-hair p-2'}>
          {!mobile ? <p aria-hidden className="px-2 py-1 text-meta text-tertiary">Agent</p> : null}
          {[current, ...alternatives].map((agent) => (
             <button key={agent.id} type="button" aria-pressed={agent.id === scope.id}
               onClick={() => { if (agent.id !== scope.id) { setBrowsingId(agent.id); setQuery(''); } }}
               onFocus={(event) => event.currentTarget.scrollIntoView({ block: 'nearest', inline: 'nearest' })}
               className={`flex min-h-[44px] min-w-[44px] items-center gap-2 rounded-md px-2 text-left text-meta hover:bg-hover ${FOCUS} ${mobile ? 'max-w-[200px] shrink-0' : 'w-full'} ${agent.id === scope.id ? 'bg-selected text-primary' : 'text-secondary'}`}>
               <span className="min-w-0 break-words font-medium">{agent.label}</span>
               {agent.id === current.id ? <span className="shrink-0 text-tertiary">当前</span>
                 : agent.unavailable ? <span aria-hidden className="shrink-0 text-tertiary">不可用</span> : null}
            </button>
          ))}
        </div>
        <div ref={results} className="min-h-0 min-w-0 overflow-y-auto overscroll-contain">
          <div className="sticky top-0 z-10 flex gap-1 border-b border-hair bg-overlay px-2 py-1">
            <input ref={search} type="search" aria-label={`搜索 ${scope.label} 的模型`} placeholder={`搜索 ${scope.label} 的模型…`}
               className={`h-[44px] min-w-0 flex-1 rounded-md bg-transparent px-2 text-[16px] text-primary placeholder:text-tertiary md:text-sub ${FOCUS} [&::-webkit-search-cancel-button]:hidden`}
              value={browsingId === scope.id ? query : ''} onChange={(event) => { setBrowsingId(scope.id); setQuery(event.target.value); }} />
             <button type="button" onClick={clear} disabled={!query || browsingId !== scope.id} className={`min-h-[44px] min-w-[44px] shrink-0 rounded-md px-2 text-meta text-secondary enabled:hover:bg-hover disabled:text-tertiary ${FOCUS}`}>清空</button>
          </div>
          <div className="space-y-1 border-b border-hair px-3 py-2 text-meta text-secondary">
            <p data-testid="session-model-current" className="break-words">当前会话：{current.label} · <strong className="font-medium text-primary">{active?.label ?? (currentModel || UNKNOWN)}</strong>{active ? ` · ${active.source}` : ''}</p>
            {next ? <p className="break-words">{next}</p> : null}
            {scope.note || catalogNote ? <p role="status">{scope.note ?? catalogNote}</p> : null}
          </div>
          <ul aria-label={`${scope.label} 的模型`} className="space-y-1 p-2">
            {rows.map((row) => {
              const isCurrent = scope.id === current.id && row.id === currentModel;
              return <li key={row.id}>
                <button type="button" aria-disabled={!isCurrent && !!row.unavailable || undefined}
                  data-testid={row.newSession ? 'new-session-with-model' : 'session-model-row'}
                   className={`flex min-h-[44px] w-full scroll-mt-[56px] items-start justify-between gap-2 rounded-md px-2 py-1.5 text-left ${FOCUS} ${isCurrent ? 'bg-selected' : row.unavailable ? 'cursor-not-allowed' : 'hover:bg-hover'}`}
                   onFocus={(event) => event.currentTarget.scrollIntoView({ block: 'nearest', inline: 'nearest' })}
                  onClick={() => { if (!isCurrent && row.unavailable) return; close(); if (!isCurrent) row.select(); }}>
                  <span className="min-w-0 space-y-0.5">
                    <span className="block break-words text-sub font-medium text-primary">{row.label}</span>
                    <span className="block break-all text-meta text-secondary">{row.source}{row.label !== row.id ? ` · ${row.id}` : ''}</span>
                    {!isCurrent && (row.unavailable || row.detail) ? <span className="block break-words text-meta text-secondary">{row.unavailable ?? row.detail}</span> : null}
                  </span>
                  {isCurrent ? <span className="shrink-0 text-meta text-sage">当前 ✓</span>
                    : row.newSession && !row.unavailable ? <span className="shrink-0 rounded border border-hair px-1 text-meta text-secondary">新建会话</span> : null}
                </button>
              </li>;
            })}
          </ul>
           {!rows.length ? <p role="status" className="px-3 pb-3 text-sub text-secondary">{filter ? `${scope.label} 没有匹配的模型` : scope.note ? '没有可选模型' : '没有可用模型'}{filter ? <> · <button type="button" onClick={clear} className={`min-h-[44px] rounded-sm px-1 text-link underline ${FOCUS}`}>清空搜索</button></> : null}</p> : null}
        </div>
      </div>
    </section>
  </>;
}

function usePickerGeometry(trigger: RefObject<HTMLButtonElement | null>, mobile: boolean): CSSProperties | undefined {
  const [geometry, setGeometry] = useState<CSSProperties>();
  useLayoutEffect(() => {
    function place() {
      const anchor = trigger.current?.getBoundingClientRect();
      if (!anchor) return;
      const vv = window.visualViewport;
      const x = vv?.offsetLeft ?? 0, y = vv?.offsetTop ?? 0;
      const width = vv?.width ?? window.innerWidth, height = vv?.height ?? window.innerHeight;
      if (mobile) {
        const size = Math.min(520, height * 0.88);
        setGeometry({ left: x, top: y + height - size, width, height: size });
        return;
      }
      const gap = 8;
      const panelWidth = Math.min(568, width - gap * 2);
      const above = anchor.top - y - gap * 2;
      const below = y + height - anchor.bottom - gap * 2;
      const preferAbove = above >= 400 || above >= below;
      const room = preferAbove ? above : below;
      const panelHeight = Math.min(400, height - gap * 2, Math.max(240, room));
      const position = preferAbove ? anchor.top - gap - panelHeight : anchor.bottom + gap;
      setGeometry({
        left: Math.max(x + gap, Math.min(anchor.left, x + width - panelWidth - gap)),
        top: Math.max(y + gap, Math.min(position, y + height - panelHeight - gap)),
        width: panelWidth,
        height: panelHeight
      });
    }
    place();
    const observer = new ResizeObserver(place);
    if (trigger.current) observer.observe(trigger.current);
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    window.visualViewport?.addEventListener('resize', place);
    window.visualViewport?.addEventListener('scroll', place);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
      window.visualViewport?.removeEventListener('resize', place);
      window.visualViewport?.removeEventListener('scroll', place);
    };
  }, [mobile, trigger]);
  return geometry;
}
