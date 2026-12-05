import { useEffect, useState } from 'react';
import type { DeliveryDto } from '@agent-hub/contract';
import type { Block } from './live-core.ts';
import { turnProgress, type TurnProgress } from './turn-progress.ts';

/** 秒数走一步的间隔：提示行只需要「在动」的感觉，不需要更细。 */
const TICK_MS = 1_000;

/**
 * 给 `turnProgress` 备好时间和起点。
 *
 * - 起点只能来自当前投递对应的运行时开始回执；没有证据时不显示时长。
 * - 只在有开始回执且等回复期间每秒推一次 `now`；回合结束 / 卸载清掉定时器。
 */
export function useTurnProgress(
  sessionId: string,
  blocks: readonly Block[],
  awaiting: boolean,
  agentLabel: string,
  deliveries: Iterable<DeliveryDto> = [],
  endedIds: readonly string[] = [],
  uncertainIds: readonly string[] = []
): TurnProgress | null {
  const [now, setNow] = useState(() => Date.now());
  const active = [...deliveries].find(d => d.state === 'sending' && d.runtimeStartedAt !== undefined && Number.isSafeInteger(d.runtimeStartedAt) && d.runtimeStartedAt >= 0 && !endedIds.includes(d.id) && !uncertainIds.includes(d.id));

  useEffect(() => {
    if (!awaiting || !active) return;
    // 一开轮就把时钟对准：否则长时间没等过回复时，`now` 还停在挂载那一刻。
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), TICK_MS);
    return () => clearInterval(timer);
  }, [awaiting, sessionId, active?.id, active?.runtimeStartedAt]);

  return turnProgress({
    blocks,
    awaiting,
    startedAt: active?.runtimeStartedAt ?? null,
    now,
    agentLabel,
    ...(active ? { promptSeq: active.seq, deliveryId: active.id } : {})
  });
}
