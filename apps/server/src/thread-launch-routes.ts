import type { Context, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import type { Principal } from '@agent-hub/domain';
import type { PrincipalOf } from './auth.ts';
import { fail } from './http-error.ts';
import type { ThreadLaunchService } from './thread-launch.ts';

const id = z.string().min(1).max(128);
// Match the synced draft option schema; reserved keys are rejected by launch.
const optionId = z.string().min(1).max(512).refine(s=>s.trim()===s && !/[\u0000-\u001f\u007f-\u009f]/u.test(s));
const input = z.object({draftId:id,commandId:id,revision:z.number().int().min(1),projectId:id,workspaceId:id,
  workerId:id,agentId:id,model:z.string().min(1).max(512),options:z.record(optionId,z.string().max(4096)).refine(o=>Object.keys(o).length<=64),
  text:z.string().min(1).max(32000),attachmentIds:z.array(id).max(100)}).strict();

export function installThreadLaunchRoutes(app:Hono<any>,service:ThreadLaunchService,principalOf:PrincipalOf) {
  const bounded=bodyLimit({maxSize:128 * 1024,onError:c=>c.json({error:{code:'limit',message:'请求过大，请保留本地草稿'}},413)});
  const actors=new WeakMap<Context,Principal|null>();
  app.post('/api/threads/launch',async (c,next)=>{
    c.header('cache-control','no-store');
    // Authentication is keyed by the original Request: resolve it before
    // bodyLimit replaces the raw Request for streamed bodies.
    actors.set(c,principalOf(c));
    await next();
  },bounded,async c=>{
    const parsed=input.safeParse(await c.req.json().catch(()=>null));
    if (!parsed.success) return fail(c,{code:'invalid',message:'首发参数不合法'});
    const result=await service.launch(actors.get(c) ?? null,parsed.data);
    return result.ok ? c.json(result.value,202) : fail(c,result.error);
  });
  app.get('/api/me/thread-drafts/:draftId/launch',async c=>{
    c.header('cache-control','no-store');
    const result=await service.receipt(principalOf(c),c.req.param('draftId'));
    return result.ok ? c.json(result.value) : fail(c,result.error);
  });
}
