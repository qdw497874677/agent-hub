import { test } from 'node:test';
import assert from 'node:assert/strict';
import { asAgentId, createProject, createTask, createWorkspaceFilesService, deriveSession, newWorkspace, ok, withProjectRepos, type WorkspaceBrowser } from '@agent-hub/domain';
import { inMemoryDeps } from '@agent-hub/domain/testing';
import { projectThreadDetailsRepos } from './thread-details-repos.ts';
import { projectThreadDetailsRelations } from './thread-details-relations.ts';

async function world() {
  const { deps } = inMemoryDeps();
  const p = createProject({ name: 'p', now: 1 }); assert.ok(p.ok);
  const project = withProjectRepos(p.value, [{ id: 'r', name: 'repo', url: 'https://github.com/example/repo.git', defaultBranch: 'release' }]);
  await deps.projects.save(project);
  const t = createTask({ projectId: project.id, title: 'task', now: 1 }); assert.ok(t.ok); await deps.tasks.save(t.value);
  const w = newWorkspace({ projectId: project.id, workerId: null, path: '/fixture/repo', kind: 'temporary', source: 'worktree', ownerTaskId: t.value.id, repoUrl: project.repos[0]!.url, isGit: true, now: 1 }); assert.ok(w.ok); await deps.workspaces.save(w.value);
  const s = deriveSession({ task: t.value, agentId: asAgentId('test'), model: '', now: 1 }); assert.ok(s.ok);
  const session = { ...s.value, workspaceId: w.value.id }; await deps.sessions.save(session);
  const calls: string[] = [];
  const browser = {
    changes: async () => ok([{ path: 'wip', status: 'untracked', additions: 0, deletions: 0 }]),
    compareBranch: async (root: string, branch: string) => { calls.push(`${root}:${branch}`); return ok({ commit: 'abc', changedFiles: 2 }); }
  } as unknown as WorkspaceBrowser;
  const files = createWorkspaceFilesService({ ...deps, audit: { append: async () => {} }, local: browser, remote: () => browser, bases: { get: async () => null, setIfAbsent: async () => {} }, now: () => 1 });
  return { deps, project, session, files, calls };
}

test('repo projection uses authorized real files seam, exact PR base and separate uncommitted count', async () => {
  const w = await world();
  const pr = { repo: 'example/repo', workspaceId: w.session.workspaceId, sessionId: w.session.id, branch: 'feature', base: 'stable', number: 7, url: 'https://github.com/example/repo/pull/7', state: 'open' };
  const git = { state: async () => ok({ isGit: true, branch: 'feature', repo: 'example/repo', pullRequests: [pr] }) } as never;
  const rows = await projectThreadDetailsRepos({ ...w, subject: null, git, workspaces: w.deps.workspaces });
  assert.deepEqual(rows, [{ workspaceId: w.session.workspaceId, name: 'repo', repoId: 'r', state: 'ready', branch: 'feature', base: { branch: 'stable', source: 'pr', commit: 'abc', changedFiles: 2 }, uncommitted: 1, pr: { number: 7, url: pr.url, state: 'open' } }]);
  assert.deepEqual(w.calls, ['/fixture/repo:stable']);
  const ambiguous = { state: async () => ok({ isGit: true, branch: 'feature', repo: 'example/repo', pullRequests: [pr, { ...pr, number: 8, url: 'https://github.com/example/repo/pull/8' }] }) } as never;
  const other = await projectThreadDetailsRepos({ ...w, subject: null, git: ambiguous, workspaces: w.deps.workspaces });
  assert.equal(other?.[0]?.base, undefined);
});

test('relations derive real persisted immediate records; no generic, hidden or same-thread entity', async () => {
  const w = await world();
  const mk = async (extra: object) => { const s = deriveSession({ task: (await w.deps.tasks.byId(w.session.taskId!))!, agentId: asAgentId('child'), model: '', now: 2 }); assert.ok(s.ok); const child = { ...s.value, ...extra }; await w.deps.sessions.save(child); return child; };
  const child = await mk({ status: 'done' });
  const side = await mk({ kind: 'side', parentSessionId: w.session.id });
  const same = await mk({ origin: { kind: 'fork', fromSessionId: w.session.id, atSeq: 1 } });
  const hidden = await mk({});
  const fork = await mk({ origin: { kind: 'fork', fromSessionId: w.session.id, atSeq: 1 } });
  const transfer = await mk({});
  const relations = { immediate: () => ({ parentIds: [], forkChildIds: [same.id, fork.id], sideChildIds: [side.id], agentChildIds: [child.id, hidden.id, same.id], transferIds: [transfer.id, hidden.id, same.id] }) };
  const rows = await projectThreadDetailsRelations({ ...w, subject: null, deps: w.deps, relations, sameThread: async (id) => id === same.id || id === hidden.id });
  assert.deepEqual(rows.map((r) => [r.kind, r.sessionId]).sort(), [['previous-agent', child.id], ['side-chat', side.id], ['fork', fork.id], ['transfer', transfer.id]].sort());
  const reverse = await projectThreadDetailsRelations({ ...w, session: fork, subject: null, deps: w.deps, relations: { immediate: () => ({ parentIds: [], forkChildIds: [], sideChildIds: [], agentChildIds: [], transferIds: [] }) }, sameThread: async () => false });
  assert.deepEqual(reverse.map(r => [r.kind, r.sessionId]), [['fork', w.session.id]]);
  const overflow = await projectThreadDetailsRelations({ ...w, session: fork, subject: null, deps: w.deps, relations: { immediate: () => null }, sameThread: async () => false });
  assert.deepEqual(overflow, []);
});

test('authorization denial reaches real files boundary without worker calls; relation destinations are reauthorized', async () => {
  const w = await world();
  const access = { context: async () => ({ hubTeamId: 'team', settings: { membersCanAddMachines: false } }), worker: async () => ({ kind: 'worker' as const, id: 'local', teamId: 'team', createdBy: null }) };
  const deniedFiles = createWorkspaceFilesService({ ...w.deps, access, audit: { append: async () => {} }, local: { compareBranch: async () => { throw new Error('must not call worker'); } } as unknown as WorkspaceBrowser, remote: () => { throw new Error('must not call worker'); }, bases: { get: async () => null, setIfAbsent: async () => {} }, now: () => 1 });
  assert.equal(await projectThreadDetailsRepos({ ...w, subject: null, files: deniedFiles, git: { state: async () => { throw new Error('must not call git'); } } as never, workspaces: w.deps.workspaces }), undefined);
  const child = deriveSession({ task: (await w.deps.tasks.byId(w.session.taskId!))!, agentId: asAgentId('hidden'), model: '', now: 2 }); assert.ok(child.ok); await w.deps.sessions.save(child.value);
  const rows = await projectThreadDetailsRelations({ ...w, subject: null, deps: { ...w.deps, access }, relations: { immediate: () => ({ parentIds: [], forkChildIds: [child.value.id], sideChildIds: [], agentChildIds: [], transferIds: [child.value.id] }) }, sameThread: async () => false });
  assert.deepEqual(rows, []);
});
