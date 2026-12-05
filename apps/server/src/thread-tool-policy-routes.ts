import type { Context, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import type { PrincipalOf } from './auth.ts';

export interface ThreadToolPolicyStore {
  getGlobal(): boolean;
  getPersonal(accountId: string): 'inherit' | 'disabled';
  setGlobal(enabled: boolean): void;
  setPersonal(accountId: string, personal: 'inherit' | 'disabled'): void;
  /** Checks fresh login/account and writes atomically, returning false on denial. */
  setGlobalAuthorized?(accountId: string, loginId: string, enabled: boolean): boolean;
  setPersonalAuthorized?(accountId: string, loginId: string, personal: 'inherit' | 'disabled'): boolean;
}

const personal = z.object({ personal: z.enum(['inherit', 'disabled']) }).strict();
const global = z.object({ enabled: z.boolean() }).strict();

/** Install after the common authentication and CSRF middleware in http.ts. */
export function installThreadToolPolicyRoutes(app: Hono<any>, store: ThreadToolPolicyStore, principalOf: PrincipalOf): void {
  const me = '/api/me/thread-tool-policy', admin = '/api/admin/thread-tool-policy';
  const accounts = new WeakMap<Context, { accountId: string; loginId: string }>();
  const guard: Parameters<Hono<any>['use']>[1] = async (c, next) => {
    c.header('cache-control', 'no-store');
    const principal = principalOf(c);
    if (!principal || principal.via || principal.user.disabledAt != null || principal.user.deletedAt != null || c.req.header('x-hub-expected-account') !== principal.user.id)
      return c.json({ error: { code: 'forbidden', message: '请重新确认当前账号' } }, 403);
    if (c.req.path === admin && !principal.user.clusterAdmin)
      return c.json({ error: { code: 'forbidden', message: '需要集群管理员权限' } }, 403);
    accounts.set(c, { accountId: principal.user.id, loginId: principal.loginId });
    await next();
  };
  app.use(me, guard); app.use(admin, guard);
  const view = (accountId: string) => {
    const personal = store.getPersonal(accountId), globalEnabled = store.getGlobal();
    return { personal, globalEnabled, effective: globalEnabled && personal === 'inherit' };
  };
  const limit = bodyLimit({ maxSize: 1024, onError: c => c.json({ error: { code: 'invalid', message: '请求过大' } }, 413) });
  app.get(me, c => c.json(view(accounts.get(c)!.accountId)));
  app.patch(me, limit, async c => {
    const parsed = personal.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: { code: 'invalid', message: '设置参数不合法' } }, 400);
    const { accountId, loginId } = accounts.get(c)!;
    if (store.setPersonalAuthorized?.(accountId, loginId, parsed.data.personal) !== true) return c.json({ error: { code: 'forbidden', message: '请重新确认当前账号' } }, 403);
    return c.json(view(accountId));
  });
  app.get(admin, c => c.json({ enabled: store.getGlobal() }));
  app.patch(admin, limit, async c => {
    const parsed = global.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: { code: 'invalid', message: '设置参数不合法' } }, 400);
    const { accountId, loginId } = accounts.get(c)!;
    if (store.setGlobalAuthorized?.(accountId, loginId, parsed.data.enabled) !== true) return c.json({ error: { code: 'forbidden', message: '请重新确认当前账号' } }, 403);
    return c.json({ enabled: store.getGlobal() });
  });
}
