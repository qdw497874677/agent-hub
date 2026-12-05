/** Open a Hub conversation, not a provider session or a Git worktree. Authority is never an input. */
export type OpenThreadSource = { kind: 'thread' | 'session'; id: string };
export type OpenThreadPosition = 'topLevel' | 'child';
export type OpenThreadContext = { kind: 'fresh' } | { kind: 'fork'; turnId?: string };
export type OpenThreadFirstTurn = { kind: 'none' } | { kind: 'send'; text: string };
export interface OpenThreadInput {
  requestKey: string;
  source: OpenThreadSource;
  position: OpenThreadPosition;
  context: OpenThreadContext;
  firstTurn: OpenThreadFirstTurn;
  target?: { agentId: string; model?: string };
  title?: string;
}
export type OpenThreadContextState = 'fresh' | 'pending' | 'native' | 'portable' | 'unavailable' | 'unknown';
export interface OpenThreadReceipt {
  threadId: string;
  position: OpenThreadPosition;
  contextState: OpenThreadContextState;
  /** A task was reserved by its Agent. Consent is not a dispatch receipt. */
  firstTurnPending?: 'consent';
  /** Admission only. This receipt cannot establish that the agent has run. */
  firstTurn?: { turnId: string; deliveryId: string; state: 'accepted' };
}
/** A real, authorized conversation with no execution segment yet. */
export interface EmptyThreadDto {
  threadId: string; projectId: string; state: 'empty';
  agentId: string; model: string; canSend: boolean; title?: string;
  /** Only provided for a proven explicit fork; not evidence of execution or consent. */
  context?: 'fork';
  /** The caller may review consent but cannot replace this reserved task. */
  pendingAgentFirst?: true;
}
