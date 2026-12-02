import type { PersistentAgentGrant } from '../../bot-grant.ts';
import type { PersistentAgent, BotId } from '../../bot.ts';
import type { WorkLogEntry } from '../../work-log.ts';
import type { WorkLogRepository } from '../../ports/work-log-repository.ts';
import type { SecretVault } from '../../ports/secret-vault.ts';
import { canonicalLink, type SessionLink } from '../../session-link.ts';
import type { SessionLinkRepository } from '../../ports/session-link-repository.ts';
import { isContainerSession, MODEL_PINNED } from '../../session.ts';
import type {
  AgentProfile,
  AgentProfileRepository,
  Artifact,
  ArtifactRepository,
  AssetSet,
  AssetSetRepository,
  CanvasLayout,
  JournalEntry,
  LayoutStore,
  PersistentAgentRepository,
  Project,
  ProjectRepository,
  ProjectWorkspaceLink,
  Session,
  SessionRepository,
  Task,
  TaskRepository,
  Workspace,
  WorkspaceFS,
  WorkspaceGroup,
  WorkspaceGroupId,
  WorkspaceGroupRepository,
  WorkspaceClaim,
  WorkspaceClaimOutcome,
  WorkspaceRepository,
  WorkspaceSaveOutcome,
  WorkspaceTransfer,
  WorkspaceTransferOutcome
} from '../../index.ts';
import { normalizePath, ok } from '../../index.ts';

/** 各仓储的内存实现（projects / tasks / sessions / workspaces / …），语义与 SQLite 实现保持一致。 */

export function fakeProjects(workspaces: Pick<WorkspaceRepository, 'claim' | 'unlink'> = fakeWorkspaces()): ProjectRepository {
  const rows = new Map<string, Project>();
  return {
    async save(project) {
      rows.set(project.id, project);
    },
    async saveWithWorkspaceClaim(project, claim) {
      const outcome = await workspaces.claim(claim);
      if (outcome.status === 'conflict') return { status: 'conflict', owner: outcome.owner };
      if (outcome.status === 'ambiguous') return { status: 'ambiguous', candidates: outcome.candidates };
      try {
        rows.set(project.id, project);
      } catch (error) {
        if (outcome.status === 'claimed') await workspaces.unlink(claim.projectId, claim.workspaceId);
        throw error;
      }
      return { status: 'saved', link: outcome.link };
    },
    async byId(id) {
      return rows.get(id) ?? null;
    },
    async list() {
      return [...rows.values()].filter((p) => p.deletedAt === null);
    },
    async listDeleted() {
      return [...rows.values()].filter((p) => p.deletedAt !== null);
    },
    async remove(id) {
      rows.delete(id);
    }
  };
}

/** 密钥箱的替身：内存 Map（`put` 覆盖、`reveal` 只回存在的名字）。 */
export function fakeSecrets(): SecretVault & { rows: Map<string, string> } {
  const rows = new Map<string, string>();
  return {
    rows,
    async list() {
      return [...rows.entries()].map(([name, value]) => ({ name, updatedAt: value.length }));
    },
    async put(name, value) {
      rows.set(name, value);
    },
    async remove(name) {
      return rows.delete(name);
    },
    async reveal(names) {
      return Object.fromEntries(names.flatMap((name) => (rows.has(name) ? [[name, rows.get(name)!]] : [])));
    }
  };
}

export function fakeAssetSets(): AssetSetRepository & { rows: Map<string, AssetSet> } {
  const rows = new Map<string, AssetSet>();
  return {
    rows,
    async byId(id) {
      return rows.get(id) ?? null;
    },
    async listByTeam(teamId) {
      return [...rows.values()].filter((set) => set.teamId === teamId).sort((a, b) => b.updatedAt - a.updatedAt);
    },
    async save(set) {
      rows.set(set.id, set);
    },
    async remove(id) {
      rows.delete(id);
    }
  };
}

export function fakeWorkspaces(): WorkspaceRepository & { rows: Map<string, Workspace>; links: ProjectWorkspaceLink[] } {
  const rows = new Map<string, Workspace>();
  const links: ProjectWorkspaceLink[] = [];
  const all = () => [...rows.values()].sort((a, b) => a.createdAt - b.createdAt);
  const placePeers = (workspace: Workspace): Workspace[] => {
    const path = normalizePath(workspace.path);
    return all().filter(
      (peer) =>
        peer.id !== workspace.id &&
        peer.kind === 'long_lived' &&
        peer.state !== 'removed' &&
        peer.teamId === workspace.teamId &&
        peer.workerId === workspace.workerId &&
        normalizePath(peer.path) === path
    );
  };
  const ambiguousAtPlace = (workspaceId: string): Workspace[] | null => {
    const workspace = rows.get(workspaceId);
    if (!workspace || workspace.kind !== 'long_lived' || workspace.state === 'removed') return null;
    const peers = placePeers(workspace);
    return peers.length > 0 ? [workspace, ...peers] : null;
  };
  return {
    rows,
    links,
    async save(workspace): Promise<WorkspaceSaveOutcome> {
      const target = { ...workspace, path: normalizePath(workspace.path) };
      const previous = rows.get(target.id) ?? null;
      const fresh = previous === null;
      const moved =
        previous !== null &&
        (previous.teamId !== target.teamId ||
          previous.workerId !== target.workerId ||
          normalizePath(previous.path) !== target.path);
      const liveLongLived = target.kind === 'long_lived' && target.state !== 'removed';
      const wasLiveLongLived = previous !== null && previous.kind === 'long_lived' && previous.state !== 'removed';
      const becomingLive = liveLongLived && !wasLiveLongLived;
      if (liveLongLived && (fresh || moved || becomingLive)) {
        const peers = placePeers(target);
        if (peers.length > 1) return { status: 'ambiguous', candidates: peers };
        const peer = peers[0];
        if (fresh && peer) return { status: 'existing', workspace: peer };
        if (!fresh && peer) return { status: 'place-taken', existing: peer };
      }
      let stored = target;
      if (fresh && target.kind === 'long_lived' && target.projectId !== null) {
        const current = links.filter((l) => l.workspaceId === target.id);
        if (current.length === 0) {
          links.push({ projectId: target.projectId, workspaceId: target.id, linkedBy: null, linkedAt: target.createdAt });
        } else if (!current.some((l) => l.projectId === target.projectId)) {
          // 和 SQLite 适配器一致：已有别的项目时按团队级工作空间保存，不留下矛盾的 project_id。
          stored = { ...target, projectId: null };
        }
        // 同项目则视为已认领，元数据也不改。
      }
      rows.set(target.id, stored);
      return { status: 'saved', workspace: stored };
    },
    async byId(id) {
      return rows.get(id) ?? null;
    },
    async byProject(projectId) {
      const linked = new Set(links.filter((l) => l.projectId === projectId).map((l) => l.workspaceId as string));
      return all().filter((w) => (w.kind === 'temporary' ? w.projectId === projectId : linked.has(w.id)));
    },
    async longLived() {
      return all().filter((w) => w.kind === 'long_lived' && w.state !== 'removed');
    },
    async claim(claim: WorkspaceClaim): Promise<WorkspaceClaimOutcome> {
      const ambiguous = ambiguousAtPlace(claim.workspaceId);
      const current = links.filter((l) => l.workspaceId === claim.workspaceId);
      if (ambiguous) {
        if (current.length === 1 && current[0]!.projectId === claim.projectId) return { status: 'owned', link: current[0]! };
        return { status: 'ambiguous', candidates: ambiguous };
      }
      const same = current.find((l) => l.projectId === claim.projectId);
      if (same) return { status: 'owned', link: same };
      if (current.length > 0) return { status: 'conflict', owner: current[0]! };
      const link: ProjectWorkspaceLink = {
        projectId: claim.projectId,
        workspaceId: claim.workspaceId,
        linkedBy: claim.linkedBy,
        linkedAt: claim.linkedAt
      };
      links.push(link);
      return { status: 'claimed', link };
    },
    async transfer(transfer: WorkspaceTransfer): Promise<WorkspaceTransferOutcome> {
      const ambiguous = ambiguousAtPlace(transfer.workspaceId);
      const current = links.filter((l) => l.workspaceId === transfer.workspaceId);
      if (ambiguous) {
        if (current.length === 1 && current[0]!.projectId === transfer.projectId) return { status: 'owned', link: current[0]! };
        return { status: 'ambiguous', candidates: ambiguous };
      }
      const others = current.filter((l) => l.projectId !== transfer.projectId);
      const expected = [...new Set(transfer.expectedProjectIds)].map(String).sort();
      const actual = others.map((l) => String(l.projectId)).sort();
      const sameSet = expected.length === actual.length && expected.every((id, i) => id === actual[i]);
      if (!sameSet) return { status: 'stale', owner: others[0] ?? null };
      const existing = current.find((l) => l.projectId === transfer.projectId);
      if (others.length === 0 && existing) return { status: 'owned', link: existing };
      for (const link of others) {
        const i = links.indexOf(link);
        if (i >= 0) links.splice(i, 1);
      }
      if (existing) return { status: 'transferred', link: existing };
      const link: ProjectWorkspaceLink = {
        projectId: transfer.projectId,
        workspaceId: transfer.workspaceId,
        linkedBy: transfer.linkedBy,
        linkedAt: transfer.linkedAt
      };
      links.push(link);
      return { status: 'transferred', link };
    },
    async unlink(projectId, workspaceId) {
      const i = links.findIndex((l) => l.projectId === projectId && l.workspaceId === workspaceId);
      if (i >= 0) links.splice(i, 1);
    },
    async linksOf(workspaceId) {
      return links.filter((l) => l.workspaceId === workspaceId);
    },
    async byTask(taskId) {
      return all().filter((w) => w.ownerTaskId === taskId);
    },
    async temporaries() {
      return all().filter((w) => w.kind === 'temporary' && w.state !== 'removed');
    },
    async onMachine(workerId) {
      return all().filter((w) => w.workerId === workerId && w.state !== 'removed');
    }
  };
}

export function fakeTasks(shared: Map<string, Task> = new Map()): TaskRepository & { rows: Map<string, Task> } {
  const rows = shared;
  return { rows, ...taskOps(rows) };
}

export function taskOps(rows: Map<string, Task>): TaskRepository {
  return {
    async save(task) {
      const existing = rows.get(task.id);
      if (!existing) {
        rows.set(task.id, task);
        return;
      }
      // 与 SQLite 整行 upsert 对齐：更新已有行时不写 archivedAt（归档 / 恢复只走 setArchived）。
      rows.set(task.id, existing.archivedAt === undefined ? withoutArchive(task) : { ...task, archivedAt: existing.archivedAt });
    },
    async setBranch(id, branch) {
      if (branch === null) return false;
      const existing = rows.get(id);
      if (!existing) return false;
      rows.set(id, { ...existing, branch });
      return true;
    },
    async setArchived(id, archivedAt, expectedArchivedAt) {
      const existing = rows.get(id);
      if (!existing) return false;
      // CAS：期望过期就什么都不写；相同目标值重复调用幂等（仍返回 true）。
      if ((existing.archivedAt ?? null) !== expectedArchivedAt) return false;
      rows.set(id, { ...existing, archivedAt });
      return true;
    },
    async byId(id) {
      return rows.get(id) ?? null;
    },
    async listByProject(projectId) {
      return [...rows.values()].filter((task) => task.projectId === projectId);
    }
  };
}

/** 去掉 archivedAt（保留「没有这个字段」与 null 的区别），供整行 save 模拟 SQLite 不写归档列。 */
function withoutArchive(task: Task): Task {
  const { archivedAt: _archivedAt, ...rest } = task;
  return rest;
}

export function fakeWorkLog(): WorkLogRepository & { rows: WorkLogEntry[] } {
  const rows: WorkLogEntry[] = [];
  return {
    rows,
    async append(draft) {
      const seq = rows.filter((row) => row.taskId === draft.taskId).reduce((max, row) => Math.max(max, row.seq), 0) + 1;
      const entry: WorkLogEntry = { ...draft, seq, supersededBy: null };
      rows.push(entry);
      if (draft.supersedes) {
        const index = rows.findIndex((row) => row.id === draft.supersedes);
        if (index >= 0) rows[index] = { ...rows[index]!, supersededBy: entry.id };
      }
      return entry;
    },
    async byId(id) {
      return rows.find((row) => row.id === id) ?? null;
    },
    async list(taskId, query) {
      return rows
        .filter((row) => row.taskId === taskId)
        .filter((row) => query.includeSuperseded || !row.supersededBy)
        .filter((row) => query.beforeSeq === undefined || row.seq < query.beforeSeq)
        .filter((row) => !query.excludeSystem || row.author.kind !== 'system')
        .sort((a, b) => b.seq - a.seq)
        .slice(0, query.limit);
    },
    async latestNote(taskId) {
      return (await this.list(taskId, { limit: 1, excludeSystem: true }))[0] ?? null;
    }
  };
}

export function fakeSessions(tasks: Map<string, Task>): SessionRepository & { journal: Map<string, JournalEntry[]> } {
  const rows = new Map<string, Session>();
  const journal = new Map<string, JournalEntry[]>();
  return {
    journal,
    async save(session, intent) {
      const existing = rows.get(session.id);
      // 常驻只经 setPinned 改：整行 save 不能把它冲掉（SQL 那边同样不写这一列）。
      const pinned = session.pinned ?? existing?.pinned;
      if (!existing) {
        rows.set(session.id, session);
        return;
      }
      // #243：来源项目只在首次保存时写入；之后整行回写既不填也不清。
      const merged: { -readonly [K in keyof Session]: Session[K] } = {
        ...session,
        title: existing.title ?? null,
        ...(pinned === undefined ? {} : { pinned })
      };
      if (existing[MODEL_PINNED] && !intent?.modelWrite) {
        merged.model = existing.model;
        merged[MODEL_PINNED] = true;
        const options = { ...session.options };
        if (existing.options.model === undefined) delete options.model;
        else options.model = existing.options.model;
        merged.options = options;
        if (!intent?.optionSpecWrite) merged.optionSpec = existing.optionSpec;
      }
      if (!intent?.modelWrite) {
        if (existing[MODEL_PINNED] === undefined) delete merged[MODEL_PINNED];
        else merged[MODEL_PINNED] = existing[MODEL_PINNED];
      }
      if (existing.originProjectId === undefined) delete merged.originProjectId;
      else merged.originProjectId = existing.originProjectId;
      rows.set(session.id, merged);
    },
    async setPinned(id, pinned, at) {
      const existing = rows.get(id);
      if (!existing) return false;
      rows.set(id, pinned ? { ...existing, pinned: true, updatedAt: at } : { ...existing, pinned: undefined, updatedAt: at });
      return true;
    },
    async setTitle(id, title, at) {
      const existing = rows.get(id);
      if (existing) rows.set(id, { ...existing, title, updatedAt: at });
    },
    async setEnvironmentRevision(id, revision, at) {
      const existing = rows.get(id);
      if (existing) rows.set(id, { ...existing, environmentRevision: revision, updatedAt: at });
    },
    async markInterrupted(id, at) {
      const existing = rows.get(id);
      if (!existing || existing.status !== 'running') return false;
      rows.set(id, { ...existing, status: 'interrupted', updatedAt: at });
      return true;
    },
    async markRunning(id, at) {
      const existing = rows.get(id);
      if (!existing || existing.status !== 'interrupted') return false;
      rows.set(id, { ...existing, status: 'running', updatedAt: at });
      return true;
    },
    async byId(id) {
      return rows.get(id) ?? null;
    },
    async listByTask(taskId) {
      return [...rows.values()].filter((session) => session.taskId === taskId);
    },
    async listByProject(projectId) {
      return [...rows.values()].filter((session) => !isContainerSession(session) && tasks.get(session.taskId as string)?.projectId === projectId);
    },
    async listByWorkspace(workspaceId) {
      return [...rows.values()].filter((session) => session.workspaceId === workspaceId);
    },
    async listAll() {
      return [...rows.values()];
    },
    async append(session, event, at) {
      const existing = rows.get(session.id);
      rows.set(session.id, existing ? { ...session, title: existing.title ?? null } : session);
      const entries = journal.get(session.id) ?? [];
      entries.push({ seq: session.lastSeq, event, at, turn: session.turn });
      journal.set(session.id, entries);
    },
    async eventsAfter(sessionId, afterSeq) {
      return (journal.get(sessionId) ?? []).filter((entry) => entry.seq > afterSeq);
    },
    async tail(sessionId, limit) {
      return (journal.get(sessionId) ?? []).slice(-limit);
    },
    async firstPrompt(sessionId) {
      return (journal.get(sessionId) ?? []).find((entry) => entry.event.kind === 'prompt') ?? null;
    },
    async linkEntry() {},
    async entryIdAt() {
      return null;
    },
    async remove(id) {
      rows.delete(id);
      journal.delete(id);
    }
  };
}

export function fakeArtifacts(): ArtifactRepository {
  const rows: Artifact[] = [];
  return {
    async save(artifact) {
      rows.push(artifact);
    },
    async bySession(sessionId) {
      return rows.filter((artifact) => artifact.sessionId === sessionId);
    },
    async byTask(taskId) {
      return rows.filter((artifact) => artifact.taskId === taskId);
    }
  };
}

export function fakeLayout(): LayoutStore {
  const rows = new Map<string, CanvasLayout>();
  return {
    async load(projectId) {
      return rows.get(projectId) ?? null;
    },
    async save(layout) {
      rows.set(layout.projectId, layout);
    }
  };
}

export function fakeSessionLinks(): SessionLinkRepository & { rows: Map<string, SessionLink> } {  const rows = new Map<string, SessionLink>();
  const key = (link: SessionLink): string => `${link.projectId}:${link.aSessionId}:${link.bSessionId}`;
  return {
    rows,
    async listByProject(projectId) {
      return [...rows.values()].filter((link) => link.projectId === projectId);
    },
    async forSession(sessionId) {
      return [...rows.values()].filter((link) => link.aSessionId === sessionId || link.bSessionId === sessionId);
    },
    async areLinked(one, other) {
      return [...rows.values()].some(
        (link) =>
          (link.aSessionId === one && link.bSessionId === other) ||
          (link.aSessionId === other && link.bSessionId === one)
      );
    },
    async save(link) {
      rows.set(key(link), link);
    },
    async remove(projectId, one, other) {
      rows.delete(key(canonicalLink(projectId, one, other, null, 0)));
    },
    async removeByProject(projectId) {
      for (const [id, link] of rows) if (link.projectId === projectId) rows.delete(id);
    }
  };
}

export function fakeAgentProfiles(): AgentProfileRepository & { rows: Map<string, AgentProfile> } {
  const rows = new Map<string, AgentProfile>();
  return {
    rows,
    async listByOwner(ownerId) {
      return [...rows.values()].filter((profile) => profile.ownerId === ownerId).sort((a, b) => b.updatedAt - a.updatedAt);
    },
    async byId(id) {
      return rows.get(id) ?? null;
    },
    async save(profile) {
      rows.set(profile.id, profile);
    },
    async remove(id) {
      rows.delete(id);
    },
    async removeByOwner(ownerId) {
      for (const [id, profile] of rows) if (profile.ownerId === ownerId) rows.delete(id);
    }
  };
}

/** 组合工作空间仓储（只存归属；成员是 workspaces 表的行）。 */
export function fakeWorkspaceGroups(): WorkspaceGroupRepository & { rows: Map<WorkspaceGroupId, WorkspaceGroup> } {
  const rows = new Map<WorkspaceGroupId, WorkspaceGroup>();
  return {
    rows,
    async byId(id) {
      return rows.get(id) ?? null;
    },
    async listByProject(projectId) {
      return [...rows.values()].filter((group) => group.projectId === projectId).toSorted((a, b) => b.createdAt - a.createdAt);
    },
    async save(group) {
      rows.set(group.id, group);
    },
    async remove(id) {
      rows.delete(id);
    }
  };
}

/** 团队级 bot + 项目授权（C3a / bot-as-agent）。排序与 SQLite 实现一致：created_at，再按 name。 */export function fakeBots(): PersistentAgentRepository & { rows: Map<BotId, PersistentAgent>; grants: Map<string, PersistentAgentGrant> } {
  const rows = new Map<BotId, PersistentAgent>();
  const grants = new Map<string, PersistentAgentGrant>();
  const key = (botId: string, projectId: string) => `${botId}\u0000${projectId}`;
  const granted = (botId: string) => [...grants.values()].filter((grant) => grant.botId === botId);
  const clearGrants = (botId: string) => {
    for (const [k, grant] of grants) if (grant.botId === botId) grants.delete(k);
  };
  return {
    rows,
    grants,
    async byId(id) {
      return rows.get(id) ?? null;
    },
    async byName(teamId, name) {
      return [...rows.values()].find((bot) => bot.teamId === teamId && bot.name === name) ?? null;
    },
    async listByTeam(teamId) {
      return [...rows.values()]
        .filter((bot) => bot.teamId === teamId)
        .sort((a, b) => a.createdAt - b.createdAt || a.name.localeCompare(b.name));
    },
    async listForProject(projectId) {
      const ids = new Set([...grants.values()].filter((g) => g.projectId === projectId).map((g) => g.botId));
      return [...rows.values()]
        .filter((bot) => ids.has(bot.id))
        .sort((a, b) => a.createdAt - b.createdAt || a.name.localeCompare(b.name));
    },
    async save(bot) {
      if (!rows.has(bot.id)) clearGrants(bot.id);
      rows.set(bot.id, bot);
    },
    async remove(id) {
      rows.delete(id);
      clearGrants(id);
    },
    async grantsOf(botId) {
      return granted(botId).sort((a, b) => a.createdAt - b.createdAt);
    },
    async grantsForProject(projectId) {
      return [...grants.values()].filter((grant) => grant.projectId === projectId).sort((a, b) => a.createdAt - b.createdAt);
    },
    async grant(grant) {
      const k = key(grant.botId, grant.projectId);
      const old = grants.get(k);
      grants.set(k, old ? { ...old, workspaceId: grant.workspaceId } : grant);
    },
    async revoke(botId, projectId) {
      grants.delete(key(botId, projectId));
    }
  };
}

export function fakeFs(): WorkspaceFS & { files: Map<string, Uint8Array> } {
  const files = new Map<string, Uint8Array>();
  return {
    files,
    async directoryExists() {
      return true;
    },
    async listDirectories() {
      return [{ name: 'demo', path: '/tmp/demo' }];
    },
    async makeDirectory(parent, name) {
      return ok(`${parent.replace(/\/+$/, '')}/${name}`);
    },
    artifactDir(workspaceRoot, sessionId) {
      return `${workspaceRoot}/.agent-hub/artifacts/${sessionId}`;
    },
    async writeFile(path, content) {
      files.set(path, content);
      return ok(content.byteLength);
    },
    async stat() {
      return 128;
    },
    async readFile(path) {
      return files.get(path) ?? null;
    },
    async listFiles(root, limit) {
      const all = [...files.keys()].filter((path) => path.startsWith(`${root}/`)).map((path) => path.slice(root.length + 1));
      return { files: all.slice(0, limit), truncated: all.length > limit };
    }
  };
}

export function fakeToolGrants(): import('../../ports/tool-grant-repository.ts').ToolGrantRepository & {
  grants: import('../../tool.ts').ToolGrant[];
  calls: import('../../tool.ts').ToolCallRecord[];
} {
  type Grant = import('../../tool.ts').ToolGrant;
  const grants: Grant[] = [];
  const calls: import('../../tool.ts').ToolCallRecord[] = [];
  return {
    grants,
    calls,
    async save(grant) {
      const at = grants.findIndex((row) => row.id === grant.id);
      if (at >= 0) grants[at] = grant;
      else grants.push(grant);
    },
    async byTokenHash(hash) {
      return grants.find((row) => row.tokenHash === hash) ?? null;
    },
    async activeForSession(sessionId, now) {
      return grants
        .filter((row) => row.sessionId === sessionId && row.revokedAt === null && row.expiresAt > now)
        .sort((a, b) => b.createdAt - a.createdAt)[0] ?? null;
    },
    async revokeAllExcept(keep, now) {
      let count = 0;
      grants.forEach((row, index) => {
        if (!keep.includes(row.sessionId) && row.revokedAt === null) {
          grants[index] = { ...row, revokedAt: now };
          count += 1;
        }
      });
      return count;
    },
    async revokeSession(sessionId, now) {
      let count = 0;
      grants.forEach((row, index) => {
        if (row.sessionId === sessionId && row.revokedAt === null) {
          grants[index] = { ...row, revokedAt: now };
          count += 1;
        }
      });
      return count;
    },
    async recordCall(record) {
      calls.push(record);
    },
    async recentCalls(limit, sessionId) {
      return calls.filter((row) => !sessionId || row.sessionId === sessionId).slice(-limit).reverse();
    }
  };
}
