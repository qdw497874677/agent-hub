import type { ThreadDetailsRepo } from '@agent-hub/contract';
import { asWorkspaceId, sameRepoUrl, type FilesContextMember, type GitWorkflowService, type Project, type Session, type Subject, type WorkspaceFilesService, type WorkspaceRepository } from '@agent-hub/domain';

/** Caller has authorized the current session and project; services recheck file access. */
export async function projectThreadDetailsRepos(input: {
  subject: Subject | null; session: Session; project: Project;
  files: Pick<WorkspaceFilesService, 'context' | 'changes' | 'compareBranch'>;
  git: Pick<GitWorkflowService, 'state'>;
  workspaces: Pick<WorkspaceRepository, 'byId'>;
  selected?: { member: FilesContextMember; grouped: boolean };
}): Promise<ThreadDetailsRepo[] | undefined> {
  const { subject, session, project, files, git, workspaces } = input;
  const context = input.selected ? undefined : await files.context(subject, session.id);
  if (context && !context.ok) return undefined;
  const group = context?.ok ? context.value.group : undefined;
  const members = input.selected ? [input.selected.member] : group?.members ?? (session.workspaceId ? [{ workspaceId: session.workspaceId, name: '', state: 'ready' as const }] : []);
  return Promise.all(members.map(async (member): Promise<ThreadDetailsRepo> => {
    const workspace = await workspaces.byId(asWorkspaceId(member.workspaceId));
    const matching = workspace?.repoUrl ? project.repos.filter((r) => sameRepoUrl(r.url, workspace.repoUrl!)) : [];
    const repo = matching.length === 1 && (!('repoId' in member) || !member.repoId || member.repoId === matching[0]!.id) ? matching[0] : undefined;
    const result: ThreadDetailsRepo = { workspaceId: member.workspaceId, name: member.name || repo?.name || '工作区', ...(repo ? { repoId: repo.id } : {}), state: member.state };
    if (member.state !== 'ready') return result;
    const selector = (input.selected?.grouped ?? !!group) ? member.workspaceId : undefined;
    const state = await git.state(subject, session.id, selector);
    if (!state.ok) return { ...result, state: 'unavailable' };
    if (!state.value.isGit) return { ...result, state: 'not-git' };
    const changes = await files.changes(subject, session.id, 'head', undefined, selector);
    const baseResult: ThreadDetailsRepo = { ...result, branch: state.value.branch, ...(changes.ok ? { uncommitted: changes.value.files.length } : {}) };
    // A stored PR's owner/name is meaningful only for the registered GitHub repository.
    const github = repo && /^https:\/\/github\.com\/([^/]+\/[^/]+?)(?:\.git)?\/?$/i.exec(repo.url)?.[1];
    const candidates = github && state.value.repo?.toLowerCase() === github.toLowerCase() && state.value.branch
      ? state.value.pullRequests.filter((pr) => pr.repo.toLowerCase() === github.toLowerCase() && pr.branch === state.value.branch && (pr.workspaceId === member.workspaceId || (pr.workspaceId === null && pr.sessionId === session.id)) && safePrUrl(pr.url, github, pr.number)) : [];
    const pr = candidates.length === 1 ? candidates[0] : undefined;
    const withPr: ThreadDetailsRepo = { ...baseResult, ...(pr ? { pr: { number: pr.number, url: pr.url, state: pr.state } } : {}) };
    // Multiple matching PRs are ambiguous; do not silently select a configured base.
    const branch = candidates.length > 1 ? undefined : pr?.base || repo?.defaultBranch || undefined;
    if (!branch) return withPr;
    const compared = await files.compareBranch(subject, session.id, branch, repo!.url, selector);
    return { ...withPr, base: { branch, source: pr ? 'pr' : 'configured', ...(compared.ok ? compared.value : {}) } };
  }));
}

function safePrUrl(raw: string, repo: string, number: number): boolean {
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' && u.hostname.toLowerCase() === 'github.com' && !u.username && !u.password && !u.port && !u.search && !u.hash && u.pathname.toLowerCase() === `/${repo}/pull/${number}`.toLowerCase();
  } catch { return false; }
}
