import { mkdirSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { expect, request as pwRequest, test } from '@playwright/test';
import { stopFakeWorker } from './fake-worker.ts';
import { loginByApi } from './login.ts';
import { SHOTS, createBot, headersOf, json, say, setupProject, tool } from './bots-v2-helpers.ts';

/**
 * P7（对齐 Orca）：待办上的 PR（检查 / 合并后自动完成）、墙钟定时、GitHub 事件触发 + 回到原线程、
 * webhook（结果转 Home 让 Bot 接着处理）、渠道消息事件（过滤 + 回到原会话）、一次性等事件（挂在待办上）、在群里跑、建议。
 * 要 HUB_FAKE_CHANNEL=1 和 AGENT_HUB_BOTS_V2=1；假 GitHub 在 E2E_GITHUB_API（默认 17982）上，由本用例起。
 */
test.afterAll(() => stopFakeWorker());
const b64 = (s: string) => Buffer.from(s).toString('base64url');
const result = (reply: string, name: string) => JSON.parse(reply.replace(`tool-result:${name}:`, '')) as { isError: boolean; text: string };
const TOKEN = 'ghp_e2eParityFake0000000000000000WXYZ';

interface Pull { number: number; title: string; body: string; state: 'open' | 'closed'; merged_at: string | null; closed_at: string | null; created_at: string; updated_at: string; head: { sha: string }; user: { login: string }; html_url: string; draft: boolean }
interface Gh { pulls: Pull[]; checks: Map<string, 'failure' | 'success'>; comments: { number: number; body: string }[] }
function fakeGitHub(gh: Gh): Promise<Server> {
  const read = (req: IncomingMessage) => new Promise<string>((done) => { let t = ''; req.on('data', (c) => (t += c)); req.on('end', () => done(t)); });
  const server = createServer(async (req, res) => {
    const body = await read(req);
    const url = new URL(req.url ?? '/', 'http://x');
    const send = (status: number, value: unknown) => { res.statusCode = status; res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(value)); };
    if (!/^Bearer ghp_e2eParity/.test(String(req.headers.authorization ?? ''))) return send(401, { message: 'Bad credentials' });
    const p = url.pathname;
    let m: RegExpExecArray | null;
    if (req.method === 'GET' && p === '/repos/acme/web/pulls') return send(200, gh.pulls);
    if (req.method === 'GET' && (m = /^\/repos\/acme\/web\/pulls\/(\d+)$/.exec(p))) { const pr = gh.pulls.find((x) => x.number === Number(m![1])); return pr ? send(200, { ...pr, requested_reviewers: [] }) : send(404, { message: 'Not Found' }); }
    if (req.method === 'GET' && /^\/repos\/acme\/web\/pulls\/\d+\/reviews$/.test(p)) return send(200, []);
    if (req.method === 'GET' && (m = /^\/repos\/acme\/web\/commits\/([^/]+)\/check-runs$/.exec(p))) {
      const c = gh.checks.get(m[1]!);
      return send(200, { check_runs: c ? [{ status: 'completed', conclusion: c }] : [] });
    }
    if (req.method === 'GET' && /^\/repos\/acme\/web\/commits\/[^/]+\/status$/.test(p)) return send(200, { statuses: [] });
    if (req.method === 'GET' && p === '/repos/acme/web/issues') return send(200, []);
    if (req.method === 'POST' && (m = /^\/repos\/acme\/web\/issues\/(\d+)\/comments$/.exec(p))) {
      gh.comments.push({ number: Number(m[1]), body: String((JSON.parse(body || '{}') as { body?: string }).body ?? '') });
      return send(201, { html_url: `https://github.com/acme/web/issues/${m[1]}#c${gh.comments.length}` });
    }
    send(404, { message: 'Not Found' });
  });
  const port = Number(new URL(process.env['E2E_GITHUB_API'] ?? 'http://127.0.0.1:17982').port);
  return new Promise((done) => server.listen(port, '127.0.0.1', () => done(server)));
}
const pull = (n: number, over: Partial<Pull> = {}): Pull => {
  const now = new Date().toISOString();
  return { number: n, title: `修登录 #${n}`, body: 'login flaky', state: 'open', merged_at: null, closed_at: null, created_at: now, updated_at: now, head: { sha: `sha${n}` }, user: { login: 'alice' }, html_url: `https://github.com/acme/web/pull/${n}`, draft: false, ...over };
};

type Auto = { id: string; name: string; summary: string; timeZone: string; nextRunAt: number | null; hook: boolean; enabled: boolean; runs: { state: string; reason: string | null }[] };
type Item = { number: number; status: string; prs: { number: number; state: string; checks: string | null }[]; events: { kind: string; data: Record<string, unknown> }[] };
type Entry = { seq: number; event: { kind: string; text?: string; author?: { name?: string } } };

test('P7 对齐 Orca：PR 状态与自动完成、墙钟定时、GitHub / webhook / 渠道事件、结果去向、一次性等事件、群里跑、建议', async ({ page, baseURL }) => {
  test.setTimeout(300_000);
  mkdirSync(SHOTS, { recursive: true });
  const gh: Gh = { pulls: [pull(7, { created_at: '2026-11-01T00:00:00Z', updated_at: '2026-11-01T00:00:00Z' })], checks: new Map([['sha7', 'failure']]), comments: [] };
  const github = await fakeGitHub(gh);
  await loginByApi(page);
  const h = await headersOf(page, baseURL!);
  const { root, projectId } = await setupProject(page, baseURL!, 'Bot v2 对齐');
  try {
    expect((await page.request.put('/api/git-host/token', { data: { token: TOKEN }, headers: h })).ok()).toBe(true);
    const bot = await createBot(page, baseURL!, projectId, { displayName: '小齐' });
    const base = `/api/v2/bots/${bot.botId}`;
    const autos = () => json<Auto[]>(page.request.get(`${base}/automations`));

    // A. 待办上的 PR：链上 → 同步出 CI 失败 → 合并后自动完成。
    expect(result((await say(page, baseURL!, bot.botId, tool('bot.item.add', { title: '修登录' }))).reply, 'bot.item.add').isError).toBe(false);
    const linked = result((await say(page, baseURL!, bot.botId, tool('bot.item.link', { item: 1, kind: 'pr', ref: 'https://github.com/acme/web/pull/7' }))).reply, 'bot.item.link');
    expect(linked.isError, linked.text).toBe(false);
    await expect.poll(async () => (await json<Item>(page.request.get(`${base}/items/1`))).prs[0]?.checks ?? null, { timeout: 30_000 }).toBe('failing');
    gh.pulls[0] = { ...gh.pulls[0]!, state: 'closed', merged_at: new Date().toISOString(), closed_at: new Date().toISOString() };
    await expect.poll(async () => (await json<Item>(page.request.get(`${base}/items/1`))).status, { timeout: 30_000 }).toBe('done');
    const item1 = await json<Item>(page.request.get(`${base}/items/1`));
    expect(item1.prs[0]).toMatchObject({ number: 7, state: 'merged' });
    expect(item1.events.map((e) => e.kind)).toEqual(expect.arrayContaining(['link', 'pr', 'status']));

    // B. 墙钟定时：预设 → cron，按 Bot 时区；不合法的 cron 报错。
    const daily = await json<Auto>(page.request.post(`${base}/automations`, { data: { name: '早报', prompt: '看看 CI', trigger: { kind: 'schedule', preset: 'weekdays', at: '09:30' } }, headers: h }), 201);
    expect(daily).toMatchObject({ timeZone: 'Asia/Shanghai' });
    expect(daily.summary).toContain('工作日 09:30');
    const badCron = await page.request.post(`${base}/automations`, { data: { name: 'x', prompt: 'y', trigger: { kind: 'schedule', cron: '* * * * *' } }, headers: h });
    expect(badCron.status()).toBe(400);
    expect(await badCron.text()).toContain('5 分钟');
    await expect.poll(async () => (await autos()).find((a) => a.id === daily.id)?.nextRunAt ?? null, { timeout: 30_000 }).not.toBeNull();

    // C. GitHub 事件：基线不触发；新 PR 的检查失败 → 跑一轮 → 结果评论回那个 PR（带署名）。
    const ci = await json<Auto>(page.request.post(`${base}/automations`, { data: {
      name: 'CI 红了', prompt: `please-say:${b64('看了：登录测试挂了，我来修')}`, resultsTo: 'thread',
      trigger: { kind: 'event', on: [{ source: 'github', event: 'ci_failed', in: ['acme/web'] }] }
    }, headers: h }), 201);
    expect(ci.summary).toContain('GitHub acme/web · PR 检查失败');
    await page.waitForTimeout(6_000); // 等基线那一轮
    gh.pulls.push(pull(8));
    gh.checks.set('sha8', 'failure');
    await expect.poll(() => gh.comments.find((c) => c.number === 8)?.body ?? '', { timeout: 60_000 }).toContain('看了：登录测试挂了');
    expect(gh.comments.find((c) => c.number === 8)!.body).toMatch(/— @.+ 代 .+ 发（自动化「CI 红了」）/);
    expect(gh.comments.filter((c) => c.number === 7)).toHaveLength(0);

    // D. webhook：错的密钥 404；对的 202 → 跑一轮 → 结果转到 Home，让 Bot 接着处理。
    const home = await say(page, baseURL!, bot.botId, '在吗');
    const hook = await json<Auto>(page.request.post(`${base}/automations`, { data: {
      name: '部署回调', prompt: `please-say:${b64('部署结果：成功')}`, resultsTo: 'home', letBotReact: true, trigger: { kind: 'event', on: [{ source: 'webhook', event: 'call' }] }
    }, headers: h }), 201);
    expect(hook.hook).toBe(true);
    const url = await json<{ path: string; key: string; header: string }>(page.request.post(`${base}/automations/${hook.id}/hook`, { data: {}, headers: h }));
    // 外部调用方：没有登录态、没有 CSRF。
    const outside = await pwRequest.newContext({ baseURL: baseURL! });
    expect((await outside.post(url.path, { data: 'x', headers: { 'x-hook-key': 'nope' } })).status()).toBe(404);
    expect((await outside.post(url.path, { data: 'x' })).status()).toBe(404);
    expect((await outside.post(url.path, { data: '{"env":"prod","ok":true}', headers: { [url.header]: url.key } })).status()).toBe(202);
    await expect.poll(async () => {
      const out = await json<{ entries: Entry[] }>(page.request.get(`${base}/chats/${home.chatId}/events?after=0`));
      return out.entries.some((e) => e.event.kind === 'prompt' && (e.event.text ?? '').includes('[自动化「部署回调」的结果]') && (e.event.text ?? '').includes('部署结果：成功'));
    }, { timeout: 60_000 }).toBe(true);
    // 让 Bot 接着处理的那一轮跑完再往下（不然后面在 Home 里的 say 会读到它的回复）。
    await expect.poll(async () => {
      const out = await json<{ entries: Entry[] }>(page.request.get(`${base}/chats/${home.chatId}/events?after=0`));
      const at = out.entries.find((e) => e.event.kind === 'prompt' && (e.event.text ?? '').includes('[自动化「部署回调」的结果]'))?.seq ?? Infinity;
      return out.entries.some((e) => e.seq > at && e.event.kind === 'ended');
    }, { timeout: 60_000 }).toBe(true);

    // E. 渠道消息事件：不匹配的吞掉；匹配的跑一轮，结果回到原会话。
    const chan = await json<Auto>(page.request.post(`${base}/automations`, { data: {
      name: '部署群', prompt: `please-say:${b64('收到，我去看部署')}`, resultsTo: 'thread', trigger: { kind: 'event', on: [{ source: 'fake', event: 'message', in: ['c9'], textContains: '部署' }] }
    }, headers: h }), 201);
    const inbound = (externalId: string, text: string) => json(page.request.post('/api/v2/test/fake-inbound', { data: { bindingId: chan.id, externalId, text, author: { name: 'Bob', externalId: 'ou_bob' } }, headers: h }), 202);
    const sentBefore = (await json<{ body: string }[]>(page.request.get('/api/v2/test/fake-sent'))).filter((s) => s.body.includes('收到，我去看部署')).length;
    await inbound('c9:m1', '今天午饭吃啥');
    await inbound('c8:m1', '部署挂了（别的群）');
    await inbound('c9:m2', '部署挂了');
    await expect.poll(async () => (await json<{ targetId: string; body: string }[]>(page.request.get('/api/v2/test/fake-sent'))).filter((s) => s.body.includes('收到，我去看部署')).slice(sentBefore).map((s) => s.targetId), { timeout: 90_000 }).toEqual(['fake:c9']);
    expect((await autos()).find((a) => a.id === chan.id)!.runs).toHaveLength(1);

    // F. 一次性等事件，挂在待办上：等到了 → 待办记「等到了」、从等待回到进行中；自动化用掉就删。
    expect(result((await say(page, baseURL!, bot.botId, tool('bot.item.add', { title: '等部署' }))).reply, 'bot.item.add').isError).toBe(false);
    expect(result((await say(page, baseURL!, bot.botId, tool('bot.item.set', { item: 2, status: 'waiting', waiting_on: '部署回调' }))).reply, 'bot.item.set').isError).toBe(false);
    const wait = await json<Auto>(page.request.post(`${base}/automations`, { data: {
      name: '等部署完', prompt: `please-say:${b64('部署完了，接着做')}`, item: 2, trigger: { kind: 'once', at: null, on: [{ source: 'webhook', event: 'call' }] }
    }, headers: h }), 201);
    expect(wait.summary).toContain('一次 · 等 Webhook 被调用');
    const wurl = await json<{ path: string; key: string; header: string }>(page.request.post(`${base}/automations/${wait.id}/hook`, { data: {}, headers: h }));
    expect((await outside.post(wurl.path, { data: 'done', headers: { authorization: `Bearer ${wurl.key}` } })).status()).toBe(202);
    await expect.poll(async () => { const i = await json<Item>(page.request.get(`${base}/items/2`)); return [i.status, i.events.some((e) => e.kind === 'wait_ended')]; }, { timeout: 60_000 }).toEqual(['working', true]);
    await expect.poll(async () => (await autos()).some((a) => a.id === wait.id), { timeout: 60_000 }).toBe(false);

    // G. 在群里跑：立即运行 → Bot 的结果贴到群里。
    const group = await json<{ id: string }>(page.request.post('/api/v2/groups', { data: { name: '值班群', members: [bot.botId], replyMode: { kind: 'mentions' } }, headers: h }), 201);
    const inGroup = await json<Auto>(page.request.post(`${base}/automations`, { data: { name: '群里报到', prompt: `please-say:${b64('值班报到：一切正常')}`, runsIn: `group:${group.id}`, trigger: { kind: 'every', everyMin: 1440 } }, headers: h }), 201);
    expect(inGroup.summary).toContain('在群里跑');
    await json(page.request.post(`${base}/automations/${inGroup.id}/run`, { data: {}, headers: h }), 202);
    await expect.poll(async () => (await json<{ posts: { author: string; text: string }[] }>(page.request.get(`/api/v2/groups/${group.id}/posts`))).posts.map((p) => p.text), { timeout: 60_000 })
      .toEqual(expect.arrayContaining([expect.stringContaining('自动化「群里报到」开始跑'), '值班报到：一切正常']));

    // H. 建议：Bot 提 → 主人在待办页「交给它」。
    expect(result((await say(page, baseURL!, bot.botId, tool('bot.suggest', { title: '清理合并过的分支', why: '有 12 个' }))).reply, 'bot.suggest').isError).toBe(false);
    const opts = await json<{ timeZone: string; events: { sources: string[] }; runsIn: { groups: { id: string }[] } }>(page.request.get(`${base}/trigger-options`));
    expect(opts.events.sources).toEqual(expect.arrayContaining(['github', 'fake', 'webhook']));
    expect(opts.runsIn.groups.map((g) => g.id)).toContain(group.id);

    // 界面：自动化页（新建表单选「有事时」）+ 待办页（PR 行 / 建议），1280 / 390。
    await page.setViewportSize({ width: 1280, height: 860 });
    await page.goto(`/#/b/${bot.botId}/automations`);
    await expect(page.getByTestId('bot-automation')).toHaveCount(5);
    await page.locator('[data-testid=bot-automation]').filter({ hasText: '部署回调' }).getByTestId('bot-automation-hook').click();
    await expect(page.getByTestId('bot-automation-hook-cmd')).toContainText(`/api/v2/hooks/${hook.id}`);
    await page.getByTestId('bot-automation-new').click();
    await page.getByTestId('bot-automation-kind').selectOption('event');
    await page.getByTestId('bot-automation-source').selectOption('github');
    await page.getByTestId('bot-automation-repo').fill('acme/web');
    await page.getByTestId('bot-automation-results-to').selectOption('thread');
    await page.screenshot({ path: `${SHOTS}/p7-automations-1280.png`, fullPage: true });
    await page.getByTestId('bot-automation-name').fill('PR 合并后');
    await page.getByTestId('bot-automation-prompt').fill('合并了就关掉对应待办');
    await page.getByTestId('bot-automation-gh-event').selectOption('pr_merged');
    await page.getByTestId('bot-automation-submit').click();
    await expect(page.getByTestId('bot-automation')).toHaveCount(6);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.reload();
    await expect(page.getByTestId('bot-automation')).toHaveCount(6);
    await page.screenshot({ path: `${SHOTS}/p7-automations-390.png`, fullPage: true });

    await page.setViewportSize({ width: 1280, height: 860 });
    await page.goto(`/#/b/${bot.botId}/items`);
    await expect(page.getByTestId('bot-suggestion')).toHaveCount(1);
    await page.getByTestId('bot-items-all').check();
    await page.getByTestId('bot-item').filter({ hasText: '修登录' }).locator('button').first().click();
    await expect(page.getByTestId('bot-item-prs').getByTestId('bot-item-pr')).toHaveAttribute('data-state', 'merged');
    await expect(page.getByTestId('bot-item-events')).toContainText('已合并');
    await page.screenshot({ path: `${SHOTS}/p7-items-1280.png`, fullPage: true });
    await page.getByTestId('bot-suggestion-accept').click();
    await expect(page.getByTestId('bot-suggestion')).toHaveCount(0);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.reload();
    await page.getByTestId('bot-item').filter({ hasText: '等部署' }).locator('button').first().click();
    await expect(page.getByTestId('bot-item-events')).toContainText('等的事结束了');
    await page.screenshot({ path: `${SHOTS}/p7-items-390.png`, fullPage: true });
  } finally {
    await page.request.delete('/api/git-host/token', { headers: h }).catch(() => undefined);
    await new Promise((done) => github.close(() => done(null)));
    rmSync(root, { recursive: true, force: true });
  }
});

test('P7 模板建 Bot（带暂停的自动化）+ 时区 / 工作日 / 提醒设置', async ({ page, baseURL }) => {
  test.setTimeout(180_000);
  mkdirSync(SHOTS, { recursive: true });
  await page.setViewportSize({ width: 1280, height: 860 });
  await loginByApi(page);
  const { root, projectId } = await setupProject(page, baseURL!, 'Bot v2 模板');
  try {
    await page.goto('/#/b/new');
    await page.getByTestId('bot-template-assistant').click();
    await expect(page.getByTestId('bot-create-name')).toHaveValue('助理');
    await expect(page.getByTestId('bot-create-template-autos')).toContainText('每日小结');
    const handle = `tpl${Date.now().toString(36)}`;
    await page.getByTestId('bot-create-handle').fill(handle);
    await page.getByTestId('bot-create-project').selectOption(projectId);
    await expect(page.getByTestId('bot-create-runtime')).toBeEnabled();
    await page.getByTestId('bot-create-runtime').selectOption('fakeacp');
    await page.screenshot({ path: `${SHOTS}/p7-template-1280.png`, fullPage: true });
    await page.getByTestId('bot-create-submit').click();
    await page.waitForURL((u) => /#\/b\/[^/]+$/.test(u.hash) && !u.hash.endsWith('/new'));
    const botId = decodeURIComponent(/#\/b\/([^/]+)$/.exec(page.url())![1]!);
    const autos = await json<Auto[]>(page.request.get(`/api/v2/bots/${botId}/automations`));
    expect(autos.map((a) => a.name).sort()).toEqual(['每周回顾', '每日小结']);
    expect(autos.every((a) => !a.enabled)).toBe(true);

    await page.goto(`/#/b/${botId}/settings`);
    await page.getByTestId('bot-timezone').selectOption('America/Los_Angeles');
    await expect.poll(async () => (await json<{ settings: { timeZone?: string } }>(page.request.get(`/api/v2/bots/${botId}`))).settings.timeZone).toBe('America/Los_Angeles');
    await expect(page.getByTestId('bot-notify-needs-you')).toBeVisible();
    await page.screenshot({ path: `${SHOTS}/p7-settings-1280.png`, fullPage: true });
    await page.goto(`/#/b/${botId}/automations`);
    await expect(page.getByTestId('bot-routine-tz').first()).toContainText('Los_Angeles');
    await expect(page.getByTestId('bot-routine-weekdays').first()).toBeVisible();

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`/#/b/${botId}/settings`);
    await expect(page.getByTestId('bot-timezone')).toBeVisible();
    await page.screenshot({ path: `${SHOTS}/p7-settings-390.png`, fullPage: true });
    await page.goto('/#/b/new');
    await expect(page.getByTestId('bot-create-templates')).toBeVisible();
    await page.screenshot({ path: `${SHOTS}/p7-template-390.png`, fullPage: true });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
