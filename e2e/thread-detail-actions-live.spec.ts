import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type APIResponse } from '@playwright/test';
import { ensureFakeWorker, stopFakeWorker } from './fake-worker.ts';
import { loginByApi } from './login.ts';
import { expectThreadOffer } from './thread-worker-ready.ts';

async function json<T>(response: APIResponse, status = 200): Promise<T> {
  expect(response.status(), `${response.url()} ${await response.text()}`).toBe(status);
  return response.json();
}

test.afterAll(() => stopFakeWorker());

test('ordinary human Thread automation runs through real Hub and Worker', async ({ page, baseURL }) => {
  test.setTimeout(120_000);
  const root = mkdtempSync(join(tmpdir(), 'thread-automation-live-'));
  try {
    await loginByApi(page);
    const workerId = await ensureFakeWorker(page, baseURL!);
    await expectThreadOffer(page.request, workerId, 'fakeacp', 'fake/m2');
    const csrf = (await page.context().cookies()).find(c => c.name === 'hub_csrf')!.value;
    const account = (await json<{ user: { id: string } }>(await page.request.get('/api/auth/state'))).user.id;
    const headers = { origin: baseURL!, 'x-hub-csrf': csrf };
    const readHeaders = { 'x-hub-expected-account': account };
    const post = (url: string, data: object) => page.request.post(url, { headers, data });
    const project = await json<{ id: string }>(await post('/api/projects', { name: `automation ${randomUUID()}`, rootPath: root, workerId }), 201);
    const workspace = await json<{ id: string }>(await post(`/api/projects/${project.id}/workspaces`, { workerId, kind: 'long_lived', mode: 'link', path: root }), 201);
    const draftId = `automation-${randomUUID()}`;
    const draft = { projectId: project.id, workspaceId: workspace.id, workerId, agentId: 'fakeacp', model: 'fake/m2', options: {}, text: `initial ${randomUUID()}`, attachmentIds: [] };
    const saved = await json<{ draft: { revision: number } }>(await page.request.put(`/api/me/thread-drafts/${draftId}`, { headers, data: { baseRevision: 0, body: draft } }));
    const { receipt } = await json<{ receipt: { threadId: string; sessionId: string } }>(await post('/api/threads/launch', { ...draft, draftId, revision: saved.draft.revision, commandId: `cmd-${randomUUID()}` }), 202);
    const base = `/api/threads/${receipt.threadId}`;
    type Event = { cursor: number; event: { kind: string; text?: string; delta?: string } };
    const events = async () => (await json<{ events: Event[] }>(await page.request.get(`${base}/events?after=0`))).events;
    await expect.poll(async () => (await events()).some(row => row.event.kind === 'ended'), { timeout: 40_000 }).toBe(true);

    await page.goto(`/#/threads/${receipt.threadId}`);
    await page.getByRole('button', { name: '对话详情' }).click();
    const panel = page.getByRole('dialog', { name: '对话详情' }).or(page.getByRole('complementary', { name: '对话详情' }));
    const section = panel.getByRole('region', { name: '自动化' });
    await section.getByRole('button', { name: '添加自动化' }).click();
    const name = `auto-${randomUUID()}`;
    const prompt = `OK automation ${randomUUID()}`;
    // Once a year, roughly six months away even at year boundaries: manual run only.
    const far = new Date(Date.now() + 180 * 24 * 60 * 60 * 1000);
    const cron = `0 0 ${far.getUTCDate()} ${far.getUTCMonth() + 1} *`, timeZone = 'Asia/Shanghai';
    await section.getByLabel('名称').fill(name);
    await section.getByLabel('执行内容').fill(prompt);
    await section.getByLabel('计划（Cron）').fill(cron);
    await section.getByLabel('时区').fill(timeZone);
    const createdResponse = page.waitForResponse(r => r.request().method() === 'POST' && new URL(r.url()).pathname === `${base}/automations`);
    await section.getByRole('button', { name: '创建', exact: true }).click();
    const created = await json<{ automation: { id: string } }>(await createdResponse);
    const path = `${base}/automations/${created.automation.id}`;
    await expect(section.getByText(name, { exact: true })).toBeVisible();
    await expect(section.getByText(`${cron} · ${timeZone}`)).toBeVisible();
    await expect(section.getByText(/^下次：/)).toBeVisible();
    const before = await events();
    const lastCursor = Math.max(0, ...before.map(row => row.cursor));
    const runResponse = page.waitForResponse(r => r.request().method() === 'POST' && new URL(r.url()).pathname === `${path}/run`);
    await section.getByRole('button', { name: '立即运行' }).click();
    expect(await json<{ state: string }>(await runResponse)).toEqual({ state: 'accepted' });
    await expect(section.getByText('已受理，执行结果以最近状态为准。')).toBeVisible();
    // Prove the prompt and subsequent fake ACP reply came through this exact Thread.
    await expect.poll(async () => {
      const after = (await events()).filter(row => row.cursor > lastCursor);
      const sent = after.findIndex(row => row.event.kind === 'prompt' && row.event.text?.includes(prompt));
      return sent >= 0 && after.slice(sent + 1).some(row => row.event.kind === 'text' && (row.event.text ?? row.event.delta ?? '').includes('OK'));
    }, { timeout: 40_000 }).toBe(true);
    await expect(page.getByText('OK', { exact: true })).toBeVisible({ timeout: 30_000 });
    const pauseResponse = page.waitForResponse(r => r.request().method() === 'PATCH' && new URL(r.url()).pathname === path);
    await section.getByRole('button', { name: '暂停' }).click();
    await json(await pauseResponse);
    await expect(section.getByText('已暂停')).toBeVisible();
    const resumeResponse = page.waitForResponse(r => r.request().method() === 'PATCH' && new URL(r.url()).pathname === path);
    await section.getByRole('button', { name: '恢复' }).click();
    await json(await resumeResponse);
    await expect(section.getByText('启用', { exact: true })).toBeVisible();
    const list = await json<{ automations: { id: string; name: string; enabled: boolean; cron: string; timeZone: string }[] }>(await page.request.get(`${base}/automations`, { headers: readHeaders }));
    expect(list.automations).toContainEqual(expect.objectContaining({ id: created.automation.id, name, enabled: true, cron, timeZone }));
  } finally {
    stopFakeWorker();
    rmSync(root, { recursive: true, force: true });
  }
});
