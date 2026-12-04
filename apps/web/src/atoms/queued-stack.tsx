import { useEffect, useRef, useState } from 'react';

/** 输入框上方的一张排队卡片：还没发出去的那条消息（state=queued、attempt=0）。 */
export interface QueuedItem {
  readonly id: string;
  readonly seq: number;
  readonly text: string;
  readonly attachments: number;
}

/** 折叠条上的说明：沿用气泡下那句排队原因（turn-hint 的 queuedDeliveryText），去掉「已排队 · 」前缀。 */
export function queuedStackNote(headText: string, running: boolean): string {
  if (headText === '已排队 · 前面还有消息') return running ? '这一轮结束后按顺序发送' : '按顺序发送';
  if (headText.startsWith('已排队 · ')) return headText.slice('已排队 · '.length);
  return running ? '这一轮结束后按顺序发送' : '马上发送';
}

/** 二次确认窗口：「中断并发送」点一下变「确定中断？」，这段时间里再点才算数。 */
export const PROMOTE_CONFIRM_MS = 3_000;

/**
 * 排队中的消息（设计 01，参照 t3code 的 QueuedRunsControl）：放在输入框正上方，时间线里不再画。
 *
 * 每张卡片：改（原文进输入框，保存时原位替换）、✕（撤回）；队首在有回合在跑时多一个「中断并发送」。
 * ACP 不能往进行中的回合里追加，所以它的语义是「中断当前回合，然后马上发这条」，文案照直说。
 * 手机上默认收起，只留「排队中 N 条 ›」。
 */
export function QueuedStack({
  items,
  editingId,
  running,
  note,
  narrow,
  onEdit,
  onRemove,
  onPromote,
  onRetry
}: {
  items: readonly QueuedItem[];
  editingId: string | null;
  running: boolean;
  /** 折叠条上的一句：这一摞什么时候发（这一轮结束后 / 等待机器上线 …）。 */
  note: string;
  narrow: boolean;
  onEdit: (item: QueuedItem) => void;
  onRemove: (item: QueuedItem) => Promise<void>;
  onPromote: (item: QueuedItem) => Promise<void>;
  /** 运行时启动失败时给队首一个「立即重试」（原来在气泡下面那行里）；不传就不显示。 */
  onRetry?: ((item: QueuedItem) => Promise<void>) | undefined;
}) {
  const [open, setOpen] = useState(!narrow);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);
  // 正在改的那条总要看得见
  useEffect(() => { if (editingId !== null) setOpen(true); }, [editingId]);
  if (items.length === 0) return null;

  const act = async (id: string, run: () => Promise<void>) => {
    setBusy(id);
    setError(null);
    try {
      await run();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy(null);
    }
  };
  const promote = (item: QueuedItem) => {
    if (confirming !== item.id) {
      setConfirming(item.id);
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(() => setConfirming(null), PROMOTE_CONFIRM_MS);
      return;
    }
    if (timer.current) clearTimeout(timer.current);
    setConfirming(null);
    void act(item.id, () => onPromote(item));
  };
  const button = 'inline-flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-control border px-2.5 text-meta disabled:opacity-50 md:min-h-7 md:min-w-7';

  return (
    <section data-testid="queued-stack" aria-label="排队中的消息" className="mb-2 flex flex-col gap-1.5">
      <button
        type="button"
        data-testid="queued-stack-toggle"
        aria-expanded={open}
        className="flex min-h-[44px] w-full items-center gap-2 rounded-lg border border-hair bg-panel px-3 text-left text-meta md:min-h-8"
        onClick={() => setOpen((value) => !value)}
      >
        <span className="font-medium text-primary">排队中 {items.length} 条</span>
        {open || !narrow ? <span data-testid="queued-stack-note" className="min-w-0 truncate text-tertiary">· {note}</span> : null}
        <span className="ml-auto shrink-0 text-tertiary">{open ? '收起' : narrow ? '›' : '展开'}</span>
      </button>
      {open ? (
        <ol className="flex max-h-[min(40vh,10.5rem)] flex-col gap-1.5 overflow-y-auto md:max-h-[9.5rem]">
          {items.map((item, index) => {
            const editing = item.id === editingId;
            return (
              <li
                key={item.id}
                data-testid="queued-item"
                data-delivery-id={item.id}
                data-editing={editing ? 'true' : undefined}
                className={`flex min-w-0 items-center gap-2 rounded-lg border bg-card px-3 py-1.5 ${editing ? 'border-ring' : 'border-hair'}`}
              >
                <span className="shrink-0 text-meta tabular-nums text-tertiary">{index + 1}</span>
                <span className="min-w-0 flex-1 text-sub text-primary">
                  <span className="line-clamp-2 break-words">{item.text || '（只有附件）'}</span>
                  {item.attachments > 0 || editing ? (
                    <span className="text-meta text-tertiary">
                      {item.attachments > 0 ? `${item.attachments} 个附件` : ''}
                      {item.attachments > 0 && editing ? ' · ' : ''}
                      {editing ? <em>编辑中</em> : null}
                    </span>
                  ) : null}
                </span>
                {!editing ? (
                  <button type="button" data-testid="queued-edit" className={`${button} border-hair text-secondary hover:bg-hover`} disabled={busy !== null} onClick={() => onEdit(item)}>改</button>
                ) : null}
                {index === 0 && onRetry && !editing ? (
                  <button type="button" data-testid="queued-retry" className={`${button} border-hair text-secondary hover:bg-hover`} disabled={busy !== null} onClick={() => void act(item.id, () => onRetry(item))}>立即重试</button>
                ) : null}
                {index === 0 && running && !editing ? (
                  <button
                    type="button"
                    data-testid="queued-promote"
                    data-confirming={confirming === item.id ? 'true' : undefined}
                    title="中断当前这一轮，然后马上发这条"
                    className={`${button} border-rust/50 text-rust hover:bg-rust/10`}
                    disabled={busy !== null}
                    onClick={() => promote(item)}
                  >
                    {busy === item.id ? '中断中…' : confirming === item.id ? '确定中断？' : '中断并发送'}
                  </button>
                ) : null}
                <button
                  type="button"
                  data-testid="queued-remove"
                  aria-label={`撤回第 ${index + 1} 条排队消息`}
                  className={`${button} border-hair text-tertiary hover:bg-hover hover:text-primary`}
                  disabled={busy !== null}
                  onClick={() => void act(item.id, () => onRemove(item))}
                >
                  ✕
                </button>
              </li>
            );
          })}
        </ol>
      ) : null}
      {error ? <p role="alert" className="text-meta text-rust">{error}</p> : null}
    </section>
  );
}
