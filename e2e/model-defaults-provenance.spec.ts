import { expect, test } from '@playwright/test';
import { workerInfoSchema } from '../packages/contract/src/wire/http.ts';
import { loginByApi } from './login.ts';

const workerBase = {
  origin: 'remote', versionStatus: 'current',
  actions: { update: false, updateLogs: false, disconnect: false, rotateCredential: false, revokeCredential: false, installRuntime: false, installComponent: false, configureResources: false },
  agentIds: ['opencode']
};
const workers = [
  { ...workerBase, workerId: 'one', label: '机器一', state: 'online', agentModels: [{ agentId: 'opencode', models: ['shared/model', 'only/one'], defaultModel: '', providers: ['openai-chat'] }] },
  { ...workerBase, workerId: 'two', label: '机器二', state: 'online', agentModels: [{ agentId: 'opencode', models: ['shared/model'], defaultModel: '' }] },
  { ...workerBase, workerId: 'old', label: '离线机器', state: 'offline', agentModels: [{ agentId: 'opencode', models: ['offline/secret'], defaultModel: '', providers: ['anthropic'] }] }
].map((worker) => workerInfoSchema.parse(worker));

for (const viewport of [{ width: 1280, height: 900 }, { width: 390, height: 844 }]) {
  test(`项目默认模型显示来源及兼容建议 ${viewport.width}px`, async ({ page, baseURL }) => {
    await page.setViewportSize(viewport);
    await loginByApi(page);
    const csrf = (await page.context().cookies()).find((cookie) => cookie.name === 'hub_csrf')?.value ?? '';
    const response = await page.request.post('/api/projects', { data: { name: `provenance-${viewport.width}-${Date.now()}` }, headers: { origin: baseURL!, 'x-hub-csrf': csrf } });
    expect(response.ok(), await response.text()).toBeTruthy();
    const project = await response.json() as { id: string };
    expect(project.id).toBeTruthy();
    const projectsResponse = await page.request.get('/api/projects');
    expect(projectsResponse.ok()).toBeTruthy();
    expect(await projectsResponse.json()).toEqual(expect.arrayContaining([expect.objectContaining({ id: project.id })]));
    await page.route('**/api/workers', (route) => route.fulfill({ json: workers }));
    const providers = [
      { slug: 'ok', name: 'ok', protocol: 'openai-chat', models: [{ id: 'hub-ok/m', label: 'm' }] },
      { slug: 'no', name: 'no', protocol: 'anthropic', models: [{ id: 'hub-no/m', label: 'm' }] }
    ];
    let explainedRequests = 0;
    await page.route('**/api/providers/models?*', (route) => {
      const url = new URL(route.request().url());
      expect(url.searchParams.get('projectId')).toBe(project.id);
      const explain = url.searchParams.get('explain') === '1';
      if (explain) explainedRequests += 1;
      return route.fulfill({ json: explain ? { providers, hidden: [] } : providers });
    });
    await page.goto(`/#/p/${project.id}`);
    // Hydration may not yet have mounted either entry. Wait for the visible
    // one rather than treating an early `isVisible() === false` as desktop.
    await page.locator('[data-testid="global-menu-button"]:visible,[data-testid="shell-more"]:visible').first().click();
    await page.getByTestId('shell-panel-more').getByRole('button', { name: '设置', exact: true }).click();
    const surface = page.getByTestId('settings-surface');
    await expect(surface).toBeVisible();
    await surface.getByRole('link', { name: '项目默认 Agent', exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`#\\/settings/project/${project.id}/defaults$`));
    const box = surface.getByTestId('project-default-agent');
    await expect(box).toBeVisible();
    const runtime = box.getByTestId('pda-runtime');
    await expect(runtime).toBeEnabled();
    await expect(runtime.locator('option[value="opencode"]')).toHaveCount(1);
    await runtime.selectOption('opencode');
    const sources = box.getByTestId('pda-model-sources');
    await expect(sources).toContainText('shared/model');
    await expect(sources).toContainText('机器一（one）');
    await expect(sources).toContainText('机器二（two）');
    await expect(sources).toContainText('hub-ok/m');
    expect(explainedRequests).toBeGreaterThan(0);
    await expect(sources).toContainText('Hub 注入建议（未验证）');
    await expect(sources).not.toContainText('hub-no/m');
    await expect(sources).not.toContainText('offline/secret');
    await box.getByTestId('pda-model').fill('manual/value');
    await box.getByTestId('pda-save').click();
    await expect(box.getByTestId('pda-saved')).toHaveText(/已保存/);
    await expect(box.getByTestId('pda-model')).toHaveValue('manual/value');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
  });
}
