import { STALL_NOTICE_MARKER } from '@agent-hub/contract/stall';
import type { JournalEntryDto, SessionDto, SessionEventDto, StoredAttachmentDto } from '@agent-hub/contract';
import type { MessageSource } from './message-provenance.ts';

/**
 * 会话流的纯逻辑：块折叠、历史/实时合并、帧去重。
 * 不碰 DOM、不碰 EventSource——所以能在 node:test 里直接测（live-core.test.ts）。
 */
/** 每个块都带着它的 seq：历史和实时会在同一条事件上碰头，去重要靠它。 */
interface Sequenced {
  readonly seq: number;
}

/** 交接统计：形状同 wire 上 prompt.handoff。 */
export type HandoffDto = NonNullable<Extract<SessionEventDto, { kind: 'prompt' }>['handoff']>;

export type Block = Sequenced &
  (
    /** 用户自己说的话。它来自平台（server 收到 prompt 时先记一条），不是 agent 推来的。 */
    | {
        readonly kind: 'prompt';
        readonly text: string;
        readonly attachments: readonly StoredAttachmentDto[];
        /** 谁说的；老事件、共享 token 下没有。 */
        readonly author?: { readonly id: string; readonly name: string; readonly via?: string };
        readonly messageSource?: MessageSource;
        /** 平台写的交接简报（ADR 0029）：带了多少、省略多少。 */
        readonly handoff?: HandoffDto;
        /** 客户端幂等键：本地 pending 气泡靠它对账（老事件、别的客户端没有）。 */
        readonly clientMessageId?: string;
      }
    | { readonly kind: 'text'; readonly text: string; /** 这一轮已经结束：下一轮的文字另起一块，不接在后面。 */ readonly closed?: true }
    /** 模型的思考过程；专注对话按显示设置折叠或隐藏，卡片不显示。 */
    | { readonly kind: 'thinking'; readonly text: string; readonly closed?: true }
    | { readonly kind: 'tool'; readonly name: string; readonly input: string; readonly result: ToolResult | null }
    | { readonly kind: 'artifact'; readonly path: string; readonly bytes: number }
    /** 父会话里的一段子代理时间线（ADR 0034）：不是 Hub 会话，只在父对话里展开。 */
    | {
        readonly kind: 'subagent';
        readonly id: string;
        readonly parentId: string;
        readonly depth: number;
        readonly title?: string;
        readonly agent?: string;
        readonly status: 'running' | 'completed' | 'failed' | 'cancelled';
        readonly children: readonly Block[];
      }
    /** server 卡顿巡检记的提醒；一有新输出就撤掉（见 applyBlocks）。 */
    | { readonly kind: 'stall'; readonly text: string }
    /**
     * 这一轮被停下了（ended · stopped 是人点了中断，interrupted 是运行时 / 网关中途断了）：
     * 时间线里留一条分隔线。否则那一轮只剩一个「思考过程」或一句用户的话，看着像「还没回」。
     */
    | { readonly kind: 'stopped'; readonly text: string }
    /** 运行时压缩了上下文（compaction · end）：时间线里一条系统分隔线，说清楚前后多少 token。 */
    | { readonly kind: 'compaction'; readonly text: string; readonly ok: boolean }
    /** 这一轮失败了（ended · failed）：原因写进对话里，不只是状态点变红——否则看着就是「发了没回」。 */
    | { readonly kind: 'error'; readonly text: string }
    /**
     * 这一轮结果未知：不自动重放、不当成功。prompt 是上一条用户输入。
     */
    | { readonly kind: 'unknown'; readonly text: string; readonly prompt: string | null }
    /**
     * 运行时要人批准（ADR 0023）：「允许 / 拒绝」卡。resolved 来了就把结论写回同一张卡，不再给按钮。
     * expiresAt 过了还没 resolved 也不给按钮（运行时侧会补一条超时拒绝）。
     */
    | {
        readonly kind: 'approval';
        readonly id: string;
        readonly title: string;
        readonly detail?: string;
        readonly expiresAt: number | null;
        readonly resolved: { readonly decision: 'allow' | 'deny'; readonly by: 'user' | 'timeout' | 'runtime'; readonly author?: { readonly id: string; readonly name: string } } | null;
      }
  );

interface ToolResult {
  readonly ok: boolean;
  readonly durationMs: number;
  /** 工具输出；老事件、不报输出的 agent 没有。 */
  readonly output?: string;
}

/** 运行时报告的最新上下文用量；`usedTokens` 为 null = 刚压缩完还没新数。 */
export interface ContextUsage {
  readonly usedTokens: number | null;
  readonly windowTokens: number;
  readonly percent: number | null;
}

/** 运行时在当前会话里可用的斜杠命令。 */
export interface RuntimeCommand {
  readonly name: string;
  readonly description?: string;
  readonly hint?: string;
}

export function commandsFromEntries(entries: readonly JournalEntryDto[]): readonly RuntimeCommand[] | null {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const event = entries[index]?.event;
    if (event?.kind === 'commands') return event.commands;
  }
  return null;
}

export function contextUsageFromEntries(entries: readonly JournalEntryDto[]): ContextUsage | null {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const event = entries[index]?.event;
    if (event?.kind === 'context_usage') {
      return { usedTokens: event.usedTokens, windowTokens: event.windowTokens, percent: event.percent };
    }
  }
  return null;
}

export interface LiveSession {
  readonly blocks: readonly Block[];
  readonly status: SessionDto['status'];
  readonly lastSeq: number;
  /** ended 事件里带的原因。失败必须能说出为什么（visual-direction §7：失败=方块+原因）。 */
  readonly reason: string | null;
  /**
   * 「这一轮还在跑吗」。
   *
   * 它和 `status === 'running'` 不是一件事：会话派生出来就进入 running，
   * 但只要用户还没开口，agent 只是干等着。用它来换按钮的样子，
   * 才不会出现「刚开一条会话，发送按钮就变成停止按钮」。
   */
  readonly awaiting: boolean;
  /**
   * 运行时报上来的上下文用量。旁路事件，不进对话块；主视图拿它显示当前占用。
   * 没有运行时（或还没报过）就是 null。
   */
  readonly contextUsage: ContextUsage | null;
  /** 运行时当前可用的斜杠命令；没有运行时或还没报过就是空数组。 */
  readonly commands: readonly RuntimeCommand[];
  /** Diagnostic evidence only; delivery state determines whether it still applies. */
  readonly uncertainDeliveryIds?: readonly string[];
  readonly endedDeliveryIds?: readonly string[];
  /** 每条送达的精确 ended 落在哪个 seq（deliveryId → seq）：排队消息送达后据此摆到上一轮结束之后。 */
  readonly endedSeqs?: Readonly<Record<string, number>>;
}

export function keyedUnknownId(event: SessionEventDto | null): string | undefined {
  if (event?.kind !== 'ended' || !('outcomeUnknown' in event)) return undefined;
  const id = event.deliveryId;
  return typeof id === 'string' && id !== '' ? id : undefined;
}

function uncertainId(event: SessionEventDto | null): string | undefined {
  if (event?.kind === 'ended') return keyedUnknownId(event);
  if (event?.kind !== 'diagnostic') return undefined;
  const id = event.uncertainDeliveryId;
  return typeof id === 'string' && id !== '' ? id : undefined;
}

function endedId(event: SessionEventDto | null): string | undefined {
  if (event?.kind !== 'ended' || keyedUnknownId(event)) return undefined;
  const id = (event as typeof event & { readonly deliveryId?: unknown }).deliveryId;
  return typeof id === 'string' && id !== '' ? id : undefined;
}

function endedFromEntries(entries: readonly JournalEntryDto[]): readonly string[] {
  return [...new Set(entries.map((entry) => endedId(entry.event)).filter((id): id is string => id !== undefined))];
}

function endedSeqsFromEntries(entries: readonly JournalEntryDto[]): Readonly<Record<string, number>> {
  const seqs: Record<string, number> = {};
  for (const entry of entries) {
    const id = endedId(entry.event);
    if (id !== undefined && seqs[id] === undefined) seqs[id] = entry.seq;
  }
  return seqs;
}

function uncertainFromEntries(entries: readonly JournalEntryDto[]): readonly string[] {
  const ended = endedFromEntries(entries);
  return [...new Set(entries.map((entry) => uncertainId(entry.event)).filter((id): id is string => id !== undefined && !ended.includes(id)))];
}

export type LiveMap = Readonly<Record<string, LiveSession>>;

/**
 * 会话卡只渲染对话流；diagnostic 与 ended 不进卡片（见 visual-direction §5）。
 * 例外是卡顿提醒：它挂在末尾提示「可以中断」，之后来了任何事件就撤掉——卡顿已经过去了。
 */
const k = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1).replace(/\.0$/, '')}K` : String(n));

/** 压缩分隔线上的字：「上下文已压缩 · 182K → 24K token」；失败写原因。 */
export function compactionText(event: Extract<SessionEventDto, { kind: 'compaction' }>): string {
  if (event.ok === false) return `上下文压缩没成${event.error ? `：${event.error}` : ''}`;
  const before = event.tokensBefore;
  const after = event.tokensAfter;
  return before !== undefined && after !== undefined ? `上下文已压缩 · ${k(before)} → ${k(after)} token` : '上下文已压缩';
}

export function applyBlocks(blocks: readonly Block[], event: SessionEventDto, seq: number): readonly Block[] {
  if (event.kind === 'diagnostic') {
    if (uncertainId(event)) return blocks;
    return event.text.startsWith(STALL_NOTICE_MARKER)
      ? [...withoutStall(blocks), { kind: 'stall', text: event.text, seq }]
      : blocks;
  }
  if (event.kind === 'compaction') {
    if (event.phase !== 'end') return blocks;
    return [...blocks, { kind: 'compaction', text: compactionText(event), ok: event.ok !== false, seq }];
  }
  if (event.kind === 'context_usage' || event.kind === 'commands') return blocks;
  // 子代理是父会话里的一段嵌套时间线：start/end 建组，子事件按 subagentId 折进去。
  if (event.kind === 'subagent') return applySubagent(blocks, event, seq);
  if ('subagentId' in event && event.subagentId) return foldSubagentEvent(blocks, event.subagentId, event, seq);
  return foldBlocks(withoutStall(blocks), event, seq);
}

type SubagentBlock = Extract<Block, { kind: 'subagent' }>;

function applySubagent(
  blocks: readonly Block[],
  event: Extract<SessionEventDto, { kind: 'subagent' }>,
  seq: number
): readonly Block[] {
  if (event.phase === 'start') {
    if (findSubagent(blocks, event.id)) return blocks;
    const group: SubagentBlock = {
      kind: 'subagent',
      id: event.id,
      parentId: event.parentId,
      depth: event.depth,
      ...(event.title ? { title: event.title } : {}),
      ...(event.agent ? { agent: event.agent } : {}),
      status: event.status ?? 'running',
      children: [],
      seq
    };
    const parent = findSubagent(blocks, event.parentId);
    if (parent) return updateSubagent(blocks, parent.id, (block) => ({ ...block, children: [...block.children, group] }));
    return [...blocks, group];
  }
  return updateSubagent(blocks, event.id, (block) => ({ ...block, status: event.status ?? 'completed' }));
}

function findSubagent(blocks: readonly Block[], id: string): SubagentBlock | null {
  for (const block of blocks) {
    if (block.kind !== 'subagent') continue;
    if (block.id === id) return block;
    const nested = findSubagent(block.children, id);
    if (nested) return nested;
  }
  return null;
}

function updateSubagent(
  blocks: readonly Block[],
  id: string,
  update: (block: SubagentBlock) => SubagentBlock
): readonly Block[] {
  let changed = false;
  const next = blocks.map((block) => {
    if (block.kind !== 'subagent') return block;
    if (block.id === id) {
      changed = true;
      return update(block);
    }
    const children = updateSubagent(block.children, id, update);
    if (children === block.children) return block;
    changed = true;
    return { ...block, children };
  });
  return changed ? next : blocks;
}

function foldSubagentEvent(
  blocks: readonly Block[],
  id: string,
  event: SessionEventDto,
  seq: number
): readonly Block[] {
  if (!findSubagent(blocks, id)) return blocks;
  return updateSubagent(blocks, id, (block) => ({ ...block, children: foldBlocks(block.children, event, seq) }));
}

/** 子代理卡摘要里显示“几步”：只数叶子块，嵌套子代理继续往下数。 */
export function subagentStepCount(block: SubagentBlock): number {
  return block.children.reduce((sum, child) => sum + (child.kind === 'subagent' ? subagentStepCount(child) : 1), 0);
}

function withoutStall(blocks: readonly Block[]): readonly Block[] {
  return blocks[blocks.length - 1]?.kind === 'stall' ? blocks.slice(0, -1) : blocks;
}

function foldBlocks(blocks: readonly Block[], event: SessionEventDto, seq: number): readonly Block[] {
  switch (event.kind) {
    case 'prompt':
      return [...blocks, { kind: 'prompt', text: event.text, attachments: event.attachments ?? [], ...(event.author ? { author: event.author } : {}), ...((event as typeof event & { messageSource?: MessageSource }).messageSource ? { messageSource: (event as typeof event & { messageSource: MessageSource }).messageSource } : {}), ...(event.handoff ? { handoff: event.handoff } : {}), ...(event.clientMessageId ? { clientMessageId: event.clientMessageId } : {}), seq }];
    case 'text': {
      const last = blocks[blocks.length - 1];
      if (last?.kind === 'text' && !last.closed) {
        return [...blocks.slice(0, -1), { kind: 'text', text: last.text + event.delta, seq }];
      }
      return [...blocks, { kind: 'text', text: event.delta, seq }];
    }
    case 'thinking': {
      const last = blocks[blocks.length - 1];
      if (last?.kind === 'thinking' && !last.closed) {
        return [...blocks.slice(0, -1), { kind: 'thinking', text: last.text + event.delta, seq }];
      }
      return [...blocks, { kind: 'thinking', text: event.delta, seq }];
    }
    case 'tool_call':
      return [...blocks, { kind: 'tool', name: event.name, input: event.input, result: null, seq }];
    case 'tool_result': {
      for (let index = blocks.length - 1; index >= 0; index -= 1) {
        const block = blocks[index];
        if (block?.kind === 'tool' && block.name === event.name && block.result === null) {
          const patched: Block = { ...block, result: { ok: event.ok, durationMs: event.durationMs, ...(event.output === undefined ? {} : { output: event.output }) } };
          return [...blocks.slice(0, index), patched, ...blocks.slice(index + 1)];
        }
      }
      return blocks;
    }
    case 'approval': {
      if (event.phase === 'request') {
        if (blocks.some((block) => block.kind === 'approval' && block.id === event.id)) return blocks;
        return [...blocks, { kind: 'approval', id: event.id, title: event.title ?? '', ...(event.detail ? { detail: event.detail } : {}), expiresAt: event.expiresAt ?? null, resolved: null, seq }];
      }
      const index = blocks.findIndex((block) => block.kind === 'approval' && block.id === event.id);
      const block = blocks[index];
      if (index < 0 || block?.kind !== 'approval') return blocks;
      const patched: Block = { ...block, resolved: { decision: event.decision ?? 'deny', by: event.by ?? 'runtime', ...(event.author ? { author: event.author } : {}) } };
      return [...blocks.slice(0, index), patched, ...blocks.slice(index + 1)];
    }
    case 'artifact':
      return [...blocks, { kind: 'artifact', path: event.path, bytes: event.bytes, seq }];
    case 'ended':
      if (keyedUnknownId(event)) return blocks;
      if (event.outcome === 'interrupted' && event.outcomeUnknown === true) {
        const prompt = [...blocks].reverse().find((block) => block.kind === 'prompt');
        return [...blocks, { kind: 'unknown', text: event.reason ?? '', prompt: prompt?.kind === 'prompt' ? prompt.text : null, seq }];
      }
      if (event.outcome === 'failed') return [...blocks, { kind: 'error', text: event.reason ?? '这一轮失败了，agent 没有说原因', seq }];
      if (event.outcome === 'stopped' || event.outcome === 'interrupted') {
        return [...withoutStall(blocks), { kind: 'stopped', text: stoppedText(event.outcome, event.reason), seq }];
      }
      {
        // 正常结束不画块，但下一轮（比如排队消息的回答）的文字不能接进这一轮的最后一段
        const last = blocks[blocks.length - 1];
        if ((last?.kind === 'text' || last?.kind === 'thinking') && !last.closed) return [...blocks.slice(0, -1), { ...last, closed: true as const }];
      }
      return blocks;
    default:
      return blocks;
  }
}

/**
 * 把一段历史事件折成卡片块。
 *
 * 为什么需要它：卡片不能只活在没有刷新的那一瞬间。关掉浏览器再打开时 SSE 没推
 * 过任何一条，只有 journal 知道昨天说过什么——「认出昨天哪条思路走到哪」靠的是它。
 */
export function blocksFromEntries(entries: readonly JournalEntryDto[]): readonly Block[] {
  return entries.reduce<readonly Block[]>((blocks, entry) => applyBlocks(blocks, entry.event, entry.seq), []);
}

/** 历史里最后一条 ended 决定「上次是怎么结束的」——failed 的原因也要能重开后读到。 */
export function reasonFromEntries(entries: readonly JournalEntryDto[]): string | null {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const event = entries[index]?.event;
    if (event?.kind === 'ended' && !keyedUnknownId(event)) return event.reason ?? null;
  }
  return null;
}

/**
 * 一条会话此刻该显示什么：历史打底，实时覆盖。
 * 返回 undefined 表示「这个会话还什么都没有」，卡片据此显示空状态。
 */
/**
 * 实时帧之后还在不在「等回复」（决定输入框是「中断」还是「发送」）。
 *
 * 只看「这一帧是不是 ended」不够：ended(failed) 之后 worker 常会再补一条「进程已退出」的诊断，
 * 派生失败、worker 拒绝这类失败也可能只留下诊断和一个状态帧——输入框就一直挂着「中断」。
 * 所以：诊断不开启也不结束一轮；只有状态的帧报了终态（失败、停止、完成、中断）就收掉这一轮。
 * 事件帧不看状态：失败过的会话再问一句，库里状态还是 failed，但 agent 确实在回。
 */
export function awaitingAfter(previous: boolean, event: SessionEventDto | null, status: SessionDto['status']): boolean {
  if (event === null) return status === 'running' && previous;
  if (event.kind === 'ended') return keyedUnknownId(event) ? previous : false;
  if (event.kind === 'prompt' && event.queuedBehindInterrupted) return status === 'running' && previous;
  if (event.kind === 'diagnostic' || event.kind === 'context_usage' || event.kind === 'compaction' || event.kind === 'approval' || event.kind === 'commands') return previous;
  return true;
}

/**
 * 从历史播种（刷新页面、首次打开）：同样跳过诊断，并以会话状态兜底——
 * 已经失败 / 中断的会话没有实时帧再来纠正，不能凭最后一条事件挂着「中断」。
 */
export function awaitingFromHistory(entries: readonly JournalEntryDto[], status: SessionDto['status']): boolean {
  if (status !== 'running') return false;
  const last = [...entries].sort((a, b) => b.seq - a.seq).find(({ event }) =>
    !keyedUnknownId(event) && !(event.kind === 'prompt' && event.queuedBehindInterrupted) &&
    event.kind !== 'diagnostic' && event.kind !== 'context_usage' && event.kind !== 'compaction' && event.kind !== 'approval' && event.kind !== 'commands');
  return last !== undefined && last.event.kind !== 'ended';
}

export function resolveLive(
  session: SessionDto,
  preview: readonly JournalEntryDto[],
  current: LiveSession | undefined
): LiveSession | null {
  // 播种过就以内存里的为准：它从历史第一帧开始，一直是 seq 单调累加的。
  if (current) return current;
  const history = blocksFromEntries(preview);
  if (history.length === 0 && preview.length === 0) return null;
  return {
    blocks: history,
    status: session.status,
    lastSeq: preview.reduce((highest, entry) => Math.max(highest, entry.seq), 0),
    reason: reasonFromEntries(preview),
    awaiting: awaitingFromHistory(preview, session.status),
    contextUsage: contextUsageFromEntries(preview),
    commands: commandsFromEntries(preview) ?? [],
    uncertainDeliveryIds: uncertainFromEntries(preview),
    endedDeliveryIds: endedFromEntries(preview),
    endedSeqs: endedSeqsFromEntries(preview)
  };
}


/** 一条 SSE 帧（server 的 /api/stream 推的就是这个形状）。 */
export interface Frame {
  readonly sessionId: string;
  readonly seq: number;
  readonly event: SessionEventDto | null;
  readonly status: SessionDto['status'];
}

/** 把一条帧并进内存里的会话流；返回同一个对象表示「没变」，React 就不重渲。 */
export function applyFrame(current: LiveMap, frame: Frame): LiveMap {
  const previous = current[frame.sessionId];
  // 播种过的会话，旧帧说明它已经在历史里了——重复上屏比丢一帧难看得多。
  // 状态帧（event 为 null）共用同一条事件的 seq，不能按这个规则丢。
  if (previous && frame.event !== null && frame.seq <= previous.lastSeq) return current;
  const blocks = previous?.blocks ?? [];
  const reason =
    frame.event?.kind === 'ended' && !keyedUnknownId(frame.event) && frame.event.reason !== undefined ? frame.event.reason : (previous?.reason ?? null);
  const awaiting = awaitingAfter(previous?.awaiting ?? false, frame.event, frame.status);
  const contextUsage =
    frame.event?.kind === 'context_usage'
      ? { usedTokens: frame.event.usedTokens, windowTokens: frame.event.windowTokens, percent: frame.event.percent }
      : (previous?.contextUsage ?? null);
  const commands = frame.event?.kind === 'commands' ? frame.event.commands : (previous?.commands ?? []);
  const id = uncertainId(frame.event);
  const end = endedId(frame.event);
  const endedDeliveryIds = previous?.endedDeliveryIds ?? [];
  const uncertainDeliveryIds = (previous?.uncertainDeliveryIds ?? []).filter((item) => item !== end);
  const next: LiveSession = {
    blocks: frame.event ? applyBlocks(blocks, frame.event, frame.seq) : blocks,
    status: keyedUnknownId(frame.event) ? (previous?.status ?? 'running') : frame.status,
    awaiting,
    // 只有带事件的帧才推进游标：状态帧和它旁边那条事件共用同一个 seq，
    // 推进了就会把那条事件当成「旧帧」丢掉——提问气泡曾整条消失过。
    lastSeq: frame.event ? frame.seq : (previous?.lastSeq ?? 0),
    reason,
    contextUsage,
    commands,
    uncertainDeliveryIds: id && !endedDeliveryIds.includes(id) && !uncertainDeliveryIds.includes(id) ? [...uncertainDeliveryIds, id] : uncertainDeliveryIds,
    endedDeliveryIds: end && !endedDeliveryIds.includes(end) ? [...endedDeliveryIds, end] : endedDeliveryIds,
    endedSeqs: end && previous?.endedSeqs?.[end] === undefined ? { ...(previous?.endedSeqs ?? {}), [end]: frame.seq } : (previous?.endedSeqs ?? {})
  };
  return { ...current, [frame.sessionId]: next };
}

/**
 * 断线重连后的补帧：把 `events?after=lastSeq` 拿回来的历史当成帧重放。
 * 调用方必须先屏蔽并缓存并发实时帧，再按序重放它们。
 */
/** Journal status transitions, not a substitute for later live or snapshot status. */
export function journalStatus(event: SessionEventDto): SessionDto['status'] | undefined {
  if (event.kind === 'prompt') return event.queuedBehindInterrupted ? 'interrupted' : 'running';
  if (event.kind === 'ended' && !keyedUnknownId(event)) return event.outcome;
  return undefined;
}

export function catchUp(current: LiveMap, sessionId: string, entries: readonly JournalEntryDto[]): LiveMap {
  const previous = current[sessionId];
  if (!previous) return current;
  return entries.reduce<LiveMap>((map, entry) => {
    const status = journalStatus(entry.event) ?? map[sessionId]?.status ?? previous.status;
    return applyFrame(map, { sessionId, seq: entry.seq, event: entry.event, status });
  }, current);
}

/** 用画布投影里的历史播种：一条会话只播一次。 */
export function seedLive(
  current: LiveMap,
  sessions: readonly SessionDto[],
  previews: Readonly<Record<string, readonly JournalEntryDto[]>>
): LiveMap {
  let changed = false;
  const next: Record<string, LiveSession> = { ...current };
  for (const session of sessions) {
    if (next[session.id]) continue;
    const resolved = resolveLive(session, previews[session.id] ?? [], undefined);
    if (!resolved) continue;
    next[session.id] = resolved;
    changed = true;
  }
  return changed ? next : current;
}

/**
 * 打开专注对话时换上整段历史。
 *
 * 画布投影只带最后 24 条事件（够卡片用），可一段思考就是上百个 delta——对话页只靠它会是空的。
 * 调用方负责隔离并在安装历史后重放并发实时帧。
 */
export function withFullHistory(current: LiveMap, session: SessionDto, entries: readonly JournalEntryDto[]): LiveMap {
  const previous = current[session.id];
  const top = entries.reduce((highest, entry) => Math.max(highest, entry.seq), 0);
  if (previous && previous.lastSeq > top) return current;
  return {
    ...current,
    [session.id]: {
      blocks: blocksFromEntries(entries),
      status: previous?.status ?? session.status,
      lastSeq: Math.max(top, previous?.lastSeq ?? 0),
      reason: reasonFromEntries(entries),
      awaiting: previous?.awaiting ?? awaitingFromHistory(entries, session.status),
      contextUsage: contextUsageFromEntries(entries) ?? previous?.contextUsage ?? null,
      commands: commandsFromEntries(entries) ?? previous?.commands ?? [],
      uncertainDeliveryIds: [...new Set([...(previous?.uncertainDeliveryIds ?? []), ...uncertainFromEntries(entries)])].filter((id) => ![...(previous?.endedDeliveryIds ?? []), ...endedFromEntries(entries)].includes(id)),
      endedDeliveryIds: [...new Set([...(previous?.endedDeliveryIds ?? []), ...endedFromEntries(entries)])],
      endedSeqs: { ...endedSeqsFromEntries(entries), ...(previous?.endedSeqs ?? {}) }
    }
  };
}

/**
 * 分叉出来的会话要先看到来源会话「分叉之前说了什么」：来源的历史截到分叉点再折成块。
 * 分叉点之后来源又说的话不属于这条分叉，不能混进来。
 */
export function inheritedBlocks(entries: readonly JournalEntryDto[], atSeq: number): readonly Block[] {
  return blocksFromEntries(entries.filter((entry) => entry.seq <= atSeq));
}

/** 「分叉」为什么点不了；null = 能点。 */
export function forkBlockedHint({ lastSeq, turnRunning, denied }: { lastSeq: number; turnRunning: boolean; denied: boolean }): string | null {
  if (denied) return '这个 agent 不支持分叉';
  if (lastSeq < 1) return '这条会话还没有内容';
  if (turnRunning) return '这一轮还在进行，等它结束再分叉';
  return null;
}

/**
 * 画布卡片上显示哪些块：和对话页同一套块（用户的话也在），只省掉思考过程——卡片太窄，思考在对话页看。
 * 泛型是为了让调用方挂在块上的标（比如 `queued`）跟着过来，不被擦成裸 Block。
 */
/** 分隔线上的那句话：人点的中断只说「已中断」；运行时断的把原因带上（原因本身就是人话）。 */
export function stoppedText(outcome: 'stopped' | 'interrupted', reason: string | undefined): string {
  const why = reason?.trim() ?? '';
  if (outcome === 'stopped') return why === '' ? '已中断' : `已中断 · ${why}`;
  return why === '' ? '这一轮被打断了' : `这一轮被打断了 · ${why}`;
}

export function cardBlocks<B extends Block>(blocks: readonly B[]): readonly B[] {
  return blocks.filter((block) => block.kind !== 'thinking');
}

/**
 * 「这一轮还在等回复吗」——输入框是「■ 停下」还是「发送」、能不能分叉，对话页和画布卡片都用这一个判断。
 * awaiting 是逐帧推出来的，漏了 ended（断线、ended 之后又补了一条事件）就会一直挂着；
 * 会话状态已经是完成 / 停止 / 中断时以状态为准。failed 不算：失败过的会话再问一句，库里状态可能还是 failed，但确实在回。
 */
export function waitingForReply(live: Pick<LiveSession, 'awaiting'> | null | undefined, status: SessionDto['status']): boolean {
  if (!live?.awaiting) return false;
  return status !== 'done' && status !== 'stopped' && status !== 'interrupted';
}

/**
 * 这段对话里有没有不止一个人说过话：只有一个人时不显示头像和名字（不知道是谁的老消息不算）。
 * 有经令牌（开放 API / MCP）发的消息时总是显示，好分清哪句是脚本发的。
 */
export function multipleAuthors(blocks: readonly Block[]): boolean {
  const ids = new Set<string>();
  for (const block of blocks) {
    if (block.kind !== 'prompt' || !block.author) continue;
    if (block.author.via) return true;
    ids.add(block.author.id);
  }
  return ids.size > 1;
}
