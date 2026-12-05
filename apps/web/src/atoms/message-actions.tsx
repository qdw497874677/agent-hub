import { useEffect, useRef, useState } from 'react';
import { ManualCopy } from './copy.tsx';
import { copyText } from './clipboard.ts';
import { Icon } from './icons.tsx';
import { localTime } from '../shell/local-time.ts';
import { messageClock } from './message-times.ts';

const iconButton = 'flex size-[44px] pointer-fine:size-7 [@media(any-pointer:coarse)]:!size-[44px] items-center justify-center rounded-md text-tertiary motion-safe:transition-colors motion-safe:duration-[var(--dur-fast)] hover:bg-hover hover:text-primary focus-visible:outline-2 focus-visible:outline-ring active:scale-95';

/**
 * 消息下方的一行（照 t3code）：时间 + 操作图标。
 *
 * 桌面（细指针）：悬停或键盘聚焦到这条消息时淡入；图标是复制、引用到输入框、从这里重来，
 * 桌面只有图标（「从这里重来」是 msg-rewind），没有第二个菜单。
 * 触屏：没有悬停，操作直接常显，触区至少 44px。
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
  const copyButton = useRef<HTMLButtonElement | null>(null);
  const run = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { run.current += 1; if (timer.current) clearTimeout(timer.current); }, []);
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
  const canCopy = text.trim() !== '';
  const canQuote = canCopy && onQuote !== undefined;
  const canRewind = typeof onRewind === 'function';
  const state = copy.copied ? 'copied' : copy.manualText !== null ? 'manual' : 'idle';
  const reveal = 'pointer-fine:opacity-0 pointer-fine:group-hover/message:opacity-100 pointer-fine:group-focus-within/message:opacity-100 [@media(any-pointer:coarse)]:!opacity-100 motion-safe:transition-opacity motion-safe:duration-200';
  const time = at !== undefined && !live ? (
    <time data-testid="message-time" dateTime={new Date(at).toISOString()} title={localTime(at)} className={`shrink-0 px-1 text-meta tabular-nums text-tertiary ${reveal}`}>{messageClock(at)}</time>
  ) : null;
  const actions = (
    <div className="flex items-center gap-0.5">
      {canCopy ? <>
        <button ref={copyButton} type="button" data-testid="message-copy" data-state={state} aria-label={copy.copied ? '已复制' : '复制消息'} title={copy.copied ? '已复制' : '复制消息'} onClick={copyMessage} className={iconButton}>
          {copy.copied ? <Icon name="check" size={14} className="check-draw" /> : <Icon name="copy" size={14} />}
        </button>
        {canQuote ? <button type="button" data-testid="message-quote" aria-label="引用到输入框" title="引用到输入框" onClick={() => onQuote?.(text)} className={iconButton}>
          <Icon name="quote" size={14} />
        </button> : null}
      </> : null}
      {canRewind ? (
        <button type="button" data-testid="msg-rewind" aria-label="从这里重来" title="从这里重来" onClick={() => onRewind?.()} className={iconButton}>
          <Icon name="undo" size={14} />
        </button>
      ) : null}
    </div>
  );
  return (
    <div data-find-skip="" className={`flex ${className} min-w-0 flex-col ${align === 'end' ? 'items-end' : 'items-start'}`}>
      <div data-testid="message-footer" className={`flex min-h-7 items-center gap-1 ${align === 'end' ? 'flex-row' : 'flex-row-reverse justify-end'}`}>
        {time}
        <div data-testid="message-actions" data-state={state} className={reveal}>{actions}</div>
      </div>
      <span role="status" aria-live="polite" className="sr-only">{copy.copied ? '已复制' : copy.manualText !== null ? '没法写入剪贴板，请手动复制' : ''}</span>
      {copy.manualText !== null ? <div className="w-full min-w-0 max-w-full text-left">
        <ManualCopy text={copy.manualText} attempt={copy.attempts} testId="message-copy-manual" />
        <button type="button" aria-label="关闭手动复制" data-testid="message-copy-manual-close" className="min-h-[44px] rounded-sm text-meta text-secondary hover:text-primary focus-visible:outline-2 focus-visible:outline-ring" onClick={() => {
          run.current += 1;
          setCopy((prev) => ({ ...prev, manualText: null }));
          copyButton.current?.focus({ preventScroll: true });
        }}>关闭</button>
      </div> : null}
    </div>
  );
}
