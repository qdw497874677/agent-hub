import { asSessionId, optionValues, type NodeGateway, type RuntimeOption, type SessionRepository } from '@agent-hub/domain';
import type { ForkSource } from './thread-fork-context.ts';

function selectedWindow(options: readonly RuntimeOption[]) {
  const models = options.filter(o => o.category === 'model');
  if (models.length !== 1) return null;
  const option = models[0]!;
  if (option.kind !== 'select' || typeof option.current !== 'string') return null;
  const choices = optionValues(option).filter(v => v.value === option.current);
  const size = choices[0]?.metadata?.contextWindow;
  return choices.length === 1 && Number.isSafeInteger(size) && size! > 0 ? { model: option.current, size: size! } : null;
}

/** A same-recipient window can also come from this exact live source.
 * Never treat a saved generic Session option as a current Worker report. */
export function createForkWindowEvidence(sessions: Pick<SessionRepository,'byId'>,
  gateway: () => Pick<NodeGateway,'sessionStartReadiness'|'sessionStartConnection'> | undefined) {
  type Proof = { workerId: string; attempt: string; connection: string; ref: string; model: string; size: number };
  const proofs = new Map<string, Proof>();
  return {
    observe(workerId: string, id: string, attempt: string, connection: string, ref?: string, options?: readonly RuntimeOption[]) {
      proofs.delete(id);
      const selected = options && selectedWindow(options);
      if (!ref || !selected || !connection || !attempt) return;
      if (proofs.size >= 2048) proofs.delete(proofs.keys().next().value!);
      proofs.set(id, { workerId, attempt, connection, ref, ...selected });
    },
    async read(worker: string, agent: string, model: string, source?: ForkSource) {
      if (!source || source.workerId !== worker || source.agentId !== agent || source.model !== model) return null;
      const p = proofs.get(source.sessionId);
      if (!p || p.workerId !== worker || p.model !== model) return null;
      const id = asSessionId(source.sessionId), s = await sessions.byId(id);
      const port = gateway(), ready = port?.sessionStartReadiness?.(id, worker);
      if (!s || s.workerId !== worker || s.agentId !== agent || s.model !== model || s.agentSessionRef !== p.ref ||
          s.workspaceId !== source.workspaceId || p !== proofs.get(id) || ready?.state !== 'ready' || ready.startAttemptId !== p.attempt ||
          port?.sessionStartConnection?.(worker) !== p.connection) return null;
      const saved = selectedWindow(s.optionSpec);
      return saved?.model === p.model && saved.size === p.size ? p.size : null;
    }
  };
}
