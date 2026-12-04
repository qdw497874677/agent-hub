import { mkdirSync, rmSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { stopFakeWorker } from './fake-worker.ts';
import { loginByApi } from './login.ts';
import { SHOTS, createBot, headersOf, invite, json, say, setupProject, tool } from './bots-v2-helpers.ts';

test.afterAll(() => stopFakeWorker());
const b64 = (s: string) => Buffer.from(s).toString('base64url');
type Post = { author: string; authorName: string; text: string; depth: number };
type Group = { id: string; held: string | null };

async function posts(page: Page, groupId: string) {
  return (await json<{ posts: Post[]; held: string | null }>(page.request.get(`/api/v2/groups/${groupId}/posts`)));
}
async function postAs(page: Page, baseURL: string, groupId: string, text: string) {
  return json<{ woken: string[] }>(page.request.post(`/api/v2/groups/${groupId}/posts`, { data: { requestId: `p${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, text }, headers: await headersOf(page, baseURL) }), 201);
}

test('群：指定 Bot 回 → @ 接力 → 去重；所有人；只回被 @ 的；上限 held；新房间', async ({ page, baseURL }) => {
  test.setTimeout(240_000);
  mkdirSync(SHOTS, { recursive: true });
  await loginByApi(page);
  const { root, projectId } = await setupProject(page, baseURL!, 'Bot v2 群');
  try {
    const a = await createBot(page, baseURL!, projectId, { displayName: '协调' });
    const b = await createBot(page, baseURL!, projectId, { displayName: '审阅' });
    const h = await headersOf(page, baseURL!);
    const g = await json<Group>(page.request.post('/api/v2/groups', { data: { name: '发版群', members: [a.botId, b.botId], replyMode: { kind: 'bot', botId: a.botId } }, headers: h }), 201);

    // 指定 Bot 回：只叫醒 a；a 回帖里 @b → b 被叫醒；b 回帖里再 @a 不会重复叫醒 a（同一轮已叫过）。
    const first = await postAs(page, baseURL!, g.id, `发版前看一眼 please-say:${b64(`@${b.handle} 你来审一下`)}`);
    expect(first.woken).toEqual([a.botId]);
    await expect.poll(async () => (await posts(page, g.id)).posts.map((p) => p.author), { timeout: 60_000 }).toEqual(expect.arrayContaining([`bot:${a.botId}`, `bot:${b.botId}`]));
    const after = (await posts(page, g.id)).posts;
    expect(after.find((p) => p.author === `bot:${a.botId}`)?.text).toBe(`@${b.handle} 你来审一下`);
    expect(after.filter((p) => p.author === `bot:${a.botId}`)).toHaveLength(1);

    // 所有人：两个都回。
    await json(page.request.patch(`/api/v2/groups/${g.id}`, { data: { replyMode: { kind: 'all' }, newRoom: true }, headers: h }));
    expect((await postAs(page, baseURL!, g.id, '大家好')).woken.sort()).toEqual([a.botId, b.botId].sort());
    await expect.poll(async () => (await posts(page, g.id)).posts.filter((p) => p.author.startsWith('bot:')).length, { timeout: 60_000 }).toBe(2);

    // 只回被 @ 的：不 @ 就一行系统提示；@b 只叫醒 b。
    await json(page.request.patch(`/api/v2/groups/${g.id}`, { data: { replyMode: { kind: 'mentions' }, newRoom: true }, headers: h }));
    expect((await postAs(page, baseURL!, g.id, '有人吗')).woken).toEqual([]);
    expect((await posts(page, g.id)).posts.some((p) => p.author === 'system' && p.text.includes('只回被 @ 的'))).toBe(true);
    expect((await postAs(page, baseURL!, g.id, `@${b.handle} 看下`)).woken).toEqual([b.botId]);
    await expect.poll(async () => (await posts(page, g.id)).posts.some((p) => p.author === `bot:${b.botId}`), { timeout: 60_000 }).toBe(true);

    // 上限：来回 1 次就停（held），提示人。
    const tight = await json<Group>(page.request.post('/api/v2/groups', { data: { name: '小群', members: [a.botId, b.botId], replyMode: { kind: 'bot', botId: a.botId }, limits: { maxRounds: 1 } }, headers: h }), 201);
    await postAs(page, baseURL!, tight.id, `please-say:${b64(`@${b.handle} 接着`)}`);
    await expect.poll(async () => (await posts(page, tight.id)).held, { timeout: 60_000 }).toContain('先停下等你');
    expect((await posts(page, tight.id)).posts.some((p) => p.author === `bot:${b.botId}`)).toBe(false);

    // 界面：群页 1280 / 390。
    await page.setViewportSize({ width: 1280, height: 860 });
    await page.goto(`/#/bg/${g.id}`);
    await expect(page.getByTestId('bot-group-post').first()).toBeVisible();
    await page.screenshot({ path: `${SHOTS}/p3-group-1280.png`, fullPage: true });
    await page.getByTestId('bot-group-input').fill(`@${b.handle} UI 发的`);
    await page.getByTestId('bot-group-send').click();
    await expect(page.getByTestId('bot-group-post').filter({ hasText: 'UI 发的' })).toBeVisible();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.reload();
    await expect(page.getByTestId('bot-group-input')).toBeVisible();
    await page.screenshot({ path: `${SHOTS}/p3-group-390.png`, fullPage: true });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('群与问 Bot：名单外的人拉不进、叫不醒；bot.ask_bot 的答复回到原 chat', async ({ page, browser, baseURL }) => {
  test.setTimeout(180_000);
  await loginByApi(page);
  const { root, projectId } = await setupProject(page, baseURL!, 'Bot v2 群权限');
  try {
    const a = await createBot(page, baseURL!, projectId, { displayName: '甲' });
    const b = await createBot(page, baseURL!, projectId, { displayName: '乙' });
    const h = await headersOf(page, baseURL!);
    const g = await json<Group>(page.request.post('/api/v2/groups', { data: { name: '共享群', members: [a.botId], replyMode: { kind: 'mentions' } }, headers: h }), 201);

    const bob = await invite(page, browser, 'bob');
    const bh = await headersOf(bob.page, baseURL!);
    expect((await bob.page.request.patch(`/api/v2/groups/${g.id}`, { data: { addMembers: [b.botId] }, headers: bh })).status()).toBe(403);
    const r = await json<{ woken: string[] }>(bob.page.request.post(`/api/v2/groups/${g.id}/posts`, { data: { requestId: 'bob1', text: `@${a.handle} 帮我` }, headers: bh }), 201);
    expect(r.woken).toEqual([]);
    expect((await posts(page, g.id)).posts.some((p) => p.author === 'system' && p.text.includes(`没叫醒 @${a.handle}`))).toBe(true);
    await bob.context.close();

    // a 在 Home 里问 b；b 的答复作为 [@b 回复] 回到 a 的 Home Chat。
    const asked = await say(page, baseURL!, a.botId, tool('bot.ask_bot', { to: b.handle, text: `please-say:${b64('乙的答复：可以发')}` }));
    expect(JSON.parse(asked.reply.replace('tool-result:bot.ask_bot:', '')).isError).toBe(false);
    await expect.poll(async () => {
      const out = await json<{ entries: { event: { kind: string; text?: string } }[] }>(page.request.get(`/api/v2/bots/${a.botId}/chats/${asked.chatId}/events?after=0`));
      return out.entries.some((e) => e.event.kind === 'prompt' && (e.event.text ?? '').startsWith(`[@${b.handle} 回复] 乙的答复：可以发`));
    }, { timeout: 60_000 }).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
