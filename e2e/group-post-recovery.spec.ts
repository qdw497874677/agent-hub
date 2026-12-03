import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, expect, type Page } from '@playwright/test';
import { loginByApi, mailedLink } from './login.ts';

async function setup(page: Page, baseURL: string, login = true) {
  if (login) await loginByApi(page);
  const csrf = (await page.context().cookies()).find((cookie) => cookie.name === 'hub_csrf')?.value ?? '';
  const headers = { origin: baseURL, 'x-hub-csrf': csrf };
  const created = await page.request.post('/api/projects', { headers, data: { name: `恢复测试 ${Date.now()}`, ...(login ? { rootPath: mkdtempSync(join(tmpdir(), 'group-recovery-')) } : {}) } });
  expect(created.ok(), await created.text()).toBe(true);
  const { id: project } = await created.json() as { id: string };
  const writer = `writer${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const roles = await page.request.put(`/api/projects/${project}/messaging`, { headers, data: { roles: [{ name: writer, agentId: 'grok', model: '' }], limits: {} } });
  expect(roles.ok(), await roles.text()).toBe(true);
  const makeGroup = async (name: string) => {
    const response = await page.request.post(`/api/projects/${project}/groups`, { headers, data: { name, members: [writer] } });
    expect(response.status()).toBe(201);
    return (await response.json() as { id: string }).id;
  };
  return { project, headers, makeGroup };
}

for (const width of [390, 1280]) {
  test(`lost 201: check after refresh without resending, ${width}px`, async ({ page, browser, baseURL }) => {
    await page.setViewportSize({ width, height: 844 });
    await loginByApi(page);
    const csrf = (await page.context().cookies()).find((cookie) => cookie.name === 'hub_csrf')?.value ?? '';
    const headers = { origin: baseURL!, 'x-hub-csrf': csrf };
    const email = `receipt-${Date.now()}-${width}@example.com`;
    const invite = await page.request.post('/api/team/invites', { headers, data: { email, role: 'member' } });
    expect(invite.status()).toBe(201);
    const token = new URL((await mailedLink(email, 'invite')).replace('#/invite?', '?')).searchParams.get('token');
    const member = await browser.newContext();
    expect((await member.request.post('/api/auth/invite/accept', { data: { token, password: 'recovery test password', displayName: 'Other author' } })).ok()).toBe(true);
    const login = await member.request.post('/api/auth/login', { data: { email, password: 'recovery test password' } });
    expect(login.status(), `member login HTTP ${login.status()}`).toBe(200);
    const memberPage = await member.newPage();
    // A project creator has project access even as an ordinary member; the
    // administrator can also access it, giving two authorized authors.
    const { project, makeGroup } = await setup(memberPage, baseURL!, false);
    const group = await makeGroup('回执核对群');
    const other = await makeGroup('另一群');
    const path = `/api/groups/${group}/posts`;
    let sent = 0; let firstStatus = 0; let intent = '';
    await page.route(`**${path}`, async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      sent++;
      intent = route.request().postDataJSON().clientMessageId as string;
      if (sent !== 1) return route.continue();
      const response = await route.fetch(); firstStatus = response.status();
      await route.abort('connectionreset');
    });
    await page.goto(`/#/messages/${project}/${group}`);
    const input = page.getByTestId('group-input');
    await input.fill('核对一次意图');
    await page.getByTestId('group-send').click();
    await expect.poll(() => firstStatus).toBe(201);
    await expect(page.getByTestId('group-post-recovery')).toBeVisible();
    expect(intent).toBeTruthy();
    const wrongGroup = await page.request.get(`/api/groups/${other}/post-receipts/${intent}`);
    expect(wrongGroup.ok()).toBe(true);
    expect((await wrongGroup.json() as { postId: string | null }).postId).toBeNull();
    const memberView = await member.request.get(`/api/groups/${group}`);
    expect(memberView.status(), `member group access HTTP ${memberView.status()}`).toBe(200);
    const wrongAuthor = await member.request.get(`/api/groups/${group}/post-receipts/${intent}`);
    expect(wrongAuthor.status(), `wrong-author receipt HTTP ${wrongAuthor.status()}`).toBe(200);
    expect((await wrongAuthor.json() as { postId: string | null }).postId).toBeNull();
    await member.close();
    const anonymous = await browser.newContext();
    const unauthorized = await anonymous.request.get(`/api/groups/${group}/post-receipts/${intent}`);
    expect(unauthorized.status()).toBe(401);
    await anonymous.close();
    await page.reload();
    await expect(page.getByTestId('group-post-recovery')).toBeVisible();
    await expect(page.getByTestId('group-post-retry')).toHaveCount(0);
    await input.fill('新的草稿');
    await page.getByTestId('group-post-check').click();
    await expect(page.getByTestId('group-post-recovery')).toHaveCount(0);
    await expect(input).toHaveValue('新的草稿');
    expect(sent).toBe(1);
    await input.fill('核对一次意图');
    await page.getByTestId('group-send').click();
    await expect.poll(async () => ((await (await page.request.get(path)).json()) as { posts: { body: string }[] }).posts.filter((p) => p.body === '核对一次意图').length).toBe(2);
    expect(sent).toBe(2);
  });

  test(`absent receipt remains uncertain; explicit retry keeps identity and newer draft, ${width}px`, async ({ page, baseURL }) => {
    await page.setViewportSize({ width, height: 844 });
    const { project, makeGroup } = await setup(page, baseURL!);
    const group = await makeGroup('重试群');
    const path = `/api/groups/${group}/posts`;
    const ids: string[] = [];
    await page.route(`**${path}`, async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      ids.push(route.request().postDataJSON().clientMessageId as string);
      if (ids.length === 1) return route.abort('connectionreset');
      return route.continue();
    });
    await page.goto(`/#/messages/${project}/${group}`);
    const input = page.getByTestId('group-input');
    await input.fill('原消息');
    await page.getByTestId('group-send').click();
    await expect(page.getByTestId('group-post-recovery')).toBeVisible();
    await page.getByTestId('group-post-check').click();
    await expect(page.getByTestId('group-post-recovery')).toContainText('不代表发送失败');
    expect(ids).toHaveLength(1);
    await input.fill('更新后的草稿');
    await page.getByTestId('group-post-retry').click();
    await expect(page.getByTestId('group-post-recovery')).toHaveCount(0);
    await expect(input).toHaveValue('更新后的草稿');
    expect(ids).toHaveLength(2);
    expect(ids[1]).toBe(ids[0]);
  });

  test(`empty, unavailable and forbidden lists and posts, ${width}px`, async ({ page, baseURL }) => {
    await page.setViewportSize({ width, height: 844 });
    const { project, makeGroup } = await setup(page, baseURL!);
    await page.goto(`/#/messages/${project}`);
    await expect(page.getByText('还没有群', { exact: true })).toBeVisible();
    const group = await makeGroup('错误状态群');
    await page.reload();
    await page.getByTestId('group-item').filter({ hasText: '错误状态群' }).click();
    const systemPost = page.getByTestId('system-line').filter({ hasText: '建了群' });
    await expect(systemPost).toBeVisible();
    await page.getByTestId('group-input').fill('保留的草稿');
    await page.route(`**/api/groups/${group}/posts?*`, (route) => route.fulfill({ status: 503, json: { error: { code: 'unavailable', message: 'unavailable' } } }));
    await page.getByTestId('group-posts-error').waitFor();
    await expect(page.getByTestId('group-posts-error')).toContainText('较早的数据');
    await expect(systemPost).toBeVisible();
    await expect(page.getByText('还没有消息', { exact: true })).toHaveCount(0);
    await page.unroute(`**/api/groups/${group}/posts?*`);
    await page.getByTestId('group-posts-error').getByRole('button', { name: '重试' }).click();
    await expect(systemPost).toBeVisible();
    await page.route(`**/api/groups/${group}/posts?*`, (route) => route.fulfill({ status: 200, json: { posts: [] } }));
    await expect(page.getByText('还没有消息', { exact: true })).toBeVisible();
    await page.unroute(`**/api/groups/${group}/posts?*`);
    await expect(systemPost).toBeVisible();
    await page.route(`**/api/groups/${group}/posts?*`, (route) => route.fulfill({ status: 403, json: { error: { code: 'forbidden', message: 'forbidden' } } }));
    await expect(page.getByTestId('group-posts-error')).toContainText('没有权限');
    await expect(page.getByTestId('group-item').filter({ hasText: '错误状态群' })).toHaveCount(0);
    await expect(page.getByTestId('group-members')).toHaveCount(0);
    await expect(page.getByTestId('group-input')).toHaveValue('保留的草稿');
    await expect(page.getByTestId('group-input')).toBeDisabled();
    await page.unroute(`**/api/groups/${group}/posts?*`);
    await page.getByTestId('group-posts-error').getByRole('button', { name: '重试' }).click();
    await expect(page.getByTestId('group-input')).toBeEnabled();
    await expect(page.getByTestId('group-input')).toHaveValue('保留的草稿');
    await page.route(`**/api/projects/${project}/groups`, (route) => route.fulfill({ status: 403, json: { error: { code: 'forbidden', message: 'forbidden' } } }));
    await expect(page.getByTestId('group-list-error')).toContainText('没有权限');
    await expect(page.getByTestId('group-item')).toHaveCount(0);
    await page.unroute(`**/api/projects/${project}/groups`);
    await page.getByTestId('group-list-error').getByRole('button', { name: '重试' }).click();
    await expect(page.getByTestId('group-item').filter({ hasText: '错误状态群' })).toBeAttached();
    await page.route(`**/api/projects/${project}/groups`, (route) => route.fulfill({ status: 503, json: { error: { code: 'unavailable', message: 'unavailable' } } }));
    await expect(page.getByTestId('group-list-error')).toContainText('较早的数据');
    await expect(page.getByTestId('group-item').filter({ hasText: '错误状态群' })).toBeAttached();
    if (width === 390) await expect(page.getByTestId('group-list-error-mobile')).toBeVisible();
    await page.reload();
    await expect(page.getByTestId('group-list-error')).toContainText('加载失败');
    await expect(page.getByText('还没有群', { exact: true })).toHaveCount(0);
  });

  test(`pending and malformed acknowledgements remain recoverable without automatic resend, ${width}px`, async ({ page, baseURL }) => {
    await page.setViewportSize({ width, height: 844 });
    const { project, makeGroup } = await setup(page, baseURL!);
    const group = await makeGroup('慢请求');
    let posts = 0;
    let release: (() => void) | undefined;
    await page.route(`**/api/groups/${group}/posts`, async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      posts++;
      if (posts === 1) {
        await new Promise<void>((resolve) => { release = resolve; });
        return route.fulfill({ status: 202, json: { id: 'not-a-receipt' } });
      }
      return route.fulfill({ status: 201, json: { ok: true } });
    });
    await page.goto(`/#/messages/${project}/${group}`);
    const input = page.getByTestId('group-input');
    await input.fill('原始草稿');
    await page.getByTestId('group-send').click();
    await expect(page.getByTestId('group-post-check')).toBeEnabled();
    await page.getByTestId('group-post-check').click();
    await expect(page.getByTestId('group-post-recovery')).toContainText('不代表发送失败');
    expect(posts).toBe(1);
    release?.();
    await expect(page.getByTestId('group-post-recovery')).toContainText('发送结果未知');
    await page.getByTestId('group-post-retry').click();
    await expect(page.getByTestId('group-post-recovery')).toContainText('发送结果未知');
    await expect(input).toHaveValue('原始草稿');
    expect(posts).toBe(2);
    await page.route(`**/api/groups/${group}/post-receipts/*`, (route) => route.fulfill({ status: 200, json: { ok: true } }));
    await page.getByTestId('group-post-check').click();
    await expect(page.getByTestId('group-post-recovery')).toContainText('加载失败');
    await expect(page.getByTestId('group-post-recovery')).toBeVisible();
  });

  test(`definitive rejection preserves draft; live reconnect never resends, ${width}px`, async ({ page, baseURL }) => {
    await page.setViewportSize({ width, height: 844 });
    const { project, makeGroup } = await setup(page, baseURL!);
    const group = await makeGroup('状态群');
    let posts = 0;
    await page.route(`**/api/groups/${group}/posts`, (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      posts++;
      return route.fulfill({ status: 400, json: { error: { code: 'invalid', message: 'bad input' } } });
    });
    await page.route('**/api/stream', (route) => route.abort('connectionreset'));
    await page.goto(`/#/messages/${project}/${group}`);
    await page.getByTestId('group-input').fill('被拒绝的草稿');
    await page.getByTestId('group-send').click();
    await expect(page.getByRole('alert').filter({ hasText: '发送被拒绝' })).toBeVisible();
    await expect(page.getByTestId('group-input')).toHaveValue('被拒绝的草稿');
    await expect(page.getByTestId('group-post-recovery')).toHaveCount(0);
    await expect(page.getByTestId('group-stream-interrupted')).toBeVisible();
    await page.getByTestId('group-stream-interrupted').getByRole('button', { name: '重新连接实时更新' }).click();
    expect(posts).toBe(1);
  });
}
