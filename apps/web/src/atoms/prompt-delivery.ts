import { ACK_TIMEOUT_MS, type PendingPrompt } from './pending-prompt.ts';

/**
 * 发送反馈里不碰 DOM 的那部分：哪些 prompt 还在排队、时间线怎么打标、气泡超时怎么算。
 *
 * 专注页和画布卡片共用这一份，免得两边对「排队中」的理解慢慢跑偏。
 */

/** 还在排队/还没送到的送达状态：这些 prompt 留在原位，但淡一点、带一行小字。 */
const HELD_STATES: ReadonlySet<string> = new Set(['queued', 'sending', 'undelivered']);

/** 定时器比超时点晚一点醒：同一毫秒里刚到的回执不算过期。 */
export const ACK_GRACE_MS = 50;

/** 时间线上的一个块：只要求能认出「是不是 prompt」和它的位置。 */
export interface TimelineBlock {
  readonly kind: string;
  readonly seq: number;
}

/** 「这条还在等」的标：只影响渲染（淡一点、多一行小字），不影响位置和顺序。 */
export interface QueuedMark {
  readonly queued?: boolean;
}

/** 送达状态是 queued / sending / undelivered 的 seq。没送达状态（还没查到的）、已送到的都不算。 */
export function heldPromptSeqs(
  deliveries: ReadonlyMap<number, { readonly state: string }>
): ReadonlySet<number> {
  const held = new Set<number>();
  for (const [seq, delivery] of deliveries) {
    if (HELD_STATES.has(delivery.state)) held.add(seq);
  }
  return held;
}

/**
 * 给还在排队（含发送中 / 未送达）的 prompt 块打一个 `queued` 标。
 *
 * 只打标，不搬家：消息永远待在它被记下来的地方，排队与否只换样子，所以同一个气泡
 * 不会在消息列表和底部「待发送」之间来回跳。非 prompt 块、已经送到的块一概不动。
 * 一条都没命中时返回原数组（下游 memo 不用重算）。
 */
export function markQueued<B extends TimelineBlock>(
  blocks: readonly B[],
  held: ReadonlySet<number>
): readonly (B & QueuedMark)[] {
  if (held.size === 0) return blocks;
  let marked = false;
  const next = blocks.map((block) => {
    if (block.kind !== 'prompt' || !held.has(block.seq)) return block;
    marked = true;
    return { ...block, queued: true };
  });
  return marked ? next : blocks;
}

/**
 * 乐观气泡的临时 seq：负数，不会和 journal 里的 seq 撞。
 * 越早发的越靠前（先发的是 -1），和真实消息的顺序读起来一致。
 */
export function pendingBubbles(
  pending: readonly PendingPrompt[]
): readonly { readonly prompt: PendingPrompt; readonly seq: number }[] {
  return pending.map((prompt, index) => ({ prompt, seq: -1 - index }));
}

/**
 * 下一次该在多少毫秒后检查超时：取最近的一条「等回执」的消息；已经没有在等的就返回 null。
 * 过了超时点的返回 0（立刻复查），不返回负数。
 */
export function nextAckDelay(
  pending: readonly PendingPrompt[],
  now: number,
  timeoutMs: number = ACK_TIMEOUT_MS
): number | null {
  let soonest: number | null = null;
  for (const item of pending) {
    if (item.state !== 'sending') continue;
    const delay = Math.max(0, item.sentAt + timeoutMs - now);
    if (soonest === null || delay < soonest) soonest = delay;
  }
  return soonest;
}

/** 排队那一摞需要的送达字段（DeliveryDto 的子集，免得这里依赖 api.ts）。 */
export interface StackDelivery {
  readonly id: string;
  readonly seq: number;
  readonly state: string;
  readonly attempt: number;
  readonly createdAt: number;
}

/**
 * 输入框上方的排队消息（设计 01）：一次都没送过、还在排队的 prompt（state=queued、attempt=0），
 * 按队列顺序（createdAt、seq）排。文字和附件数取自时间线里同 seq 的 prompt 块。
 *
 * `hidden` 是时间线里不再画的 prompt：在这一摞里的，以及从这一摞撤回 / 改掉的
 * （cancelled 且 attempt=0，从没发给 agent，不算对话的一部分）。重试过又撤回的仍留在原位并带说明。
 */
export function queuedStack(
  deliveries: Iterable<StackDelivery>,
  blocks: readonly { readonly kind: string; readonly seq: number; readonly text?: unknown; readonly attachments?: unknown }[],
  reason?: 'offline' | 'starting' | 'blocked',
  endedSeqs?: Readonly<Record<string, number>>
): { readonly items: readonly { id: string; seq: number; text: string; attachments: number }[]; readonly hidden: ReadonlySet<number> } {
  const hidden = new Set<number>();
  const queued: StackDelivery[] = [];
  const all = [...deliveries];
  for (const d of all) {
    if (d.attempt !== 0) continue;
    const blocked = reason !== undefined || all.some((other) => other.seq < d.seq && HELD_STATES.has(other.state)
      && !(other.state === 'sending' && endedSeqs?.[other.id] !== undefined));
    if (d.state === 'queued' && blocked) { queued.push(d); hidden.add(d.seq); }
    if (d.state === 'cancelled') hidden.add(d.seq);
  }
  queued.sort((a, b) => a.createdAt - b.createdAt || a.seq - b.seq);
  const bySeq = new Map(blocks.filter((b) => b.kind === 'prompt').map((b) => [b.seq, b]));
  const items = queued.flatMap((d) => {
    const block = bySeq.get(d.seq);
    // 时间线里还没有这条（事件还没到）：先不进这一摞，也不藏，等下一次刷新
    if (!block) {
      hidden.delete(d.seq);
      return [];
    }
    return [{ id: d.id, seq: d.seq, text: typeof block.text === 'string' ? block.text : '', attachments: Array.isArray(block.attachments) ? block.attachments.length : 0 }];
  });
  return { items, hidden };
}

/** 从时间线里拿掉 `hidden` 里的 prompt 块；一个都没拿掉时返回原数组。 */
export function withoutPrompts<B extends TimelineBlock>(blocks: readonly B[], hidden: ReadonlySet<number>): readonly B[] {
  if (hidden.size === 0) return blocks;
  const next = blocks.filter((block) => block.kind !== 'prompt' || !hidden.has(block.seq));
  return next.length === blocks.length ? blocks : next;
}

/**
 * 排队的消息送达后摆在哪（设计 01）：journal 里它记在上一轮还在跑的时候，按 seq 会插在上一轮回答的中间。
 * 它在时间线里不再以排队气泡出现，送达后就应该从上一轮结束的地方开始：
 * 按队列顺序，前一条送达的精确 ended（`endedSeqs[前一条.id]`）在它之后时，把它挪到那条 ended 之后。
 * 只挪已经发出去的（sending / delivered）；没有精确 ended 的老数据不动。
 */
export function placeAfterTurns<B extends TimelineBlock>(
  blocks: readonly B[],
  deliveries: Iterable<StackDelivery>,
  endedSeqs: Readonly<Record<string, number>> | undefined
): readonly B[] {
  if (!endedSeqs) return blocks;
  const order = [...deliveries].filter((d) => d.state !== 'cancelled').sort((a, b) => a.createdAt - b.createdAt || a.seq - b.seq);
  let next: B[] | null = null;
  for (let index = 1; index < order.length; index++) {
    const current = order[index]!;
    const endSeq = endedSeqs[order[index - 1]!.id];
    if (endSeq === undefined || endSeq <= current.seq || (current.state !== 'sending' && current.state !== 'delivered')) continue;
    const list: B[] = next ?? [...blocks];
    const from = list.findIndex((block) => block.kind === 'prompt' && block.seq === current.seq);
    if (from < 0) continue;
    const [prompt] = list.splice(from, 1);
    let to = list.length;
    for (let at = 0; at < list.length; at++) {
      if (list[at]!.seq > endSeq) { to = at; break; }
    }
    list.splice(to, 0, prompt!);
    next = list;
  }
  return next ?? blocks;
}
