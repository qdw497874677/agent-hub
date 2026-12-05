import type { Context, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import type { Principal } from '@agent-hub/domain';
import type { PrincipalOf } from './auth.ts';
import { fail } from './http-error.ts';
import type { ThreadOpenService } from './thread-open.ts';

const id=z.string().regex(/^[a-zA-Z0-9_.:-]{1,128}$/);
const source=z.object({kind:z.enum(['thread','session']),id}).strict();
const openInput=z.object({requestKey:id,source,position:z.enum(['topLevel','child']),
  context:z.discriminatedUnion('kind',[z.object({kind:z.literal('fresh')}).strict(),z.object({kind:z.literal('fork'),turnId:id.optional()}).strict()]),
  firstTurn:z.discriminatedUnion('kind',[z.object({kind:z.literal('none')}).strict(),z.object({kind:z.literal('send'),text:z.string().min(1).max(32000)}).strict()]),
  target:z.object({agentId:id,model:z.string().min(1).max(512).optional()}).strict().optional(),title:z.string().max(200).optional()}).strict();
const firstInput=z.object({messageId:id,text:z.string().min(1).max(32000)}).strict();

/** Public HTTP callers are human principals only; agent actors enter through trusted adapters. */
export function installThreadOpenRoutes(app:Hono<any>,service:ThreadOpenService,principalOf:PrincipalOf) {
  const principals=new WeakMap<Context,Principal|null>();
  const remember=async(c:Context,next:()=>Promise<void>)=>{principals.set(c,principalOf(c));await next();};
  const limit=bodyLimit({maxSize:128*1024,onError:c=>{c.header('cache-control','no-store');return c.json({error:{code:'invalid',message:'请求过大'}},413);}});
  app.post('/api/threads/open',remember,limit,async c=>{
    c.header('cache-control','no-store'); const principal=principals.get(c); if (!principal) return fail(c,{code:'forbidden',message:'请先登录'});
    const parsed=openInput.safeParse(await c.req.json().catch(()=>null)); if (!parsed.success) return fail(c,{code:'invalid',message:'创建参数不合法'});
    const r=await service.open({kind:'human',principal},parsed.data); return r.ok?c.json(r.value,202):fail(c,r.error);
  });
  app.get('/api/threads/open/receipts/:requestKey',async c=>{
    c.header('cache-control','no-store'); const principal=principalOf(c); if (!principal) return fail(c,{code:'forbidden',message:'请先登录'});
    const parsed=source.safeParse({kind:c.req.query('kind'),id:c.req.query('source')}); if (!parsed.success) return fail(c,{code:'invalid',message:'收据参数不合法'});
    const r=await service.receipt({kind:'human',principal},c.req.param('requestKey'),parsed.data); return r.ok?c.json(r.value):fail(c,r.error);
  });
  app.post('/api/threads/:threadId/first-turn',remember,limit,async c=>{
    c.header('cache-control','no-store'); const principal=principals.get(c); if (!principal) return fail(c,{code:'forbidden',message:'请先登录'});
    const parsed=firstInput.safeParse(await c.req.json().catch(()=>null)); if (!parsed.success) return fail(c,{code:'invalid',message:'首条消息不合法'});
    const r=await service.firstTurn({kind:'human',principal},c.req.param('threadId'),parsed.data); return r.ok?c.json(r.value,202):fail(c,r.error);
  });
  app.get('/api/threads/:threadId/first-turn/receipts/:messageId',async c=>{
    c.header('cache-control','no-store'); const principal=principalOf(c); if (!principal) return fail(c,{code:'forbidden',message:'请先登录'});
    const r=await service.firstTurnReceipt({kind:'human',principal},c.req.param('threadId'),c.req.param('messageId')); return r.ok?c.json(r.value):fail(c,r.error);
  });
}
