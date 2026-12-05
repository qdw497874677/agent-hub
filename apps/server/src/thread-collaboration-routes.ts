import type { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import type { PrincipalOf } from './auth.ts';
import type { ThreadCollaborationService } from './thread-collaboration.ts';

const invite=z.object({accountId:z.string().optional(),email:z.string().optional(),scope:z.enum(['read','write']),expiresAt:z.number().int(),version:z.number().int().nullable(),teamId:z.string(),projectId:z.string()}).strict();
const version=z.object({version:z.number().int()}).strict();
const transfer=version.extend({accountId:z.string()}).strict();
const archive=version.extend({archived:z.boolean()}).strict();

/** Install authenticated origin/CSRF middleware before these handlers. */
export function installThreadCollaborationRoutes(app:Hono<any>,service:ThreadCollaborationService,principalOf:PrincipalOf) {
  app.use('/api/threads/:threadId/collaboration',async(c,next)=>{c.header('cache-control','no-store');await next();});
  app.use('/api/threads/:threadId/collaboration/*',async(c,next)=>{c.header('cache-control','no-store');await next();});
  app.use('/api/me/thread-collaboration/*',async(c,next)=>{c.header('cache-control','no-store');await next();});
  const send=(c:any,r:any)=>r.ok?c.json(r.value):c.json({error:{code:r.code,message:r.code==='changed'?'状态已变化':r.code==='invalid'?'参数不合法':'无权访问'}},r.code==='changed'?409:r.code==='invalid'?400:403);
  const limit=bodyLimit({maxSize:4096,onError:c=>c.json({error:{code:'invalid',message:'请求过大'}},413)});
  app.get('/api/threads/:threadId/collaboration',async c=>send(c,await service.get(principalOf(c),c.req.param('threadId'))));
  app.post('/api/threads/:threadId/collaboration/invites',limit,async c=>{
    const v=invite.safeParse(await c.req.json().catch(()=>null));if(!v.success)return send(c,{ok:false,code:'invalid'});
    return send(c,await service.invite(principalOf(c),c.req.param('threadId'),v.data));
  });
  app.post('/api/threads/:threadId/collaboration/invites/:inviteId/revoke',async c=>send(c,await service.respond(principalOf(c),c.req.param('inviteId'),'revoke',c.req.param('threadId'))));
  app.post('/api/threads/:threadId/collaboration/members/:accountId/revoke',limit,async c=>{
    const v=version.safeParse(await c.req.json().catch(()=>null));if(!v.success)return send(c,{ok:false,code:'invalid'});
    return send(c,await service.manage(principalOf(c),c.req.param('threadId'),{...v.data,action:'revoke',accountId:c.req.param('accountId')}));
  });
  app.post('/api/threads/:threadId/collaboration/leave',limit,async c=>{
    const v=version.safeParse(await c.req.json().catch(()=>null));if(!v.success)return send(c,{ok:false,code:'invalid'});
    return send(c,await service.leave(principalOf(c),c.req.param('threadId'),v.data.version));
  });
  app.post('/api/threads/:threadId/collaboration/transfer',limit,async c=>{
    const v=transfer.safeParse(await c.req.json().catch(()=>null));if(!v.success)return send(c,{ok:false,code:'invalid'});
    return send(c,await service.manage(principalOf(c),c.req.param('threadId'),{...v.data,action:'transfer'}));
  });
  app.post('/api/threads/:threadId/collaboration/archive',limit,async c=>{
    const v=archive.safeParse(await c.req.json().catch(()=>null));if(!v.success)return send(c,{ok:false,code:'invalid'});
    return send(c,await service.manage(principalOf(c),c.req.param('threadId'),{...v.data,action:'archive'}));
  });
  for(const which of ['invites','approvals'] as const)app.get(`/api/me/thread-collaboration/${which}`,async c=>send(c,await service.list(principalOf(c),which)));
  for(const which of ['invites','approvals'] as const)app.get(`/api/me/thread-collaboration/${which}/:inviteId`,async c=>send(c,await service.decision(principalOf(c),which,c.req.param('inviteId'))));
  app.get('/api/me/thread-collaboration/threads',async c=>send(c,await service.threads(principalOf(c))));
  for(const [which,action] of [['invites','accept'],['invites','decline'],['approvals','approve'],['approvals','reject']] as const)app.post(`/api/me/thread-collaboration/${which}/:inviteId/${action}`,async c=>send(c,await service.respond(principalOf(c),c.req.param('inviteId'),action)));
}
