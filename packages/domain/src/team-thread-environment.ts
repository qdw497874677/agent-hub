import type { TeamThreadEnvironment } from './ports/node-gateway.ts';

type Route = TeamThreadEnvironment & { readonly workspaceRoot: string };

/** A volume and root belong to one project workspace on one Worker. Multiple
 * agent/model routes can share that placement, but a route has only one image. */
export function teamThreadRoutesConflict(a: Route, b: Route): boolean {
  if (a.workerId !== b.workerId) return false;
  const sameWorkspace = a.teamId === b.teamId && a.projectId === b.projectId && a.workspaceId === b.workspaceId;
  const sameVolume = a.volumeName === b.volumeName;
  const sameRoot = a.workspaceRoot === b.workspaceRoot;
  if (sameWorkspace && sameVolume && sameRoot) return a.agentId === b.agentId && a.model === b.model;
  return sameWorkspace || sameVolume || sameRoot;
}
