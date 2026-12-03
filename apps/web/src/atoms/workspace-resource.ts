/** View descriptors are ephemeral. They are not authorization, file contents, or launch receipts. */
export type WorkspaceFileResource = {
  kind: 'file';
  sessionId: string;
  workspaceId: string;
  member: string | null;
  path: string;
  line: number | null;
};

export type WorkspaceWebResource = {
  kind: 'web';
  source: { kind: 'link'; href: string } | {
    kind: 'service';
    workerId: string;
    workspaceId: string;
    serviceId: string;
    name: string;
    workspaceName: string;
    workerName: string;
  };
};

export type WorkspaceResource = WorkspaceFileResource | WorkspaceWebResource;

/** Parent host is already scoped by account, project and workbench window. */
export function workspaceResourceKey(resource: WorkspaceResource): string {
  if (resource.kind === 'file') return JSON.stringify(['file', resource.sessionId, resource.workspaceId, resource.member, resource.path]);
  const s = resource.source;
  return s.kind === 'service'
    ? JSON.stringify(['web-service', s.workerId, s.workspaceId, s.serviceId])
    : JSON.stringify(['web-link', s.href]);
}
