import type { Hono } from 'hono';
import type { PrincipalOf } from './auth.ts';
import type { ThreadEventsService } from './thread-events.ts';

export function installThreadEventsRoutes(app:Hono<any>,service:ThreadEventsService,principalOf:PrincipalOf):void {
  app.get('/api/threads/:threadId/events',async c=>{
    c.header('cache-control','no-store');
    const rawAfter=c.req.query('after')??'0', rawLimit=c.req.query('limit')??'50';
    const after=Number(rawAfter), limit=Number(rawLimit);
    if (!/^\d+$/.test(rawAfter) || !/^\d+$/.test(rawLimit) || !Number.isSafeInteger(after) || !Number.isSafeInteger(limit) || limit<1 || limit>100) return c.json({error:{code:'invalid',message:'Invalid page'}},400);
    const result=await service.events(principalOf(c),c.req.param('threadId'),after,limit);
    return result ? c.json(result) : c.json({error:{code:'not_found',message:'Not found'}},404);
  });
}
