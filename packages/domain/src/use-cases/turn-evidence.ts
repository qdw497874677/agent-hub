import { isAskTool, isUnknownOutcomeEnded } from '../attention.ts';
import type { Delivery } from '../delivery.ts';
import type { JournalEntry } from '../event.ts';
import type { SessionId, Seq } from '../ids.ts';
import type { DeliveryQueue } from '../ports/delivery-queue.ts';
import type { SessionRepository } from '../ports/session-repository.ts';

/**
 * 「这一轮还在不在跑」的两处判断共用的**只读事实**。
 *
 * 这里只放两个用例都需要的、语义完全一致的有界读：精确 `inFlight`、最近的送达记录、
 * journal 尾窗（含截断判定）、以及尾部倒序扫描的骨架。判断本身不在这里统一：
 * 送达门（`delivery.ts` 的 `turnInProgress`）要先核对 delivered 的归属证据再看状态，
 * 切换门（`sessions.ts` 的 `turnStillRunning`）则先认非 running 为已停止。两套优先级
 * 各自留在原模块里，避免再长出第三个「通用 isBusy」把差别抹平。
 */

/** 送达记录的有界读窗口。精确 `inFlight` 不受它限制。 */
export const TURN_RECENT_WINDOW = 200;
/** journal 尾窗；读满且不从 seq 1 开始时无法证明更早的回合已结束。 */
export const TURN_JOURNAL_WINDOW = 2_000;

/**
 * 精确在途：只认队列里唯一那条 `sending`，不看 recent 窗口，也不看会话状态。
 * 没接送达队列（纯 journal 场景 / 老调用）时为空。
 */
export async function readInFlightTurn(
  deliveries: Pick<DeliveryQueue, 'inFlight'> | undefined,
  sessionId: SessionId
): Promise<Delivery | null> {
  return deliveries ? deliveries.inFlight(sessionId) : null;
}

/** 最近的送达记录（时间正序），只用于有界兜底；没有队列时为空。 */
export async function readRecentTurnDeliveries(
  deliveries: Pick<DeliveryQueue, 'recent'> | undefined,
  sessionId: SessionId
): Promise<readonly Delivery[]> {
  return deliveries ? deliveries.recent(sessionId, TURN_RECENT_WINDOW) : [];
}

export interface JournalTailRead {
  readonly entries: readonly JournalEntry[];
  /**
   * 窗口读满且不是从 seq 1 开始：更早的 prompt / ended 可能被截断，
   * 尾部没读到证据时不能据此判定空闲（fail closed）。
   */
  readonly truncated: boolean;
}

/** 读 journal 尾窗；截断判定基于原始窗口，调用方之后再过滤 / 跳过事件。 */
export async function readJournalTail(
  deps: { readonly sessions: Pick<SessionRepository, 'tail'> },
  sessionId: SessionId
): Promise<JournalTailRead> {
  const entries = await deps.sessions.tail(sessionId, TURN_JOURNAL_WINDOW);
  return { entries, truncated: entries.length >= TURN_JOURNAL_WINDOW && entries[0]!.seq > 1 };
}

/**
 * journal 尾部给出的这一轮证据：
 * - `idle`：尾部有结束证据，或窗口完整且没有未收尾的 prompt；
 * - `open`：最后一条未收尾的 prompt 还在等结束证据；
 * - `unknown`：结果未确认，或窗口被截断又没找到任何证据，无法证明结束。
 */
export type TurnTailVerdict = 'idle' | 'open' | 'unknown';

/**
 * 从尾部倒序扫描，跳过「还没开局」的 prompt（由调用方给判定：送达门排除所有未送达状态，
 * 切换门只排除 queued / undelivered / cancelled）。骨架共享，跳过集合仍是各自策略。
 */
export function turnVerdictInTail(
  tail: JournalTailRead,
  isUnstartedPrompt: (entry: JournalEntry) => boolean
): TurnTailVerdict {
  for (let i = tail.entries.length - 1; i >= 0; i--) {
    const entry = tail.entries[i]!;
    if (entry.event.kind === 'ended') return isUnknownOutcomeEnded(entry.event) ? 'unknown' : 'idle';
    if (entry.event.kind !== 'prompt') continue;
    if (isUnstartedPrompt(entry)) continue;
    return 'open';
  }
  return tail.truncated ? 'unknown' : 'idle';
}

export const STALL_WARNING_MARKER = '长时间无输出';
export const ORPHAN_WARNING_MARKER = '送达后没有进展';
type StallTurn = { readonly deliveryId: string } | { readonly promptSeq: Seq };

/** Read while holding the session queue. This is an observation, not terminal evidence. */
export async function observeStallTurn(
  deps: { readonly sessions: SessionRepository; readonly deliveries?: DeliveryQueue },
  sessionId: SessionId,
  marker: string = STALL_WARNING_MARKER
): Promise<{ readonly stallTurn: StallTurn; readonly dispatched: boolean; readonly lastProgressAt: number; readonly hasProgress: boolean; readonly noticed: boolean; readonly waiting: boolean } | null> {
  const session = await deps.sessions.byId(sessionId);
  if (!session) return null;
  const inFlight = await readInFlightTurn(deps.deliveries, sessionId);
  const recent = await readRecentTurnDeliveries(deps.deliveries, sessionId);
  if (inFlight && session.status === 'interrupted') return null;
  if (!inFlight && (session.status !== 'running' || recent.some((d) => d.state === 'sending'))) return null;
  let delivery = inFlight;
  if (!delivery) {
    delivery = [...recent].reverse().find((d) => d.state === 'delivered') ?? null;
  }
  let after: readonly JournalEntry[];
  let startAt: number;
  let stallTurn: StallTurn;
  if (delivery) {
    after = await deps.sessions.eventsAfter(sessionId, delivery.seq as Seq);
    if (inFlight && after.some(({ event }) =>
      (event.kind === 'diagnostic' && event.uncertainDeliveryId === inFlight.id) ||
      (event.kind === 'ended' && event.deliveryId === inFlight.id && isUnknownOutcomeEnded(event)))) return null;
    if (after.some((entry) => entry.event.kind === 'ended' && !isUnknownOutcomeEnded(entry.event) &&
      (entry.event.deliveryId === delivery!.id || (!inFlight && entry.event.deliveryId === undefined)))) return null;
    // Legacy delivered data has no reliable identity if another dispatched prompt intervened.
    if (!inFlight && recent.some((d) => d.seq > delivery!.seq && (d.state === 'sending' || d.state === 'delivered'))) return null;
    startAt = delivery.updatedAt;
    stallTurn = { deliveryId: delivery.id };
  } else {
    // An unowned legacy prompt is admissible only with a complete journal and delivery window.
    if (recent.length >= TURN_RECENT_WINDOW) return null;
    const tail = await readJournalTail(deps, sessionId);
    if (tail.truncated) return null;
    const owned = new Set(recent.map((d) => d.seq));
    let promptIndex = -1;
    for (let i = tail.entries.length - 1; i >= 0; i--) {
      const entry = tail.entries[i]!;
      if (entry.event.kind === 'ended') return null;
      if (entry.event.kind === 'prompt' && !owned.has(entry.seq)) { promptIndex = i; break; }
    }
    if (promptIndex < 0) return null;
    startAt = tail.entries[promptIndex]!.at;
    stallTurn = { promptSeq: tail.entries[promptIndex]!.seq };
    after = tail.entries.slice(promptIndex + 1);
  }
  let lastProgressAt = startAt;
  let hasProgress = false;
  let noticed = false;
  const approvals = new Set<string>();
  const asks = new Map<string, number>();
  for (const { event, at } of after) {
    if (event.kind === 'diagnostic') {
      if (!event.uncertainDeliveryId) {
        if (event.stallTurn) {
          if (('deliveryId' in stallTurn && 'deliveryId' in event.stallTurn && stallTurn.deliveryId === event.stallTurn.deliveryId) ||
              ('promptSeq' in stallTurn && 'promptSeq' in event.stallTurn && stallTurn.promptSeq === event.stallTurn.promptSeq)) noticed = true;
        } else if ([marker, STALL_WARNING_MARKER, ORPHAN_WARNING_MARKER].some((prefix) => event.text.startsWith(prefix))) noticed = true;
      }
      continue;
    }
    if (event.kind === 'approval') {
      if (event.phase === 'request') approvals.add(event.id); else approvals.delete(event.id);
      lastProgressAt = Math.max(lastProgressAt, at);
      hasProgress = true;
    } else if (event.kind === 'text' || event.kind === 'thinking' || event.kind === 'tool_call' || event.kind === 'tool_result' || event.kind === 'artifact' || event.kind === 'subagent') {
      lastProgressAt = Math.max(lastProgressAt, at);
      hasProgress = true;
      if (event.kind === 'tool_call' && isAskTool(event.name)) asks.set(event.name, (asks.get(event.name) ?? 0) + 1);
      if (event.kind === 'tool_result' && isAskTool(event.name)) asks.set(event.name, Math.max(0, (asks.get(event.name) ?? 0) - 1));
    }
  }
  return { stallTurn, dispatched: delivery !== null, lastProgressAt, hasProgress, noticed, waiting: approvals.size > 0 || [...asks.values()].some((count) => count > 0) };
}
