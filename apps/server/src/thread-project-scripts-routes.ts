import type { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import type { PrincipalOf } from './auth.ts';
import { fail } from './http-error.ts';
import type { ThreadProjectScriptsService } from './thread-project-scripts.ts';

const id=z.string().min(1).max(128);
const edit=z.object({revision:z.number().int().safe().positive(),checks:z.array(z.string().max(300)).max(5)}).strict();
const run=z.object({revision:z.number().int().safe().positive(),scriptId:id,workerId:id,workspaceId:id,bindingId:id.optional()}).strict();
export function installThreadProjectScriptsRoutes(app:Hono<any>,service:ThreadProjectScriptsService,principalOf:PrincipalOf) {
  for(const kind of ['thread','session'] as const) {
    const path=kind==='thread'?'/api/threads/:id/project-scripts':'/api/sessions/:id/project-scripts';
    const account=async(c:any,next:()=>Promise<void>)=>{c.header('cache-control','no-store');const principal=principalOf(c);if(!principal||principal.via||c.req.header('x-hub-expected-account')!==principal.user.id)return c.json({error:{code:'forbidden',message:'请重新确认当前账号'}},403);await next();};
    app.use(path,account);
    app.use(`${path}/run`,account);
    app.get(path,async c=>{c.header('cache-control','no-store');const r=await service.get(principalOf(c),kind,c.req.param('id'));return r.ok?c.json(r.value):fail(c,r.error);});
    app.put(path,bodyLimit({maxSize:4096,onError:c=>c.json({error:{code:'invalid',message:'请求过大'}},413)}),async c=>{c.header('cache-control','no-store');const input=edit.safeParse(await c.req.json().catch(()=>null));if(!input.success)return fail(c,{code:'invalid',message:'脚本参数不合法'});const r=await service.put(principalOf(c),kind,c.req.param('id'),input.data);return r.ok?c.json(r.value):fail(c,r.error);});
    app.post(`${path}/run`,bodyLimit({maxSize:4096,onError:c=>c.json({error:{code:'invalid',message:'请求过大'}},413)}),async c=>{c.header('cache-control','no-store');const input=run.safeParse(await c.req.json().catch(()=>null));if(!input.success)return fail(c,{code:'invalid',message:'脚本目标不合法'});const r=await service.run(principalOf(c),kind,c.req.param('id'),input.data);return r.ok?c.json(r.value):fail(c,r.error);});
  }
}
