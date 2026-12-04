import { developmentServiceLabels, type DevelopmentService, type DevelopmentWorker } from './development-service-model.ts';
import type { WorkspaceWebResource } from './workspace-resource.ts';
import type { LoopbackResult } from './loopback-service-context.ts';

interface ServiceDirectory {
  workers(): Promise<{ workers: DevelopmentWorker[] }>;
  worker(id: string): Promise<{ state: 'ready' | 'offline' | 'unavailable'; groups: { workspaceId: string | null; name: string; services: DevelopmentService[] }[] }>;
  service(id: string): Promise<{ service: { id: string; workerId: string; workspaceId: string; port: number } }>;
}

export async function resolveLoopbackService(api: ServiceDirectory, workerId: string, workspaceId: string, port: number): Promise<{ resource: WorkspaceWebResource } | { error: Exclude<LoopbackResult, null> }> {
  try {
    const { workers } = await api.workers();
    const worker = workers.find((item) => item.id === workerId);
    if (!worker) return { error: { message: '当前机器不可访问。', retry: true } };
    if (worker.state !== 'online') return { error: { message: '当前机器离线，无法查看开发服务。', retry: true } };
    const detail = await api.worker(workerId);
    if (detail.state !== 'ready') return { error: { message: detail.state === 'offline' ? '当前机器离线，无法查看开发服务。' : '当前机器暂不支持开发服务。', retry: true } };
    const groups = detail.groups.filter((group) => group.workspaceId === workspaceId);
    const matches = groups.flatMap((group) => group.services.filter((service) => service.port === port).map((service) => ({ group, service })));
    if (matches.length === 0) return { error: { message: '当前工作目录没有发现此端口的开发服务。', retry: true } };
    if (matches.length !== 1) return { error: { message: '当前工作目录有多个同端口服务，无法确定目标。', retry: true } };
    const { group, service } = matches[0]!;
    if (!service.id) return { error: { message: '此服务的身份不可确认。', retry: true } };
    const { service: fresh } = await api.service(service.id);
    if (fresh.id !== service.id || fresh.workerId !== workerId || fresh.workspaceId !== workspaceId || fresh.port !== port) return { error: { message: '服务身份或所属范围已变化。', retry: true } };
    return { resource: { kind: 'web', source: { kind: 'service', workerId, workspaceId, serviceId: service.id, name: developmentServiceLabels(service).title, workspaceName: group.name, workerName: worker.name } } };
  } catch {
    return { error: { message: '无法读取或确认开发服务，可能是连接失败或访问被拒绝。', retry: true } };
  }
}
