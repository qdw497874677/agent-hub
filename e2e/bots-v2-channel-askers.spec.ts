import { mkdirSync, rmSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import { stopFakeWorker } from './fake-worker.ts';
import { loginByApi } from './login.ts';
import { SHOTS, createBot, headersOf, json, setupProject } from './bots-v2-helpers.ts';

// 要 HUB_FAKE_CHANNEL=1：假渠道的入站 / 出站测试口只在那时挂上。
test.afterAll(() => stopFakeWorker());
const b64 = (s: string) => Buffer.from(s).toString('base64url');
type Sent = { targetId: string; body: string };
type Chat = { id: string; kind: string; title: string | null; origin: string | null };
type Entry = { seq: number; event: { kind: string; text?: string; author?: { name?: string } } };

test('渠道提问者：名单外只回一次「请找主人」；名单内进线程 chat（由 X 提问），回复回到渠道；同一线程续在同一条', async ({ page, baseURL }) => {
  test.setTimeout(180_000);
  mkdirSync(SHOTS, { recursive: true });
  await loginByApi(page);
  const { root, projectId } = await setupProject(page, baseURL!, 'Bot v2 渠道');
  try {
    const bot = await createBot(page, baseURL!, projectId, { displayName: '答疑' });
    const h = await headersOf(page, baseURL!);
    const sources = await json<{ id: string }[]>(page.request.get('/api/v2/channel-sources'));
    expect(sources.map((s) => s.id)).toContain('fake');
    const channel = await json<{ id: string }>(page.request.post(`/api/v2/bots/${bot.botId}/channels`, { data: { connector: 'fake', kind: 'message', name: '产品群', params: { chatId: 'c1' } }, headers: h }), 201);
    await json(page.request.post(`/api/v2/bots/${bot.botId}/askers`, { data: { kind: 'channel', subject: 'fake:default:ou_alice', label: 'Alice（假渠道）' }, headers: h }));
    const inbound = (externalId: string, text: string, author: { name: string; externalId?: string }, parentExternalId?: string) =>
      json(page.request.post('/api/v2/test/fake-inbound', { data: { bindingId: channel.id, externalId, text, author, ...(parentExternalId ? { parentExternalId } : {}) }, headers: h }), 202);
    const sent = () => json<Sent[]>(page.request.get('/api/v2/test/fake-sent'));
    const threads = async () => (await json<Chat[]>(page.request.get(`/api/v2/bots/${bot.botId}/chats`))).filter((c) => c.kind === 'thread');

    // 名单外：不叫醒，只回一次。
    await inbound('c1:m1', '你好，帮我查下订单', { name: 'Bob', externalId: 'ou_bob' });
    await inbound('c1:m2', '在吗', { name: 'Bob', externalId: 'ou_bob' });
    await expect.poll(async () => (await sent()).filter((s) => s.body.includes('请找')).length, { timeout: 30_000 }).toBe(1);
    expect((await sent())[0]!.targetId).toBe('fake:c1');
    expect(await threads()).toHaveLength(0);

    // 名单内：进线程 chat，作者写「由 Alice（fake）提问」，回复走出站回到 c1。
    await inbound('c1:m3', `发版是周几？ please-say:${b64('周四发版')}`, { name: 'Alice', externalId: 'ou_alice' });
    await expect.poll(async () => (await sent()).some((s) => s.targetId === 'fake:c1' && s.body.includes('周四发版')), { timeout: 60_000 }).toBe(true);
    const [thread] = await threads();
    expect(thread?.origin).toBe('fake:c1:m3');
    const events = await json<{ entries: Entry[] }>(page.request.get(`/api/v2/bots/${bot.botId}/chats/${thread!.id}/events?after=0`));
    const prompt = events.entries.find((e) => e.event.kind === 'prompt');
    expect(prompt?.event.text).toMatch(/由 Alice（fake）提问/);
    expect(prompt?.event.author?.name).toBe('Alice（fake）');

    // 同一线程里追问：续在同一条 thread chat。
    await inbound('c1:m4', `那几点？ please-say:${b64('下午三点')}`, { name: 'Alice', externalId: 'ou_alice' }, 'c1:m3');
    await expect.poll(async () => (await sent()).some((s) => s.body.includes('下午三点')), { timeout: 60_000 }).toBe(true);
    expect(await threads()).toHaveLength(1);

    // 界面：线程对话 1280 / 390，渠道区 1280。
    await page.setViewportSize({ width: 1280, height: 860 });
    await page.goto(`/#/b/${bot.botId}/c/${thread!.id}`);
    await expect(page.getByText('下午三点').first()).toBeVisible();
    await page.screenshot({ path: `${SHOTS}/p5-thread-1280.png`, fullPage: true });
    await page.goto(`/#/b/${bot.botId}/automations`);
    await expect(page.getByTestId('bot-channel')).toHaveCount(1);
    // 渠道绑定不混进自动化列表。
    await expect(page.getByTestId('bot-automation')).toHaveCount(0);
    await page.screenshot({ path: `${SHOTS}/p5-channels-1280.png`, fullPage: true });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`/#/b/${bot.botId}/c/${thread!.id}`);
    await expect(page.getByText('下午三点').first()).toBeVisible();
    await page.screenshot({ path: `${SHOTS}/p5-thread-390.png`, fullPage: true });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
