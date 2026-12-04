import { asSessionId, authorizeSession, projectOfSessionOrigin, type Deps, type Principal } from '@agent-hub/domain';
import type { SqliteStore } from '@agent-hub/storage-sqlite';
import { loadActor } from './role-session.ts';

type Alias = { threadId: string; projectId: string; ownerId: string; provenance: string };
type Row = { [key: string]: unknown };
/** Construct from the migration's checked lookups and readLegacyThreadPage; never creates schema. */
export type LegacyThreadIndex = {
  bySession(id: string): Alias | null;
  byThread(id: string): (Alias & { sessionId: string }) | null;
  page(sessionId: string, after: number, limit: number): { rows: Row[]; hasMore: boolean; requireReindex: boolean };
  version(): string;
};
const idPattern = /^thread_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const fields: Record<string, readonly string[]> = {
  prompt: ['text','promptActor','queuedBehindInterrupted'], text: ['delta','subagentId','textOrigin'], thinking: ['delta','subagentId'],
  tool_call: ['name','input','subagentId'], tool_result: ['name','ok','durationMs','output','subagentId'],
  artifact: ['path','bytes','subagentId'], ended: ['outcome','reason','outcomeUnknown','deliveryId'],
  diagnostic: ['level','text'], context_usage: ['usedTokens','windowTokens','percent'],
  compaction: ['phase','reason','ok','tokensBefore','tokensAfter','summary','error'],
  approval: ['phase','id','title','detail','expiresAt','decision','by'],
  subagent: ['phase','id','parentId','depth','title','agent','status']
};
function displayEvent(row: Row): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(String(row.payload));
    if (!value || typeof value !== 'object' || Array.isArray(value)) return { kind: 'unavailable' };
    const event = value as Record<string, unknown>; const kind = event.kind;
    if (typeof kind !== 'string' || kind !== row.type || !Object.hasOwn(fields, kind) || event.messageSource !== undefined || event.handoff !== undefined) return { kind: 'unavailable' };
    const safe: Record<string, unknown> = { kind };
    for (const key of fields[kind]!) {
      const v = event[key];
      if (v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') safe[key] = v;
    }
    return safe;
  } catch { return { kind: 'unavailable' }; }
}

export function createLegacyThreadView(
  deps: Pick<Deps, 'access' | 'projects' | 'tasks' | 'sessions' | 'workspaces' | 'workspaceGroups'>,
  store: Pick<SqliteStore, 'users' | 'access'>,
  index: LegacyThreadIndex
) {
  async function checked(principal: Principal | null, alias: (Alias & { sessionId: string }) | null) {
    if (!principal || principal.via || !deps.access || !alias || principal.user.id !== alias.ownerId) return null;
    const version = index.version();
    const actor = await loadActor(store.users, store.access, principal.user.id, 'legacy-thread-view');
    if (!actor) return null;
    const session = await deps.sessions.byId(asSessionId(alias.sessionId));
    if (!session || session.createdBy !== alias.ownerId) return null;
    const project = await projectOfSessionOrigin(deps, session);
    if (!project || project.id !== alias.projectId || project.deletedAt !== null || !(await authorizeSession(deps.access, actor, project, session, 'session.read')).ok) return null;
    const expires = Math.min(Infinity, ...(actor.grants ?? []).map(g => g.expiresAt ?? Infinity));
    const fresh = index.bySession(alias.sessionId);
    if (Date.now() >= expires || version !== index.version() || !fresh || fresh.threadId !== alias.threadId || fresh.projectId !== alias.projectId || fresh.ownerId !== alias.ownerId || fresh.provenance !== alias.provenance) return null;
    return { alias, version, expires };
  }
  async function byThread(principal: Principal | null, id: string) {
    if (!idPattern.test(id)) return null;
    return checked(principal, index.byThread(id));
  }
  return {
    async marker(principal: Principal | null, sessionId: string) {
      const alias = index.bySession(sessionId);
      const found = await checked(principal, alias ? { ...alias, sessionId } : null);
      return found ? { threadId: found.alias.threadId, readOnly: true as const } : null;
    },
    async get(principal: Principal | null, id: string) {
      const found = await byThread(principal, id); if (!found) return null;
      const { alias } = found;
      return { thread: { threadId: alias.threadId, sessionId: alias.sessionId, projectId: alias.projectId, provenance: alias.provenance, readOnly: true, canSend: false } };
    },
    async events(principal: Principal | null, id: string, after: number, limit: number) {
      const found = await byThread(principal, id); if (!found) return null;
      const page = index.page(found.alias.sessionId, after, limit);
      if (found.version !== index.version() || Date.now() >= found.expires || !index.bySession(found.alias.sessionId)) return null;
      return { events: page.rows.map(row => ({ cursor: row.cursor, seq: row.seq, at: row.at, ...(row.turn === null ? {} : { turn: row.turn }), event: displayEvent(row) })), hasMore: page.hasMore, requireReindex: page.requireReindex };
    }
  };
}
export type LegacyThreadView = ReturnType<typeof createLegacyThreadView>;
