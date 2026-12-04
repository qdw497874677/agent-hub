import { bodyLimit } from 'hono/body-limit';
import type { Hono } from 'hono';
import { sameSecret } from './request-guard.ts';
import { loginTokenOf } from './terminal-bridge.ts';
import type { createDevelopmentBrowserBridge, DevelopmentBrowserOptions } from './development-browser-bridge.ts';

export function installDevelopmentBrowserRoutes(app: Hono, bridge: ReturnType<typeof createDevelopmentBrowserBridge>, options: Pick<DevelopmentBrowserOptions, 'port' | 'authenticate' | 'hubPort' | 'ingress'>): void {
  const base = '/api/development-services';
  const missing = (c: import('hono').Context) => c.json({ error: { code: 'not_found', message: '浏览器标签不可用。' } }, 404);
  const local = (c: import('hono').Context, requireOrigin: boolean) => {
    if (options.ingress) return options.ingress.http(c, requireOrigin);
    const host = `127.0.0.1:${options.hubPort}`;
    const origin = c.req.header('origin');
    return c.req.header('host') === host && new URL(c.req.url).protocol === 'http:' && (!requireOrigin ? !origin || origin === `http://${host}` : origin === `http://${host}`) && c.req.header('x-forwarded-host') === undefined && c.req.header('x-forwarded-proto') === undefined;
  };
  const loginOf = (c: import('hono').Context) => options.ingress ? options.ingress.token(c.req.header('cookie'), options.ingress.remoteHttp(c)) : loginTokenOf(c.req.header('cookie'));
  const csrf = (cookie: string, header: string) => {
    const values = cookie.split(';').map((s) => s.trim()).filter((s) => s.startsWith('hub_csrf='));
    const token = values.length === 1 ? values[0]!.slice(9) : '';
    return !!token && sameSecret(token, header);
  };
  app.get(`${base}/browser-viewer/module.js`, async (c) => {
    if (!local(c, false)) return missing(c);
    const login = loginOf(c);
    const actor = login && await options.authenticate(login).catch(() => null);
    if (!actor || actor.via !== undefined || actor.user.disabledAt !== null || actor.user.deletedAt !== null || actor.user.emailVerifiedAt === null) return missing(c);
    c.header('cache-control', 'no-store');
    c.header('content-type', 'text/javascript; charset=utf-8');
    c.header('x-content-type-options', 'nosniff');
    return c.body(options.port.viewerModule as string | Uint8Array<ArrayBuffer>);
  });
  app.post(`${base}/browser-tabs`, bodyLimit({ maxSize: 4096, onError: (c) => c.json({ error: { code: 'invalid', message: '请求太长。' } }, 413) }), async (c) => {
    const cookie = c.req.header('cookie') ?? '';
    if (!local(c, true) || !csrf(cookie, c.req.header('x-hub-csrf') ?? '')) return missing(c);
    const login = loginOf(c);
    const actor = login && await options.authenticate(login).catch(() => null);
    if (!actor) return missing(c);
    const body: unknown = await c.req.json().catch(() => null);
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length !== 1 || typeof (body as { serviceId?: unknown }).serviceId !== 'string' || !(body as { serviceId: string }).serviceId || (body as { serviceId: string }).serviceId.length > 2048) return c.json({ error: { code: 'invalid', message: '请求体不合法。' } }, 400);
    const result = await bridge.create(actor, login, (body as { serviceId: string }).serviceId);
    return result ? c.json(result) : missing(c);
  });
  app.delete(`${base}/browser-tabs/:tabId`, async (c) => {
    const cookie = c.req.header('cookie') ?? '';
    if (!local(c, true) || !csrf(cookie, c.req.header('x-hub-csrf') ?? '')) return missing(c);
    return await bridge.remove(loginOf(c), c.req.param('tabId')) ? c.body(null, 204) : missing(c);
  });
}
