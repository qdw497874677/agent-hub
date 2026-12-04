import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { ensureFakeWorker, stopFakeWorker } from './fake-worker.ts';
import { loginByApi, openRegistration, verifyByApi } from './login.ts';

test.afterAll(() => stopFakeWorker());

async function setup(page: Page, baseURL: string, dir: string) {
  await loginByApi(page);
  const workerId = await ensureFakeWorker(page, baseURL, 'opencode');
  const csrf = (await page.context().cookies()).find((cookie) => cookie.name === 'hub_csrf')!.value;
  const headers = { origin: baseURL, 'x-hub-csrf': csrf };
  const post = async (url: string, data: object) => {
    const r = await page.request.post(url, { data, headers });
    expect(r.ok(), await r.text()).toBe(true);
    return r.json();
  };
  const project = await post('/api/projects', { name: `对话 ${Date.now()}`, rootPath: dir, workerId }) as { id: string };
  const workspace = await post(`/api/projects/${project.id}/workspaces`, { workerId, kind: 'long_lived', mode: 'link', path: dir }) as { id: string };
  return { project, workspace, workerId, headers };
}

async function newConversation(page: Page, projectId: string, width: number) {
  await page.goto(`/#/p/${projectId}/list`);
  if (width < 600) {
    await page.getByRole('button', { name: '打开侧栏' }).click();
    await page.getByTestId('nav-sheet').getByRole('button', { name: '新对话', exact: true }).click();
  } else {
    await page.getByTestId('project-sidebar').filter({ visible: true }).getByRole('button', { name: '新对话', exact: true }).click();
  }
  await expect(page).toHaveURL(/#\/thread-drafts\/draft_/);
  await expect(page.getByRole('textbox', { name: '消息', exact: true })).toBeFocused();
}

for (const width of [1280, 390]) {
  test.describe(`Thread 草稿 ${width}px`, () => {
    test.use({ viewport: { width, height: 844 }, hasTouch: width < 600, isMobile: width < 600 });
    test('新对话独立保存，选择真实目录与模型，首发进入原对话', async ({ page, baseURL }) => {
      test.setTimeout(180_000);
      const dir = mkdtempSync(join(tmpdir(), 'thread-draft-'));
      try {
        const { project, workspace, workerId, headers } = await setup(page, baseURL!, dir);
        const writes: string[] = [];
        page.on('request', (r) => { if (r.method() !== 'GET' && /\/api\/(threads\/launch|sessions\/derive|me\/thread-drafts)/.test(r.url())) writes.push(r.url()); });
        await newConversation(page, project.id, width);
        const firstURL = page.url();
        expect(writes).toEqual([]);
        await page.getByRole('textbox', { name: '消息', exact: true }).fill('Thread 第一条：查看目录');
        await page.screenshot({ path: test.info().outputPath(`draft-${width}.png`), fullPage: true });
        await expect.poll(() => writes.some((url) => url.includes('/thread-drafts/'))).toBe(true);
        await page.reload();
        await expect(page.getByRole('textbox', { name: '消息', exact: true })).toHaveValue('Thread 第一条：查看目录');
        await page.getByRole('button', { name: '我的草稿', exact: true }).click();
        await expect(page.getByRole('button', { name: /Thread 第一条/ })).toBeVisible();
        await page.getByRole('button', { name: '新对话', exact: true }).click();
        expect(page.url()).not.toBe(firstURL);
        await page.getByRole('textbox', { name: '消息', exact: true }).fill('独立的第二份');
        await page.goto(firstURL);
        await expect(page.getByRole('textbox', { name: '消息', exact: true })).toHaveValue('Thread 第一条：查看目录');
        await expect(page.getByLabel('项目')).toHaveValue(project.id);
        await expect(page.getByLabel('工作目录').locator(`option[value="${workspace.id}"]`)).toHaveCount(1);
        await page.getByLabel('工作目录').selectOption(workspace.id);
        await page.getByLabel('Agent').selectOption('opencode');
        await page.getByRole('button', { name: /模型/ }).last().click();
        await page.getByRole('option', { name: /fake\/m2/ }).first().click();
        const launch = page.waitForRequest((r) => r.url().endsWith('/api/threads/launch') && r.method() === 'POST');
        const launchResponse = page.waitForResponse((r) => r.url().endsWith('/api/threads/launch') && r.request().method() === 'POST');
        await page.getByRole('button', { name: '发送', exact: true }).click();
        const body = (await launch).postDataJSON() as { projectId: string; workspaceId: string; workerId: string; agentId: string; model: string; text: string; attachmentIds: string[] };
        expect(body).toMatchObject({ projectId: project.id, workspaceId: workspace.id, workerId, agentId: 'opencode', model: 'fake/m2', text: 'Thread 第一条：查看目录', attachmentIds: [] });
        const firstReceipt = (await (await launchResponse).json() as { receipt: { deliveryId: string; sessionId: string } }).receipt;
        await expect(page).toHaveURL(/#\/threads\/[^/]+$/, { timeout: 60_000 });
        const threadId = decodeURIComponent(new URL(page.url()).hash.split('/').pop()!);
        const { thread: detail } = await (await page.request.get(`/api/threads/${threadId}`)).json() as { thread: { threadId: string; projectId: string; sessionId: string } };
        expect(detail.projectId).toBe(project.id);
        await expect(page.getByTestId('msg-user').filter({ hasText: 'Thread 第一条：查看目录' })).toBeVisible({ timeout: 60_000 });
        await page.reload();
        await expect(page.getByTestId('msg-user').filter({ hasText: 'Thread 第一条：查看目录' })).toBeVisible({ timeout: 60_000 });
        await page.screenshot({ path: test.info().outputPath(`thread-${width}.png`), fullPage: true });
        await page.goto(`/#/p/${project.id}/list`);
        if (width < 600) await page.getByRole('button', { name: '打开侧栏' }).click();
        const nav = width < 600 ? page.getByTestId('nav-sheet') : page.getByTestId('project-sidebar').filter({ visible: true });
        await nav.getByRole('link', { name: /Thread 第一条：查看目录/ }).click();
        await expect(page).toHaveURL(new RegExp(`#/threads/${threadId}$`));
        await expect(page.getByTestId('msg-user').filter({ hasText: 'Thread 第一条：查看目录' })).toBeVisible();
        await page.getByLabel('继续对话').fill('同一对话的第二条');
        const turn = page.waitForRequest((r) => r.url().endsWith(`/api/threads/${threadId}/turns`) && r.method() === 'POST');
        const turnResponse = page.waitForResponse((r) => r.url().endsWith(`/api/threads/${threadId}/turns`) && r.request().method() === 'POST');
        await page.getByRole('button', { name: '发送', exact: true }).click();
        expect((await turn).postDataJSON()).toMatchObject({ text: '同一对话的第二条' });
        const secondReceipt = (await (await turnResponse).json() as { receipt: { deliveryId: string; sessionId: string } }).receipt;
        await expect(page.getByTestId('msg-user').filter({ hasText: '同一对话的第二条' })).toBeVisible({ timeout: 60_000 });
        const { thread: after } = await (await page.request.get(`/api/threads/${threadId}`)).json() as { thread: { sessionId: string } };
        expect(after.sessionId).toBe(detail.sessionId);
        expect(firstReceipt.sessionId).toBe(detail.sessionId);
        expect(secondReceipt.sessionId).toBe(detail.sessionId);
        for (const receipt of [firstReceipt, secondReceipt]) {
          await expect.poll(async () => {
            const deliveries = await (await page.request.get(`/api/sessions/${detail.sessionId}/deliveries`)).json() as { id: string; state: string }[];
            const events = await (await page.request.get(`/api/sessions/${detail.sessionId}/events`)).json() as { event: { kind: string; deliveryId?: string; outcome?: string } }[];
            return deliveries.find((d) => d.id === receipt.deliveryId)?.state === 'delivered' && events.some(({ event }) => event.kind === 'ended' && event.deliveryId === receipt.deliveryId && event.outcome === 'done');
          }, { timeout: 90_000 }).toBe(true);
        }
        const deliveriesBefore = await (await page.request.get(`/api/sessions/${detail.sessionId}/deliveries`)).json();
        const eventsBefore = await (await page.request.get(`/api/sessions/${detail.sessionId}/events`)).json();
        const bypass = await page.request.post(`/api/sessions/${detail.sessionId}/prompt`, { headers, data: { text: '不允许绕过 Thread' } });
        expect(bypass.status()).toBe(409);
        expect(await (await page.request.get(`/api/sessions/${detail.sessionId}/deliveries`)).json()).toEqual(deliveriesBefore);
        expect(await (await page.request.get(`/api/sessions/${detail.sessionId}/events`)).json()).toEqual(eventsBefore);
        const retained = await page.request.get(`/api/threads/${threadId}`);
        expect(retained.ok()).toBe(true);
        expect(((await retained.json()) as { thread: { sessionId: string } }).thread.sessionId).toBe(detail.sessionId);
        expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
      } finally { rmSync(dir, { recursive: true, force: true }); }
    });
  });
}

test('账号切换不会显示其他账号的本机草稿', async ({ page, baseURL }) => {
  await openRegistration(baseURL);
  await loginByApi(page);
  await page.goto('/#/thread-drafts');
  await page.getByRole('button', { name: '新对话', exact: true }).click();
  await page.getByRole('textbox', { name: '消息', exact: true }).fill('只给第一个账号看的草稿');
  await expect(page.getByRole('textbox', { name: '消息', exact: true })).toHaveValue('只给第一个账号看的草稿');
  const csrf = (await page.context().cookies()).find((cookie) => cookie.name === 'hub_csrf')!.value;
  await page.request.post('/api/auth/logout', { headers: { 'x-hub-csrf': csrf, origin: baseURL! } });
  const email = `thread-${Date.now()}@agent-hub.local`;
  const password = 'Thread-test-password-123!';
  const registered = await page.request.post('/api/auth/register', { data: { email, password } });
  expect(registered.ok(), await registered.text()).toBe(true);
  await verifyByApi(page.request, email);
  const login = await page.request.post('/api/auth/login', { data: { email, password } });
  expect(login.ok(), await login.text()).toBe(true);
  await page.goto('/#/thread-drafts');
  await expect(page.getByText('只给第一个账号看的草稿')).toHaveCount(0);
});

test('模拟 private HTTP 缺少 randomUUID：未知首发刷新后保留且只读核对', async ({ page, baseURL }) => {
  test.setTimeout(90_000);
  // localhost is a secure context; explicitly simulate the deployed HTTP API surface.
  await page.addInitScript(() => { Object.defineProperty(crypto, 'randomUUID', { value: undefined }); });
  const dir = mkdtempSync(join(tmpdir(), 'thread-unknown-'));
  try {
    const { project, workspace } = await setup(page, baseURL!, dir);
    await newConversation(page, project.id, 1280);
    await page.getByRole('textbox', { name: '消息', exact: true }).fill('首发结果未知时保留');
    await page.getByLabel('工作目录').selectOption(workspace.id);
    await page.getByLabel('Agent').selectOption('opencode');
    await page.getByRole('button', { name: /模型/ }).last().click();
    await page.getByRole('option', { name: /fake\/m2/ }).first().click();
    const attempts: unknown[] = [];
    await page.route('**/api/threads/launch', async (route) => {
      attempts.push(route.request().postDataJSON());
      await route.abort('failed');
    });
    await page.getByRole('button', { name: '发送', exact: true }).click();
    await expect(page.getByText('首发结果未知，请核对结果；不要重复发送。')).toBeVisible();
    const writes: string[] = [];
    page.on('request', (r) => { if (r.method() !== 'GET' && /\/api\/(threads\/launch|me\/thread-drafts)/.test(r.url())) writes.push(r.url()); });
    await page.reload();
    await expect(page.getByRole('textbox', { name: '消息', exact: true })).toHaveValue('首发结果未知时保留');
    await expect(page.getByRole('textbox', { name: '消息', exact: true })).toBeDisabled();
    await page.getByRole('button', { name: '核对首发结果' }).click();
    await expect(page.getByText(/尚未查到首发结果/)).toBeVisible();
    expect(writes).toEqual([]);
    await expect(page.getByRole('button', { name: '用原请求确认' })).toHaveCount(0);
    await page.getByRole('button', { name: '核对首发结果' }).click();
    await expect(page.getByText(/尚未查到首发结果/)).toBeVisible();
    expect(attempts).toHaveLength(1);
    expect(writes).toEqual([]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('项目话题分页及权限失效时不保留旧标题', async ({ page, baseURL }) => {
  const dir = mkdtempSync(join(tmpdir(), 'thread-nav-'));
  try {
    const { project } = await setup(page, baseURL!, dir);
    let forbidden = false;
    await page.route('**/api/me/thread-organization?**', async (route) => {
      const cursor = new URL(route.request().url()).searchParams.get('cursor');
      if (forbidden) return route.fulfill({ status: 403, json: { error: 'forbidden' } });
      const row={projectId:project.id,title:null,pinned:false,archived:false,updatedAt:0};
      return route.fulfill({ json: cursor ? { threads: [{ ...row,threadId: 'topic-two', canonicalTitle: '第二页话题', threadUpdatedAt: 1 }] } : { threads: [{ ...row,threadId: 'topic-one', canonicalTitle: '第一页话题', threadUpdatedAt: 2 }], nextCursor: 'next-page' } });
    });
    await page.goto(`/#/p/${project.id}/list`);
    const nav = page.getByTestId('project-sidebar').filter({ visible: true });
    await expect(nav.getByRole('link', { name: '第一页话题' })).toHaveAttribute('href', '#/threads/topic-one');
    await nav.getByRole('button', { name: '更多对话' }).click();
    await expect(nav.getByRole('link', { name: '第二页话题' })).toHaveAttribute('href', '#/threads/topic-two');
    forbidden = true;
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect(nav.getByRole('alert')).toContainText('对话读取失败');
    await expect(nav.getByText('第一页话题')).toHaveCount(0);
    await expect(nav.getByText('第二页话题')).toHaveCount(0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('旧对话别名只读分页，权限失效清除内容，原会话工作入口保留', async ({ page, baseURL }) => {
  const dir = mkdtempSync(join(tmpdir(), 'legacy-thread-ui-'));
  try {
    const { project, workspace, headers } = await setup(page, baseURL!, dir);
    const started = await page.request.post('/api/coordinators', { headers, data: { projectId: project.id, workspaceId: workspace.id, agentId: 'opencode', model: '' } });
    expect(started.status(), await started.text()).toBe(201);
    const sessionId = ((await started.json()) as { session: { id: string } }).session.id;
    const threadId = 'thread_11111111-1111-4111-8111-111111111111';
    await page.route(`**/api/sessions/${sessionId}`, async route => {
      const response = await route.fetch();
      const data = await response.json();
      await route.fulfill({ response, json: { ...data, legacyThread: { threadId, readOnly: true } } });
    });
    let revoked = false;
    await page.route(`**/api/legacy-threads/${threadId}**`, async route => {
      if (revoked) return route.fulfill({ status: 403, json: {} });
      const url = new URL(route.request().url());
      if (!url.pathname.endsWith('/events')) return route.fulfill({ json: { thread: { threadId, projectId: project.id, sessionId, readOnly: true, canSend: false } } });
      const after = url.searchParams.get('after');
      return route.fulfill({ json: after === '0' ? { events: [{ cursor: 1, seq: 1, at: 1, event: { kind: 'prompt', text: '原始历史内容' } }], hasMore: true, requireReindex: false } : { events: [{ cursor: 2, seq: 2, at: 2, event: { kind: 'approval', title: '旧审批记录', decision: 'approved' } }], hasMore: false, requireReindex: true } });
    });
    await page.goto(`/#/p/${project.id}/focus/${sessionId}`);
    await page.getByRole('link', { name: '查看历史对话' }).click();
    await expect(page.getByText('原始历史内容')).toBeVisible();
    await expect(page.getByRole('link', { name: '返回原会话' })).toHaveAttribute('href', `#/p/${project.id}/focus/${sessionId}`);
    await expect(page.getByRole('button', { name: '发送', exact: true })).toHaveCount(0);
    await page.getByRole('button', { name: '加载更多' }).click();
    await expect(page.getByText('旧审批记录')).toBeVisible();
    await expect(page.getByText(/部分历史尚未建立索引/)).toBeVisible();
    revoked = true;
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect(page.getByRole('alert')).toContainText('无法读取');
    await expect(page.getByText('原始历史内容')).toHaveCount(0);
    await expect(page.getByText('旧审批记录')).toHaveCount(0);
    await expect(page.getByRole('link', { name: '返回原会话' })).toHaveCount(0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
