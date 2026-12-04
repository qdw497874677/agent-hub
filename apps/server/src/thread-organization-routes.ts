import type { Context, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import type { Principal } from '@agent-hub/domain';
import type { PrincipalOf } from './auth.ts';
import { fail } from './http-error.ts';
import type { ThreadOrganizationService } from './thread-organization.ts';

const input=z.object({title:z.string().nullable(),pinned:z.boolean(),archived:z.boolean()}).strict();

/** Install auth (including Origin/CSRF) first; install no-store before auth for auth failures. */
export function installThreadOrganizationRoutes(app:Hono<any>,service:ThreadOrganizationService,principalOf:PrincipalOf) {
  const principals=new WeakMap<Context,Principal|null>();
  app.use('/api/me/thread-organization',async(c,next)=>{c.header('cache-control','no-store');await next();});
  app.use('/api/me/thread-organization/*',async(c,next)=>{c.header('cache-control','no-store');await next();});
  app.get('/api/me/thread-organization',async c=>{
    const archived=c.req.query('archived');
    if(archived!==undefined&&archived!=='0'&&archived!=='1')return fail(c,{code:'invalid',message:'归档筛选不合法'});
    const r=await service.list(principalOf(c),c.req.query('projectId')??'',archived==='1',c.req.query('cursor'));
    return r.ok?c.json(r.value):fail(c,r.error);
  });
  app.get('/api/me/thread-organization/:threadId',async c=>{
    const r=await service.get(principalOf(c),c.req.param('threadId'));return r.ok?c.json(r.value):fail(c,r.error);
  });
  app.put('/api/me/thread-organization/:threadId',async(c,next)=>{principals.set(c,principalOf(c));await next();},bodyLimit({maxSize:4096,onError:c=>c.json({error:{code:'invalid',message:'请求过大'}},413)}),async c=>{
    const v=input.safeParse(await c.req.json().catch(()=>null));
    if(!v.success)return fail(c,{code:'invalid',message:'线程设置不合法'});
    const r=await service.put(principals.get(c)??null,c.req.param('threadId'),v.data);return r.ok?c.json(r.value):fail(c,r.error);
  });
}
