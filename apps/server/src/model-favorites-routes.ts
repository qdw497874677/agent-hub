import type { Hono } from 'hono';
import { z } from 'zod';
import type { ModelFavoritesStore } from '@agent-hub/storage-sqlite';
import type { PrincipalOf } from './auth.ts';

// Preserve opaque provider IDs exactly; reject control characters and invisible edge whitespace.
const id = z.string().min(1).max(512).refine((s) => s.trim() === s && !/[\u0000-\u001f\u007f-\u009f]/u.test(s));
const inputSchema = z.object({ agentId: id, modelId: id, favorite: z.boolean() }).strict();

/** Register after installAuth; API tokens and unauthenticated callers cannot use preferences. */
export function installModelFavoritesRoutes(app: Hono, store: ModelFavoritesStore, principalOf: PrincipalOf): void {
  app.use('/api/me/model-favorites', async (c, next) => {
    c.header('Cache-Control', 'no-store');
    await next();
  });
  app.get('/api/me/model-favorites', (c) => {
    const principal = principalOf(c);
    if (!principal || principal.via) return c.json({ error: { code: 'unauthorized', message: '请先登录' } }, 401);
    return c.json({ favorites: store.list(principal.user.id) });
  });
  app.put('/api/me/model-favorites', async (c) => {
    const principal = principalOf(c);
    if (!principal || principal.via) return c.json({ error: { code: 'unauthorized', message: '请先登录' } }, 401);
    const input = inputSchema.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ error: { code: 'invalid', message: '请求体不合法' } }, 400);
    const result = store.set(principal.user.id, input.data, input.data.favorite);
    if (!result.ok) return c.json({ error: { code: 'conflict', message: '收藏模型数量已达上限' } }, 409);
    return c.json({ favorites: result.favorites });
  });
}
