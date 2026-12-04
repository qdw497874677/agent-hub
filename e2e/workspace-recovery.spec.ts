import { spawnSync, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, test, type Page, type TestInfo } from '@playwright/test';
import { readHubLog, reservePort, spawnHub, stop } from '../apps/server/src/test-support/spawn.ts';
import { e2eWorkerPath } from './isolation.ts';
import { FAKE_AGENT_ID } from './fake-worker.ts';
import { TEST_EMAIL } from './login.ts';
import { openDevelopmentServices } from './service-workbench.ts';

type Group = { workspaceId: string | null; services: { id: string | null; port: number; openable: boolean }[] };
type Detail = { state: string; groups: Group[] };

async function fixture(page: Page, info: TestInfo, enabled: boolean) {
  const root = mkdtempSync(join(tmpdir(), 'development-services-'));
  const home = join(root, 'home');
  mkdirSync(home);
  const port = await reservePort();
  const legacyPort = await reservePort();
  let developmentPort = await reservePort();
  while (developmentPort === legacyPort || developmentPort === port) developmentPort = await reservePort();
  const origin = `http://127.0.0.1:${port}`;
  const log = join(root, 'hub.log');
  const account = join(root, 'account');
  const children: ChildProcess[] = [];
  const hub = spawnHub(process.execPath, ['apps/server/src/main.ts'], { logFile: log, env: {
    PATH: process.env.PATH, HOME: home, TMPDIR: root, HUB_HOST: '127.0.0.1', HUB_PORT: String(port),
    HUB_PUBLIC_URL: origin, HUB_DATA_DIR: join(root, 'data'), HUB_TEST_ACCOUNT_FILE: account,
    HUB_SPAWN_WORKER: '0', HUB_PREVIEW_PORTS: String(legacyPort), HUB_PREVIEW_AUTO: '0',
    ...(enabled ? { HUB_DEVELOPMENT_PREVIEW_PORTS: String(developmentPort) } : {})
  } });
  const api = async <T>(pathname: string, options: { method?: string; data?: unknown; status?: number } = {}) => {
    const csrf = (await page.context().cookies(origin)).find((cookie) => cookie.name === 'hub_csrf')?.value ?? '';
    const response = await page.request.fetch(`${origin}${pathname}`, { method: options.method ?? 'GET', headers: { origin, 'x-hub-csrf': csrf }, ...(options.data === undefined ? {} : { data: options.data }) });
    expect(response.status(), `${options.method ?? 'GET'} ${pathname}: ${await response.text()}`).toBe(options.status ?? 200);
    return await response.json() as T;
  };
  const cleanup = async () => {
    for (const child of children.reverse()) await stop(child);
    await stop(hub);
    if (info.status !== info.expectedStatus) {
      await info.attach('development-services-hub.log', { body: readHubLog(log), contentType: 'text/plain' });
      for (const name of ['worker-a.log', 'worker-b.log']) await info.attach(name, { body: readHubLog(join(root, name)), contentType: 'text/plain' });
    }
    rmSync(root, { recursive: true, force: true });
  };
  try {
    await expect.poll(async () => (await fetch(`${origin}/api/health`).catch(() => null))?.status ?? hub.exitCode).toBe(200);
    await api('/api/auth/login', { method: 'POST', data: { email: TEST_EMAIL, password: readFileSync(account, 'utf8').trim() } });
    async function worker(name: string) {
      const { code } = await api<{ code: string }>('/api/workers/pairing', { method: 'POST', data: {} });
      const hubUrl = `${origin.replace(/^http/, 'ws')}/worker`;
      const label = `fixture-${name}`;
      const enrolled = spawnSync(process.execPath, ['apps/worker/src/enroll.ts'], { env: { PATH: e2eWorkerPath(), HUB_URL: hubUrl, HUB_PAIR: code, WORKER_LABEL: label }, encoding: 'utf8' });
      if (enrolled.status !== 0) throw new Error(`enroll ${name}: ${enrolled.stderr || enrolled.stdout}`);
      const [id, credential] = enrolled.stdout.trim().split('\n');
      if (!id || !credential) throw new Error(`enroll ${name}: missing id or credential`);
      const state = join(root, `worker-${name}`);
      mkdirSync(state);
      const child = spawnHub(process.execPath, ['apps/worker/src/main.ts'], { logFile: join(root, `worker-${name}.log`), env: {
        PATH: e2eWorkerPath(), HOME: state, HUB_URL: hubUrl, HUB_WORKER_CREDENTIAL: credential,
        WORKER_ID: id, WORKER_ORIGIN: 'remote', WORKER_LABEL: label, WORKER_ROOTS: root,
        WORKER_STATE_DIR: state, WORKER_RUNTIMES_DIR: join(state, 'runtimes'), WORKER_MODEL_CHECK: '0',
        ACP_AGENTS: JSON.stringify([{ id: FAKE_AGENT_ID, label: '假 ACP', command: process.execPath, args: [resolve('packages/adapters/acp/test-fixtures/fake-agent.mjs')], listModelsArgs: [resolve('packages/adapters/acp/test-fixtures/fake-agent.mjs'), '--models'] }])
      } });
      children.push(child);
      await expect.poll(async () => (await api<Array<{ workerId?: string; id?: string; state: string }>>('/api/workers')).find((w) => (w.workerId ?? w.id) === id)?.state, { message: `worker ${name} online: ${readHubLog(join(root, `worker-${name}.log`))}` }).toBe('online');
      return id;
    }
    const a = await worker('a');
    const b = await worker('b');
    const project = await api<{ id: string }>('/api/projects', { method: 'POST', status: 201, data: { name: '开发服务测试' } });
    const workspace = async (workerId: string, path: string) => api<{ id: string }>(`/api/projects/${project.id}/workspaces`, { method: 'POST', status: 201, data: { kind: 'long_lived', mode: 'link', workerId, path } });
    const pathA = join(root, 'current');
    const pathNested = join(root, 'sibling');
    const pathB = join(root, 'other');
    mkdirSync(pathA);
    mkdirSync(pathNested);
    mkdirSync(pathB);
    const current = await workspace(a, pathA);
    const nested = await workspace(a, pathNested);
    const other = await workspace(b, pathB);
    const task = await api<{ id: string }>('/api/tasks', { method: 'POST', status: 201, data: { projectId: project.id, title: '开发服务会话' } });
    const session = await api<{ id: string }>('/api/sessions/derive', { method: 'POST', status: 201, data: { taskId: task.id, workerId: a, workspaceId: current.id, agentId: FAKE_AGENT_ID, model: '' } });
    async function listener(cwd: string, text: string, fixedPort?: number) {
      const listenPort = fixedPort ?? await reservePort();
      const child = spawnHub(process.execPath, ['-e', `require('node:http').createServer((req,res)=>{res.writeHead(200,{'content-type':'text/html; charset=utf-8'});res.end(${JSON.stringify(text)})}).listen(${listenPort},'127.0.0.1')`], { cwd, logFile: join(root, `listener-${listenPort}.log`) });
      children.push(child);
      await expect.poll(async () => (await fetch(`http://127.0.0.1:${listenPort}`).catch(() => null))?.status ?? child.exitCode).toBe(200);
      return { port: listenPort, stop: () => stop(child) };
    }
    return { root, origin, api, a, b, project, session, current, nested, other, pathA, pathNested, pathB, listener, cleanup };
  } catch (error) {
    const logs = `Hub: ${readHubLog(log)}\nWorker a: ${readHubLog(join(root, 'worker-a.log'))}\nWorker b: ${readHubLog(join(root, 'worker-b.log'))}`;
    await cleanup();
    throw new Error(`fixture failed: ${logs}`, { cause: error });
  }
}

for (const width of [1440, 390]) {
  test.describe(`recovery ${width}px`, () => {
    test.use({ viewport: { width, height: 844 }, isMobile: width < 640, hasTouch: width < 640 });
    test('service checks can recover without launching', async ({ page }, info) => {
      const world = await fixture(page, info, true);
      try {
        const listener = await world.listener(world.pathA, 'recovery fixture');
        const detail = () => world.api<Detail>(`/api/development-services/workers/${world.a}`);
        await expect.poll(async () => (await detail()).groups.find(g => g.workspaceId === world.current.id)?.services.map(s => s.port) ?? []).toEqual([listener.port]);
        const service = (await detail()).groups.find(g => g.workspaceId === world.current.id)!.services[0]!;
        let checks = 0; let opens = 0;
        let releaseOld: (() => void) | undefined;
        let oldFinished = false;
        const identity = `**/api/development-services/services/${encodeURIComponent(service.id!)}`;
        await page.route(identity, async route => {
          checks++;
          if (checks === 1) await route.abort('failed');
          else if (checks === 2) await route.fulfill({ status: 403, contentType: 'application/json', body: '{}' });
          else if (checks === 4) {
            await new Promise<void>(resolve => { releaseOld = resolve; });
            await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ service: { id: 'wrong', workerId: 'wrong', workspaceId: 'wrong', openable: true } }) });
            oldFinished = true;
          } else await route.continue();
        });
        page.on('request', request => { if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/development-services/open') opens++; });
        await page.goto(`${world.origin}/#/p/${world.project.id}/focus/${world.session.id}`);
        const panel = await openDevelopmentServices(page);
        await panel.getByTestId('development-services-current').getByTestId('development-service-view-tab').click();
        const card = page.getByTestId('workspace-resource-view').getByTestId('workspace-web-document');
        await expect(card.getByTestId('workspace-web-service-retry')).toBeVisible();
        await card.getByTestId('workspace-web-service-retry').click();
        await expect.poll(() => checks).toBe(2);
        await expect(card.getByTestId('workspace-web-service-retry')).toBeVisible();
        await page.evaluate(() => window.dispatchEvent(new Event('online')));
        await expect(card.getByTestId('workspace-web-service-open')).toBeEnabled();
        expect(checks).toBe(3);
        expect(opens).toBe(0);
        await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
        await expect.poll(() => checks).toBe(4);
        await page.evaluate(() => window.dispatchEvent(new Event('online')));
        await expect.poll(() => checks).toBe(5);
        await expect(card.getByTestId('workspace-web-service-open')).toBeEnabled();
        releaseOld?.();
        await expect.poll(() => oldFinished).toBe(true);
        await expect(card.getByTestId('workspace-web-service-open')).toBeEnabled();
        expect(opens).toBe(0);
        const popupPromise = page.waitForEvent('popup');
        await card.getByTestId('workspace-web-service-open').click();
        const popup = await popupPromise;
        await expect(popup.getByText('recovery fixture')).toBeVisible();
        expect(opens).toBe(1);
        await popup.close();
      } finally { await world.cleanup(); }
    });
  });
}

for (const width of [1440, 390]) {
  test(`repository remote change preserves draft ${width}px`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 844 });
    const world = await fixture(page, info, true);
    try {
      await world.api(`/api/projects/${world.project.id}`, { method: 'PATCH', data: { repos: [{ name: 'api', url: 'https://example.com/api.git', defaultBranch: 'main' }] } });
      await page.goto(`${world.origin}/#/p/${world.project.id}`);
      if (width < 640) {
        await page.getByRole('button', { name: '打开侧栏' }).click();
        await page.getByTestId('nav-sheet').getByRole('button', { name: '项目设置' }).click();
        await page.getByRole('button', { name: '返回设置目录' }).click();
      } else {
        await page.getByTestId('project-sidebar').getByRole('button', { name: '项目设置' }).click();
      }
      await page.getByRole('link', { name: '代码与工作目录', exact: true }).click();
      const settings = page.getByTestId('project-repos');
      await expect(settings.getByTestId('repo-name')).toHaveValue('api');
      await settings.getByTestId('repo-name').fill('local-draft');
      await settings.getByTestId('repo-token').fill('private-draft');
      await world.api(`/api/projects/${world.project.id}`, { method: 'PATCH', data: { repos: [{ name: 'remote', url: 'https://example.com/remote.git', defaultBranch: 'main' }] } });
      await page.evaluate(() => window.dispatchEvent(new Event('visibilitychange')));
      await expect(settings.getByTestId('repos-conflict')).toBeVisible();
      await expect(settings.getByTestId('repo-name')).toHaveValue('local-draft');
      await expect(settings.getByTestId('repo-token')).toHaveValue('private-draft');
      await expect(settings.getByTestId('repos-save')).toBeDisabled();
      await settings.getByTestId('repos-reload').click();
      await expect(settings.getByTestId('repo-name')).toHaveValue('remote');
      await expect(settings.getByTestId('repo-token')).toHaveValue('');
      await expect(settings.getByTestId('repos-conflict')).toHaveCount(0);
    } finally { await world.cleanup(); }
  });
}
