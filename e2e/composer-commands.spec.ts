import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, test } from '@playwright/test';
import { ensureFakeWorker, FAKE_AGENT_ID, stopFakeWorker } from './fake-worker.ts';
import { loginByApi } from './login.ts';
import { expectThreadOffer } from './thread-worker-ready.ts';

test.afterAll(() => stopFakeWorker());

for (const width of [1280, 390]) test(`Session 斜杠菜单 ${width}：IME 不执行、新建只开草稿`, async ({ page, baseURL }) => {
  await page.setViewportSize({ width, height: 844 });
  const dir = mkdtempSync(join(tmpdir(), 'commands-'));
  try {
    await loginByApi(page);
    const workerId = await ensureFakeWorker(page, baseURL!);
    const csrf = (await page.context().cookies()).find(cookie => cookie.name === 'hub_csrf')!.value;
    const headers = { origin: baseURL!, 'x-hub-csrf': csrf };
    const post = async (url: string, data: object) => { const response = await page.request.post(url, { data, headers }); expect(response.ok(), await response.text()).toBe(true); return response.json(); };
    const project = await post('/api/projects', { name: `命令 ${width}`, rootPath: dir, workerId }) as { id: string };
    const task = await post('/api/tasks', { projectId: project.id, title: '命令' }) as { id: string };
    const session = await post('/api/sessions/derive', { taskId: task.id, agentId: FAKE_AGENT_ID, model: '' }) as { id: string };
    await page.goto(`/#/p/${project.id}/focus/${session.id}`);
    const input = page.getByRole('textbox', { name: '发送消息' });
    await input.fill('/new');
    const menu = page.getByRole('listbox', { name: '命令' });
    await expect(menu).toContainText('Hub');
    await input.dispatchEvent('compositionstart');
    await input.dispatchEvent('keydown', { key: 'Enter', isComposing: true, keyCode: 229 });
    await input.dispatchEvent('compositionend');
    await expect(page).toHaveURL(new RegExp(`/focus/${session.id}`));
    const writes: string[] = [];
    page.on('request', request => { if (request.method() === 'POST' && /\/(prompt|derive|fork)$/.test(new URL(request.url()).pathname)) writes.push(request.url()); });
    await menu.getByRole('button', { name: /\/new/ }).click();
    await expect(page).toHaveURL(/#\/thread-drafts\//);
    expect(writes).toEqual([]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

for (const width of [1280, 390]) test(`普通对话菜单与未知提交回执 ${width}`, async ({ page, baseURL }) => {
  const dir = mkdtempSync(join(tmpdir(), 'ordinary-commands-'));
  try {
    await page.setViewportSize({ width, height: 844 });
    await loginByApi(page);
    const workerId = await ensureFakeWorker(page, baseURL!);
    await expectThreadOffer(page.request, workerId, FAKE_AGENT_ID, 'fake/m2');
    const csrf = (await page.context().cookies()).find(cookie => cookie.name === 'hub_csrf')!.value;
    const headers = { origin: baseURL!, 'x-hub-csrf': csrf };
    const post = async (url: string, data: object) => { const response = await page.request.post(url, { data, headers }); expect(response.ok(), await response.text()).toBe(true); return response.json(); };
    const project = await post('/api/projects', { name: `普通 ${width}`, rootPath: dir, workerId }) as { id: string };
    const ws = await post(`/api/projects/${project.id}/workspaces`, { kind: 'long_lived', mode: 'link', path: dir, workerId }) as { id: string };
    const draftId = `ordinary-commands-${width}`;
    const draft = { projectId: project.id, workspaceId: ws.id, workerId, agentId: FAKE_AGENT_ID, model: 'fake/m2', options: {}, text: '起始消息', attachmentIds: [] };
    const saved = await page.request.put(`/api/me/thread-drafts/${draftId}`, { headers, data: { baseRevision: 0, body: draft } });
    expect(saved.ok(), await saved.text()).toBe(true);
    const { receipt } = await post('/api/threads/launch', { ...draft, draftId, commandId: draftId, revision: (await saved.json()).draft.revision }) as { receipt: { threadId: string } };
    const base = `/api/threads/${receipt.threadId}/turns`;
    await page.goto(`/#/threads/${receipt.threadId}`);
    const input = page.getByLabel('继续对话', { exact: true });
    await input.fill('/new');
    const menu = page.getByRole('listbox', { name: '命令' });
    await expect(menu).toContainText('Hub');
    await input.dispatchEvent('compositionstart');
    await input.dispatchEvent('keydown', { key: 'Enter', isComposing: true, keyCode: 229 });
    await input.dispatchEvent('compositionend');
    await expect(page).toHaveURL(new RegExp(receipt.threadId));
    await input.fill('需要核对的内容');
    let sends = 0, reads = 0, messageId = '';
    await page.route(`**${base}`, async route => { sends++; messageId = route.request().postDataJSON().messageId; await route.fetch(); await route.abort(); });
    await page.route(`**${base}/receipts/*`, async route => { reads++; expect(route.request().headers()['x-hub-expected-account']).toBeTruthy(); await route.continue(); });
    await page.getByRole('button', { name: '发送', exact: true }).click();
    await expect(page.getByRole('button', { name: '核对结果' })).toBeVisible();
    await expect(input).toHaveValue('需要核对的内容');
    await page.getByRole('button', { name: '核对结果' }).click();
    await expect(input).toHaveValue('');
    expect(messageId).toBeTruthy(); expect(sends).toBe(1); expect(reads).toBe(1);
    await page.route(`**/api/threads/${receipt.threadId}`, async route => {
      const response = await route.fetch();
      const body = await response.json();
      await route.fulfill({ response, json: { ...body, thread: { ...body.thread, canSend: false } } });
    });
    await page.reload();
    await expect(page.getByText('此对话为只读。')).toBeVisible();
    const message = page.getByTestId('msg-user').filter({ hasText: '起始消息' });
    await expect(message.getByTestId('message-copy')).toHaveCount(1);
    await expect(message.getByTestId('message-quote')).toHaveCount(0);
    await expect(message.getByTestId('msg-rewind')).toHaveCount(0);
    await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined }));
    await message.getByTestId('message-copy').click();
    await expect(message.getByTestId('message-copy-manual-text')).toHaveValue('起始消息');
  } finally { stopFakeWorker(); rmSync(dir, { recursive: true, force: true }); }
});
