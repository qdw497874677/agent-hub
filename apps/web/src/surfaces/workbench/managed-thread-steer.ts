import { threadRequest } from './thread-draft-storage.ts';

/** Bind every request to the account that owns this mounted composer. */
export function managedRequest<T>(accountId: string, path: string, init?: RequestInit) {
  const headers = new Headers(init?.headers);
  headers.set('X-Hub-Expected-Account', accountId);
  return threadRequest<T>(path, { ...init, headers });
}

export type SteerAvailability = { available: boolean; turnId?: string; agentId?: string; model?: string };
export type SteerIntent = { messageId: string; text: string; selection: { agentId: string; model: string }; expectedTurnId: string };
export type SteerReceipt = { threadId: string; messageId: string; turnId: string; state: 'accepted' | 'not_sent' | 'unknown' };

export function steerReceiptMatches(receipt: SteerReceipt | null | undefined, threadId: string, intent: SteerIntent): receipt is SteerReceipt {
  return !!receipt && receipt.threadId === threadId && receipt.messageId === intent.messageId && receipt.turnId === intent.expectedTurnId && ['accepted', 'not_sent', 'unknown'].includes(receipt.state);
}

export function usableSteer(value: SteerAvailability | null, target: { agentId: string; model: string } | undefined, active: { agentId: string; model: string }): value is SteerAvailability & { turnId: string } {
  return !!value && value.available === true && typeof value.turnId === 'string' && /^[a-zA-Z0-9_.:-]{1,128}$/.test(value.turnId) && !!target && value.agentId === target.agentId && value.model === target.model && target.agentId === active.agentId && target.model === active.model;
}
