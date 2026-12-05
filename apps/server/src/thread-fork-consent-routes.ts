import type { Context, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { Principal } from '@agent-hub/domain';
import type { PrincipalOf } from './auth.ts';
import { fail } from './http-error.ts';
import type { ThreadOpenForkBridge } from './thread-open-fork.ts';

/** This is a separate affirmative human action on the persisted target. */
export function installThreadForkConsentRoutes(app:Hono<any>,service:ThreadOpenForkBridge,principalOf:PrincipalOf):void {
  const principals=new WeakMap<Context,Principal|null>();
  app.get('/api/threads/:threadId/fork-consent',async c=>{
    c.header('cache-control','no-store');
    const principal=principalOf(c),id=c.req.param('threadId');
    if(!principal||principal.via)return fail(c,{code:'forbidden',message:'请以本人身份登录'});
    if(!/^[a-zA-Z0-9_.:-]{1,128}$/.test(id))return fail(c,{code:'invalid',message:'线程 ID 不合法'});
    const r=await service.consentInfo({kind:'human',principal},id);return r.ok?c.json(r.value):fail(c,r.error);
  });
  app.post('/api/threads/:threadId/fork-consent',async(c,next)=>{principals.set(c,principalOf(c));await next();},bodyLimit({maxSize:1024,onError:c=>c.json({error:{code:'invalid',message:'请求过大'}},413)}),async c=>{
    c.header('cache-control','no-store');
    const principal=principals.get(c),id=c.req.param('threadId');
    if(!principal||principal.via)return fail(c,{code:'forbidden',message:'请以本人身份登录'});
    if(!/^[a-zA-Z0-9_.:-]{1,128}$/.test(id))return fail(c,{code:'invalid',message:'线程 ID 不合法'});
    const body=await c.req.json().catch(()=>null);
    if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).length!==1||body.confirm!==true)return fail(c,{code:'invalid',message:'需要明确确认历史授权'});
    const r=await service.consent({kind:'human',principal},id);return r.ok?c.json(r.value):fail(c,r.error);
  });
}
