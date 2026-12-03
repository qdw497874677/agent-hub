import { test, expect } from '@playwright/test';
import { loginByApi } from './login.ts';

test('额度通知读取失败与提交结果不确定不显示假空态或重复批准', async ({ page }) => {
  await loginByApi(page);
  let failRead = true;
  let mode: '500' | '401' | '403' | '400' | '422' | 'malformed' = '500';
  let id = 'quota-1';
  let posts = 0;
  await page.route('**/api/connectors/notices', (route) => failRead
    ? route.fulfill({ status: 500, json: { error: { message: '读取失败' } } })
    : route.fulfill({ json: { notices: [{ kind: 'task_pending', id, title: '待批准任务', reason: '超出额度', since: Date.now(), projectId: 'p', agentName: 'bot' }] } }));
  await page.route('**/api/agent-tasks/*/decision', (route) => {
    posts++;
    return mode === 'malformed' ? route.fulfill({ json: { ok: true } }) : route.fulfill({ status: Number(mode), json: { error: { message: '错误' } } });
  });
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 844 });
    for (const next of ['500', '401', '403', '400', '422', 'malformed'] as const) {
      mode = next; id = `quota-${width}-${next}`; failRead = true; posts = 0;
      await page.goto('/#/home');
      await page.reload();
      const notices = page.getByTestId('connector-notices');
      await expect(notices.getByTestId('connector-notices-error')).toBeVisible();
      failRead = false;
      await notices.getByRole('button', { name: '重试读取' }).click();
      await expect(notices.getByTestId('agent-task-approve')).toBeVisible();
      await notices.getByTestId('agent-task-approve').click();
      if (next === '401') {
        await expect(page.getByRole('button', { name: '登录', exact: true })).toBeVisible();
        await page.reload();
      }
      await expect(notices.getByTestId('agent-task-approve')).toHaveCount(0);
      await expect(notices.getByTestId('agent-task-reject')).toHaveCount(0);
      await expect(notices).toContainText(next === '401' || next === '403' ? '没有权限' : '提交结果待确认');
      await expect(notices).not.toContainText('未提交');
      if (next === '401' || next === '403') {
        if (next === '403') {
          await expect(notices).not.toContainText('待批准任务');
          await expect(notices).not.toContainText(id);
        }
        expect(posts).toBe(1);
        continue;
      }
      await notices.getByRole('button', { name: '重新读取通知' }).click();
      await expect(notices.getByTestId('agent-task-approve')).toHaveCount(0);
      await page.reload();
      await expect(notices.getByTestId('agent-task-approve')).toHaveCount(0);
      expect(posts).toBe(1);
    }
  }
});

test('通知缓存和围栏按账号隔离，撤销权限不暴露缓存，成功不残留提示', async ({ page }) => {
  await loginByApi(page);
  const original = await (await page.request.get('/api/auth/state')).json() as { user: { id: string } };
  let account = 'A';
  let noticesStatus = 200;
  let show = true;
  let success = false;
  let posts = 0;
  let reads = 0;
  await page.route('**/api/auth/state', async (route) => {
    const response = await route.fetch();
    const state = await response.json() as { user: Record<string, unknown> };
    return route.fulfill({ response, json: { ...state, user: { ...state.user, id: `${original.user.id}-${account}` } } });
  });
  await page.route('**/api/connectors/notices', (route) => {
    reads++;
    return noticesStatus !== 200
      ? route.fulfill({ status: noticesStatus, json: { error: { message: '权限不足' } } })
      : route.fulfill({ json: { notices: show ? [{ kind: 'task_pending', id: 'shared-id', projectId: 'p', title: `私有-${account}`, reason: '额度', since: Date.now() }] : [] } });
  });
  await page.route('**/api/agent-tasks/*/decision', (route) => {
    posts++;
    if (!success) return route.fulfill({ status: 500, json: { error: { message: '未知' } } });
    show = false;
    return route.fulfill({ json: { id: 'shared-id', projectId: 'p', accountId: `${original.user.id}-${account}`, approval: 'approved' } });
  });
  await page.goto('/#/home');
  const notices = page.getByTestId('connector-notices');
  await expect(notices).toContainText('私有-A');
  await notices.getByTestId('agent-task-approve').click();
  await expect(notices).toContainText('提交结果待确认');
  account = 'B';
  await page.reload();
  await expect(notices).toContainText('私有-B');
  await expect(notices).not.toContainText('私有-A');
  await expect(notices.getByTestId('agent-task-approve')).toBeVisible();
  noticesStatus = 403;
  // Home refresh refetches notices while the prior successful result is cached.
  await page.getByRole('button', { name: '刷新首页待办' }).click();
  await expect(notices.getByTestId('connector-notices-error')).toContainText('没有权限');
  await expect(notices).not.toContainText('私有-B');
  await expect(notices).not.toContainText('shared-id');
  await page.reload();
  await expect(notices.getByTestId('connector-notices-error')).toContainText('没有权限');
  await expect(notices).not.toContainText('私有-B');
  await expect(notices).not.toContainText('shared-id');
  noticesStatus = 200;
  await notices.getByRole('button', { name: '重试读取' }).click();
  await expect(notices.getByTestId('agent-task-approve')).toBeVisible();
  success = true;
  await notices.getByTestId('agent-task-approve').click();
  await expect(notices).toHaveCount(0);
  const readsBeforeReload = reads;
  await page.reload();
  await expect.poll(() => reads).toBeGreaterThan(readsBeforeReload);
  await expect(notices).toHaveCount(0);
  expect(posts).toBe(2);
  // Even an older response that reintroduces B's settled notice cannot enable it.
  show = true;
  await page.getByRole('button', { name: '刷新首页待办' }).click();
  await expect(notices).toContainText('已处理');
  await expect(notices.getByTestId('agent-task-approve')).toHaveCount(0);
  // A's unknown decision survives B's login and B's successful decision.
  account = 'A'; show = true; success = false;
  await page.reload();
  await expect(notices).toContainText('提交结果待确认');
  await expect(notices.getByTestId('agent-task-approve')).toHaveCount(0);
});
