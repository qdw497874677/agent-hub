import type { DeliveryDto } from '@agent-hub/contract';

/** Format only supplied, valid runtime evidence; never infer an end from the local clock. */
export function formatTurnDuration(startedAt: number | undefined, endedAt: number | undefined): string | null {
  if (typeof startedAt !== 'number' || typeof endedAt !== 'number' || !Number.isSafeInteger(startedAt) || !Number.isSafeInteger(endedAt) || startedAt < 0 || endedAt < startedAt) return null;
  const seconds = Math.floor((endedAt - startedAt) / 1000);
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor(seconds / 60) % 60;
  const rest = seconds % 60;
  return hours ? `${hours}:${String(minutes).padStart(2, '0')}:${String(rest).padStart(2, '0')}` : `${minutes}:${String(rest).padStart(2, '0')}`;
}

/** The delivery must belong to this session and prompt and have a definite matching end. */
export function completedDeliveryDuration(delivery: DeliveryDto | undefined, sessionId: string, seq: number, endedIds: readonly string[], uncertainIds: readonly string[]): string | null {
  if (!delivery || delivery.kind !== 'prompt' || delivery.sessionId !== sessionId || delivery.seq !== seq || !delivery.id || !endedIds.includes(delivery.id) || uncertainIds.includes(delivery.id) || (delivery.state !== 'delivered' && delivery.state !== 'sending')) return null;
  return formatTurnDuration(delivery.runtimeStartedAt, delivery.runtimeEndedAt);
}
