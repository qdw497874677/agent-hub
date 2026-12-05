/** Read-only, deliberately narrower than a project, session or machine DTO. Missing is not zero. */
export type ThreadDetailsSubject = { kind: 'thread' | 'session'; id: string };
export type ThreadDetailsInclude = 'tasks' | 'limits' | 'context' | 'load';
export type ThreadDetailsSection = 'summary' | 'environment' | 'repo' | 'services' | 'optional';
export interface ThreadDetailsRepo {
  workspaceId: string;
  name: string;
  repoId?: string;
  state: 'ready' | 'preparing' | 'failed' | 'unavailable' | 'not-git';
  branch?: string | null;
  base?: { branch: string; source: 'pr' | 'configured'; commit?: string; changedFiles?: number };
  uncommitted?: number;
  pr?: { number: number; url: string; state: 'open' | 'closed' | 'merged' };
}
export interface ThreadDetailsRelation {
  kind: 'parent' | 'fork' | 'transfer' | 'active-agent' | 'previous-agent' | 'side-chat';
  sessionId: string;
  projectId: string;
  label: string;
  status: string;
}
export interface ThreadDetailsDto {
  subject: ThreadDetailsSubject;
  /** Opaque reader/subject/binding consistency token on sectioned responses. Send as x-hub-details-scope on subsequent section reads.
   * A raw-authorized summary client may also pin known values using x-hub-expected-binding and/or x-hub-expected-session. */
  detailsScope?: string;
  /** Only when current canonical binding belongs to this Session AND the user may read this Thread. */
  automationThreadId?: string;
  environment?: { sessionId: string; projectId: string; bindingId?: string; workerId?: string; workerLabel?: string; workspaceId?: string; root: string };
  repoTargets?: { workspaceId: string; name: string }[];
  repositories?: ThreadDetailsRepo[];
  relations?: ThreadDetailsRelation[];
  services?: { id: string; name: string; port: number; workerId: string; workspaceId: string; openable: boolean }[];
  scripts?: boolean;
  tasks?: { label: string; status: string }[];
  limits?: { label: string; remaining: number; total?: number; resetsAt?: number }[];
  context?: { usedTokens: number | null; windowTokens: number };
  load?: { at: number; cpuPercent: number | null; memoryUsedBytes?: number; memoryTotalBytes?: number; diskUsedBytes?: number; diskTotalBytes?: number };
}
