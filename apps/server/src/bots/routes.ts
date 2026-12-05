import type { Hono } from 'hono';
import { z } from 'zod';
import { BOT_TEMPLATES, untrusted } from '@agent-hub/domain';
import type { PrincipalOf } from '../auth.ts';
import { fail } from '../http-error.ts';
import type { BotsV2Service } from './service.ts';
import { parseAutomationInput } from './automations.ts';

const color = z.string().max(20).optional();
const options = z.record(z.string(), z.union([z.string().max(200), z.boolean()])).optional();
const createBody = z.object({
  handle: z.string().min(1).max(40), displayName: z.string().min(1).max(40), color, purpose: z.string().max(500).optional(),
  runtime: z.string().min(1).max(80), model: z.string().max(2000).optional(), options,
  homeProjectId: z.string().min(1).max(100), homeWorkdirId: z.string().max(100).nullable().optional(),
  template: z.string().max(40).optional()
}).strict();
const settings = z.object({
  itemsStaleDays: z.union([z.literal(3), z.literal(5), z.literal(7), z.literal(14), z.null()]).optional(),
  notifications: z.object({ needsYou: z.boolean(), done: z.boolean(), failed: z.boolean() }).optional(),
  lookAround: z.object({ on: z.boolean(), every: z.string().max(20) }).optional(),
  tidyUp: z.object({ on: z.boolean(), every: z.string().max(20) }).optional(),
  timeZone: z.string().min(1).max(60).refine((tz) => { try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; } }, '不认识的时区').optional()
}).strict();
const patchBody = z.object({
  displayName: z.string().max(40).optional(), color, runtime: z.string().min(1).max(80).optional(), model: z.string().max(2000).nullable().optional(), options,
  permissionMode: z.enum(['ask', 'accept_edits', 'auto', 'full']).nullable().optional(), paused: z.boolean().optional(), settings: settings.optional(),
  homeProjectId: z.string().min(1).max(100).optional(), homeWorkdirId: z.string().max(100).nullable().optional(), firstRun: z.literal(false).optional()
}).strict();
const eventRule = z.object({
  source: z.enum(['github', 'feishu', 'fake', 'webhook']), event: z.string().min(1).max(40), in: z.array(z.string().min(1).max(201)).max(10).optional(),
  textContains: z.string().max(100).optional(), from: z.array(z.string().min(1).max(120)).max(20).optional()
}).strict();
const automationTrigger = z.object({
  kind: z.enum(['every', 'schedule', 'event', 'once']), everyMin: z.number().int().optional(), cron: z.string().max(100).optional(), rrule: z.string().max(300).optional(),
  preset: z.string().max(20).optional(), at: z.union([z.number().int(), z.string().max(5), z.null()]).optional(), weekday: z.number().int().min(0).max(6).optional(), on: z.array(eventRule).max(5).optional()
}).strict();
const routinePatch = z.object({ on: z.boolean().optional(), every: z.string().max(20).optional(), focus: z.string().max(300).optional(), weekdaysOnly: z.boolean().optional() }).strict();
const runsIn = z.string().regex(/^(new|main|(chat|group):[A-Za-z0-9_-]{1,80})$/);
const resultsTo = z.string().min(1).max(260);
const automationCreate = z.object({ name: z.string().min(1).max(60), prompt: z.string().min(1).max(4000), trigger: automationTrigger, runsIn: runsIn.optional(), resultsTo: resultsTo.optional(), letBotReact: z.boolean().optional(), item: z.number().int().min(1).optional(), enabled: z.boolean().optional() }).strict();
const automationPatch = z.object({ name: z.string().min(1).max(60).optional(), prompt: z.string().min(1).max(4000).optional(), trigger: automationTrigger.optional(), runsIn: runsIn.optional(), resultsTo: resultsTo.optional(), letBotReact: z.boolean().optional(), item: z.number().int().min(1).optional(), enabled: z.boolean().optional() }).strict();
const channelCreate = z.object({ connector: z.string().min(1).max(40), kind: z.string().min(1).max(40), name: z.string().min(1).max(60), params: z.record(z.string(), z.string().max(400)).optional() }).strict();
const fakeInbound = z.object({ bindingId: z.string().min(1).max(80), externalId: z.string().min(1).max(200), parentExternalId: z.string().max(200).optional(), text: z.string().min(1).max(8000), author: z.object({ name: z.string().max(80), externalId: z.string().max(160).optional() }).strict() }).strict();
const message = z.object({ requestId: z.string().min(1).max(128), text: z.string().min(1).max(32_000) }).strict();
const asker = z.object({ kind: z.enum(['user', 'channel']), subject: z.string().min(1).max(200), label: z.string().max(80).optional() }).strict();
const docBody = z.object({ body: z.string().max(64_000) }).strict();
const itemPatch = z.object({ status: z.enum(['planned', 'working', 'waiting', 'needs_you', 'done', 'canceled']).optional(), answer: z.string().min(1).max(4000).optional(), snoozeDays: z.number().int().min(0).max(30).optional(), accept: z.boolean().optional() }).strict();
const replyMode = z.union([z.object({ kind: z.literal('bot'), botId: z.string().min(1).max(100) }).strict(), z.object({ kind: z.literal('all') }).strict(), z.object({ kind: z.literal('mentions') }).strict()]);
const groupCreate = z.object({ name: z.string().min(1).max(40), members: z.array(z.string().min(1).max(100)).min(1).max(12), replyMode, limits: z.object({ maxRounds: z.number().int().optional(), maxMessages: z.number().int().optional() }).strict().optional() }).strict();
const groupPatch = z.object({ name: z.string().max(40).optional(), replyMode: replyMode.optional(), addMembers: z.array(z.string().max(100)).max(12).optional(), removeMembers: z.array(z.string().max(100)).max(12).optional(), resume: z.boolean().optional(), newRoom: z.boolean().optional() }).strict();
const itemComment = z.object({ text: z.string().min(1).max(4000) }).strict();

/** /api/v2/bots*：只在 AGENT_HUB_BOTS_V2=1 时挂（main.ts 决定传不传 service）。 */
export function installBotsV2Routes(app: Hono<any>, service: BotsV2Service, principalOf: PrincipalOf) {
  const json = async (c: any) => c.req.json().catch(() => null);
  const send = (c: any, result: { ok: true; value: unknown } | { ok: false; error: any }, status = 200) => {
    c.header('cache-control', 'no-store');
    return result.ok ? c.json(result.value, status) : fail(c, result.error);
  };
  const bad = (c: any, message: string) => fail(c, { code: 'invalid', message });
  const base = '/api/v2/bots';

  app.get(`${base}/flag`, (c) => c.json({ enabled: true }));
  app.get(base, async (c) => send(c, await service.list(principalOf(c))));
  app.post(base, async (c) => {
    const parsed = createBody.safeParse(await json(c));
    if (!parsed.success) return bad(c, '需要 @id、显示名、运行时和家所在的项目');
    return send(c, await service.create(principalOf(c), parsed.data), 201);
  });
  app.get('/api/v2/needs-you', async (c) => send(c, await service.needsYou(principalOf(c))));
  app.get(`${base}/:id`, async (c) => send(c, await service.get(principalOf(c), c.req.param('id'))));
  app.patch(`${base}/:id`, async (c) => {
    const parsed = patchBody.safeParse(await json(c));
    if (!parsed.success) return bad(c, '设置不合法');
    return send(c, await service.patch(principalOf(c), c.req.param('id'), parsed.data));
  });
  app.delete(`${base}/:id`, async (c) => send(c, await service.remove(principalOf(c), c.req.param('id'))));

  app.get(`${base}/:id/docs/history`, async (c) => send(c, await service.history(principalOf(c), c.req.param('id'), c.req.query('path') ?? 'SOUL.md')));
  app.post(`${base}/:id/docs/restore`, async (c) => {
    const parsed = z.object({ path: z.string().min(1).max(100), version: z.number().int().min(1) }).strict().safeParse(await json(c));
    if (!parsed.success) return bad(c, '需要 path 和 version');
    return send(c, await service.restore(principalOf(c), c.req.param('id'), parsed.data.path, parsed.data.version));
  });
  app.get(`${base}/:id/docs`, async (c) => {
    const result = await service.doc(principalOf(c), c.req.param('id'), c.req.query('path') ?? 'SOUL.md');
    if (result.ok) c.header('etag', String(result.value.version));
    return send(c, result);
  });
  app.put(`${base}/:id/docs`, async (c) => {
    const parsed = docBody.safeParse(await json(c));
    if (!parsed.success) return bad(c, '需要正文');
    const raw = c.req.header('if-match');
    const ifMatch = raw === undefined ? null : Number(raw.replace(/"/g, ''));
    if (ifMatch === null || !Number.isInteger(ifMatch)) return fail(c, { code: 'conflict', message: '需要 If-Match 版本号' });
    return send(c, await service.putDoc(principalOf(c), c.req.param('id'), c.req.query('path') ?? 'SOUL.md', parsed.data.body, ifMatch));
  });

  app.post(`${base}/:id/askers`, async (c) => {
    const parsed = asker.safeParse(await json(c));
    if (!parsed.success) return bad(c, '需要 kind 和 subject');
    return send(c, await service.addAsker(principalOf(c), c.req.param('id'), parsed.data));
  });
  app.delete(`${base}/:id/askers/:kind/:subject`, async (c) => {
    const kind = c.req.param('kind');
    if (kind !== 'user' && kind !== 'channel') return bad(c, 'kind 不合法');
    return send(c, await service.removeAsker(principalOf(c), c.req.param('id'), kind, decodeURIComponent(c.req.param('subject'))));
  });
  app.post(`${base}/:id/asker-requests/:requestId`, async (c) => {
    const parsed = z.object({ approve: z.boolean() }).strict().safeParse(await json(c));
    if (!parsed.success) return bad(c, '需要 approve');
    return send(c, await service.resolveRequest(principalOf(c), c.req.param('id'), c.req.param('requestId'), parsed.data.approve));
  });

  app.get(`${base}/:id/chats`, async (c) => send(c, await service.chats(principalOf(c), c.req.param('id'))));
  app.post(`${base}/:id/chats`, async (c) => {
    const parsed = z.object({ kind: z.literal('home'), fresh: z.literal(true) }).strict().safeParse(await json(c));
    if (!parsed.success) return bad(c, '只支持开新的 Home Chat');
    return send(c, await service.newHome(principalOf(c), c.req.param('id')), 201);
  });
  app.get(`${base}/:id/chats/:chatId/events`, async (c) => {
    const after = Number(c.req.query('after') ?? 0);
    return send(c, await service.events(principalOf(c), c.req.param('id'), c.req.param('chatId'), Number.isFinite(after) ? after : 0));
  });
  app.get(`${base}/:id/messages`, async (c) => send(c, await service.receipt(principalOf(c), c.req.param('id'), c.req.query('requestId') ?? '')));
  app.post(`${base}/:id/messages`, async (c) => {
    const parsed = message.safeParse(await json(c));
    if (!parsed.success) return bad(c, '需要 requestId 和消息正文');
    return send(c, await service.send(principalOf(c), c.req.param('id'), parsed.data.requestId, parsed.data.text), 202);
  });

  // P2：待办和派出去的活。
  const num = (c: any) => Number.parseInt(c.req.param('n'), 10);
  app.get(`${base}/:id/items`, async (c) => send(c, await service.items.list(principalOf(c), c.req.param('id'), c.req.query('status') ?? 'open')));
  app.get(`${base}/:id/items/:n`, async (c) => send(c, await service.items.show(principalOf(c), c.req.param('id'), num(c))));
  app.patch(`${base}/:id/items/:n`, async (c) => {
    const parsed = itemPatch.safeParse(await json(c));
    if (!parsed.success) return bad(c, '待办改动不合法');
    return send(c, await service.items.update(principalOf(c), c.req.param('id'), num(c), parsed.data));
  });
  app.post(`${base}/:id/items/:n/comments`, async (c) => {
    const parsed = itemComment.safeParse(await json(c));
    if (!parsed.success) return bad(c, '评论为空');
    return send(c, await service.items.comment(principalOf(c), c.req.param('id'), num(c), parsed.data.text), 201);
  });
  // P3：团队级群。
  const gbase = '/api/v2/groups';
  app.get(gbase, async (c) => send(c, await service.groups.list(principalOf(c))));
  app.post(gbase, async (c) => {
    const parsed = groupCreate.safeParse(await json(c));
    if (!parsed.success) return bad(c, '群名、成员、回复方式不合法');
    return send(c, await service.groups.create(principalOf(c), parsed.data), 201);
  });
  app.get(`${gbase}/:id`, async (c) => send(c, await service.groups.get(principalOf(c), c.req.param('id'))));
  app.patch(`${gbase}/:id`, async (c) => {
    const parsed = groupPatch.safeParse(await json(c));
    if (!parsed.success) return bad(c, '群设置不合法');
    return send(c, await service.groups.patch(principalOf(c), c.req.param('id'), parsed.data));
  });
  app.delete(`${gbase}/:id`, async (c) => send(c, await service.groups.remove(principalOf(c), c.req.param('id'))));
  app.get(`${gbase}/:id/posts`, async (c) => { const room = c.req.query('room'); return send(c, await service.groups.posts(principalOf(c), c.req.param('id'), room ? Number.parseInt(room, 10) : undefined)); });
  app.post(`${gbase}/:id/posts`, async (c) => {
    const parsed = message.safeParse(await json(c));
    if (!parsed.success) return bad(c, '需要 requestId 和帖子正文');
    return send(c, await service.groups.post(principalOf(c), c.req.param('id'), parsed.data.requestId, parsed.data.text), 201);
  });
  app.get(`${base}/:id/automations`, async (c) => send(c, await service.automations.list(principalOf(c), c.req.param('id'))));
  app.post(`${base}/:id/automations`, async (c) => {
    const parsed = automationCreate.safeParse(await json(c));
    if (!parsed.success) return bad(c, '自动化参数不对');
    return send(c, await service.automations.createFor(principalOf(c), c.req.param('id'), parseAutomationInput(parsed.data)), 201);
  });
  app.patch(`${base}/:id/automations/:aid`, async (c) => {
    const parsed = automationPatch.safeParse(await json(c));
    if (!parsed.success) return bad(c, '自动化参数不对');
    return send(c, await service.automations.patchFor(principalOf(c), c.req.param('id'), c.req.param('aid'), parseAutomationInput(parsed.data)));
  });
  app.delete(`${base}/:id/automations/:aid`, async (c) => send(c, await service.automations.removeFor(principalOf(c), c.req.param('id'), c.req.param('aid'))));
  app.get(`${base}/:id/trigger-options`, async (c) => send(c, await service.automations.options(principalOf(c), c.req.param('id'))));
  app.post(`${base}/:id/automations/:aid/hook`, async (c) => {
    const body = await json(c);
    return send(c, await service.automations.hookUrl(principalOf(c), c.req.param('id'), c.req.param('aid'), body?.rotate === true));
  });
  // P7 webhook：公开地址，只认密钥（请求头 x-hook-key 或 Authorization: Bearer）；不认会话。正文（≤16KB）就是事件内容。
  app.post('/api/v2/hooks/:aid', async (c) => {
    const key = c.req.header('x-hook-key') ?? (c.req.header('authorization') ?? '').replace(/^Bearer\s+/i, '');
    if (!key) return fail(c, { code: 'not_found', message: '没有这个 webhook' });
    const raw = await c.req.text().catch(() => '');
    if (raw.length > 16_384) return fail(c, { code: 'invalid', message: '正文太大（最多 16KB）' });
    return send(c, await service.automations.hook(c.req.param('aid'), key, raw, c.req.header('x-request-id') ?? null), 202);
  });
  app.post(`${base}/:id/automations/:aid/run`, async (c) => send(c, await service.automations.runFor(principalOf(c), c.req.param('id'), c.req.param('aid')), 202));
  app.get('/api/v2/automation-templates', (c) => c.json(service.automations.templates()));
  app.get('/api/v2/bot-templates', (c) => c.json(BOT_TEMPLATES));
  app.post(`${base}/:id/automations/from-template`, async (c) => {
    const parsed = z.object({ templateId: z.string().min(1).max(40) }).strict().safeParse(await json(c));
    if (!parsed.success) return bad(c, '要给 templateId');
    return send(c, await service.automations.createFromTemplate(principalOf(c), c.req.param('id'), parsed.data.templateId), 201);
  });
  app.get(`${base}/:id/routines`, async (c) => send(c, await service.routines.view(principalOf(c), c.req.param('id'))));
  app.patch(`${base}/:id/routines/:kind`, async (c) => {
    const parsed = routinePatch.safeParse(await json(c));
    if (!parsed.success) return bad(c, '例行参数不对');
    return send(c, await service.routines.set(principalOf(c), c.req.param('id'), c.req.param('kind'), parsed.data));
  });
  app.post(`${base}/:id/routines/:kind/run`, async (c) => send(c, await service.routines.runNow(principalOf(c), c.req.param('id'), c.req.param('kind')), 202));
  app.post(`${base}/:id/routines/runs/:rid/undo`, async (c) => send(c, await service.routines.undo(principalOf(c), c.req.param('id'), c.req.param('rid'))));
  app.get(`${base}/:id/channels`, async (c) => send(c, await service.channels.list(principalOf(c), c.req.param('id'))));
  app.get('/api/v2/channel-sources', (c) => c.json(service.channels.sources()));
  app.post(`${base}/:id/channels`, async (c) => {
    const parsed = channelCreate.safeParse(await json(c));
    if (!parsed.success) return bad(c, '渠道参数不对');
    return send(c, await service.channels.create(principalOf(c), c.req.param('id'), parsed.data), 201);
  });
  app.delete(`${base}/:id/channels/:cid`, async (c) => send(c, await service.channels.remove(principalOf(c), c.req.param('id'), c.req.param('cid'))));
  // 假渠道（只在 HUB_FAKE_CHANNEL=1 时挂）：E2E 造入站、看出站。只给集群管理员。
  const fake = service.testFake;
  if (fake) {
    app.post('/api/v2/test/fake-inbound', async (c) => {
      const actor = principalOf(c);
      if (!actor || !actor.user.clusterAdmin) return c.json({ error: { code: 'forbidden', message: '只给集群管理员' } }, 403);
      const parsed = fakeInbound.safeParse(await json(c));
      if (!parsed.success) return bad(c, '假入站参数不对');
      const d = parsed.data;
      await fake.inbound(d.bindingId, { kind: 'message', externalId: d.externalId, ...(d.parentExternalId ? { parentExternalId: d.parentExternalId } : {}), title: d.text.slice(0, 80), text: untrusted(d.text), author: d.author });
      return c.json({ ok: true }, 202);
    });
    app.get('/api/v2/test/fake-sent', (c) => {
      const actor = principalOf(c);
      if (!actor || !actor.user.clusterAdmin) return c.json({ error: { code: 'forbidden', message: '只给集群管理员' } }, 403);
      return c.json(fake.sent());
    });
  }
  app.get(`${base}/:id/work`, async (c) => send(c, await service.items.works(principalOf(c), c.req.param('id'))));
}
