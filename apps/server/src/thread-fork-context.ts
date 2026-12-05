import { createHash } from 'node:crypto';
import { buildAgentHandoffHistory, type AgentHandoffDeliveryEvidence, type JournalEntry, type Principal } from '@agent-hub/domain';
import type { FrozenTurn } from '@agent-hub/storage-sqlite';

/** Server-derived identities only: these are never accepted directly from an external request. */
export type ForkSource = {
  readonly projectId: string; readonly threadId?: string; readonly bindingId?: string;
  readonly sessionId: string; readonly ownerId: string; readonly workerId: string;
  readonly workspaceId: string; readonly root: string; readonly agentId: string; readonly model: string;
};
export type ForkTarget = {
  readonly threadId: string; readonly ownerId: string; readonly projectId: string; readonly workerId: string; readonly workspaceId: string;
  readonly agentId: string; readonly model: string;
};
export type FrozenFork = { readonly source: ForkSource; readonly boundary: FrozenTurn };
export type ForkPrepared = { readonly kind: 'portable'; readonly deliveryText: string; readonly historyHash: string };
export type ForkUnavailable = { readonly kind: 'unavailable' | 'unknown' };
export type ForkActor = { readonly principal: Principal; readonly kind: 'human' | 'agent' };

/** Each callback is a trusted server adapter, never values asserted by the tool caller.
 * `resolve` must authorize current access and reject noncanonical/alias Thread bindings;
 * independent sessions must be checked with their actual session/project permissions.
 * `authorize` checks live source/target/worker/provider permissions AND current exact
 * recipient allowlist and explicit consent; old consent alone is not authority. */
export type ThreadForkAdapters<Actor, SourceRequest> = {
  resolve(actor: Actor, request: SourceRequest): Promise<ForkSource | null>;
  resolveFrozen(actor: Actor, source: ForkSource): Promise<ForkSource | null>;
  authorize(actor: Actor, frozen: FrozenFork, target: ForkTarget): Promise<boolean>;
  latest(sessionId: string): FrozenTurn | null;
  turn(sessionId: string, turn: number): FrozenTurn | null;
  byTurnId(sessionId: string, turnId: string): FrozenTurn | null;
  history(sessionId: string, cursor: number): Promise<{ entries: readonly JournalEntry[]; deliveries: readonly AgentHandoffDeliveryEvidence[] }>;
  window(target: ForkTarget, source: ForkSource): Promise<number | null>;
  /** Read durable attempt state. 'unknown' is read-only and may never fall back. */
  attempt(frozen: FrozenFork, target: ForkTarget): Promise<'none' | 'unsupported' | 'unknown' | 'native'>;
};

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const unavailable = (): ForkUnavailable => ({ kind: 'unavailable' });
const validTarget = (source: ForkSource, target: ForkTarget) =>
  source.projectId === target.projectId && source.workerId === target.workerId && source.workspaceId === target.workspaceId;

/** No runtime calls: opening an addressable fork is strictly side-effect free.
 * No integrated runtime currently proves inclusive terminal boundaries + independent
 * identity, so this implementation deliberately never reports native. */
export function createThreadForkService<Actor, SourceRequest>(deps: ThreadForkAdapters<Actor, SourceRequest>) {
  async function live(actor: Actor, frozen: FrozenFork, target: ForkTarget): Promise<boolean> {
    if (!validTarget(frozen.source, target) || frozen.boundary.sessionId !== frozen.source.sessionId) return false;
    const source = await deps.resolveFrozen(actor, frozen.source);
    if (!source || !same(source, frozen.source) || !same(deps.turn(source.sessionId, frozen.boundary.turn), frozen.boundary)) return false;
    return deps.authorize(actor, frozen, target);
  }
  async function prepare(actor: Actor, frozen: FrozenFork, target: ForkTarget, text: string): Promise<ForkPrepared | ForkUnavailable> {
      if (!text.trim() || !await live(actor, frozen, target)) return unavailable();
      const attempt = await deps.attempt(frozen, target);
      if (attempt === 'unknown' || attempt === 'native') return { kind: 'unknown' };
      const windowTokens = await deps.window(target, frozen.source);
      if (windowTokens === null) return unavailable();
      try {
        const history = await deps.history(frozen.source.sessionId, frozen.boundary.endedSeq);
        // A readable team thread does not imply authority to disclose other members'
        // messages. Remove their prompts; the projector keys assistant text to an
        // eligible prompt and therefore also drops their associated output.
        const entries = history.entries.filter(({event}) => event.kind !== 'prompt' || event.author?.id === frozen.source.ownerId);
        const projection = buildAgentHandoffHistory({ sourceSessionId: frozen.source.sessionId, cursor: frozen.boundary.endedSeq, entries, deliveries: history.deliveries, windowTokens, currentText: text });
        if (!projection.text || !await live(actor, frozen, target)) return unavailable();
        const after = await deps.attempt(frozen, target);
        if (after === 'unknown' || after === 'native') return { kind: 'unknown' };
        return { kind: 'portable', deliveryText: projection.deliveryText, historyHash: createHash('sha256').update(projection.deliveryText).digest('hex') };
      } catch { return unavailable(); }
  }
  return {
    async freeze(actor: Actor, request: SourceRequest, turnId?: string): Promise<FrozenFork | null> {
      const source = await deps.resolve(actor, request);
      if (!source) return null;
      const boundary = turnId === undefined ? deps.latest(source.sessionId) : deps.byTurnId(source.sessionId, turnId);
      if (!boundary || boundary.sessionId !== source.sessionId) return null;
      const current = await deps.resolveFrozen(actor, source);
      return current && same(source, current) && same(deps.turn(source.sessionId, boundary.turn), boundary) ? { source, boundary } : null;
    },
    prepare,
    async guard(actor: Actor, frozen: FrozenFork, target: ForkTarget, text: string, historyHash: string, actualPayload: string): Promise<boolean> {
      const prepared = await prepare(actor, frozen, target, text);
      return prepared.kind === 'portable' && prepared.historyHash === historyHash && prepared.deliveryText === actualPayload;
    },
  };
}
