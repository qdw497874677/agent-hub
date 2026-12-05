import type { Principal } from '../account.ts';
import { conflict } from '../errors.ts';
import { asAgentId, asProjectId, asWorkspaceId } from '../ids.ts';
import { parseHubModel } from '../provider.ts';
import { err, ok } from '../result.ts';
import { deriveSession } from '../session.ts';
import type { Deps } from './deps.ts';

type PlacementDeps = Pick<Deps, 'projects'|'workspaces'|'gateway'|'plannedWorktreeGuard'>;
type Placement = {teamId:string;projectId:string;workspaceId:string;workerId:string;root:string;agentId:string;model:string};

/** Resolve on every call. A previous placement is not authority to dispatch. */
export async function resolveTeamThreadPlacement(deps: PlacementDeps, input: Placement) {
  const deny = () => err(conflict('团队执行环境未获授权或已改变'));
  const { teamId, projectId, workspaceId, workerId, root, agentId, model } = input;
  if (!teamId || !root.startsWith('/') || root==='/' || !model.trim() || parseHubModel(model)) return deny();
  const project = await deps.projects.byId(asProjectId(projectId));
  const ws = await deps.workspaces.byId(asWorkspaceId(workspaceId));
  if (!project || project.deletedAt != null || project.teamId!==teamId || !ws || ws.teamId!==teamId ||
      ws.path!==root || ws.workerId!==workerId || ws.kind!=='long_lived' || ws.ownerTaskId || ws.groupId ||
      ws.state!=='ready' || (ws.setup && ws.setup.state!=='ready' && ws.setup.state!=='none') ||
      deps.plannedWorktreeGuard?.forOutput(ws.id)) return deny();
  const links = await deps.workspaces.linksOf(ws.id);
  if (links.length!==1 || links[0]!.projectId!==project.id) return deny();
  const workers = (await deps.gateway.status()).filter(w=>w.workerId===workerId);
  const worker = workers[0];
  if (workers.length!==1 || worker?.origin!=='remote' || worker.state!=='online' || !worker.agentIds?.includes(agentId)) return deny();
  const offers=worker.agentModels?.filter(o=>o.agentId===agentId);
  if (offers?.length!==1 || offers[0]!.readiness?.state!=='ready' || !offers[0]!.models.includes(model)) return deny();
  return ok({project,root:ws.path,protocol:null});
}

/** Preparation behind a Thread-scoped capability. No RPC, asset inheritance,
 * persistence, task creation, or generic Worker grant. */
export async function prepareTeamThreadBinding(
  deps: PlacementDeps & Pick<Deps,'now'>,
  input: Placement & {actor:Principal;stillAuthorized:()=>boolean},
) {
  const {actor,agentId,model,workspaceId,workerId,stillAuthorized}=input;
  const deny=()=>err(conflict('团队执行环境未获授权或已改变'));
  if (actor.via || actor.user.disabledAt!=null || actor.user.deletedAt!=null || !stillAuthorized()) return deny();
  const placed=await resolveTeamThreadPlacement(deps,input);
  if (!placed.ok) return placed;
  if (!stillAuthorized()) return deny();
  return deriveSession({task:null,agentId:asAgentId(agentId),model,now:deps.now(),workspaceId:asWorkspaceId(workspaceId),workerId,
    originProjectId:placed.value.project.id,createdBy:actor.user.id,assetIds:[],assetSetIds:[],options:{}});
}
