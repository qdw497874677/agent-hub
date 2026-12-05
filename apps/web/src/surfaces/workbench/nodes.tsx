import { modelLabel } from '../../atoms/model-label.ts';
import type { ModelSelection } from '../../shell/api/sessions.ts';
import { AuthorTag } from '../../atoms/author.tsx';
import { projectMessage } from '../../atoms/message-provenance.ts';
import { ProvenanceView } from '../../atoms/message-provenance-view.tsx';
import { Handle, NodeResizeControl, Position, type NodeProps, type Node } from '@xyflow/react';
import { useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { createPortal } from 'react-dom';
import { previewsApi, sessionStartupApi, type AttachmentInputDto, type PreviewLinkDto, type PromptAckDto, type SessionDto, type TaskDto, type WorkerInfoDto } from '../../shell/api.ts';
import { sessionKeys } from '../../shell/query-keys.ts';
import { previewUrlFor } from '../../atoms/preview-links.ts';
import { WorkerChip } from '../../shell/workers.tsx';
import { ResourceBadge, SessionUsage } from '../../shell/resources.tsx';
import { useBackgroundActivity } from '../../atoms/use-background-activity.ts';
import { PinnedMark } from '../../atoms/pinned-mark.tsx';
import { CardComposer } from './card-composer.tsx';
import { OptionControls, OptionFeedbackNotice } from '../../atoms/options.tsx';
import { HandoffGate } from '../../atoms/agent-handoff.tsx';
import { useSessionOptions } from '../../atoms/session-options.tsx';
import { PHASE_DOT, phaseLabel, phaseTone, sessionPhase, type SessionPhase } from './session-status.ts';
import {
  cardBlocks,
  multipleAuthors,
  waitingForReply,
  subagentStepCount,
  type LiveSession
} from '../../atoms/live.ts';
import type { PendingPrompt } from '../../atoms/pending-prompt.ts';
import { heldPromptSeqs, markQueued } from '../../atoms/prompt-delivery.ts';
import { PendingPrompts, usePromptDelivery } from '../../atoms/prompt-delivery.tsx';
import { useDeliveries } from '../../atoms/delivery-note.tsx';
import { turnHint, turnHintPlacement, uncertainSending, uncertainTurnDeliveryIds, stallNoticeText, neutralizeUncertainStops } from '../../atoms/turn-hint.ts';
import { turnProgress, latestPromptSeq } from '../../atoms/turn-progress.ts';
import { TurnActivity } from '../../atoms/turn-activity.tsx';
import { UncertainTurnNotice } from '../../atoms/uncertain-turn-notice.tsx';
import { NEXT_STATUS } from './task-status.ts';
import { TaskBadge } from './task-detail.tsx';
import { useStickToBottom } from '../../atoms/use-stick-to-bottom.ts';
import { ScrollToEnd } from '../../atoms/scroll-to-end.tsx';
import { LogMarkdown } from '../../atoms/log-markdown.tsx';
import { StoppedDivider } from '../../atoms/chat-blocks.tsx';
import { toolDisplayName } from '../../atoms/tool-rows.ts';
import { CARD_LIMITS, type CardKind, type Size } from './card-size.ts';

/** 卡片里的 markdown：首尾段贴边；代码块收矮一点，长代码在卡片里自己横向滚。 */
const CARD_MD = '[&>*:first-child]:mt-0 [&>*:last-child]:mb-0 [&_pre]:max-h-40 [&_pre]:overflow-auto';

/** 两种卡片共有：拖过的尺寸（没有 = 宽度默认、高度随内容），以及拖完后的回调。 */
type Resizable = {
  size: Size | undefined;
  onResized: (box: Size & { x: number; y: number }) => void;
};

export type TaskNode = Node<
  {
    task: TaskDto;
    sessionCount: number;
    onStatus: (status: TaskDto['status']) => void;
    /** 打开任务详情（状态、当前进展、工作日志）。 */
    onDetail: () => void;
    /** 开一条新会话（领域里叫派生：会话是从任务派生出来的）。 */
    onDerive: () => void;
  } & Resizable,
  'task'
>;
export type SessionNode = Node<
  {
    session: SessionDto;
    live: LiveSession | undefined;
    agentLabel: string;
    /** 这条会话所属项目：会话内模型清单要按它查 hub 提供商。 */
    projectId: string;
    /** 多台 Worker 时才有：会话跑在哪台。 */
    worker?: WorkerInfoDto | undefined;
    /** 会话所在机器是否在线；undefined = 机器列表还没到，先不拦。 */
    online?: boolean | undefined;
    /** 会话所在机器的资源（单机也有），用来显示这条会话的用量。 */
    resources?: WorkerInfoDto['resources'];
    /** 「机器 · 工作目录 · 分支」（§4，卡片上）；老会话没有工作目录时不显示。 */
    place?: { readonly machine: string; readonly workspace: string; readonly path: string; readonly branch: string | null; readonly kept: string | null } | undefined;
    onOpen: () => void;
    /** 在画布里展开成窗口（双击卡片、⤢、右键）。 */
    onExpand: () => void;
    /** 已经展开成窗口了：卡上标一下。 */
    expanded: boolean;
    /** 卡片上就地说话：不必先打开专注对话。 */
    draft: string;
    onDraftChange: (text: string) => void;
    /** 回执是 202（可能只是排队）；带 clientMessageId 才能和 journal 里的那条对上。 */
    onSend: (
      text: string,
      clientMessageId: string,
      attachments?: readonly AttachmentInputDto[],
      modelSelection?: ModelSelection
    ) => Promise<PromptAckDto>;
    /** 发完这一句之后，在同一张画布上再开一张卡（沿用「新建会话」那条路，不另写一套派生）。没有归属任务的会话不提供这条动作。 */
    onSendAndNew?: () => void;
    onInterrupt: () => Promise<void>;
    onChangeOption: (optionId: string, value: string | boolean) => Promise<void>;
  } & Resizable,
  'session'
>;


/**
 * React Flow 自带的缩放把手，只在选中时出现，免得平时挡住卡片上的按钮。
 * 触屏上把手放大到手指点得中（styles.css 的 pointer: coarse 规则）。
 */
function CardResizer({ kind, selected, onResized }: { kind: CardKind; selected: boolean; onResized: Resizable['onResized'] }) {
  const limits = CARD_LIMITS[kind];
  return (
    // 只留右下角一个缩放把手：四边/四角的把手（尤其触屏放大后）会盖住顶栏的拖动区，选中后一拖就变成了缩放。
    selected ? (
      <NodeResizeControl
        position="bottom-right"
        minWidth={limits.minWidth}
        minHeight={limits.minHeight}
        maxWidth={limits.maxWidth}
        maxHeight={limits.maxHeight}
        color="var(--color-ring)"
        className="card-resize-handle"
        onResizeEnd={(_, box) => onResized(box)}
      />
    ) : null
  );
}

function BlockView({
  block,
  sessionId,
  showAuthor,
  queued = false,
  uncertain = false
}: {
  block: LiveSession['blocks'][number];
  sessionId: string;
  showAuthor: boolean;
  /** 这条用户消息还在等（排队 / 发送中 / 未送达）：淡一点，并在右下角点一个小圆点。 */
  queued?: boolean;
  uncertain?: boolean;
}) {
  if (block.kind === 'thinking') return null;
  if (block.kind === 'prompt') {
    // 和对话页一样：用户的话靠右的气泡，卡片上收紧一点。附件只列名字。
    const names = block.attachments.map((item) => (item.kind === 'mention' ? `@${item.path}` : item.name));
    const provenance = projectMessage(block);
    return (
      <div className="flex flex-col items-end gap-0.5" data-testid="card-msg-user">
        {showAuthor && provenance.kind === 'ordinary' ? <AuthorTag author={block.author} size="sm" /> : null}
        {provenance.kind !== 'ordinary' ? <ProvenanceView text={block.text} author={block.author} messageSource={block.messageSource} sessionId={sessionId} compact /> : block.text !== '' ? (
          <p
            className={`max-w-[85%] whitespace-pre-wrap rounded-md rounded-br-sm bg-card-raised px-2 py-1 text-meta text-primary transition-opacity duration-150 ${
              queued ? 'opacity-70' : ''
            }`}
          >
            {block.text}
          </p>
        ) : null}
        {names.length > 0 ? <p className="max-w-[85%] truncate font-mono text-meta text-tertiary">{names.join(' · ')}</p> : null}
        {uncertain ? <p className="text-meta text-ochre" data-testid="card-delivery-uncertain">暂未确认这一轮的结果</p> : queued ? <CardQueuedDot /> : null}
      </div>
    );
  }
  if (block.kind === 'unknown') {
    return (
      <p role="status" data-testid="card-msg-unknown" className="whitespace-pre-wrap border-l-2 border-ochre bg-ochre/10 px-2 py-1 text-meta text-ochre">
        这一轮结果待确认。先核对工作目录和会话记录，再决定下一步。
      </p>
    );
  }
  if (block.kind === 'error') {
    return (
      <p role="alert" className="whitespace-pre-wrap border-l-2 border-rust bg-rust/10 px-2 py-1 text-meta text-rust">
        {block.text}
      </p>
    );
  }
  if (block.kind === 'stopped') return <StoppedDivider text={block.text} compact />;
  if (block.kind === 'compaction') return <p role="status" className="text-center text-meta text-tertiary">{block.text}</p>;
  if (block.kind === 'stall') {
    return (
      <p role="status" className="border-l border-rust pl-2 text-meta text-rust">
        {stallNoticeText(block.text)}
      </p>
    );
  }
  if (block.kind === 'text') {
    // 和专注对话同一个渲染器（不渲染原始 HTML、不加载图片、链接新窗口）：同一段回复两处长得一样，
    // 卡片上不再露出 `**`、反引号这些原始符号。首尾段贴边，卡片里不忽高忽低。
    return <LogMarkdown body={block.text} className={`text-body text-primary/90 ${CARD_MD}`} />;
  }
  if (block.kind === 'tool') {
    const mark = block.result === null ? '⋯' : block.result.ok ? '✓' : '✗';
    const spent = block.result === null ? '' : ` · ${block.result.durationMs}ms`;
    return (
      <div className="flex items-baseline gap-2 border-l border-hair pl-2 text-meta text-secondary">
        <span className="text-tertiary">{mark}</span>
        <span className="shrink-0 text-sage" title={block.name}>{toolDisplayName(block.name)}</span>
        <span className="truncate opacity-60">{block.input.slice(0, 80)}</span>
        <span className="text-tertiary">{spent}</span>
      </div>
    );
  }
  if (block.kind === 'subagent') {
    const status = block.status === 'running' ? '运行中' : block.status === 'failed' ? '失败' : block.status === 'cancelled' ? '已取消' : '完成';
    return (
      <p className={`flex items-baseline gap-2 border-l pl-2 text-meta ${block.status === 'failed' ? 'border-rust text-rust' : 'border-hair text-secondary'}`} data-testid="card-subagent">
        <span className={block.status === 'running' ? 'text-live' : 'text-tertiary'}>◈</span>
        <span className="font-mono text-sage">{block.agent ?? '子代理'}</span>
        <span className="truncate opacity-70">{block.title ?? ''}</span>
        <span className="ml-auto shrink-0 text-tertiary">{status} · {subagentStepCount(block)} 步</span>
      </p>
    );
  }
  if (block.kind === 'approval') {
    // 卡片上只提醒；允许 / 拒绝在打开的对话里点（按钮够大，手机也点得准）
    return (
      <p role="status" className="truncate border-l border-ochre pl-2 text-meta text-ochre" data-testid="card-approval">
        {block.resolved ? (block.resolved.decision === 'allow' ? '已允许：' : '已拒绝：') : '等你批准：'}
        <span className="font-mono">{block.title.slice(0, 80)}</span>
      </p>
    );
  }
  return (
    <div className="flex items-baseline gap-2 text-meta">
      <span className="text-tertiary">◆</span>
      <span className="truncate font-mono text-secondary">{block.path.split('/').pop()}</span>
      <span className="text-tertiary">{block.bytes > 0 ? `${Math.round(block.bytes / 1024)}K` : ''}</span>
    </div>
  );
}

/** 卡片太窄，写不下「排队中」三个字：右下角一个小圆点，点上去（title）才说明白。 */
function CardQueuedDot() {
  return (
    <span
      data-testid="card-msg-queued"
      data-state="queued"
      title="排队中 · 还没轮到它"
      className="flex items-center justify-end gap-1 pr-0.5"
    >
      <span aria-hidden className="block size-1.5 rounded-full bg-tertiary" />
      <span className="sr-only">排队中</span>
    </span>
  );
}

/** 卡片上的单行气泡：一条消息只占一行，长了省略；完整内容在打开的对话里看。 */
function CardPromptBubble({
  text,
  count = 0,
  testId,
  queued = false
}: {
  text: string;
  count?: number;
  testId: string;
  /** 还在等的那条：淡一点，位置不变。 */
  queued?: boolean;
}) {
  const label = text !== '' ? text : count > 0 ? `${count} 个附件` : '（空消息）';
  return (
    <div className="flex justify-end" data-testid={testId}>
      <p
        title={text !== '' ? text : undefined}
        className={`max-w-[85%] truncate rounded-md rounded-br-sm bg-card-raised px-2 py-1 text-meta text-primary transition-opacity duration-150 ${
          queued ? 'opacity-70' : ''
        }`}
      >
        {label}
      </p>
    </div>
  );
}

export function SessionCard({ data, selected }: NodeProps<SessionNode>) {
  const { session, live, agentLabel, worker, resources, place, projectId, onOpen, onExpand, expanded, draft, onDraftChange, onSend, onSendAndNew, onInterrupt, onChangeOption, size, onResized } =
    data;
  // 卡片上的模型清单同样要补上 hub 提供商的模型（见 atoms/session-options.tsx）。
  const sessionOptions = useSessionOptions(session.optionSpec, projectId, session.workerId, session.agentId);
  // 每张卡自己的发送状态：一张卡在等响应，不该让整块画布跟着变灰。
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function run(action: () => Promise<void>): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (failure) {
      setError((failure as Error).message);
    } finally {
      setBusy(false);
    }
  }
  const status = live?.status ?? session.status;
  const phase = sessionPhase({ status, settledAt: session.settledAt, lastSeq: live?.lastSeq ?? session.lastSeq });
  const settled = phase === 'settled';
  const failed = status === 'failed' || status === 'interrupted';
  const failureReason = failed ? (live?.reason ?? null) : null;
  const blocks = live?.blocks ?? [];
  // 回合结束、后台还在跑（会话保活）：状态徽标说的是「完成」，这里只补一个安静的小点。
  const background = useBackgroundActivity(session.id, blocks, status, live?.lastSeq ?? session.lastSeq);
  const showAuthor = multipleAuthors(blocks);
  const dimmed = status === 'stopped';
  const { nearEnd, ref: scroller, scrollToEnd } = useStickToBottom<HTMLDivElement>(session.id);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);

  /**
   * 卡片上的「预览」入口（docs/design/preview.md §10）：只在会话有能打开的链接时出现。
   * 列表和预览页签共用同一份缓存（`sessionKeys.previews`），那边增删会一起失效；
   * 30 秒内不重复问——画布上几十张卡同时拉一次就够了。
   */
  const previews = useQuery({
    queryKey: sessionKeys.previews(session.id),
    queryFn: () => previewsApi.list(session.id),
    staleTime: 30_000
  });
  const readyPreviews = (previews.data ?? []).filter((link) => link.state === 'ready');
  const onlyPreview = readyPreviews.length === 1 ? (readyPreviews[0] ?? null) : null;
  const [previewMenu, setPreviewMenu] = useState<{ x: number; y: number } | null>(null);
  const previewButtonRef = useRef<HTMLButtonElement | null>(null);

  // 菜单开着时 Esc 收起，焦点回到「预览」按钮：和会话页里的分享面板一个规矩。
  useEffect(() => {
    if (!previewMenu) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      setPreviewMenu(null);
      previewButtonRef.current?.focus();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [previewMenu]);

  const openPreview = (link: PreviewLinkDto) => {
    window.open(previewUrlFor(window.location, link.hubPort), '_blank', 'noopener');
  };

  // 发出去的反馈和专注对话是同一份实现：乐观气泡、8 秒未送达重试/放弃、和 journal 回显对账。
  const deliveriesBySeq = useDeliveries(session.id, live?.lastSeq ?? session.lastSeq);
  const delivery = usePromptDelivery({
    sessionId: session.id,
    blocks,
    send: (text, attachments, clientMessageId, modelSelection) => onSend(text, clientMessageId, attachments, modelSelection)
  });
  // 卡片仅在有本地待回显消息时核对启动状态；未知机器不能推断成离线。
  const startupQuery = useQuery({
    queryKey: ['session-startup', session.id],
    queryFn: () => sessionStartupApi.get(session.id),
    enabled: delivery.pending.length > 0,
    retry: false,
    refetchInterval: delivery.pending.length > 0 ? 2_000 : false,
    refetchIntervalInBackground: false
  });
  const startupState = startupQuery.isError || !startupQuery.isFetchedAfterMount ? undefined : startupQuery.data?.state;
  const queueReason = startupState === 'offline' ? 'offline' : startupState === 'starting' ? 'starting' : startupState === 'failed' || startupState === 'upgrade_required' ? 'blocked' : undefined;
  // 排队 / 发送中 / 未送达的用户消息只在原处淡一点、多一个圆点，不搬家：
  // 以前它们被抽到 composer 上方的独立区块，一条消息会来回跳三次。
  const held = heldPromptSeqs(deliveriesBySeq);
  const uncertainDeliveryIds = uncertainTurnDeliveryIds(status, deliveriesBySeq.values(), live?.uncertainDeliveryIds);
  const uncertainTurn = uncertainDeliveryIds.length > 0;
  const uncertainSeqs = new Set([...deliveriesBySeq.values()]
    .filter((item) => uncertainSending(item, uncertainDeliveryIds))
    .map((item) => item.seq));
  const timeline = cardBlocks(markQueued(neutralizeUncertainStops(blocks, uncertainSeqs, held), held));
  const lastPrompt = latestPromptSeq(blocks);
  const newestPending = delivery.pending[delivery.pending.length - 1];
  const cardProgress = turnProgress({ blocks, awaiting: waitingForReply(live, status), startedAt: null, now: 0, agentLabel });
  const cardHint = turnHint({
    pending: delivery.pending,
    delivery: newestPending?.seq !== undefined && deliveriesBySeq.has(newestPending.seq)
      ? deliveriesBySeq.get(newestPending.seq)
      : lastPrompt === undefined ? undefined : deliveriesBySeq.get(lastPrompt),
    deliveries: deliveriesBySeq.values(), progress: cardProgress, uncertainDeliveryIds, queueReason
  });
  const approvalPending = blocks.some((block) => block.kind === 'approval' && block.resolved === null && (lastPrompt === undefined || block.seq > lastPrompt));
  const cardLastDelivery = lastPrompt === undefined ? undefined : deliveriesBySeq.get(lastPrompt);
  // 卡片的排队及操作保持原位，只为已登记在途或有运行时证据的回合显示活动行。
  const showCardWork = data.online !== false && worker?.state !== 'offline' && turnHintPlacement(cardHint, approvalPending,
    cardLastDelivery?.state === 'sending' && (newestPending === undefined || newestPending.seq === lastPrompt)) === 'after-prompt';

  async function send(text: string, attachments: readonly AttachmentInputDto[], modelSelection?: ModelSelection): Promise<boolean | 'unknown'> {
    setBusy(true);
    setError(null);
    try {
      const ack = await delivery.deliver(text, attachments, modelSelection);
      return ack ? true : 'unknown';
    } catch (failure) {
      setError((failure as Error).message);
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function retry(pending: PendingPrompt): Promise<void> {
    setError(null);
    try {
      await delivery.retry(pending);
    } catch (failure) {
      setError((failure as Error).message);
    }
  }

  return (
    <div
      data-model-picker-focus-scope
      // 双击整张卡在画布里展开成窗口（进会话页用「打开」）。不能只靠 React Flow 的 onNodeDoubleClick：
      // 卡片中段被输入框盖住了，而它会把表单控件上的双击事件当成「用户在编辑」而忽略。
      onDoubleClick={(event) => {
        if ((event.target as HTMLElement).closest('input, textarea, button, select, a')) return;
        onExpand();
      }}
      onContextMenu={(event) => {
        event.preventDefault();
        // 菜单挂到 body 上、用屏幕坐标：不受画布缩放影响，也不会被画布上的会话窗口挡住
        //（键盘菜单键 / 合成事件可能没有坐标：退回卡片左上角）
        const box = event.currentTarget.getBoundingClientRect();
        const x = Number.isFinite(event.clientX) && event.clientX > 0 ? event.clientX : box.left + 12;
        const y = Number.isFinite(event.clientY) && event.clientY > 0 ? event.clientY : box.top + 12;
        setMenu({ x: Math.max(4, Math.min(x, window.innerWidth - 176)), y: Math.max(4, Math.min(y, window.innerHeight - 96)) });
      }}
      // 宽高由 React Flow 节点本身决定（node.width/height），卡片只铺满；输出区吃掉剩余高度。
      // 收起过的卡还在画布上（位置和连线都别断），但整张退到背景，视线先落到活跃的。
      data-settled={settled ? 'true' : undefined}
      className={`group flex h-full w-full flex-col rounded-md border bg-card px-3 py-3 transition-colors ${
        selected ? 'border-fg/40' : 'border-hair'
      } ${dimmed || settled ? 'opacity-60' : ''}`}
    >
      <CardResizer kind="session" selected={selected} onResized={onResized} />
      {menu ? createPortal(
        <>
          <div className="nodrag fixed inset-0 z-[60]" onPointerDown={() => setMenu(null)} onContextMenu={(event) => { event.preventDefault(); setMenu(null); }} />
          <div role="menu" className="nodrag fixed z-[61] flex min-w-40 flex-col rounded-lg border border-border glass-overlay pop-in py-1 shadow-overlay" style={{ left: menu.x, top: menu.y }}>
            <button role="menuitem" className="px-3 py-1.5 text-left text-meta text-primary hover:bg-hair/40" onClick={(event) => { event.stopPropagation(); setMenu(null); onExpand(); }}>
              在画布中展开
            </button>
            <button role="menuitem" className="px-3 py-1.5 text-left text-meta text-primary hover:bg-hair/40" onClick={(event) => { event.stopPropagation(); setMenu(null); onOpen(); }}>
              打开会话页
            </button>
          </div>
        </>,
        document.body,
      ) : null}
      {/* 多个预览时的极简选择：菜单挂到 body、用屏幕坐标，和右键菜单一样不受画布缩放影响。 */}
      {previewMenu ? createPortal(
        <>
          <div className="nodrag fixed inset-0 z-[60]" onPointerDown={() => setPreviewMenu(null)} />
          <div
            data-testid="card-preview-menu"
            role="menu"
            aria-label="选择要打开的预览"
            className="nodrag fixed z-[61] flex min-w-40 max-w-52 flex-col rounded-lg border border-border glass-overlay pop-in py-1 shadow-overlay"
            style={{ left: previewMenu.x, top: previewMenu.y }}
          >
            {readyPreviews.map((link) => (
              <button
                key={link.id}
                data-testid="card-preview-item"
                role="menuitem"
                className="truncate px-3 py-1.5 text-left text-meta text-primary hover:bg-hair/40"
                title={`在新标签打开 ${previewUrlFor(window.location, link.hubPort)}`}
                onClick={(event) => {
                  event.stopPropagation();
                  setPreviewMenu(null);
                  openPreview(link);
                }}
              >
                {link.label || `端口 ${link.port}`}
              </button>
            ))}
          </div>
        </>,
        document.body,
      ) : null}
      <Handle id="lineage-target" type="target" position={Position.Left} className="!size-1.5 !border-0 !bg-strong" />
      <Handle
        id="link-target"
        type="target"
        position={Position.Top}
        title="连到这里"
        isConnectable={data.online !== false}
        className="!size-2 !border-0 !bg-ring"
      />
      <header className="card-drag-zone mb-2 flex min-h-11 cursor-grab touch-none select-none items-center justify-between gap-2">
        <div className="flex min-w-0 items-baseline gap-2 overflow-hidden">
          {/* 拖动把手：卡片里的对话区只管滚动，移动卡片按住顶栏（或这个把手）拖。
              390px 上顶栏量到约 12px 高，把手约 4×8 且盒子在顶栏边框外。加高后单指按中线仍在拖动区。 */}
          <span aria-hidden title="按住顶栏拖动卡片" data-testid="card-drag-handle" className="inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center cursor-grab select-none text-meta text-tertiary">
            ⠿
          </span>
          <span className="shrink-0 text-head text-primary">{agentLabel}</span>
          {session.title ? <span className="truncate text-sub text-secondary" data-testid="card-session-title">{session.title}</span> : null}
          {/* 没有可调项清单（老会话还没人报过）时退回显示模型名 */}
          {session.optionSpec.length === 0 ? (
            <span className="truncate font-mono text-meta text-tertiary">
              {modelLabel(session.model)}
            </span>
          ) : null}
          {worker ? <WorkerChip worker={worker} /> : null}
          <SessionUsage resources={resources} sessionId={session.id} />
        </div>
        <span className="flex shrink-0 items-center gap-1.5">
          {/* 常驻：和「后台还在跑」同一行，只占一枚小图钉，不挤标题 */}
          {session.pinned === true ? <PinnedMark testId="card-pinned" className="size-2.5 text-tertiary" /> : null}
          {background.active ? (
            <span data-testid="card-background" title="后台任务还在跑" className="flex shrink-0 items-center">
              <span aria-hidden className="block size-1.5 rounded-full bg-sage motion-safe:animate-pulse" />
              <span className="sr-only">后台任务还在跑</span>
            </span>
          ) : null}
          <CardStatus phase={phase} reason={failureReason} uncertain={uncertainTurn} />
          {expanded ? <span className="text-meta text-secondary" title="已在画布中展开" data-testid="card-expanded">◫</span> : null}
          <button
            className={`nodrag rounded-sm border px-1.5 py-0.5 text-meta transition-opacity hover:border-strong hover:text-primary focus:opacity-100 ${
              selected ? 'border-fg/40 text-primary' : 'border-hair text-tertiary pointer-fine:opacity-0 pointer-fine:group-hover:opacity-100'
            }`}
            title="在画布中展开（也可以双击卡片）"
            aria-label="在画布中展开"
            onClick={(event) => {
              event.stopPropagation();
              onExpand();
            }}
          >
            ⤢
          </button>
          <button
            className={`nodrag rounded-sm border px-1.5 py-0.5 text-meta transition-opacity hover:border-strong hover:text-primary focus:opacity-100 ${
              selected ? 'border-fg/40 text-primary' : 'border-hair text-tertiary pointer-fine:opacity-0 pointer-fine:group-hover:opacity-100'
            }`}
            title="打开会话页"
            onClick={(event) => {
              event.stopPropagation();
              onOpen();
            }}
          >
            打开
          </button>
        </span>
      </header>

      {place ? (
        <p className="mb-2 flex flex-wrap gap-x-1 text-meta text-tertiary" title={place.path}>
          <span>{place.machine}</span>
          <span>·</span>
          <span className="max-w-[12rem] truncate">{place.workspace}</span>
          {place.branch ? (
            <>
              <span>·</span>
              <span className="max-w-[14rem] truncate font-mono" title="这个任务的改动都在这个分支上，不会碰到主分支。">
                {place.branch}
              </span>
            </>
          ) : null}
          {place.kept ? (
            <span className="text-rust" title={`还有没保存的改动（${place.kept}），所以没有清理。点开处理。`}>
              · 已保留
            </span>
          ) : null}
        </p>
      ) : null}

      {/* 可调项自己占一行：卡片只有 320px，和 agent 名、状态位挤在一行会把模型名截成三个字 */}
        <div className="nodrag mb-2">
          <OptionControls
            session={session}
            projectId={projectId}
            sessionId={session.id}
            agentLabel={agentLabel}
            handoffConflict={uncertainTurn || delivery.pending.some((item) => item.state === 'unknown')
              ? '有消息送达结果待核对，暂不能交接'
              : waitingForReply(live, status) || delivery.pending.length || held.size ? '有进行中或待送达的消息，暂不能交接' : undefined}
            options={sessionOptions.options}
            values={session.options}
            onChange={(optionId, value) => session.optionSpec.find((option) => option.id === optionId)?.category === 'model'
              ? run(() => onChangeOption(optionId, value))
              : onChangeOption(optionId, value)}
            compact
          />
        </div>

      <div className="relative flex min-h-0 flex-1 flex-col">
        <div
          ref={scroller}
          // nowheel/nopan/nodrag：滚轮、触摸滑动滚的是这段对话，不是拖动或缩放画布。
          data-testid="session-card-log"
          // overflow-anchor:none：位置由 useStickToBottom 自己钉，别让浏览器二次锚定改 scrollTop。
          className={`nowheel nopan nodrag min-h-0 flex-1 cursor-auto select-text touch-pan-y space-y-1.5 overflow-y-auto overscroll-contain pr-1 [overflow-anchor:none] ${
            size ? '' : 'max-h-[320px] min-h-[120px]'
          }`}>
          {uncertainTurn ? <UncertainTurnNotice compact /> : null}
          {failureReason && !uncertainTurn ? (
            <p className="border-l border-rust pl-2 text-meta text-rust">{failureReason}</p>
          ) : null}
          {blocks.length === 0 && delivery.pending.length === 0 ? (
            <p className="text-meta text-tertiary">
              {status === 'running' && (live?.lastSeq ?? session.lastSeq) === 0
                ? session.origin.kind === 'fork'
                  ? '已从来源的最新处分叉，带着之前的上下文，发一句话接着聊'
                  : '就绪，发一句话开始'
                : '尚无输出'}
            </p>
          ) : (
            timeline.map((block, index) => (
              <div key={index}>
                <BlockView block={block} sessionId={session.id} showAuthor={showAuthor} queued={block.queued === true} uncertain={block.kind === 'prompt' && uncertainSeqs.has(block.seq)} />
                {block.kind === 'prompt' && block.seq === lastPrompt && showCardWork && cardHint ? <TurnActivity hint={cardHint} compact /> : null}
              </div>
            ))
          )}
          {/* 还没写进对话的消息就是日志末尾的普通一行：发完立刻看得到「已收到 · 排队中」还是「未送达」。 */}
          <PendingPrompts
            onCheck={delivery.check}
            pending={delivery.pending}
            onRetry={(pending) => void retry(pending)}
            onDiscard={delivery.discard}
            compact
            testIdPrefix="card-"
            deliveries={deliveriesBySeq}
            uncertainDeliveryIds={uncertainDeliveryIds}
            queueReason={queueReason}
            className="gap-1.5"
            renderPrompt={(pending) => (
              <CardPromptBubble
                text={pending.text}
                count={pending.attachments.length}
                testId="card-msg-pending"
                queued={pending.state === 'queued'}
              />
            )}
          />
        </div>
        <ScrollToEnd visible={!nearEnd} onClick={() => scrollToEnd()} />
      </div>

      <OptionFeedbackNotice sessionId={session.id} options={session.optionSpec} savedModel={session.model} agentId={session.agentId} projectId={projectId} />
      <HandoffGate key={session.id} session={session} projectId={projectId} draft={draft} onDraftChange={onDraftChange}><CardComposer
        session={{ ...session, status }}
        projectId={projectId}
        awaiting={waitingForReply(live, status)}
        canInterrupt={!uncertainTurn && startupState !== 'offline' && worker?.state !== 'offline'}
        draft={draft}
        onDraftChange={onDraftChange}
        onSend={send}
        onSendAndNew={onSendAndNew}
        onInterrupt={() => void run(onInterrupt)}
        busy={busy}
        error={error}
      /></HandoffGate>

      <footer className="mt-2 flex min-w-0 items-center justify-between gap-2 border-t border-hair pt-1.5 text-meta text-tertiary">
        <span className="font-mono">#{live?.lastSeq ?? session.lastSeq}</span>
        <span className="flex min-w-0 items-center gap-2">
          {readyPreviews.length > 0 ? (
            <button
              ref={previewButtonRef}
              data-testid="card-preview"
              className="nodrag inline-flex min-h-6 shrink-0 items-center rounded-sm border border-hair px-1.5 text-meta text-secondary hover:border-strong hover:text-primary [@media(pointer:coarse)]:min-h-8"
              aria-label={
                readyPreviews.length > 1 ? `预览（${readyPreviews.length} 个链接）` : '在新标签打开预览'
              }
              title={
                onlyPreview
                  ? `在新标签打开 ${previewUrlFor(window.location, onlyPreview.hubPort)}`
                  : `选择要打开的预览（${readyPreviews.map((link) => link.label || `端口 ${link.port}`).join('、')}）`
              }
              onClick={(event) => {
                event.stopPropagation();
                if (onlyPreview) {
                  openPreview(onlyPreview);
                  return;
                }
                // 菜单往上展开：按钮在卡片底部，往下会被屏幕边裁掉。
                const box = event.currentTarget.getBoundingClientRect();
                const height = readyPreviews.length * 32 + 8;
                setPreviewMenu({
                  x: Math.max(4, Math.min(box.left, window.innerWidth - 208)),
                  y: Math.max(4, box.top - height)
                });
              }}
            >
              预览{readyPreviews.length > 1 ? ` ${readyPreviews.length}` : ''}
            </button>
          ) : null}
          <span className="truncate">
            {session.origin.kind === 'fork' ? `分叉自 #${session.origin.atSeq}` : '从任务派生'}
          </span>
        </span>
      </footer>

      <Handle id="link-source" type="source" position={Position.Bottom} title="拖到另一条会话，建立连接" isConnectable={data.online !== false} className="!size-2 !border-0 !bg-ring" />
      <Handle id="lineage-source" type="source" position={Position.Right} className="!size-1.5 !border-0 !bg-strong" />
    </div>
  );
}

/**
 * 卡片上的状态位。运行时长不在这里显示：会话卡只有创建时间，
 * 拿它算「已跑」会把排队和空闲也算进去。
 */
function CardStatus({ phase, reason, uncertain = false }: { phase: SessionPhase; reason: string | null; uncertain?: boolean }) {
  const tone = phaseTone(phase);
  return (
    <span
      data-testid="card-status"
      data-phase={phase}
      data-tone={tone}
      className="flex shrink-0 items-center gap-1.5 whitespace-nowrap text-meta text-secondary"
      title={uncertain ? '结果待确认' : reason ?? phaseLabel(phase)}
    >
      <span aria-hidden className={`block size-[7px] shrink-0 rounded-full ${PHASE_DOT[tone]}`} />
      <span>{uncertain ? '结果待确认' : phaseLabel(phase)}</span>
    </span>
  );
}

const TASK_ACTION =
  'rounded-sm border border-hair px-1.5 py-0.5 text-meta text-tertiary transition-opacity hover:border-strong hover:text-primary focus-visible:opacity-100 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring';

export function TaskCard({ data, selected }: NodeProps<TaskNode>) {
  const { task, sessionCount, onStatus, onDetail, onDerive, onResized } = data;
  const muted = task.status === 'abandoned';
  // 「试过是死路」和「还在试」必须能区分（S4.2），所以收尾与放弃是两个动作，重开也留着。
  // 卡片上只放两个下一步（进行中时仍是「收尾 / 放弃」这对 S4.2 的动作）；完整的在详情抽屉里。
  const actions =
    task.status === 'in_progress'
      ? NEXT_STATUS.in_progress.filter((action) => action.next === 'done' || action.next === 'abandoned')
      : NEXT_STATUS[task.status].slice(0, 2);
  return (
    <div
      // 派生会话只走「＋ 会话」按钮，不再有双击快捷方式（双击留给以后「放大到这个任务」）。
      className={`group h-full w-full overflow-hidden rounded-md border bg-panel px-3 py-2 hover:border-strong ${
        selected ? 'border-fg/40' : 'border-hair'
      } ${muted ? 'opacity-60' : ''}`}
    >
      <CardResizer kind="task" selected={selected} onResized={onResized} />
      <div className="mb-1 flex items-center justify-between gap-2">
        <span className="text-meta text-tertiary">任务</span>
        <TaskBadge status={task.status} />
      </div>
      <p className={`text-body ${muted ? 'text-tertiary line-through' : 'text-primary'}`}>{task.title}</p>
      {task.goal ? <p className="mt-1 line-clamp-2 text-meta text-tertiary">{task.goal}</p> : null}
      {task.summary ? (
        <p className="mt-1 line-clamp-2 text-meta text-secondary" data-testid="task-card-summary">
          {/* 写明这是「当前进展」（来自最新一条日志），不是状态：状态只看右上角的徽标 */}
          <span className="text-tertiary">进展：</span>
          {task.summary}
        </p>
      ) : null}
      <p className="mt-1.5 font-mono text-meta text-tertiary">
        {sessionCount} 个会话{task.logSeq > 0 ? ` · ${task.logSeq} 条日志` : ''}
        {sessionCount === 0 ? <span className="ml-1 text-tertiary/70">· 点「＋ 会话」开一条</span> : null}
      </p>
      {/* 「＋ 会话」「日志」常驻（桌面上淡一点，悬停/选中/键盘聚焦时变亮）——藏在悬停里太难发现；
          状态动作是次要的，桌面上仍只在悬停/聚焦时出现，触屏一律常驻。 */}
      <div className="nodrag mt-1.5 flex flex-wrap gap-1" data-testid="task-card-actions">
        <button
          className={`${TASK_ACTION} ${selected ? '' : 'pointer-fine:opacity-70 pointer-fine:group-hover:opacity-100'}`}
          onClick={(event) => {
            event.stopPropagation();
            onDerive();
          }}
        >
          ＋ 会话
        </button>
        <button
          className={`${TASK_ACTION} ${selected ? '' : 'pointer-fine:opacity-70 pointer-fine:group-hover:opacity-100'}`}
          onClick={(event) => {
            event.stopPropagation();
            onDetail();
          }}
        >
          日志
        </button>
        {actions.map((action) => (
          <button
            key={action.next}
            className={`${TASK_ACTION} ${selected ? '' : 'pointer-fine:opacity-0 pointer-fine:group-hover:opacity-100'}`}
            onClick={(event) => {
              event.stopPropagation();
              onStatus(action.next);
            }}
          >
            {action.label}
          </button>
        ))}
      </div>
      <Handle id="lineage-source" type="source" position={Position.Right} className="!size-1.5 !border-0 !bg-strong" />
    </div>
  );
}

/** 一台 worker 一个框：框住这个项目里跑在它上面的会话。只有标题栏能拖（拖框 = 框里的卡一起走），框身不挡平移。 */
export type FrameNode = Node<
  {
    readonly label: string;
    readonly online: boolean | null;
    readonly count: number;
    readonly resources?: WorkerInfoDto['resources'];
  },
  'frame'
>;

export function WorkerFrame({ data }: NodeProps<FrameNode>) {
  const state = data.online === null ? '状态未知' : data.online ? '在线' : '离线';
  return (
    <div
      data-testid="worker-frame"
      className="pointer-events-none h-full w-full rounded-lg border border-dashed border-strong bg-card/20"
    >
      <div
        data-testid="worker-frame-handle"
        title="按住拖动整个框"
        className="frame-handle pointer-events-auto flex h-9 cursor-grab select-none items-center gap-2 rounded-t-lg border-b border-dashed border-hair px-3"
      >
        <span aria-hidden className="text-meta text-tertiary">⠿</span>
        <span className="truncate text-head text-primary">{data.label}</span>
        <span
          data-testid="worker-frame-state"
          className={`flex shrink-0 items-center gap-1 text-meta ${data.online ? 'text-sage' : 'text-tertiary'}`}
        >
          <span aria-hidden className={`inline-block h-1.5 w-1.5 rounded-full ${data.online ? 'bg-sage' : 'bg-tertiary'}`} />
          {state}
        </span>
        <ResourceBadge resources={data.resources} />
        <span className="ml-auto shrink-0 text-meta text-tertiary">{data.count} 个会话</span>
      </div>
    </div>
  );
}
