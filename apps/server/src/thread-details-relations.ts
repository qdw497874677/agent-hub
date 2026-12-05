import type { ThreadDetailsRelation } from '@agent-hub/contract';
import { asSessionId, authorizeSession, projectOfSessionOrigin, type AccessPolicy, type Deps, type Project, type Session, type Subject } from '@agent-hub/domain';
import type { ThreadDetailImmediateRelations } from '@agent-hub/storage-sqlite';

/** sameThread must consult canonical current and historical bindings; unknown must return true. */
export async function projectThreadDetailsRelations(input: {
  subject: Subject | null; session: Session; project: Project;
  deps: Pick<Deps, 'sessions' | 'tasks' | 'projects' | 'workspaces' | 'workspaceGroups' | 'bots'> & { access?: AccessPolicy };
  relations: { immediate(sessionId: string): ThreadDetailImmediateRelations | null };
  sameThread: (sessionId: string) => Promise<boolean>;
}): Promise<ThreadDetailsRelation[]> {
  const { subject, session, deps, relations, sameThread } = input;
  const output: ThreadDetailsRelation[] = [];
  const seen = new Set<string>();
  async function add(id: string, kind: ThreadDetailsRelation['kind']) {
    if (id === session.id || seen.has(`${kind}:${id}`) || await sameThread(id)) return;
    const target = await deps.sessions.byId(asSessionId(id));
    const owner = target ? await projectOfSessionOrigin(deps, target) : null;
    if (!(await authorizeSession(deps.access, subject, owner, target, 'session.read')).ok || !target || !owner) return;
    seen.add(`${kind}:${id}`);
    output.push({ kind, sessionId: target.id, projectId: owner.id, label: target.title || String(target.agentId), status: target.status });
  }
  if (session.kind === 'side' && session.parentSessionId) await add(session.parentSessionId, 'parent');
  if (session.origin.kind === 'fork') await add(session.origin.fromSessionId, 'fork');
  const direct = relations.immediate(session.id);
  if (!direct) return [];
  for (const id of direct.parentIds) await add(id, 'parent');
  for (const id of direct.forkChildIds) await add(id, 'fork');
  for (const id of direct.sideChildIds) await add(id, 'side-chat');
  for (const id of direct.transferIds) await add(id, 'transfer');
  for (const id of direct.agentChildIds) {
    const child = await deps.sessions.byId(asSessionId(id));
    if (!child || child.kind === 'side') continue;
    if (child.status === 'running') await add(id, 'active-agent');
    else if (child.status === 'done' || child.status === 'stopped' || child.status === 'failed') await add(id, 'previous-agent');
  }
  return output;
}
