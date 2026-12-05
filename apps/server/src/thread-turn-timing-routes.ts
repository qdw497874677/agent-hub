import type { Hono } from 'hono';
import type { PrincipalOf } from './auth.ts';
import type { ThreadTurnTimingService } from './thread-turn-timing.ts';

export function installThreadTurnTimingRoutes(app:Hono<any>, service:ThreadTurnTimingService, principalOf:PrincipalOf):void {
  app.get('/api/threads/:threadId/turn-timing',async c=>{
    c.header('cache-control','no-store');
    const principal=principalOf(c);
    if(!principal || principal.via || c.req.header('x-hub-expected-account')!==principal.user.id) return c.json({error:{code:'forbidden',message:'请重新确认当前账号'}},403);
    const result=await service.read(principal,c.req.param('threadId'));
    return result ? c.json(result) : c.json({error:{code:'not_found',message:'对话不可用'}},404);
  });
}
