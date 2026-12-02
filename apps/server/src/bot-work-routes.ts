import type { Hono } from 'hono';
import type { PrincipalOf } from './auth.ts';
import { fail } from './http-error.ts';
import type { BotWorkService } from './bot-work.ts';

export function installBotWorkRoutes(app:Hono<any>,service:BotWorkService,principalOf:PrincipalOf) {
  app.get('/api/projects/:projectId/bot-work-summary',async c=>{
    c.header('cache-control','no-store');
    const result=await service.summary(principalOf(c),c.req.param('projectId'));
    return result.ok ? c.json(result.value) : fail(c,result.error);
  });
  app.get('/api/projects/:projectId/bots/:botId/work',async c=>{
    c.header('cache-control','no-store');
    const result = await service.list(principalOf(c),c.req.param('projectId'),c.req.param('botId'));
    return result.ok ? c.json(result.value) : fail(c,result.error);
  });
}
