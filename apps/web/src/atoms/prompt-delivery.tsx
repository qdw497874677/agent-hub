import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { useWorkbenchDraft } from './workbench-drafts.tsx';
import type { AttachmentInputDto, DeliveryDto, ModelSelection, PromptAckDto } from '../shell/api.ts';
import { api, RequestFailed } from '../shell/api.ts';
import { queuedDeliveryText, uncertainSending, type QueueReason } from './turn-hint.ts';
import {
  expirePending,
  ACK_TIMEOUT_MS,
  newClientMessageId,
  pendingLabel,
  pendingRequest,
  pendingRequestArgs,
  reconcilePending,
  type PendingPrompt
} from './pending-prompt.ts';
import { ACK_GRACE_MS, nextAckDelay, pendingBubbles } from './prompt-delivery.ts';

/**
 * 发送回执这一层：乐观气泡、8 秒超时、重试/放弃、和 journal 回显对账。
 *
 * 专注对话和画布卡片走同一套：卡片不该再有一份「点了禁用一下」的简化版。
 * 一条消息从头到尾只占一个位置：乐观气泡先挂在消息列表末尾，回执到了原地换行小字，
 * 进了 journal 再由那条真实消息接管——不搬到别的区块去。
 * 纯逻辑在 prompt-delivery.ts（可单测），这里只管状态和展示。
 */

/** 真正把消息发出去的那一下；clientMessageId 由 hook 生成，重试沿用同一个。 */
export interface PromptSend {
  (
    text: string,
    attachments: readonly AttachmentInputDto[],
    clientMessageId: string,
    modelSelection?: ModelSelection
  ): Promise<PromptAckDto>;
}

export interface UsePromptDeliveryOptions {
  /** Pending is scoped to this account and session; switching views preserves it. */
  readonly sessionId: string;
  /** 这条会话的对话块；带 clientMessageId 的 prompt 块出现时，对应气泡让位。 */
  readonly blocks: readonly { readonly kind: string; readonly clientMessageId?: string }[];
  readonly send: PromptSend;
}

export interface PromptDelivery {
  /** 还没写进对话的消息，按发送顺序。它们画在消息列表末尾（不是独立区块）。 */
  readonly pending: readonly PendingPrompt[];
  /** Definite rejection throws; an ambiguous outcome returns null and retains its identity. */
  readonly deliver: (text: string, attachments?: readonly AttachmentInputDto[], modelSelection?: ModelSelection) => Promise<PromptAckDto | null>;
  /** 未送达重发：沿用同一个 clientMessageId，服务端幂等，不会变成两条。 */
  readonly retry: (prompt: PendingPrompt) => Promise<PromptAckDto | null>;
  /** Only reads the journal; a missing record does not establish failure. */
  readonly check: (prompt: PendingPrompt) => Promise<boolean>;
  /** 只撤本地气泡：服务端要是其实收到了，它已经在对话里了。 */
  readonly discard: (id: string) => void;
}

export function usePromptDelivery({ sessionId, blocks, send }: UsePromptDeliveryOptions): PromptDelivery {
  const { store } = useWorkbenchDraft(sessionId);
  const pending = useSyncExternalStore(store.subscribe, () => store.getPrompts(sessionId), () => store.getPrompts(sessionId));
  const setPending = useCallback((update: (previous: readonly PendingPrompt[]) => readonly PendingPrompt[]) => store.setPrompts(sessionId, update), [store, sessionId]);
  // 调用方一般写成内联箭头函数，每次渲染都换身份；用 ref 拿最新那份，别让它触发 effect。
  const sendRef = useRef(send);
  sendRef.current = send;

  // journal 里出现同 id 的 prompt 后，乐观气泡让位给真实事件；同文的另一条不受影响。
  useEffect(() => {
    setPending((previous) => reconcilePending(previous, blocks));
  }, [blocks, setPending]);

  // 回执超时只代表结果未知，不能断言消息没有送达。
  useEffect(() => {
    const delay = nextAckDelay(pending, Date.now());
    if (delay === null) return;
    const timer = setTimeout(() => {
      setPending((previous) => expirePending(previous, Date.now()));
    }, delay + ACK_GRACE_MS);
    return () => clearTimeout(timer);
  }, [pending, setPending]);

  const deliver = useCallback(
    async (text: string, attachments: readonly AttachmentInputDto[] = [], modelSelection?: ModelSelection): Promise<PromptAckDto | null> => {
      const id = newClientMessageId();
      const prompt = pendingRequest(id, text, attachments, modelSelection, Date.now());
      setPending((previous) => [...previous, prompt]);
      try {
        const ack = checkedAck(await withAckTimeout(sendRef.current(...pendingRequestArgs(prompt))));
        setPending((previous) =>
          previous.map((item) => (item.id === id ? { ...item, state: ack.state, seq: ack.seq } : item))
        );
        return ack;
      } catch (failure) {
        if (definitelyRejected(failure)) {
          setPending((previous) => previous.filter((item) => item.id !== id));
          throw failure;
        }
        setPending((previous) => previous.map((item) => item.id === id ? { ...item, state: 'unknown' } : item));
        return null;
      }
    },
    [setPending]
  );

  const check = useCallback(async (prompt: PendingPrompt): Promise<boolean> => {
    const events = await api.events(sessionId);
    const found = events.some(({ event }) => event.kind === 'prompt' && event.clientMessageId === prompt.id);
    if (found) setPending((previous) => previous.map((item) => item.id === prompt.id ? { ...item, state: 'unknown', checkedFound: true } : item));
    return found;
  }, [sessionId, setPending]);

  const retry = useCallback(async (prompt: PendingPrompt): Promise<PromptAckDto | null> => {
    setPending((previous) =>
      previous.map((item) =>
        item.id === prompt.id ? { ...item, state: 'sending', sentAt: Date.now() } : item
      )
    );
    try {
      // 查询失败不能推断不存在；只有确认 journal 中没有才允许显式重试。
      if (await check(prompt)) return null;
      if (prompt.recovered) throw new Error('记录中暂未找到这条消息；刷新后未保存原文，无法重试。请确认后另发。');
      const ack = checkedAck(await withAckTimeout(sendRef.current(...pendingRequestArgs(prompt))));
      setPending((previous) =>
        previous.map((item) => (item.id === prompt.id ? { ...item, state: ack.state, seq: ack.seq } : item))
      );
      return ack;
    } catch (failure) {
      setPending((previous) => previous.map((item) => item.id === prompt.id ? { ...item, state: 'unknown' } : item));
      throw failure;
    }
  }, [check, setPending]);

  const discard = useCallback((id: string) => {
    setPending((previous) => previous.filter((item) => item.id !== id));
  }, [setPending]);

  // 同 id 的 prompt 已经在 journal 里了：这一帧就别画气泡。只靠上面的 effect 对账，
  // 会多出一帧「气泡和真实消息同时在」，看着像闪了一下。
  return { pending: reconcilePending(pending, blocks), deliver, check, retry, discard };
}

/** HTTP 4xx is a rejection; transport, malformed success and server errors are uncertain. */
export function definitelyRejected(error: unknown): boolean {
  return error instanceof RequestFailed && error.status >= 400 && error.status < 500 && error.status !== 408;
}

function checkedAck(value: PromptAckDto): PromptAckDto {
  if (!value || value.ok !== true || !Number.isInteger(value.seq) ||
      (value.state !== 'queued' && value.state !== 'sending') ||
      !(typeof value.deliveryId === 'string' || value.deliveryId === null) ||
      !Number.isInteger(value.turn) || value.turn < 0) throw new Error('无效的发送回执');
  return value;
}

async function withAckTimeout(request: Promise<PromptAckDto>): Promise<PromptAckDto> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([request, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('发送回执超时')), ACK_TIMEOUT_MS);
    })]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export interface PendingPromptsProps {
  readonly pending: readonly PendingPrompt[];
  /** 不提供 Session 重发能力时仍可核对结果或移除本地提示。 */
  readonly onRetry?: ((prompt: PendingPrompt) => void) | undefined;
  readonly onCheck: (prompt: PendingPrompt) => Promise<boolean>;
  readonly onDiscard: (id: string) => void;
  /** 气泡本体由调用方画：专注对话用完整 ChatBlock，卡片用一行省略的气泡。 */
  readonly renderPrompt: (prompt: PendingPrompt, index: number, seq: number) => ReactNode;
  /** 同一页有多条会话时用前缀分开（卡片用 `card-`）。 */
  readonly testIdPrefix?: string;
  /** 卡片上收紧：单行、小间距。 */
  readonly compact?: boolean;
  /**
   * 调用方控制间距：要贴在同一份消息列表里，就得和列表用同一个 gap。
   * 传了就以它为准（不再叠默认 gap，Tailwind 的同类工具类谁排在后面谁赢，不能靠拼接顺序）。
   */
  readonly className?: string;
  /**
   * 窄屏：已在本地发出去、还没写进对话的那条，状态由对话末尾的 turn-hint 统一说，
   * 这里就不再重复一行。未送达（带重试/放弃）永远保留：那是要人动手的。
   */
  readonly quiet?: boolean;
  /** 服务端送达记录已经接管该气泡时，不重复本地状态。 */
  readonly hasDelivery?: (prompt: PendingPrompt) => boolean;
  readonly deliveries?: ReadonlyMap<number, DeliveryDto>;
  readonly uncertainDeliveryIds?: readonly string[];
  readonly queueReason?: QueueReason | undefined;
}

/**
 * 「还没写进对话的消息」。它不是一个独立的区块，而是消息列表末尾的正常气泡：
 * 里面的人马上会变成 journal 里的那条 prompt，所以这里只补一行状态字，不换外壳、不换位置。
 */
export function PendingPrompts({
  pending,
  onRetry,
  onCheck,
  onDiscard,
  renderPrompt,
  testIdPrefix = '',
  compact = false,
  className = '',
  quiet = false,
  hasDelivery,
  deliveries,
  uncertainDeliveryIds = [],
  queueReason
}: PendingPromptsProps) {
  if (pending.length === 0) return null;
  return (
    <section
      aria-label="还没写进对话的消息"
      aria-live="polite"
      data-testid={`${testIdPrefix}pending-prompts`}
      className={`flex min-w-0 flex-col ${className || (compact ? 'gap-1.5' : 'gap-3')}`}
    >
      {pendingBubbles(pending).map(({ prompt, seq }, index) => (
        <div
          key={prompt.id}
          data-testid={`${testIdPrefix}pending-msg`}
          data-state={prompt.state}
          className={`flex min-w-0 flex-col ${compact ? 'gap-0.5' : 'gap-1.5'}`}
        >
          {renderPrompt(prompt, index, seq)}
          <PendingStateLine
            prompt={prompt}
            onRetry={onRetry}
            onCheck={onCheck}
            onDiscard={onDiscard}
            testIdPrefix={testIdPrefix}
            quiet={(quiet && index === pending.length - 1) || (hasDelivery?.(prompt) ?? false)}
            label={prompt.state === 'queued' ? (() => {
              const current = prompt.seq === undefined ? undefined : deliveries?.get(prompt.seq);
              if (current?.state === 'sending') return uncertainSending(current, uncertainDeliveryIds) ? '暂未确认这一轮的结果' : '发送中…';
              return queuedDeliveryText(prompt.seq, deliveries?.values() ?? [], uncertainDeliveryIds, queueReason);
            })() : undefined}
          />
        </div>
      ))}
    </section>
  );
}

/**
 * 气泡下面那行 11px 的小字。和 journal 里真实消息的送达说明同一套写法
 * （右对齐、`text-meta`、`data-state`），所以气泡从「正在发送」变成「排队中」只是换字，不换形。
 */
function PendingStateLine({
  prompt,
  onRetry,
  onCheck,
  onDiscard,
  testIdPrefix,
  quiet,
  label
}: {
  readonly prompt: PendingPrompt;
  readonly onRetry: ((prompt: PendingPrompt) => void) | undefined;
  readonly onCheck: (prompt: PendingPrompt) => Promise<boolean>;
  readonly onDiscard: (id: string) => void;
  readonly testIdPrefix: string;
  readonly quiet: boolean;
  readonly label?: string | undefined;
}) {
  const [checking, setChecking] = useState(false);
  const [checkMessage, setCheckMessage] = useState('');
  async function checkResult() {
    setChecking(true);
    setCheckMessage('');
    try {
      if (await onCheck(prompt)) {
        setCheckMessage('已在会话记录中找到这条消息。');
      } else setCheckMessage('记录中暂未看到这条消息，送达结果仍未确认。');
    } catch {
      setCheckMessage('查询失败，送达结果仍未确认。');
    } finally {
      setChecking(false);
    }
  }
  if (prompt.state === 'unknown') {
    return (
      <div
        className="flex max-w-[85%] flex-wrap items-center justify-end gap-1 self-end text-meta text-tertiary"
        data-testid={`${testIdPrefix}pending-unknown`}
        data-state="unknown"
      >
        <span className="w-full text-right text-rust">{prompt.checkedFound ? '已在会话记录中找到这条消息，正在等待对话同步。' : prompt.recovered ? '刷新前的消息送达未确认；内容未保存，请先查询记录。' : onRetry ? '未收到回执，送达未确认。重试前先查询记录，再沿用同一消息 ID；仅移除本地提示不会取消消息。' : '未收到回执，送达未确认。可以核对发送结果；移除本地提示不会取消消息。'}</span>
        {checkMessage && !prompt.checkedFound ? <span role="status" className="w-full text-right">{checkMessage}</span> : null}
        <button
          type="button"
          data-testid={`${testIdPrefix}pending-check`}
          disabled={checking}
          onClick={() => void checkResult()}
          className="inline-flex min-h-8 items-center rounded-sm border border-hair px-2.5 text-meta text-secondary hover:border-strong hover:text-primary active:bg-card [@media(pointer:coarse)]:min-h-[44px] [@media(pointer:coarse)]:min-w-[44px]"
        >
          {checking ? '正在核对…' : '核对发送结果'}
        </button>
        {onRetry && !prompt.recovered && !prompt.checkedFound ? <button
          type="button"
          data-testid={`${testIdPrefix}pending-retry`}
          onClick={() => onRetry(prompt)}
          disabled={checking}
          className="inline-flex min-h-8 items-center rounded-sm border border-hair px-2.5 text-meta text-secondary hover:border-strong hover:text-primary active:bg-card [@media(pointer:coarse)]:min-h-[44px] [@media(pointer:coarse)]:min-w-[44px]"
        >
          重试
        </button> : null}
        <button
          type="button"
          data-testid={`${testIdPrefix}pending-discard`}
          onClick={() => onDiscard(prompt.id)}
          className="inline-flex min-h-8 items-center rounded-sm px-2.5 text-meta text-tertiary hover:text-primary active:bg-card [@media(pointer:coarse)]:min-h-[44px] [@media(pointer:coarse)]:min-w-[44px]"
        >
          移除本地提示
        </button>
      </div>
    );
  }
  // 窄屏只留一条进度：这条已经在发、还没有结果，等 turn-hint 那一行说。
  if (quiet) return null;
  return (
    <p
      className="max-w-[85%] self-end truncate text-right text-meta text-tertiary transition-opacity duration-150"
      data-testid={`${testIdPrefix}pending-state`}
      data-state={prompt.state}
    >
      {label ?? pendingLabel(prompt.state)}
    </p>
  );
}
