import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, request, test, type APIResponse } from '@playwright/test';
import { ensureFakeWorker, stopFakeWorker } from './fake-worker.ts';
import { loginByApi } from './login.ts';
import { expectThreadOffer } from './thread-worker-ready.ts';

type Entry = { event: { kind: string; deliveryId?: string; outcome?: string } };
type LaunchReceipt = { threadId: string; sessionId: string; turnId: string; deliveryId: string };
type PromptLog = { sessionId: string; text: string };
type Consent = {
  threadId: string;
  source: { threadId: string; sessionId: string; turn: number; endedSeq: number; agentId: string; model: string };
  target: { agentId: string; model: string };
  allowedByPolicy: boolean;
  consent: 'required' | 'granted';
};

async function body<T>(response: APIResponse, status: number): Promise<T> {
  expect(response.status(), `${response.url()}: ${await response.text()}`).toBe(status);
  return response.json();
}

// The source, fork, authorization, first turn, history and receipt all come from
// the real Hub and fake ACP process. Only the 390px response is deliberately lost
// after the real open POST has completed; it is never replaced with mock data.
for (const width of [1280, 390]) test(`普通对话 /fork 真实网页与 ACP ${width}`, async ({ page, baseURL }) => {
  test.setTimeout(240_000);
  await page.setViewportSize({ width, height: 844 });
  const root = mkdtempSync(join(tmpdir(), 'thread-open-composer-real-'));
  const methods = join(root, 'methods.jsonl');
  const prompts = join(root, 'prompts.jsonl');
  const rows = <T>(path: string): T[] => existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line) as T) : [];
  try {
    await loginByApi(page);
    const workerId = await ensureFakeWorker(page, baseURL!, 'opencode', { agentArgs: ['--context-window', '16000', '--method-log', methods, '--prompt-log', prompts] });
    await expectThreadOffer(page.request, workerId, 'opencode', 'fake/m2');
    const csrf = (await page.context().cookies()).find(cookie => cookie.name === 'hub_csrf')!.value;
    const headers = { origin: baseURL!, 'x-hub-csrf': csrf };
    const post = (url: string, data: object) => page.request.post(url, { headers, data });
    const get = <T>(url: string) => page.request.get(url).then(response => body<T>(response, 200));
    const project = await body<{ id: string }>(await post('/api/projects', { name: `composer-fork-${randomUUID()}`, rootPath: root, workerId }), 201);
    const workspace = await body<{ id: string }>(await post(`/api/projects/${project.id}/workspaces`, { workerId, kind: 'long_lived', mode: 'link', path: root }), 201);
    const draftId = `composer-source-${randomUUID()}`;
    const sourceText = `SOURCE_HISTORY_${randomUUID()}`;
    const firstText = `FORK_FIRST_${randomUUID()}`;
    const draft = { projectId: project.id, workspaceId: workspace.id, workerId, agentId: 'opencode', model: 'fake/m2', options: {}, text: sourceText, attachmentIds: [] };
    const saved = await body<{ draft: { revision: number } }>(await page.request.put(`/api/me/thread-drafts/${draftId}`, { headers, data: { baseRevision: 0, body: draft } }), 200);
    const { receipt: source } = await body<{ receipt: LaunchReceipt }>(await post('/api/threads/launch', { ...draft, draftId, revision: saved.draft.revision, commandId: draftId }), 202);
    await expect.poll(async () => (await get<Entry[]>(`/api/sessions/${source.sessionId}/events`)).filter(entry => entry.event.kind === 'ended' && entry.event.deliveryId === source.deliveryId).map(entry => entry.event.outcome), { timeout: 60_000 }).toEqual(['done']);

    const emptyTitle = `空子对话 ${randomUUID()}`;
    const activeTitle = `活跃子对话 ${randomUUID()}`;
    const activeText = `CHILD_FIRST_${randomUUID()}`;
    const openChild = async (title: string, firstTurn: { kind: 'none' } | { kind: 'send'; text: string }) => {
      const { receipt } = await body<{ receipt: { threadId: string; firstTurn?: { deliveryId: string } } }>(await post('/api/threads/open', {
        requestKey: randomUUID(), source: { kind: 'thread', id: source.threadId }, position: 'child', context: { kind: 'fresh' }, firstTurn, title
      }), 202);
      return receipt;
    };
    const emptyChild = await openChild(emptyTitle, { kind: 'none' });
    const activeChild = await openChild(activeTitle, { kind: 'send', text: activeText });
    const { thread: childThread } = await get<{ thread: { sessionId: string } }>(`/api/threads/${activeChild.threadId}`);
    await expect.poll(async () => (await get<Entry[]>(`/api/sessions/${childThread.sessionId}/events`)).filter(entry => entry.event.kind === 'ended' && entry.event.deliveryId === activeChild.firstTurn!.deliveryId).map(entry => entry.event.outcome), { timeout: 60_000 }).toEqual(['done']);
    const childList = await get<{ children: { threadId: string; title: string; state: string }[] }>(`/api/threads/${source.threadId}/children`);
    expect(childList.children).toEqual(expect.arrayContaining([
      expect.objectContaining({ threadId: emptyChild.threadId, title: emptyTitle, state: 'empty' }),
      expect.objectContaining({ threadId: activeChild.threadId, title: activeText, state: 'active' })
    ]));
    await page.goto(`/#/threads/${source.threadId}`);
    const messageText = (text: string) => page.getByTestId('msg-user').getByText(text, { exact: true });
    await expect(messageText(sourceText)).toBeVisible();
    await expect(page.getByText('历史交接', { exact: true })).toHaveCount(0);
    const checkChildLink = async (title: string, threadId: string, empty: boolean) => {
      const button = page.getByRole('button', { name: '对话详情' });
      await expect(button).toHaveCount(1);
      await button.click();
      const link = page.getByRole('region', { name: '子对话' }).getByRole('link', { name: title, exact: true });
      await expect(link).toHaveAttribute('href', `#/threads/${threadId}`);
      await link.click();
      await expect(page).toHaveURL(new RegExp(`#/threads/${threadId}$`));
      if (empty) await expect(page.getByText('开始对话', { exact: true })).toBeVisible();
      else await expect(messageText(activeText)).toBeVisible({ timeout: 60_000 });
      await page.goto(`/#/threads/${source.threadId}`);
      await expect(messageText(sourceText)).toBeVisible();
    };
    await checkChildLink(emptyTitle, emptyChild.threadId, true);
    await checkChildLink(activeText, activeChild.threadId, false);
    const input = page.getByLabel('继续对话', { exact: true });
    let posts = 0;
    let receiptGets = 0;
    let openKey = '';
    page.on('request', request => {
      const url = new URL(request.url());
      if (request.method() === 'POST' && url.pathname === '/api/threads/open') { posts++; openKey = request.postDataJSON().requestKey; }
      if (request.method() === 'GET' && url.pathname.startsWith('/api/threads/open/receipts/')) receiptGets++;
    });
    if (width === 390) {
      await page.route('**/api/threads/open', async route => {
        const response = await route.fetch();
        expect(response.status()).toBe(202);
        await route.abort();
      });
    }
    await input.fill('/fork');
    await page.getByRole('listbox', { name: '命令' }).getByRole('button', { name: /\/fork/ }).click();
    if (width === 390) {
      await expect(page.getByText(/分叉结果待确认/)).toBeVisible();
      await input.fill('');
      await input.fill('/fork');
      await page.getByRole('listbox', { name: '命令' }).getByRole('button', { name: /\/fork/ }).click();
    }
    await expect(page).toHaveURL(/#\/threads\/[^/]+$/);
    await expect.poll(() => page.url()).not.toContain(source.threadId);
    const forkId = decodeURIComponent(new URL(page.url()).hash.split('/').at(-1)!);
    expect(posts).toBe(1);
    expect(receiptGets).toBe(width === 390 ? 1 : 0);
    expect(openKey).toBeTruthy();
    const { receipt: openReceipt } = await get<{ receipt: { threadId: string; contextState: string; firstTurn?: unknown } }>(`/api/threads/open/receipts/${encodeURIComponent(openKey)}?kind=thread&source=${encodeURIComponent(source.threadId)}`);
    expect(openReceipt).toMatchObject({ threadId: forkId, contextState: 'pending' });
    expect(openReceipt.firstTurn).toBeUndefined();
    const { thread: empty } = await get<{ thread: { threadId: string; state: string; sessionId?: string; context: string; canSend: boolean } }>(`/api/threads/${forkId}`);
    expect(empty).toMatchObject({ threadId: forkId, state: 'empty', context: 'fork', canSend: true });
    expect(empty.sessionId).toBeUndefined();
    const anonymous = await request.newContext({ baseURL });
    try { expect((await anonymous.get(`/api/threads/${forkId}/fork-consent`)).ok()).toBe(false); } finally { await anonymous.dispose(); }

    const authorization = page.getByRole('region', { name: '分叉历史授权' });
    await expect(authorization).toContainText(source.threadId);
    const consent = await get<Consent>(`/api/threads/${forkId}/fork-consent`);
    expect(consent).toMatchObject({ threadId: forkId, source: { threadId: source.threadId, sessionId: source.sessionId, agentId: 'opencode', model: 'fake/m2' }, target: { agentId: 'opencode', model: 'fake/m2' }, allowedByPolicy: true });
    expect(consent.source.turn).toBeGreaterThan(0);
    expect(consent.source.endedSeq).toBeGreaterThan(0);
    await expect(authorization).toContainText(`截止第 ${consent.source.turn} 轮（结束序号 ${consent.source.endedSeq}）`);
    if (consent.consent === 'required') {
      await authorization.getByRole('checkbox').check();
      await authorization.getByRole('button', { name: '确认授权' }).click();
    }
    await expect(authorization).toContainText('历史授权已确认，可以发送首条消息。');
    expect((await get<Consent>(`/api/threads/${forkId}/fork-consent`)).consent).toBe('granted');
    await page.getByRole('textbox', { name: '消息', exact: true }).fill(firstText);
    await page.getByRole('button', { name: '发送', exact: true }).click();
    await expect(messageText(firstText)).toBeVisible({ timeout: 60_000 });
    const { thread: active } = await get<{ thread: { sessionId: string; forkContext?: string } }>(`/api/threads/${forkId}`);
    expect(active.sessionId).toBeTruthy();
    expect(active.sessionId).not.toBe(source.sessionId);
    expect(active.forkContext).toBe('portable');
    await expect(page.getByText(/历史交接 · 历史以文本交接，不是运行时原生复制。/)).toBeVisible();
    await expect.poll(() => rows<PromptLog>(prompts).filter(row => row.text.includes(firstText)), { timeout: 60_000 }).toHaveLength(1);
    const delivered = rows<PromptLog>(prompts).filter(row => row.text.includes(firstText));
    expect(delivered[0]!.text.split(firstText)).toHaveLength(2);
    expect(delivered[0]!.text.split(sourceText)).toHaveLength(2);
    const forkUrl = page.url();
    await page.goto(forkUrl);
    await expect(messageText(firstText)).toBeVisible({ timeout: 60_000 });
    await page.reload();
    await expect(messageText(firstText)).toBeVisible({ timeout: 60_000 });
    await expect(page.getByText(/历史交接 · 历史以文本交接，不是运行时原生复制。/)).toBeVisible();
    expect(rows<PromptLog>(prompts).filter(row => row.text.includes(firstText))).toHaveLength(1);
  } finally {
    stopFakeWorker();
    rmSync(root, { recursive: true, force: true });
  }
});
