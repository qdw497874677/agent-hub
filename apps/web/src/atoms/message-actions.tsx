import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { ManualCopy } from './copy.tsx';
import { copyText } from './clipboard.ts';
import { Icon } from './icons.tsx';
import { MENU_WIDTH, menuPosition } from './session-actions.ts';
import { localTime } from '../shell/local-time.ts';
import { messageClock } from './message-times.ts';

type MessageAction = 'copy' | 'quote' | 'rewind';

function MessageMenu({ anchor, state, canCopy, canRewind, onPick, onClose }: {
  anchor: { x: number; y: number };
  state: 'idle' | 'copied' | 'manual';
  canCopy: boolean;
  canRewind: boolean;
  onPick: (id: MessageAction) => void;
  onClose: (refocus: boolean) => void;
}) {
  const menu = useRef<HTMLDivElement>(null);
  useEffect(() => { menu.current?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus({ preventScroll: true }); }, []);
  const position = menuPosition(anchor, (canCopy ? 2 : 0) + (canRewind ? 1 : 0), { width: window.innerWidth, height: window.innerHeight });
  const onKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onClose(true); return; }
    if (event.key === 'Tab') { onClose(false); return; }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const buttons = [...(menu.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? [])];
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 : event.key === 'ArrowDown' ? (index + 1) % buttons.length : (index - 1 + buttons.length) % buttons.length;
    buttons[next]?.focus({ preventScroll: true });
  };
  const itemClass = 'min-h-[44px] px-3 text-left text-meta text-secondary hover:bg-hover hover:text-primary focus-visible:bg-hover focus-visible:outline-2 focus-visible:outline-ring pointer-fine:min-h-9';
  return createPortal(<>
    <div className="fixed inset-0 z-[60]" onPointerDown={() => onClose(false)} onContextMenu={(event) => { event.preventDefault(); onClose(false); }} />
    <div ref={menu} role="menu" aria-label="消息操作" data-testid="message-actions-menu" onKeyDown={onKey} className="pop-in glass-overlay fixed z-[61] flex flex-col rounded-lg border border-border py-1 shadow-overlay" style={{ left: position.left, top: position.top, minWidth: MENU_WIDTH }}>
      {canCopy ? <>
        <button type="button" role="menuitem" data-testid="message-copy" data-state={state} className={itemClass} onClick={() => onPick('copy')}>{state === 'copied' ? '已复制' : '复制消息'}</button>
        <button type="button" role="menuitem" data-testid="message-quote" className={itemClass} onClick={() => onPick('quote')}>引用到输入框</button>
      </> : null}
      {canRewind ? <button type="button" role="menuitem" data-testid="msg-rewind" className={itemClass} onClick={() => onPick('rewind')}>从这里重来</button> : null}
    </div>
  </>, document.body);
}

const iconButton = 'flex size-7 items-center justify-center rounded-md text-tertiary motion-safe:transition-colors motion-safe:duration-[var(--dur-fast)] hover:bg-hover hover:text-primary focus-visible:outline-2 focus-visible:outline-ring active:scale-95';

/**
 * 消息下方的一行（照 t3code）：时间 + 操作图标。
 *
 * 桌面（细指针）：悬停或键盘聚焦到这条消息时淡入；图标是复制、引用到输入框、从这里重来，
 * 「⋯」（msg-menu）里是同样的动作，原来从「⋯」进入的路径不变。
 * 触屏：没有悬停，整行常显；只放时间和一个 44px 的「⋯」，动作都在菜单里。
 * 只接收当前消息可见的正文；不从 DOM 或相邻工作过程拼文本。
 */
export function MessageActions({ text, onQuote, at, onRewind, align = 'start', live = false, className = 'w-full' }: {
  /** 空字符串：没有可复制的正文（只带附件的消息），只出时间和「从这里重来」。 */
  text: string;
  onQuote?: ((text: string) => void) | undefined;
  /** 这条消息的时间（毫秒）；没有就不写。 */
  at?: number | undefined;
  /** 用户消息：从这里分叉重来。 */
  onRewind?: (() => void) | null | undefined;
  /** 用户消息靠右、助手消息靠左。 */
  align?: 'start' | 'end';
  /** 还在流的助手消息：时间先不写（t3 也一样），写完再出。 */
  live?: boolean;
  /** 外层宽度：默认占满；用户消息放进 meta 行时只占自身宽度。 */
  className?: string;
}) {
  // 复制时冻结正文：流式更新不能替换手动复制框里的选中内容。
  const [copy, setCopy] = useState<{ copied: boolean; manualText: string | null; attempts: number }>({ copied: false, manualText: null, attempts: 0 });
  const [anchor, setAnchor] = useState<{ x: number; y: number } | null>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const copyButton = useRef<HTMLButtonElement | null>(null);
  const [touch, setTouch] = useState(() => typeof window === 'undefined' || !window.matchMedia('(pointer: fine)').matches || window.matchMedia('(any-pointer: coarse)').matches);
  const run = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { run.current += 1; if (timer.current) clearTimeout(timer.current); }, []);
  useEffect(() => {
    const fine = window.matchMedia('(pointer: fine)');
    const coarse = window.matchMedia('(any-pointer: coarse)');
    const update = () => setTouch(!fine.matches || coarse.matches);
    fine.addEventListener('change', update);
    coarse.addEventListener('change', update);
    return () => { fine.removeEventListener('change', update); coarse.removeEventListener('change', update); };
  }, []);
  // 滚动时关闭固定定位的菜单，避免菜单停在已经移走的消息旁。
  useEffect(() => {
    if (!anchor) return;
    const close = () => setAnchor(null);
    window.addEventListener('scroll', close, true);
    window.addEventListener('resize', close);
    return () => { window.removeEventListener('scroll', close, true); window.removeEventListener('resize', close); };
  }, [anchor]);
  const copyMessage = () => {
    const round = ++run.current;
    const snapshot = text;
    if (timer.current) clearTimeout(timer.current);
    setCopy((prev) => ({ ...prev, copied: false }));
    void copyText(snapshot).then((outcome) => {
      if (round !== run.current) return;
      if (outcome === 'manual') {
        setCopy((prev) => ({ copied: false, manualText: snapshot, attempts: prev.attempts + 1 }));
      } else {
        setCopy((prev) => ({ ...prev, copied: true, manualText: null }));
        timer.current = setTimeout(() => { if (round === run.current) setCopy((prev) => ({ ...prev, copied: false })); }, 1500);
      }
    });
  };
  const closeMenu = (refocus: boolean) => {
    setAnchor(null);
    if (refocus) trigger.current?.focus({ preventScroll: true });
  };
  const canCopy = onQuote !== undefined && text.trim() !== '';
  const canRewind = typeof onRewind === 'function';
  const state = copy.copied ? 'copied' : copy.manualText !== null ? 'manual' : 'idle';
  const reveal = 'pointer-fine:opacity-0 pointer-fine:group-hover/message:opacity-100 pointer-fine:group-focus-within/message:opacity-100 [@media(any-pointer:coarse)]:!opacity-100 motion-safe:transition-opacity motion-safe:duration-200';
  const time = at !== undefined && !live ? (
    <time data-testid="message-time" dateTime={new Date(at).toISOString()} title={localTime(at)} className={`shrink-0 px-1 text-meta tabular-nums text-tertiary ${reveal}`}>{messageClock(at)}</time>
  ) : null;
  const openMenu = (button: HTMLButtonElement) => {
    if (anchor) { closeMenu(false); return; }
    trigger.current = button;
    const rect = button.getBoundingClientRect();
    setAnchor({ x: rect.right - 168, y: rect.bottom });
  };
  const actions = touch ? (canCopy || canRewind ? (
    <button type="button" data-testid="message-actions-trigger" aria-label="消息操作" aria-haspopup="menu" aria-expanded={anchor !== null} title="消息操作"
      onClick={(event) => openMenu(event.currentTarget)}
      className="flex size-[44px] items-center justify-center rounded-md text-tertiary hover:bg-hover hover:text-primary focus-visible:outline-2 focus-visible:outline-ring">
      {copy.copied ? <Icon name="check" size={15} /> : <Icon name="more" size={16} />}
    </button>
  ) : null) : (
    <div className="flex items-center gap-0.5">
      {canCopy ? <>
        <button ref={copyButton} type="button" data-testid="message-copy" data-state={state} aria-label={copy.copied ? '已复制' : '复制消息'} title={copy.copied ? '已复制' : '复制消息'} onClick={copyMessage} className={iconButton}>
          {copy.copied ? <Icon name="check" size={14} className="check-draw" /> : <Icon name="copy" size={14} />}
        </button>
        <button type="button" data-testid="message-quote" aria-label="引用到输入框" title="引用到输入框" onClick={() => onQuote?.(text)} className={iconButton}>
          <Icon name="quote" size={14} />
        </button>
      </> : null}
      {canRewind ? <>
        <button type="button" data-testid="message-rewind" aria-label="从这里重来" title="从这里重来" onClick={() => onRewind?.()} className={iconButton}>
          <Icon name="undo" size={14} />
        </button>
        <button type="button" data-testid="msg-menu" aria-label="更多消息操作" aria-haspopup="menu" aria-expanded={anchor !== null} title="更多"
          onClick={(event) => openMenu(event.currentTarget)} className={iconButton}>
          <Icon name="more" size={14} />
        </button>
      </> : null}
    </div>
  );
  return (
    <div data-find-skip="" className={`flex ${className} min-w-0 flex-col ${align === 'end' ? 'items-end' : 'items-start'}`}>
      <div data-testid="message-footer" className={`flex min-h-7 items-center gap-1 ${align === 'end' ? 'flex-row' : 'flex-row-reverse justify-end'}`}>
        {time}
        <div data-testid="message-actions" data-state={state} className={reveal}>{actions}</div>
      </div>
      {anchor ? <MessageMenu
        anchor={anchor} state={state} canCopy={canCopy} canRewind={canRewind}
        onClose={closeMenu}
        onPick={(id) => { closeMenu(id !== 'rewind'); if (id === 'copy') copyMessage(); else if (id === 'quote') onQuote?.(text); else onRewind?.(); }}
      /> : null}
      <span role="status" aria-live="polite" className="sr-only">{copy.copied ? '已复制' : copy.manualText !== null ? '没法写入剪贴板，请手动复制' : ''}</span>
      {copy.manualText !== null ? <div className="w-full min-w-0 max-w-full text-left">
        <ManualCopy text={copy.manualText} attempt={copy.attempts} testId="message-copy-manual" />
        <button type="button" aria-label="关闭手动复制" data-testid="message-copy-manual-close" className="min-h-[44px] rounded-sm text-meta text-secondary hover:text-primary focus-visible:outline-2 focus-visible:outline-ring" onClick={() => {
          run.current += 1;
          setCopy((prev) => ({ ...prev, manualText: null }));
          (touch ? trigger.current : copyButton.current)?.focus({ preventScroll: true });
        }}>关闭</button>
      </div> : null}
    </div>
  );
}
