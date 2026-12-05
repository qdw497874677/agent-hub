import type { Context, Hono } from 'hono';
import type { DomainError, Principal, Result } from '@agent-hub/domain';
import type { EmptyThreadDto } from '@agent-hub/contract';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import type { PrincipalOf } from './auth.ts';
import { fail } from './http-error.ts';
import type { ThreadTurnsService } from './thread-turns.ts';
import type { ThreadDispatchService } from './thread-dispatch.ts';

const id=z.string().min(1).max(128);
const input=z.object({messageId:id,text:z.string().min(1).max(32000),selection:z.object({agentId:id,model:z.string().min(1).max(512)}).strict().optional(),attachmentIds:z.array(id).max(100).optional()}).strict();
const managedInput=input.extend({selection:z.object({agentId:id,model:z.string().min(1).max(512)}).strict(),disclosure:z.enum(['only-this','with-history']),usePreviousConsent:z.literal(true).optional()}).strict();
export function installThreadTurnsRoutes(app:Hono<any>,service:ThreadTurnsService,principalOf:PrincipalOf,managed?:ThreadDispatchService,getEmpty?:(principal:Principal|null,threadId:string)=>Promise<Result<{thread:EmptyThreadDto},DomainError>>) {
  const principals=new WeakMap<Context,Principal|null>();
  app.get('/api/projects/:projectId/threads',async c=>{ c.header('cache-control','no-store'); const r=await service.list(principalOf(c),c.req.param('projectId'),c.req.query('cursor')); return r.ok?c.json(r.value):fail(c,r.error); });
  app.get('/api/threads/:threadId',async c=>{ c.header('cache-control','no-store'); const id=c.req.param('threadId'); const r=await (managed?.managed(id)?managed.get(principalOf(c),id):getEmpty&&service.isEmpty(id)?getEmpty(principalOf(c),id):service.get(principalOf(c),id)); return r.ok?c.json(r.value):fail(c,r.error); });
  app.get('/api/threads/:threadId/children',async c=>{ c.header('cache-control','no-store'); const r=await service.children(principalOf(c),c.req.param('threadId'));return r.ok?c.json(r.value):fail(c,r.error); });
  app.get('/api/threads/:threadId/choices',async c=>{ c.header('cache-control','no-store'); if(!managed)return fail(c,{code:'not_found',message:'未启用'}); const r=await managed.choices(principalOf(c),c.req.param('threadId')); return r.ok?c.json(r.value):fail(c,r.error); });
  app.get('/api/threads/:threadId/turns/receipts/:messageId',async c=>{ c.header('cache-control','no-store'); const id=c.req.param('threadId'); const r=await (managed?.managed(id)?managed:service).receipt(principalOf(c),id,c.req.param('messageId')); return r.ok?c.json(r.value):fail(c,r.error); });
  app.post('/api/threads/:threadId/turns',async (c,next)=>{ principals.set(c,principalOf(c)); await next(); },bodyLimit({maxSize:128*1024,onError:c=>{c.header('cache-control','no-store');return c.json({error:{code:'invalid',message:'请求过大'}},413);}}),async c=>{
    c.header('cache-control','no-store');
    const id=c.req.param('threadId'), isManaged=!!managed?.managed(id);
    const parsed=(isManaged?managedInput:input).safeParse(await c.req.json().catch(()=>null));
    if (!parsed.success) return fail(c,{code:'invalid',message:'消息参数不合法'});
    const r=isManaged?await managed!.send(principals.get(c) ?? null,id,parsed.data as z.infer<typeof managedInput>):await service.send(principals.get(c) ?? null,id,parsed.data);
    return r.ok?c.json(r.value,202):fail(c,r.error);
  });
}
