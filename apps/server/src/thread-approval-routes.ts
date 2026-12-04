import type { Context, Hono } from 'hono';
import type { Principal } from '@agent-hub/domain';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import type { PrincipalOf } from './auth.ts';
import { fail } from './http-error.ts';
import type { ThreadApprovalService } from './thread-approval.ts';

const id=z.string().min(1).max(128);
const input=z.object({decision:z.enum(['allow','deny']),sourceSeq:z.number().int().safe().positive(),turnId:id,deliveryId:id}).strict();
export function installThreadApprovalRoutes(app:Hono<any>,service:ThreadApprovalService,principalOf:PrincipalOf) {
  const principals=new WeakMap<Context,Principal|null>();
  app.post('/api/threads/:threadId/bindings/:bindingId/approvals/:id',async (c,next)=>{principals.set(c,principalOf(c));await next();},
    bodyLimit({maxSize:4096,onError:c=>{c.header('cache-control','no-store');return c.json({error:{code:'invalid',message:'请求过大'}},413);}}),async c=>{
      c.header('cache-control','no-store');
      const parsed=input.safeParse(await c.req.json().catch(()=>null));
      if (!parsed.success) return fail(c,{code:'invalid',message:'批准参数不合法'});
      const result=await service.respond(principals.get(c)??null,c.req.param('threadId'),c.req.param('bindingId'),c.req.param('id'),parsed.data);
      return result.ok?c.json(result.value,202):fail(c,result.error);
    });
}
