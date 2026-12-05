import { rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { createBot, headersOf, json, say, setupProject } from './bots-v2-helpers.ts';
import { FAKE_AGENT_ID, stopFakeWorker } from './fake-worker.ts';
import { loginByApi } from './login.ts';
import { expectThreadOffer } from './thread-worker-ready.ts';

test.afterAll(() => stopFakeWorker());

test('同一项目的 Bot 对话与真人 Thread 各自受理、各自结束，不混入对方的历史', async ({ page, baseURL }) => {
  test.skip(process.env.AGENT_HUB_BOTS_V2 !== '1' || process.env.HUB_THREAD_MULTI_BINDING !== '1', 'requires both writers enabled');
  await loginByApi(page);
  const { projectId, workerId, root } = await setupProject(page, baseURL!, '双入口');
  try {
    await expectThreadOffer(page.request, workerId, FAKE_AGENT_ID, 'fake/m2');
    const headers = await headersOf(page, baseURL!);
    const post = (url: string, data: object) => page.request.post(url, { headers, data });
    const bot = await createBot(page, baseURL!, projectId);
    const botText = `bot-${randomUUID()}`;
    const chat = await say(page, baseURL!, bot.botId, botText);
    const { id: workspaceId } = await json<{ id: string }>(post(`/api/projects/${projectId}/workspaces`, { workerId, kind: 'long_lived', mode: 'link', path: root }), 201);
    const draftId = randomUUID();
    const draft = { projectId, workerId, workspaceId, agentId: FAKE_AGENT_ID, model: 'fake/m2', text: `human-${draftId}`, options: {}, attachmentIds: [] };
    await json(page.request.put(`/api/me/thread-drafts/${draftId}`, { headers, data: { baseRevision: 0, body: draft } }));
    const { receipt } = await json<{ receipt: { threadId: string; sessionId: string; deliveryId: string } }>(post('/api/threads/launch', { ...draft, draftId, commandId: draftId, revision: 1 }), 202);
    expect(receipt.sessionId).not.toBe(chat.receipt.sessionId);
    const eventsUrl = `/api/threads/${receipt.threadId}/events?after=0`;
    type Row = { event: { kind: string; text?: string; outcome?: string } };
    await expect.poll(async () => (await json<{ events: Row[] }>(page.request.get(eventsUrl))).events.filter(e => e.event.kind === 'ended').map(e => e.event.outcome)).toEqual(['done']);
    const prompts = (rows: Row[]) => rows.filter(e => e.event.kind === 'prompt').map(e => e.event.text);
    expect(prompts((await json<{ events: Row[] }>(page.request.get(eventsUrl))).events)).toEqual([draft.text]);
    expect(prompts((await json<{ entries: Row[] }>(page.request.get(`/api/v2/bots/${bot.botId}/chats/${chat.chatId}/events?after=0`))).entries)).toEqual([botText]);
    expect((await json<{ threads: { threadId: string }[] }>(page.request.get(`/api/projects/${projectId}/threads`))).threads.map(t => t.threadId)).toEqual([receipt.threadId]);
    const bypass = { text: '不能绕过原入口', attachments: [] };
    expect((await post(`/api/sessions/${chat.receipt.sessionId}/prompt`, bypass)).status()).toBe(403);
    expect((await post(`/api/sessions/${receipt.sessionId}/prompt`, bypass)).status()).toBe(409);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
