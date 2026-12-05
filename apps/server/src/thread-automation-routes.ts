import type { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import type { PrincipalOf } from './auth.ts';
import { fail } from './http-error.ts';
import type { ThreadAutomationService } from './thread-automation.ts';

const id=z.string().min(1).max(128);
const create=z.object({name:z.string().min(1).max(128),prompt:z.string().min(1).max(4000),cron:z.string().min(1).max(128),timeZone:z.string().min(1).max(128),selection:z.object({agentId:id,model:z.string().min(1).max(512)}).strict()}).strict();
const update=z.object({enabled:z.boolean()}).strict();
const run=z.object({requestId:id}).strict();
export function installThreadAutomationRoutes(app:Hono<any>,service:ThreadAutomationService,principalOf:PrincipalOf) {
  const path='/api/threads/:threadId/automations';
  const account: Parameters<Hono<any>['use']>[1]=async(c,next)=>{
    c.header('cache-control','no-store');
    const principal=principalOf(c);
    if(!principal || principal.via || c.req.header('x-hub-expected-account')!==principal.user.id)
      return c.json({error:{code:'forbidden',message:'请重新确认当前账号'}},403);
    await next();
  };
  app.use(path,account);
  app.use(`${path}/*`,account);
  app.get(path,async c=>{c.header('cache-control','no-store');const r=await service.list(principalOf(c),c.req.param('threadId'));return r.ok?c.json(r.value):fail(c,r.error);});
  app.post(path,bodyLimit({maxSize:8192,onError:c=>c.json({error:{code:'invalid',message:'请求过大'}},413)}),async c=>{c.header('cache-control','no-store');const b=create.safeParse(await c.req.json().catch(()=>null));if(!b.success)return fail(c,{code:'invalid',message:'自动化参数不合法'});const r=await service.create(principalOf(c),c.req.param('threadId'),b.data);return r.ok?c.json(r.value):fail(c,r.error);});
  app.patch(`${path}/:scheduleId`,bodyLimit({maxSize:1024,onError:c=>c.json({error:{code:'invalid',message:'请求过大'}},413)}),async c=>{c.header('cache-control','no-store');const b=update.safeParse(await c.req.json().catch(()=>null));if(!b.success)return fail(c,{code:'invalid',message:'自动化参数不合法'});const r=await service.setEnabled(principalOf(c),c.req.param('threadId'),c.req.param('scheduleId'),b.data.enabled);return r.ok?c.json(r.value):fail(c,r.error);});
  app.post(`${path}/:scheduleId/run`,bodyLimit({maxSize:1024,onError:c=>c.json({error:{code:'invalid',message:'请求过大'}},413)}),async c=>{c.header('cache-control','no-store');const b=run.safeParse(await c.req.json().catch(()=>null));if(!b.success)return fail(c,{code:'invalid',message:'自动化参数不合法'});const r=await service.run(principalOf(c),c.req.param('threadId'),c.req.param('scheduleId'),b.data.requestId);return r.ok?c.json(r.value):fail(c,r.error);});
}
