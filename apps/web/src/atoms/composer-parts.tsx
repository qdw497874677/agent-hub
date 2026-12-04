import { Icon } from './icons.tsx';

/**
 * 右侧同一个按钮在发送和中断间切换。排队发送是独立操作，只在这一轮还在跑且能发送时显示。
 */
export function ActionDot({
  running,
  canInterrupt = true,
  canSend,
  onSend,
  onInterrupt,
  offline = false,
  size
}: {
  running: boolean;
  canInterrupt?: boolean;
  canSend: boolean;
  onSend: () => void;
  onInterrupt: () => void;
  offline?: boolean;
  size: 'sm' | 'md';
}) {
  const box = size === 'sm' ? 'size-[44px] md:size-6' : 'size-[44px] md:size-7';
  const icon = size === 'sm' ? 13 : 15;
  const label = running ? '中断' : offline ? '加入队列' : '发送';
  const iconSlot = 'col-start-1 row-start-1 motion-safe:transition-opacity motion-safe:duration-[var(--dur-fast)]';
  return (
    <span className="flex shrink-0 items-center gap-1.5">
      {running && canSend ? (
        <button
          type="button"
          aria-label={offline ? '加入队列' : '排队发送'}
          className={`grid ${box} shrink-0 place-items-center rounded-full border border-strong text-primary hover:bg-hover motion-safe:transition-[background-color,scale] motion-safe:duration-[var(--dur-fast)] motion-safe:active:scale-90`}
          title="排队发送：先交给服务器等待投递（⌘↵）"
          onClick={onSend}
        >
          <Icon name="queue" size={icon} />
        </button>
      ) : null}
      {(!running || canInterrupt) ? <button
        type="button"
        data-testid="composer-primary-action"
        aria-label={label}
        className={`grid ${box} shrink-0 place-items-center rounded-full border motion-safe:transition-[color,background-color,border-color,scale] motion-safe:duration-[var(--dur-fast)] motion-safe:active:scale-90 ${
          running
            ? 'border-danger/70 text-danger hover:bg-danger/15'
            : 'border-transparent bg-brand text-brand-fg shadow-xs hover:bg-brand/90 disabled:bg-brand/40 disabled:text-brand-fg/70'
        }`}
        title={running ? label : `${label}（⌘↵）`}
        disabled={!running && !canSend}
        onClick={running ? onInterrupt : onSend}
      >
        <Icon name="arrow-up" size={icon} className={`${iconSlot} ${running ? 'opacity-0' : 'opacity-100'}`} />
        <Icon name="stop" size={icon - 2} className={`${iconSlot} ${running ? 'opacity-100' : 'opacity-0'}`} />
      </button> : null}
    </span>
  );
}

/** 机器离线时压在输入框上方的一行：说清楚为什么发不了，而不是让圆点默默变灰。 */
export function OfflineNotice({ text, compact = false }: { text: string | null; compact?: boolean }) {
  if (text === null) return null;
  return (
    <p role="status" className={`mb-1 flex items-center gap-1.5 text-meta text-rust ${compact ? 'truncate' : ''}`} title={text}>
      <span aria-hidden className="block size-[7px] shrink-0 rounded-full bg-rust" />
      <span className={compact ? 'truncate' : ''}>{text}</span>
    </p>
  );
}
