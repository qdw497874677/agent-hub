import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { loginByApi } from './login.ts';

async function openIdentity(page: Page, project: string, bot: string) {
  await page.goto(`/#/bots/${project}/member/${bot}/settings`);
  await page.getByTestId('bot-settings-identity').click();
  await expect(page.getByTestId('bot-form')).toBeVisible();
}

for (const width of [390, 1280]) test(`Bot 模型和选项归属运行时 ${width}px`, async ({ page, baseURL }) => {
  await page.setViewportSize({ width, height: 844 });
  await loginByApi(page);
  await page.route('**/api/workers', route => route.fulfill({ json: [{
    workerId: 'bot-model-test', state: 'online', origin: 'local', label: '测试机器',
    agentModels: [
      { agentId: 'pi', models: ['shared/model'], defaultModel: 'shared/model' },
      { agentId: 'grok', models: ['shared/model', 'grok/new'], defaultModel: 'shared/model' }
    ]
  }] }));
  const headers = { origin: baseURL!, 'x-hub-csrf': (await page.context().cookies()).find(c => c.name === 'hub_csrf')!.value };
  const projectResponse = await page.request.post('/api/projects', { headers, data: {
    name: `Bot runtime ${width}`, rootPath: mkdtempSync(join('/tmp/opencode', 'bot-runtime-'))
  } });
  expect(projectResponse.status()).toBe(201);
  const project = (await projectResponse.json()).id as string;
  const makeBot = async (name: string, model: string) => {
    const response = await page.request.post(`/api/projects/${project}/agents`, { headers, data: {
      name, displayName: '原来的名字', color: 'rose', description: '原来的职责', reuse: 'per-trace',
      agentId: 'pi', model, options: { thinking: 'high' }
    } });
    expect(response.status(), await response.text()).toBe(201);
    return (await response.json()).id as string;
  };
  const bot = await makeBot(`runtime${width}`, 'shared/model');
  const unknown = await makeBot(`unknown${width}`, 'old/unknown');
  const writes: string[] = [];
  page.on('request', request => {
    if (request.method() === 'PATCH' && new URL(request.url()).pathname === `/api/bots/${bot}`) writes.push(request.method());
  });
  await openIdentity(page, project, bot);
  const model = page.getByTestId('bot-model-select').getByRole('button', { name: /^模型：/ });
  await page.getByTestId('bot-more').click();
  await expect(model).toContainText('shared/model');
  await page.locator('[data-testid="bot-runtime"][data-runtime="pi"]').click();
  await expect(model).toContainText('shared/model');
  await expect(page.getByTestId('bot-option-key')).toHaveValue('thinking');
  await page.locator('[data-testid="bot-runtime"][data-runtime="grok"]').click();
  await expect(model).toContainText('默认模型（留空）');
  await expect(page.getByTestId('bot-option-key')).toHaveCount(0);
  await expect(page.getByTestId('bot-description')).toHaveValue('原来的职责');
  await expect(page.getByTestId('bot-reuse')).toHaveValue('per-trace');
  expect(writes).toEqual([]);
  expect(await (await page.request.get(`/api/bots/${bot}`)).json()).toMatchObject({ agentId: 'pi', model: 'shared/model', options: { thinking: 'high' } });
  // 同名模型确实属于新运行时的清单：必须由用户重新选择。
  await model.click();
  const picker = page.getByRole('dialog', { name: '选择模型' });
  await picker.getByRole('combobox').fill('shared/model');
  await picker.getByRole('option', { name: 'shared/model', exact: true }).click();
  await expect(model).toContainText('shared/model');
  await page.getByTestId('bot-save').click();
  await expect(page.getByTestId('bot-form')).toHaveCount(0);
  const reread = await (await page.request.get(`/api/bots/${bot}`)).json();
  expect(reread).toMatchObject({ agentId: 'grok', model: 'shared/model', displayName: '原来的名字', color: 'rose', description: '原来的职责', reuse: 'per-trace' });
  expect(reread.options ?? {}).toEqual({});
  const config = await (await page.request.get(`/api/projects/${project}/messaging`)).json();
  expect(config.roles.find((role: { id: string }) => role.id === bot)).toMatchObject({ agentId: 'grok', model: 'shared/model' });

  // 清单外的老值不因为打开编辑器或选择同一运行时而消失，实际切换后才重置。
  await openIdentity(page, project, unknown);
  await expect(model).toContainText('old/unknown');
  await page.locator('[data-testid="bot-runtime"][data-runtime="pi"]').click();
  await expect(model).toContainText('old/unknown');
  await page.getByTestId('bot-save').click();
  await expect(page.getByTestId('bot-form')).toHaveCount(0);
  expect(await (await page.request.get(`/api/bots/${unknown}`)).json()).toMatchObject({ model: 'old/unknown', options: { thinking: 'high' } });
  await openIdentity(page, project, unknown);
  await page.locator('[data-testid="bot-runtime"][data-runtime="grok"]').click();
  await expect(model).toContainText('默认模型（留空）');
  await page.getByTestId('bot-save').click();
  await expect(page.getByTestId('bot-form')).toHaveCount(0);
  const defaultBot = await (await page.request.get(`/api/bots/${unknown}`)).json();
  expect(defaultBot).toMatchObject({ agentId: 'grok', model: '', description: '原来的职责', reuse: 'per-trace' });
  expect(defaultBot.options ?? {}).toEqual({});
  const roles = (await (await page.request.get(`/api/projects/${project}/messaging`)).json()).roles;
  expect(roles.find((role: { id: string }) => role.id === unknown)).toMatchObject({ agentId: 'grok', model: '' });
  expect(roles.find((role: { id: string }) => role.id === unknown).options ?? {}).toEqual({});
  await openIdentity(page, project, unknown);
  await model.click();
  await picker.getByRole('combobox').fill('grok/new');
  await picker.getByRole('option', { name: 'grok/new', exact: true }).click();
  await page.getByTestId('bot-save').click();
  await expect(page.getByTestId('bot-form')).toHaveCount(0);
  expect(await (await page.request.get(`/api/bots/${unknown}`)).json()).toMatchObject({ agentId: 'grok', model: 'grok/new' });
});
