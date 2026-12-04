import type { Hono } from 'hono';
import type { PrincipalOf } from './auth.ts';
import type { LegacyThreadView } from './legacy-thread-view.ts';

export function installLegacyThreadViewRoutes(app: Hono<any>, view: LegacyThreadView, principalOf: PrincipalOf): void {
  app.get('/api/legacy-threads/:threadId', async c => {
    c.header('cache-control', 'no-store');
    const value = await view.get(principalOf(c), c.req.param('threadId'));
    return value ? c.json(value) : c.json({ error: { code: 'not_found', message: 'Not found' } }, 404);
  });
  app.get('/api/legacy-threads/:threadId/events', async c => {
    c.header('cache-control', 'no-store');
    const rawAfter = c.req.query('after') ?? '0'; const rawLimit = c.req.query('limit') ?? '50';
    const after = Number(rawAfter); const limit = Number(rawLimit);
    if (!/^\d+$/.test(rawAfter) || !/^\d+$/.test(rawLimit) || !Number.isSafeInteger(after) || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) return c.json({ error: { code: 'invalid', message: 'Invalid page' } }, 400);
    const value = await view.events(principalOf(c), c.req.param('threadId'), after, limit);
    return value ? c.json(value) : c.json({ error: { code: 'not_found', message: 'Not found' } }, 404);
  });
}
