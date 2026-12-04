import { rmSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import { FAKE_AGENT_ID, stopFakeWorker } from './fake-worker.ts';
import { loginByApi } from './login.ts';
import { headersOf, json, setupProject } from './bots-v2-helpers.ts';

test.afterAll(() => stopFakeWorker());

test('迁移：旧 Bot 在 v2 里出现，SOUL = 原描述，颜色与主人保留，旧私聊转成只读历史，旧 doc 不变', async ({ page, baseURL }) => {
  await loginByApi(page);
  const { root, projectId } = await setupProject(page, baseURL!, '旧 Bot 迁移');
  try {
    const h = await headersOf(page, baseURL!);
    const name = `old${Date.now().toString(36)}`;
    const old = await json<{ id: string }>(page.request.post(`/api/projects/${projectId}/agents`, { data: { name, displayName: '老审阅', color: 'rose', description: '审 PR，挑安全问题', agentId: FAKE_AGENT_ID }, headers: h }), 201);
    const direct = await page.request.post(`/api/projects/${projectId}/bots/${old.id}/conversation/messages`, { data: { requestId: 'old1', text: '你好' }, headers: h });
    expect(direct.status(), await direct.text()).toBe(202);
    const before = await json<{ description: string }>(page.request.get(`/api/bots/${old.id}`));

    const list = await json<{ botId: string; handle: string; displayName: string; avatar: { color: string }; isOwner: boolean; firstRun: boolean }[]>(page.request.get('/api/v2/bots'));
    const migrated = list.find((b) => b.botId === old.id);
    expect(migrated).toMatchObject({ handle: name, displayName: '老审阅', avatar: { color: 'rose' }, isOwner: true, firstRun: false });
    const soul = await json<{ body: string; updatedBy: string; version: number }>(page.request.get(`/api/v2/bots/${old.id}/docs?path=SOUL.md`));
    expect(soul).toMatchObject({ body: '# 老审阅\n\n审 PR，挑安全问题\n', updatedBy: 'migration', version: 1 });
    const chats = await json<{ kind: string; origin: string; archivedAt: number | null }[]>(page.request.get(`/api/v2/bots/${old.id}/chats`));
    expect(chats).toEqual([expect.objectContaining({ kind: 'chat', origin: 'v1-direct', archivedAt: expect.any(Number) })]);
    // 幂等：再列一次不会多出档案或历史。
    await json(page.request.get('/api/v2/bots'));
    expect((await json<unknown[]>(page.request.get(`/api/v2/bots/${old.id}/chats`))).length).toBe(1);
    expect((await json<{ description: string }>(page.request.get(`/api/bots/${old.id}`))).description).toBe(before.description);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
