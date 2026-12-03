// 只要用到的字段：不引 api.ts（它带浏览器依赖，根目录的 typecheck 也会编到这里）。
type SessionLike = { readonly workspaceId: string | null; readonly groupId?: string | null | undefined; readonly taskId: string | null; readonly updatedAt: number };
type WorkspaceLike = { readonly id: string; readonly workerId: string | null; readonly kind: string; readonly state: string };

/**
 * 开始会话时预选「上次用的工作目录」（workspaces.md §9.3，2026-12-03 决定改为预选）。
 * 取这个项目里最近活动的会话所在的已有目录：目录还在且就绪、有机器；
 * 临时目录跟着任务走，只在同一任务里预选；组合工作目录不预选（它要整组跟随）。
 */
export function lastUsedWorkspace(canvas: { readonly sessions: readonly SessionLike[]; readonly workspaces: readonly WorkspaceLike[] }, taskId: string): { id: string; workerId: string } | null {
  const sessions = [...canvas.sessions]
    .filter((session) => session.workspaceId !== null && !session.groupId)
    .sort((a, b) => b.updatedAt - a.updatedAt);
  for (const session of sessions) {
    const workspace = canvas.workspaces.find((item) => item.id === session.workspaceId);
    if (!workspace || workspace.workerId === null || workspace.state !== 'ready') continue;
    if (workspace.kind === 'temporary' && session.taskId !== taskId) continue;
    return { id: workspace.id, workerId: workspace.workerId };
  }
  return null;
}
