import type { Hono } from 'hono';
import { z } from 'zod';
import type { PrincipalOf } from './auth.ts';
import { fail } from './http-error.ts';
import type { BotConversationService } from './bot-conversation.ts';

const message = z.object({ requestId: z.string().min(1).max(128), text: z.string().min(1).max(32_000) }).strict();

export function installBotConversationRoutes(app: Hono<any>, service: BotConversationService, principalOf: PrincipalOf) {
  const path = '/api/projects/:projectId/bots/:botId/conversation';
  app.get(path, async c => {
    c.header('cache-control', 'no-store');
    const result = await service.view(principalOf(c), c.req.param('projectId'), c.req.param('botId'), c.req.query('requestId'));
    return result.ok ? c.json(result.value) : fail(c, result.error);
  });
  app.post(`${path}/messages`, async c => {
    c.header('cache-control', 'no-store');
    const parsed = message.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return fail(c, { code: 'invalid', message: '需要 requestId 和消息正文' });
    const result = await service.send(principalOf(c), c.req.param('projectId'), c.req.param('botId'), parsed.data.requestId, parsed.data.text);
    return result.ok ? c.json(result.value, 202) : fail(c, result.error);
  });
}
