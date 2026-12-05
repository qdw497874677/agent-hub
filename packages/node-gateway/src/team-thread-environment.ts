import { createHash } from 'node:crypto';
import type { TeamThreadEnvironment } from '@agent-hub/domain';

/** Stable, versioned digest; never expose the workspace path in Worker inventory. */
export function teamThreadEnvironmentDigest(environment: TeamThreadEnvironment, workspaceRoot: string): string {
  return createHash('sha256').update(JSON.stringify(['team_thread_environment_v1', environment.teamId, environment.projectId,
    environment.workspaceId, environment.workerId, environment.agentId, environment.model, environment.imageId,
    environment.volumeName, workspaceRoot])).digest('hex');
}

export const TEAM_THREAD_PROOF_TTL_MS = 30_000;
export const TEAM_THREAD_PROBE_INTERVAL_MS = 10_000;
