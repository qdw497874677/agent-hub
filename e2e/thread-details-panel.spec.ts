import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { ensureFakeWorker, FAKE_AGENT_ID, stopFakeWorker } from './fake-worker.ts';
import { loginByApi } from './login.ts';
import { openThreadDetails } from './session-tools.ts';

test.afterAll(() => stopFakeWorker());

async function expectTouchTarget(target: Locator) {
  const box = await target.boundingBox();
  expect(box, target.toString()).not.toBeNull();
  expect(box!.height, `${target} height`).toBeGreaterThanOrEqual(44);
  expect(box!.width, `${target} width`).toBeGreaterThanOrEqual(44);
}

async function createSession(page: Page, baseURL: string, root: string) {
  await loginByApi(page);
  const workerId = await ensureFakeWorker(page, baseURL);
  const headers = { origin: baseURL, 'x-hub-csrf': (await page.context().cookies()).find(cookie => cookie.name === 'hub_csrf')!.value };
  async function post(path: string, data: object) {
    const response = await page.request.post(path, { headers, data });
    expect(response.ok(), `${path}: ${response.status()}`).toBe(true);
    return await response.json() as { id: string };
  }
  const project = await post('/api/projects', { name: '对话详情验收', workerId, rootPath: root });
  const task = await post('/api/tasks', { projectId: project.id, title: '详情宿主' });
  const session = await post('/api/sessions/derive', { taskId: task.id, workerId, agentId: FAKE_AGENT_ID, model: '' });
  return { session, project, addSideChat: () => post('/api/sessions/derive', { taskId: task.id, agentId: FAKE_AGENT_ID, kind: 'side', parentSessionId: session.id }) };
}

for (const width of [1600, 390]) {
  test.describe(`对话详情 ${width}px`, () => {
    test.use({ viewport: { width, height: 920 }, hasTouch: width < 600, isMobile: width < 600 });
    test('唯一入口、按宿主宽度显示；可关、回焦，不吃草稿', async ({ page, baseURL }) => {
      const root = mkdtempSync(join(tmpdir(), 'details-host-'));
      try {
        const { project, session, addSideChat } = await createSession(page, baseURL!, root);
        await addSideChat();
        await page.goto(`/#/p/${project.id}/focus/${session.id}`);
        const composer = page.getByTestId('composer-editor');
        await composer.fill('保留这句草稿');
        const details = page.getByRole('button', { name: '对话详情', exact: true });
        await expect(details).toHaveCount(1);
        await details.click();
        const panel = page.getByRole(width < 600 ? 'dialog' : 'complementary', { name: '对话详情', exact: true });
        await expect(panel.getByRole('heading', { name: '对话详情' })).toBeVisible();
        await expect(details).toHaveAttribute('aria-expanded', 'true');
        await expect(panel.getByRole('region', { name: '工作环境' })).toContainText(root);
        await expect(panel.getByRole('region', { name: '侧聊' }).getByRole('link')).toHaveCount(1);
        await page.screenshot({ path: test.info().outputPath(`thread-details-open-${width}.png`) });
        if (width >= 600) {
          const box = (await composer.boundingBox())!;
          expect((await panel.boundingBox())!.x).toBeGreaterThanOrEqual(box.x + box.width - 1);
        } else {
          const box = (await panel.boundingBox())!;
          expect(box.height).toBeLessThan(900);
          expect(box.y).toBeGreaterThanOrEqual((await details.boundingBox())!.y);
          expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(true);
          await expectTouchTarget(details);
          await panel.getByText('自定义显示项目', { exact: true }).click();
          await expect(panel.getByRole('checkbox')).toHaveCount(4);
          for (const target of await panel.locator('button:visible, a[href]:visible, summary:visible, label:visible, input[type=checkbox]:visible').all()) {
            await expectTouchTarget(target);
          }
        }
        await page.keyboard.press('Escape');
        await expect(panel).toHaveCount(0);
        await expect(details).toBeFocused();
        await expect(composer).toHaveText('保留这句草稿');
      } finally { rmSync(root, { recursive: true, force: true }); }
    });
    test('工作环境打开当前会话的实际文件；旧消息链接仍到原消息', async ({ page, baseURL }) => {
      const root = mkdtempSync(join(tmpdir(), 'details-files-'));
      try {
        writeFileSync(join(root, 'source-of-truth.txt'), 'details');
        const { project, session } = await createSession(page, baseURL!, root);
        const href = `/#/p/${project.id}/focus/${session.id}`;
        await page.goto(href);
        await page.getByRole('button', { name: '对话详情', exact: true }).click();
        await page.getByRole('button', { name: '在 Hub 中查看文件', exact: true }).first().click();
        await expect(page.getByText('source-of-truth.txt', { exact: true })).toBeVisible();
        await page.goto(`${href}/messages`);
        await page.reload();
        await expect(page.getByTestId('session-messages')).toBeVisible();
      } finally { rmSync(root, { recursive: true, force: true }); }
    });
  });
}

test('按需读取任务；关闭、重开后保持偏好，不把缺失的读数显示为零', async ({ page, baseURL }) => {
  const root = mkdtempSync(join(tmpdir(), 'details-options-'));
  try {
    const { project, session } = await createSession(page, baseURL!, root);
    const requested: string[] = [];
    page.on('request', request => {
      const url = new URL(request.url());
      if (url.pathname === `/api/sessions/${session.id}/details`) requested.push(url.searchParams.get('include') ?? '');
    });
    await page.goto(`/#/p/${project.id}/focus/${session.id}`);
    const panel = await openThreadDetails(page);
    await panel.getByText('自定义显示项目').click();
    const options = panel.getByRole('checkbox');
    await expect(options).toHaveCount(4);
    for (const option of await options.all()) await expect(option).not.toBeChecked();
    expect(new Set(requested)).toEqual(new Set(['']));
    await panel.getByRole('checkbox', { name: '任务', exact: true }).check();
    await expect(panel.getByRole('region', { name: '任务', exact: true })).toContainText('详情宿主');
    await panel.getByRole('checkbox', { name: '用量限制', exact: true }).check();
    await expect.poll(() => requested.at(-1)).toBe('tasks,limits');
    await expect(panel.getByRole('region', { name: '用量限制' })).toHaveCount(0);
    await panel.getByRole('button', { name: '关闭对话详情' }).click();
    await openThreadDetails(page);
    await expect(panel.getByRole('region', { name: '任务', exact: true })).toContainText('详情宿主');
    await panel.getByText('自定义显示项目').click();
    await expect(panel.getByRole('checkbox', { name: '任务', exact: true })).toBeChecked();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('受邀只读者的对话详情不访问原会话、项目、机器或全局服务', async ({ page }) => {
  await loginByApi(page);
  const account = (await (await page.request.get('/api/auth/state')).json()).user as { id: string };
  const threadId = 'details-invited-reader';
  const subject = { kind: 'thread', id: threadId };
  const base = `/api/threads/${threadId}`;
  const forbidden: string[] = [];
  const headers: string[] = [];
  page.on('request', request => {
    const path = new URL(request.url()).pathname;
    if (/^\/api\/(?:sessions|projects|workers|workspaces|development-services)(\/|$)/.test(path)) forbidden.push(path);
  });
  await page.route(`**${base}**`, async route => {
    const path = new URL(route.request().url()).pathname;
    if (path === base) return route.fulfill({ json: { thread: { threadId, projectId: 'private-project', sessionId: 'private-session', bindingId: 'hidden-binding', managed: true, collaborative: true, canSend: false, agentId: FAKE_AGENT_ID, model: '' } } });
    if (path.endsWith('/events')) return route.fulfill({ json: { events: [], nextCursor: 0, hasMore: false } });
    if (path.endsWith('/details')) {
      headers.push(route.request().headers()['x-hub-expected-account'] ?? '');
      return route.fulfill({ json: { subject, automationThreadId: threadId } });
    }
    if (path.endsWith('/automations')) return route.fulfill({ json: { capabilities: { create: false }, automations: [
      { id: 'a', name: '本对话的每日检查', cron: '0 8 * * *', timeZone: 'UTC', enabled: true, capabilities: { run: false, pause: false, resume: false } }
    ] } });
    return route.fulfill({ status: 403, json: {} });
  });
  await page.goto(`/#/threads/${threadId}`);
  const panel = await openThreadDetails(page);
  await expect(panel.getByText('本对话的每日检查')).toBeVisible();
  await expect(panel.getByText('0 8 * * * · UTC')).toBeVisible();
  await expect(panel.getByRole('button', { name: /暂停|立即运行|添加自动化|在 Hub 中查看文件/ })).toHaveCount(0);
  await expect(panel.getByText(/private-project|private-session|hidden-binding|自定义显示项目/)).toHaveCount(0);
  expect(new Set(headers)).toEqual(new Set([account.id]));
  expect(forbidden).toEqual([]);
});
