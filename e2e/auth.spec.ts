import { test, expect, type Page } from '@playwright/test';
import { TEST_EMAIL, mailedLink, openRegistration, testPassword, verifyByApi } from './login.ts';
import { currentRun } from './run-id.ts';

test.beforeAll(async ({ baseURL }) => openRegistration(baseURL));

for (const width of [1280, 390]) {
  test(`身份确认失败可原地重试并区分权限 (${width}px)`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    let status = 503;
    let reads = 0;
    await page.route('**/api/auth/state', async (route) => {
      reads++;
      if (status) return route.fulfill({ status, json: { error: { code: 'test', message: 'test' } } });
      return route.continue();
    });
    await page.goto('/');
    const alert = page.getByRole('alert');
    await expect(alert).toContainText('身份确认失败');
    // A LAN Hub may remain reachable after the browser has announced an offline network.
    await page.evaluate(() => window.dispatchEvent(new Event('offline')));
    status = 403;
    await alert.getByRole('button', { name: '重试' }).click();
    await expect(alert).toContainText('没有权限确认身份');
    status = 401;
    await alert.getByRole('button', { name: '重试' }).click();
    await expect(alert).toContainText('登录已失效');
    status = 0;
    await alert.getByRole('button', { name: '重试' }).click();
    await expect(page.getByRole('tab', { name: '登录' })).toBeVisible();
    expect(reads).toBe(4);
  });
}

async function menu(page: Page) {
  const mobile = page.getByTestId('global-menu-button');
  if (await mobile.isVisible()) await mobile.click();
  else await page.getByTestId('shell-more').click();
}

test('没登录先看到登录页；测试账号登录后进主页，退出又回到登录页', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('tab', { name: '登录' })).toBeVisible();
  expect((await page.request.get('/api/projects')).status()).toBe(401);

  await page.getByLabel('邮箱').fill(TEST_EMAIL);
  await page.getByLabel('密码').fill('definitely wrong');
  await page.getByRole('button', { name: '登录' }).click();
  await expect(page.getByRole('alert')).toHaveText('邮箱或密码不对');

  await page.getByLabel('密码').fill(testPassword());
  await page.getByRole('button', { name: '登录' }).click();
  await menu(page);
  await expect(page.getByText(TEST_EMAIL)).toBeVisible();
  await page.getByRole('button', { name: '退出登录' }).click();
  await expect(page.getByRole('tab', { name: '登录' })).toBeVisible();
});

test('手机宽度上自助注册 → 「去邮箱看看」→ 点信里的链接验证 → 登录后是自己空团队的主人', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const email = `e2e-${currentRun()}@example.com`;
  await page.goto('/');
  await page.getByRole('tab', { name: '注册' }).click();
  await page.getByLabel('邮箱').fill(email);
  await page.getByLabel('密码（至少 10 位）').fill('e2e password 123');
  await page.getByRole('button', { name: '注册', exact: true }).click();
  await expect(page.getByText('去邮箱看看')).toBeVisible();
  // 不暴露邮箱是否存在：再注册一次同一个邮箱，回应一模一样
  const again = await page.request.post('/api/auth/register', { data: { email, password: 'e2e password 123' } });
  expect(again.status()).toBe(202);
  expect((await page.request.get('/api/projects')).status()).toBe(401);

  await page.goto(await mailedLink(email));
  await expect(page.getByText('邮箱已验证')).toBeVisible();
  await page.getByRole('button', { name: '进入 agent-hub' }).click();
  await page.getByLabel('邮箱').fill(email);
  await page.getByLabel('密码').fill('e2e password 123');
  await page.getByRole('button', { name: '登录' }).click();
  await expect(page.getByText('还没有项目')).toBeVisible();
  await menu(page);
  await expect(page.getByText('主人')).toBeVisible();
});

test('忘记密码：发重置信 → 点链接设新密码 → 直接登录，旧设备掉线', async ({ page, browser }) => {
  const email = `reset-${currentRun()}@example.com`;
  const other = await browser.newContext();
  expect((await other.request.post('/api/auth/register', { data: { email, password: 'old password 123' } })).ok()).toBe(true);

  await page.goto('/');
  await page.getByRole('button', { name: '忘记密码？' }).click();
  await page.getByLabel('邮箱').fill(email);
  await page.getByRole('button', { name: '发送重置邮件' }).click();
  await expect(page.getByText('去邮箱看看')).toBeVisible();

  await page.goto(await mailedLink(email, 'reset'));
  await page.getByLabel('新密码（至少 10 位）').fill('new password 456');
  await page.getByLabel('再输一遍').fill('new password 456');
  await page.getByRole('button', { name: '保存并登录' }).click();
  await expect(page.getByText('密码已更新')).toBeVisible();
  expect((await other.request.get('/api/auth/state').then((r) => r.json())).user).toBeNull();
  await page.getByRole('button', { name: '进入 agent-hub' }).click();
  await expect(page.getByTestId('shell-more')).toBeVisible(); // 重置即验证
  await other.close();
});

test('登录设备：看到两台，「登出其他所有设备」把另一台踢掉', async ({ page, browser }) => {
  const email = `devices-${currentRun()}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@example.com`;
  const password = 'device password 1';
  const other = await browser.newContext();
  expect((await other.request.post('/api/auth/register', { data: { email, password } })).ok()).toBe(true);
  await verifyByApi(other.request, email);
  expect((await other.request.post('/api/auth/login', { data: { email, password } })).ok()).toBe(true);
  await page.goto('/');
  await page.getByLabel('邮箱').fill(email);
  await page.getByLabel('密码').fill(password);
  await page.getByRole('button', { name: '登录' }).click();
  await menu(page);
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await page.getByTestId('settings-surface').getByRole('link', { name: '登录设备', exact: true }).click();
  const dialog = page.getByTestId('settings-surface');
  const devices = dialog.getByRole('listitem').filter({ has: page.getByRole('button', { name: '登出', exact: true }) });
  await expect(devices).toHaveCount(2);
  await expect(devices.getByText('这台')).toBeVisible();
  await dialog.getByRole('button', { name: '登出其他所有设备' }).click();
  await expect(devices).toHaveCount(1);
  await expect(devices.getByText('这台')).toBeVisible();
  expect((await other.request.get('/api/projects')).status()).toBe(401);
  await other.close();
});
