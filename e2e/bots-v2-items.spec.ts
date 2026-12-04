import { rmSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import { stopFakeWorker } from './fake-worker.ts';
import { loginByApi } from './login.ts';
import { mkdirSync } from 'node:fs';
import { SHOTS, createBot, json, say, setupProject, tool } from './bots-v2-helpers.ts';

test.afterAll(() => stopFakeWorker());
const result = (reply: string, name: string) => JSON.parse(reply.replace(`tool-result:${name}:`, '')) as { isError: boolean; text: string };
const b64 = (s: string) => Buffer.from(s).toString('base64url');

test('待办 → 派 worker → 报告带 PR 回到 chat → item 链上 PR → 等你 → 主人回答 → done', async ({ page, baseURL }) => {
  test.setTimeout(180_000);
  mkdirSync(SHOTS, { recursive: true });
  await loginByApi(page);
  const { root, projectId } = await setupProject(page, baseURL!, 'Bot v2 待办');
  try {
    const bot = await createBot(page, baseURL!, projectId);
    const added = await say(page, baseURL!, bot.botId, tool('bot.item.add', { title: '修 flaky 测试', done_means: 'CI 连续绿三次' }));
    const add = result(added.reply, 'bot.item.add');
    expect(add.isError, add.text).toBe(false);
    expect(JSON.parse(add.text)).toMatchObject({ item: 1, status: 'planned' });

    const pr = 'https://github.com/acme/app/pull/42';
    const started = await say(page, baseURL!, bot.botId, tool('bot.work.start', { project: projectId, item: 1, spec: `修 flaky 测试\nplease-say:${b64(`改好了，PR 开好了 ${pr}`)}` }));
    const start = result(started.reply, 'bot.work.start');
    expect(start.isError, start.text).toBe(false);
    const workId = /"work":\s*"(work_[^"]+)"/.exec(start.text)![1]!;

    // worker 跑完 → 报告排进同一条 chat → Bot 又跑一轮。
    // 报告进来，并且 Bot 对报告的那一轮也跑完了（后面的 say 才不会读到它的输出）。
    await expect.poll(async () => {
      const out = await json<{ entries: { seq: number; event: { kind: string; text?: string } }[] }>(page.request.get(`/api/v2/bots/${bot.botId}/chats/${started.chatId}/events?after=0`));
      const report = out.entries.find((e) => e.event.kind === 'prompt' && (e.event.text ?? '').startsWith('[worker 报告]') && (e.event.text ?? '').includes(pr));
      return !!report && out.entries.some((e) => e.seq > report.seq && e.event.kind === 'ended');
    }, { timeout: 60_000 }).toBe(true);
    const works = await json<{ id: string; prUrl: string | null; state: string; item: number | null }[]>(page.request.get(`/api/v2/bots/${bot.botId}/work`));
    expect(works.find((w) => w.id === workId)).toMatchObject({ prUrl: pr, state: 'idle', item: 1 });
    const item = await json<{ status: string; links: { kind: string; ref: string }[] }>(page.request.get(`/api/v2/bots/${bot.botId}/items/1`));
    expect(item.status).toBe('working');
    expect(item.links).toEqual(expect.arrayContaining([{ itemUid: expect.any(String), kind: 'pr', ref: 'pr:acme/app#42' }, { itemUid: expect.any(String), kind: 'work', ref: workId }]));

    // 只能管自己的 work；needs_you 必须带问题。
    expect(result((await say(page, baseURL!, bot.botId, tool('bot.work.stop', { work: 'work_nope' }))).reply, 'bot.work.stop').isError).toBe(true);
    expect(result((await say(page, baseURL!, bot.botId, tool('bot.item.set', { item: 1, status: 'needs_you' }))).reply, 'bot.item.set').isError).toBe(true);
    const asked = await say(page, baseURL!, bot.botId, tool('bot.item.set', { item: 1, status: 'needs_you', question: 'PR 绿了，合并吗？', choices: ['合并', '再等等'] }));
    expect(result(asked.reply, 'bot.item.set').isError).toBe(false);

    const needs = await json<{ kind: string; botId: string; item?: number; choices?: string[] }[]>(page.request.get('/api/v2/needs-you'));
    expect(needs.find((n) => n.kind === 'item' && n.botId === bot.botId)).toMatchObject({ item: 1, choices: ['合并', '再等等'] });
    const list = await json<{ botId: string; needsYou: number }[]>(page.request.get('/api/v2/bots'));
    expect(list.find((b) => b.botId === bot.botId)?.needsYou).toBe(1);

    // 界面：侧栏数字 → 待办页（等你卡 + 待办 + 派出去的活）；截图 1280 / 390。
    await page.setViewportSize({ width: 1280, height: 860 });
    await page.goto(`/#/b/${bot.botId}/items`);
    await expect(page.getByTestId('bot-need').filter({ hasText: 'PR 绿了，合并吗？' })).toBeVisible();
    await expect(page.locator(`[data-testid="sidebar-bot"][data-bot-id="${bot.botId}"]`).getByTestId('sidebar-bot-needs')).toHaveText('1');
    await expect(page.getByTestId('bot-work').first()).toContainText('PR');
    await page.getByTestId('bot-item').first().locator('button').first().click();
    await expect(page.getByTestId('bot-item-pr').filter({ hasText: 'acme/app#42' })).toHaveAttribute('href', pr);
    await page.screenshot({ path: `${SHOTS}/p2-items-1280.png`, fullPage: true });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.reload();
    await expect(page.getByTestId('bot-need-choice').first()).toBeVisible();
    await page.screenshot({ path: `${SHOTS}/p2-items-390.png`, fullPage: true });

    // 主人点选项 → 作为主人消息进 item 所在 chat；item 回到 working。
    await page.getByTestId('bot-need-choice').filter({ hasText: '合并' }).click();
    await expect(page.getByTestId('bot-need')).toHaveCount(0);
    const answered = await json<{ status: string; events: { kind: string }[] }>(page.request.get(`/api/v2/bots/${bot.botId}/items/1`));
    expect(answered.status).toBe('working');
    expect(answered.events.map((e) => e.kind)).toContain('answer');
    await expect.poll(async () => {
      const out = await json<{ entries: { seq: number; event: { kind: string; text?: string } }[] }>(page.request.get(`/api/v2/bots/${bot.botId}/chats/${started.chatId}/events?after=0`));
      const answer = out.entries.find((e) => e.event.kind === 'prompt' && e.event.text === '关于 #1「修 flaky 测试」：合并');
      return !!answer && out.entries.some((e) => e.seq > answer.seq && e.event.kind === 'ended');
    }, { timeout: 30_000 }).toBe(true);
    const done = await say(page, baseURL!, bot.botId, tool('bot.item.done', { item: 1, note: '已合并' }));
    expect(result(done.reply, 'bot.item.done').isError).toBe(false);
    expect((await json<unknown[]>(page.request.get(`/api/v2/bots/${bot.botId}/items`))).length).toBe(0);
    expect((await json<unknown[]>(page.request.get(`/api/v2/bots/${bot.botId}/items?status=all`))).length).toBe(1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

