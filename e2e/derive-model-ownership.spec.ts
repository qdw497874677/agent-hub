import { test, expect } from '@playwright/test';
import { loginByApi } from './login.ts';

// The catalog is controlled at the browser boundary; no fixture worker or
// unverified derive/workspace write reaches the server.
test('派生模型选择属于机器和 agent，目录刷新不替人改选', async ({ page, baseURL }) => {
  test.setTimeout(150_000);
  await loginByApi(page);
  const csrf = (await page.context().cookies()).find((cookie) => cookie.name === 'hub_csrf')?.value ?? '';
  const headers = { origin: baseURL!, 'x-hub-csrf': csrf };
  const projectResponse = await page.request.post('/api/projects', { data: { name: `模型归属 ${Date.now()}` }, headers });
  expect(projectResponse.ok(), await projectResponse.text()).toBe(true);
  const project = await projectResponse.json() as { id: string };
  const taskResponse = await page.request.post('/api/tasks', { data: { projectId: project.id, title: '模型归属任务' }, headers });
  expect(taskResponse.ok(), await taskResponse.text()).toBe(true);
  const canvas = await (await page.request.get(`/api/projects/${project.id}/canvas`)).json() as { agents: { id: string }[] };
  expect(canvas.agents.length).toBeGreaterThanOrEqual(2);
  const [first, second] = canvas.agents.map((agent) => agent.id) as [string, string];
  let base: Record<string, unknown> | undefined;
  await expect.poll(async () => {
    const list = await (await page.request.get('/api/workers')).json() as Record<string, unknown>[];
    base = list.find((worker) => worker.state === 'online');
    return !!base;
  }, { timeout: 60_000 }).toBe(true);

  let firstModels = ['local/a', 'local/b'];
  let reads = 0;
  await page.route('**/api/workers', (route) => {
    reads++;
    return route.fulfill({ json: [
      { ...base, workerId: 'fixture-one', label: '测试机器一', state: 'online', origin: 'remote', agentIds: [first, second], agentModels: [
        { agentId: first, models: firstModels, defaultModel: 'local/a', readiness: { state: 'ready' } },
        { agentId: second, models: ['other/a', 'other/b', 'local/b'], defaultModel: 'other/a', readiness: { state: 'ready' } }
      ] },
      { ...base, workerId: 'fixture-two', label: '测试机器二', state: 'online', origin: 'remote', agentIds: [first, second], agentModels: [
        { agentId: first, models: ['local/b', 'second/a'], defaultModel: 'second/a', readiness: { state: 'ready' } },
        { agentId: second, models: ['other/a'], defaultModel: 'other/a', readiness: { state: 'ready' } }
      ] }
    ] });
  });
  await page.route('**/api/providers/models?*', (route) => route.fulfill({ json: { providers: [], hidden: [] } }));
  await page.route('**/api/agent-profiles', (route) => route.fulfill({ json: [
    { id: 'profile-model', name: '指定模型', agentId: first, model: 'local/b', options: {} },
    { id: 'profile-default', name: '运行时默认', agentId: first, model: '', options: {} }
  ] }));
  const writes: string[] = [];
  await page.route('**/api/**', (route) => {
    const request = route.request();
    if (request.method() !== 'GET') {
      writes.push(`${request.method()} ${new URL(request.url()).pathname}`);
      return route.fulfill({ status: 409, json: { error: 'unexpected write' } });
    }
    return route.fallback();
  });
  await page.goto(`/#/p/${project.id}/canvas`);
  await page.locator('.react-flow__node-task').filter({ hasText: '模型归属任务' }).getByRole('button', { name: '＋ 会话' }).click();
  const dialog = page.getByRole('dialog', { name: '开始会话' });
  await expect(dialog).toBeVisible();
  await dialog.getByRole('radio', { name: /测试机器一/ }).click();
  await dialog.locator('#derive-agent').selectOption(first);
  await dialog.getByTestId('ws-new-empty').click();
  const model = dialog.locator('#derive-model');
  const start = dialog.getByRole('button', { name: '开始', exact: true });
  const choose = async (id: string) => {
    await model.click();
    await page.getByRole('dialog', { name: '选择模型' }).getByRole('option', { name: id, exact: true }).first().click();
  };
  const refresh = async (models: string[]) => {
    const previous = reads;
    firstModels = models;
    await expect.poll(() => reads, { timeout: 15_000 }).toBeGreaterThan(previous);
  };
  await expect(model).toContainText('local/a');
  // Explicitly reselecting the implicit default makes it owned too.
  await choose('local/a');
  await refresh(['local/b']);
  await expect(model).toContainText('local/a');
  await expect(start).toBeDisabled();
  await refresh(['local/a', 'local/b']);
  await expect(start).toBeEnabled();
  await choose('local/b');
  await expect(start).toBeEnabled();
  await refresh([]);
  await expect(model).toContainText('local/b');
  await expect(start).toBeDisabled();
  await refresh(['local/a', 'local/b']);
  await expect(start).toBeEnabled();
  await refresh(['local/a']);
  await expect(model).toContainText('local/b');
  await expect(dialog).toContainText('所选模型「local/b」在当前机器/运行时不可用');
  await expect(start).toBeDisabled();
  await refresh(['local/a', 'local/b']);
  await expect(model).toContainText('local/b');
  await expect(start).toBeEnabled();
  await refresh(['local/a']);
  await expect(start).toBeDisabled();
  await choose('local/a');
  await expect(start).toBeEnabled();
  await refresh(['local/a', 'local/b']);
  await expect(model).toContainText('local/a');

  await choose('local/b');
  await dialog.locator('#derive-agent').selectOption(second);
  // The same ID is offered by another outer agent, but belongs to the old one.
  await expect(model).toContainText('other/a');
  await choose('local/b');
  await dialog.locator('#derive-agent').selectOption(first);
  await expect(model).toContainText('local/a');
  await choose('local/b');
  await dialog.getByRole('radio', { name: /测试机器二/ }).click();
  // local/b exists on both workers, but the old exact choice is not transferred.
  await expect(model).toContainText('second/a');
  await dialog.locator('#derive-agent').selectOption(second);
  await expect(model).toContainText('other/a');
  await dialog.getByRole('radio', { name: /测试机器一/ }).click();
  await expect(model).toContainText('other/a');
  await choose('other/b');
  await dialog.locator('#derive-agent').selectOption(first);
  await expect(model).toContainText('local/a');

  await dialog.locator('#derive-profile').selectOption('profile-model');
  await refresh(['local/a']);
  await expect(model).toContainText('local/b');
  await expect(dialog).toContainText('这个配置的模型「local/b」在当前机器/运行时不可用');
  await expect(start).toBeDisabled();
  await refresh(['local/a', 'local/b']);
  await expect(model).toContainText('local/b');
  await expect(start).toBeEnabled();
  await dialog.locator('#derive-profile').selectOption('profile-default');
  await expect(model).toHaveAccessibleName('模型：用 agent 自己的默认');
  await refresh(['local/a']);
  await expect(model).toHaveAccessibleName('模型：用 agent 自己的默认');
  expect(writes).toEqual([]);
});
