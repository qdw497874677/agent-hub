import type { Principal } from '../account.ts';
import { conflict } from '../errors.ts';
import { asAgentId, asProjectId, asWorkspaceId } from '../ids.ts';
import { parseHubModel } from '../provider.ts';
import { err } from '../result.ts';
import { deriveSession } from '../session.ts';
import type { Deps } from './deps.ts';

/** Pure preparation behind a server-created, Thread-scoped capability. No RPC,
 * asset inheritance, persistence, task creation, or generic Worker grant. */
export async function prepareTeamThreadBinding(
  deps: Pick<Deps, 'projects'|'workspaces'|'gateway'|'now'|'plannedWorktreeGuard'>,
  input: {actor:Principal;teamId:string;projectId:string;workspaceId:string;workerId:string;root:string;agentId:string;model:string;stillAuthorized:()=>boolean},
) {
  const deny = () => err(conflict('团队执行环境未获授权或已改变'));
  const { actor, teamId, projectId, workspaceId, workerId, root, agentId, model } = input;
  if (actor.via || actor.user.disabledAt != null || actor.user.deletedAt != null ||
      !teamId || !root.startsWith('/') || root==='/' || !model.trim() || parseHubModel(model) || !input.stillAuthorized()) return deny();
  const project = await deps.projects.byId(asProjectId(projectId));
  const ws = await deps.workspaces.byId(asWorkspaceId(workspaceId));
  if (!project || project.deletedAt != null || project.teamId!==teamId || !ws || ws.teamId!==teamId ||
      ws.path!==root || ws.workerId!==workerId || ws.kind!=='long_lived' || ws.ownerTaskId || ws.groupId ||
      ws.state!=='ready' || (ws.setup && ws.setup.state!=='ready' && ws.setup.state!=='none') ||
      deps.plannedWorktreeGuard?.forOutput(ws.id)) return deny();
  const links = await deps.workspaces.linksOf(ws.id);
  if (links.length!==1 || links[0]!.projectId!==project.id) return deny();
  const worker = (await deps.gateway.status()).find(w=>w.workerId===workerId && w.origin==='remote' && w.state==='online');
  if (!worker?.agentIds?.includes(agentId) || !worker.agentModels?.some(o=>o.agentId===agentId && o.readiness?.state==='ready' && o.models.includes(model)) ||
      !input.stillAuthorized()) return deny();
  return deriveSession({task:null,agentId:asAgentId(agentId),model,now:deps.now(),workspaceId:ws.id,workerId,
    originProjectId:project.id,createdBy:actor.user.id,assetIds:[],assetSetIds:[],options:{}});
}
