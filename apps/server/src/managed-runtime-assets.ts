import type { Context, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { managedRuntimeAssetInstall, type ManagedRuntimeAssetState } from '@agent-hub/contract';
import {
  MANAGED_RUNTIME_RELEASES, authorizeWorker, forbidden, invalid, isEmailVerified, isSystem, loginUsable,
  newId, notFound, unavailable, withAccess, type AccessPolicy, type AccessRepos, type AuditLog,
  type DomainError, type LoginRepository, type Principal, type Result, type UserRepository, type WorkerControl
} from '@agent-hub/domain';
import type { PrincipalOf } from './auth.ts';
import { fail } from './http-error.ts';

const catalog = '/api/admin/runtime-assets';
const machine = '/api/workers/:workerId/runtime-assets';
const emptyState = { installed: [], operation: null } as const;

export interface ManagedRuntimeAssetsOptions {
  readonly users: Pick<UserRepository, 'byId'>;
  readonly logins: Pick<LoginRepository, 'forUser'>;
  readonly access?: AccessPolicy;
  readonly accessRepos?: AccessRepos;
  readonly workers: Pick<WorkerControl, 'list'>;
  readonly audit: Pick<AuditLog, 'append'>;
  readonly now: () => number;
  readonly status: (workerId: string) => Promise<Result<ManagedRuntimeAssetState, DomainError>>;
  readonly install: (workerId: string, input: { requestId: string; releaseId: string }) => Promise<Result<ManagedRuntimeAssetState, DomainError>>;
  readonly onAuditError?: () => void;
}

/** Before the authentication middleware, including for rejected or disabled requests. */
export function installManagedRuntimeAssetCachePolicy(app: Hono): void {
  for (const path of [catalog, machine]) app.use(path, async (c, next) => { c.header('Cache-Control', 'no-store'); await next(); });
}

export function installManagedRuntimeAssetRoutes(app: Hono, options: ManagedRuntimeAssetsOptions | undefined, principalOf: PrincipalOf): void {
  if (!options?.access) {
    for (const path of [catalog, machine]) app.all(path, (c) => fail(c, notFound('运行时资产不可用')));
    return;
  }
  const access = options.access;
  const releases = MANAGED_RUNTIME_RELEASES;
  const bounded = bodyLimit({ maxSize: 1024, onError: (c) => fail(c, invalid('运行时安装参数过长')) });
  const denied = forbidden('需要有效的网页登录和目标机器安装权限');
  const unknown = unavailable('安装结果未确认，请刷新机器状态，不要重新提交');

  async function actorFor(c: Context): Promise<Principal | null> {
    const principal = principalOf(c);
    if (!principal || isSystem(principal) || principal.via) return null;
    const [user, logins] = await Promise.all([options!.users.byId(principal.user.id), options!.logins.forUser(principal.user.id)]);
    const login = logins.find(({ id }) => id === principal.loginId);
    const now = options!.now();
    if (!login || !loginUsable(login, user, now) || !isEmailVerified(user)) return null;
    return withAccess(options!.accessRepos, { user, loginId: login.id }, now);
  }

  async function installerFor(c: Context, workerId: string): Promise<Principal | null> {
    const [actor, workers] = await Promise.all([actorFor(c), options!.workers.list()]);
    const worker = workers.find((item) => item.workerId === workerId);
    if (!actor || !worker) return null;
    const allowed = await authorizeWorker(access, actor, worker.origin === 'local' ? null : workerId, 'runtime.install');
    return allowed.ok ? actor : null;
  }

  async function note(actor: Principal, workerId: string, input: { requestId: string; releaseId: string }, state?: string): Promise<void> {
    await options!.audit.append({ id: newId(), actorId: actor.user.id, actorEmail: actor.user.email, teamId: actor.user.teamId ?? null,
      action: state ? 'runtime.asset.install_observed' : 'runtime.asset.install_requested', target: workerId,
      detail: JSON.stringify({ requestId: input.requestId, releaseId: input.releaseId, ...(state ? { state } : {}) }), at: options!.now() });
  }

  app.get(catalog, async (c) => {
    const actor = await actorFor(c);
    return actor?.user.clusterAdmin === true ? c.json({ releases }) : fail(c, forbidden('需要 hub 管理员'));
  });

  app.get(machine, async (c) => {
    const workerId = c.req.param('workerId');
    if (!await installerFor(c, workerId)) return fail(c, denied);
    const status = await options.status(workerId).catch(() => ({ ok: false as const, error: unavailable('机器状态暂不可用') }));
    if (!await installerFor(c, workerId)) return fail(c, denied);
    return status.ok
      ? c.json({ releases, available: true, ...status.value })
      : c.json({ releases, available: false, reason: '机器离线或不支持受管运行时资产', ...emptyState });
  });

  app.post(machine, bounded, async (c) => {
    const workerId = c.req.param('workerId');
    const actor = await installerFor(c, workerId);
    if (!actor) return fail(c, denied);
    const input = managedRuntimeAssetInstall.params.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return fail(c, invalid('只接受受管版本标识与请求编号'));
    try { await note(actor, workerId, input.data); }
    catch { return fail(c, unavailable('安装审计不可用，未下发请求')); }
    const current = await installerFor(c, workerId);
    if (!current) return fail(c, denied);
    const result = await options.install(workerId, input.data).catch(() => ({ ok: false as const, error: unknown }));
    const operation = result.ok ? result.value.operation : null;
    const matched = operation?.id === input.data.requestId && operation.releaseId === input.data.releaseId;
    const observation = matched ? operation.state : !result.ok && result.error.operationSettled === true ? 'rejected' : 'unknown';
    try { await note(current, workerId, input.data, observation); }
    catch { options.onAuditError?.(); }
    if (!await installerFor(c, workerId)) return fail(c, denied);
    if (result.ok && matched) return c.json({ releases, available: true, ...result.value }, 202);
    if (!result.ok && result.error.operationSettled === true) return fail(c, result.error);
    return fail(c, unknown);
  });
}
