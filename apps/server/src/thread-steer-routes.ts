import type { Context, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import type { Principal } from '@agent-hub/domain';
import type { PrincipalOf } from './auth.ts';
import { fail } from './http-error.ts';
import type { ThreadSteerService } from './thread-steer.ts';

const id=z.string().min(1).max(128);
const input=z.object({messageId:id,text:z.string().min(1).max(32000),selection:z.object({agentId:id,model:z.string().min(1).max(512)}).strict(),expectedTurnId:id}).strict();
/** Caller installs same-account, Origin, CSRF and pre-auth no-store middleware. */
export function installThreadSteerRoutes(app:Hono<any>,service:ThreadSteerService,principalOf:PrincipalOf) {
  const principals=new WeakMap<Context,Principal|null>();
  app.use('/api/threads/:threadId/steer',async(c,next)=>{c.header('cache-control','no-store');await next();});
  app.use('/api/threads/:threadId/steer/*',async(c,next)=>{c.header('cache-control','no-store');await next();});
  app.get('/api/threads/:threadId/steer',async c=>{const r=await service.status(principalOf(c),c.req.param('threadId'));return r.ok?c.json(r.value):fail(c,r.error);});
  app.get('/api/threads/:threadId/steer/receipts/:messageId',async c=>{const r=await service.receipt(principalOf(c),c.req.param('threadId'),c.req.param('messageId'));return r.ok?c.json(r.value):fail(c,r.error);});
  app.post('/api/threads/:threadId/steer',async(c,next)=>{principals.set(c,principalOf(c));await next();},bodyLimit({maxSize:128*1024,onError:c=>c.json({error:{code:'invalid',message:'请求过大'}},413)}),async c=>{
    const v=input.safeParse(await c.req.json().catch(()=>null));if(!v.success)return fail(c,{code:'invalid',message:'消息参数不合法'});
    const r=await service.send(principals.get(c)??null,c.req.param('threadId'),v.data);return r.ok?c.json(r.value,202):fail(c,r.error);
  });
}
