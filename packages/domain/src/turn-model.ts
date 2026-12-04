import type { SessionId } from './ids.ts';
import type { SessionEvent } from './event.ts';
import type { Delivery } from './delivery.ts';
import type { Session } from './session.ts';
import type { PromptAck } from './use-cases/conversation.ts';

export type TurnModelSelection = { readonly agentId: string; readonly model: string };
export type TurnModelHead = { readonly sessionId: SessionId; readonly headId: string; readonly actorId: string; readonly loginId: string; readonly selection: TurnModelSelection };
export interface TurnModels {
  admit?(session: Session): Promise<boolean>;
  prepare(head: TurnModelHead): Promise<{ status: 'ready'; generation: string; agentSessionRef: string } | { status: 'host' } | { status: 'waiting' } | { status: 'blocked'; reason: string }>;
  verify(head: TurnModelHead, generation: string): Promise<boolean>;
  /** True only for an identified queue-owned preparation, never manual/legacy resumes. */
  allowIngress(sessionId: SessionId): boolean;
}

export interface HumanPromptStore {
  hasReceipt(sessionId: SessionId, clientMessageId: string): Promise<boolean>;
  lookup(sessionId: SessionId, clientMessageId: string, actorId: string, fingerprint: string): Promise<{ kind: 'missing' } | { kind: 'conflict' } | { kind: 'replay'; ack: PromptAck }>;
  admit(input: { sessionId: SessionId; actorId: string; clientMessageId?: string; fingerprint: string; event: Extract<SessionEvent, {kind:'prompt'}>; payload: Delivery['payload']; deliveryId: string; now: number }): Promise<
    | { kind: 'accepted'; ack: PromptAck; session: Session; event: Extract<SessionEvent, {kind:'prompt'}>; delivery: Delivery; send: boolean }
    | { kind: 'replay'; ack: PromptAck }
    | { kind: 'conflict' }
  >;
}
