import { spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, test, type Page, type TestInfo } from '@playwright/test';
import { readHubLog, reservePort, spawnHub, stop } from '../apps/server/src/test-support/spawn.ts';
import { e2eWorkerPath } from './isolation.ts';
import { FAKE_AGENT_ID } from './fake-worker.ts';
import { TEST_EMAIL } from './login.ts';
import { openDevelopmentServices } from './service-workbench.ts';
import { draftText, expectDraft } from './composer-draft.ts';
import { developmentBrowserProxy } from './development-browser-proxy.ts';

type Group = { workspaceId: string | null; services: { id: string | null; port: number; openable: boolean }[] };
type Detail = { state: string; groups: Group[] };

async function fixture(page: Page, info: TestInfo, enabled: boolean, embeddedBrowser: false | 'bundled' | 'disabled' | 'missing' | 'remote' = false) {
  const root = mkdtempSync(join(tmpdir(), 'development-services-'));
  const home = join(root, 'home');
  mkdirSync(home);
  const port = await reservePort();
  const legacyPort = await reservePort();
  let developmentPort = await reservePort();
  while (developmentPort === legacyPort || developmentPort === port) developmentPort = await reservePort();
  const directOrigin = `http://127.0.0.1:${port}`;
  const remote = embeddedBrowser === 'remote';
  const proxy = remote ? await developmentBrowserProxy(root, port, await reservePort()) : undefined;
  const origin = proxy?.origin ?? directOrigin;
  const log = join(root, 'hub.log');
  const account = join(root, 'account');
  const children: ChildProcess[] = [];
  const hubEnv: NodeJS.ProcessEnv = {
    PATH: process.env.PATH, HOME: home, TMPDIR: root, HUB_HOST: '127.0.0.1', HUB_PORT: String(port),
    HUB_PUBLIC_URL: origin, HUB_DATA_DIR: join(root, 'data'), HUB_TEST_ACCOUNT_FILE: account,
    HUB_SPAWN_WORKER: embeddedBrowser && !remote ? '1' : '0', HUB_PREVIEW_PORTS: String(legacyPort), HUB_PREVIEW_AUTO: '0',
    ...(proxy ? { HUB_DEVELOPMENT_BROWSER_ORIGIN: proxy.origin, HUB_DEVELOPMENT_BROWSER_PROXY_PROOF: proxy.proof } : {}),
    ...(embeddedBrowser && !remote ? {
      ...(embeddedBrowser === 'missing' ? { HUB_T3_BROWSER_BUILD_DIR: join(root, 'no-such-installation'), HUB_T3_BROWSER_MANIFEST_SHA256: '0'.repeat(64) } : {}),
      ...(embeddedBrowser === 'disabled' ? { HUB_T3_BROWSER: '0' } : {}),
      WORKER_ID: 'fixture-embedded-browser', WORKER_ROOTS: root, WORKER_MODEL_CHECK: '0',
      WORKER_STATE_DIR: join(home, 'state'), WORKER_RUNTIMES_DIR: join(home, 'runtimes'),
      ACP_AGENTS: JSON.stringify([{ id: FAKE_AGENT_ID, label: '假 ACP', command: process.execPath, args: [resolve('packages/adapters/acp/test-fixtures/fake-agent.mjs')], listModelsArgs: [resolve('packages/adapters/acp/test-fixtures/fake-agent.mjs'), '--models'] }]),
    } : {}),
    ...(enabled ? { HUB_DEVELOPMENT_PREVIEW_PORTS: String(developmentPort) } : {})
  };
  const startHub = () => spawnHub(process.execPath, ['apps/server/src/main.ts'], { logFile: log, env: hubEnv });
  let hub = startHub();
  const api = async <T>(pathname: string, options: { method?: string; data?: unknown; status?: number } = {}) => {
    const csrf = (await page.context().cookies(origin)).find((cookie) => cookie.name === 'hub_csrf')?.value ?? '';
    const response = await page.request.fetch(`${origin}${pathname}`, { method: options.method ?? 'GET', headers: { origin, 'x-hub-csrf': csrf }, ...(options.data === undefined ? {} : { data: options.data }) });
    expect(response.status(), `${options.method ?? 'GET'} ${pathname}: ${await response.text()}`).toBe(options.status ?? 200);
    return await response.json() as T;
  };
  const cleanup = async () => {
    for (const child of children.reverse()) await stop(child);
    await stop(hub);
    await proxy?.close();
    if (info.status !== info.expectedStatus) {
      await info.attach('development-services-hub.log', { body: readHubLog(log), contentType: 'text/plain' });
      for (const name of ['worker-a.log', 'worker-b.log']) await info.attach(name, { body: readHubLog(join(root, name)), contentType: 'text/plain' });
    }
    rmSync(root, { recursive: true, force: true });
  };
  try {
    await expect.poll(async () => (await fetch(`${directOrigin}/api/health`).catch(() => null))?.status ?? hub.exitCode).toBe(200);
    await api('/api/auth/login', { method: 'POST', data: { email: TEST_EMAIL, password: readFileSync(account, 'utf8').trim() } });
    const user = (await api<{ user: { id: string } }>('/api/auth/state')).user;
    async function worker(name: string) {
      const { code } = await api<{ code: string }>('/api/workers/pairing', { method: 'POST', data: {} });
      const hubUrl = `${directOrigin.replace(/^http/, 'ws')}/worker`;
      const label = `fixture-${name}`;
      const enrolled = spawnSync(process.execPath, ['apps/worker/src/enroll.ts'], { env: { PATH: e2eWorkerPath(), HUB_URL: hubUrl, HUB_PAIR: code, WORKER_LABEL: label }, encoding: 'utf8' });
      if (enrolled.status !== 0) throw new Error(`enroll ${name}: ${enrolled.stderr || enrolled.stdout}`);
      const [id, credential] = enrolled.stdout.trim().split('\n');
      if (!id || !credential) throw new Error(`enroll ${name}: missing id or credential`);
      const state = join(root, `worker-${name}`);
      mkdirSync(state);
      const workerUrl = proxy ? `${proxy.origin.replace(/^https/, 'wss')}/worker` : hubUrl;
      const child = spawnHub(process.execPath, ['apps/worker/src/main.ts'], { logFile: join(root, `worker-${name}.log`), env: {
        PATH: e2eWorkerPath(), HOME: state, HUB_URL: workerUrl, HUB_WORKER_CREDENTIAL: credential,
        ...(proxy ? { NODE_EXTRA_CA_CERTS: proxy.cert } : {}),
        WORKER_ID: id, WORKER_ORIGIN: 'remote', WORKER_LABEL: label, WORKER_ROOTS: root,
        WORKER_STATE_DIR: state, WORKER_RUNTIMES_DIR: join(state, 'runtimes'), WORKER_MODEL_CHECK: '0',
        ACP_AGENTS: JSON.stringify([{ id: FAKE_AGENT_ID, label: '假 ACP', command: process.execPath, args: [resolve('packages/adapters/acp/test-fixtures/fake-agent.mjs')], listModelsArgs: [resolve('packages/adapters/acp/test-fixtures/fake-agent.mjs'), '--models'] }])
      } });
      children.push(child);
      await expect.poll(async () => (await api<Array<{ workerId?: string; id?: string; state: string }>>('/api/workers')).find((w) => (w.workerId ?? w.id) === id)?.state, { message: `worker ${name} online: ${readHubLog(join(root, `worker-${name}.log`))}` }).toBe('online');
      return id;
    }
    const a = embeddedBrowser && !remote ? 'fixture-embedded-browser' : await worker('a');
    if (embeddedBrowser && !remote) await expect.poll(async () => (await api<Array<{ workerId: string; state: string }>>('/api/workers')).find((w) => w.workerId === a)?.state).toBe('online');
    const b = await worker('b');
    if (remote) {
      expect(user.id).toBeTruthy();
      expect(a).not.toBe(b);
      await stop(hub);
      hubEnv.HUB_DEVELOPMENT_BROWSER_GRANTS = JSON.stringify([{ userId: user.id, workerId: a }]);
      hub = startHub();
      await expect.poll(async () => (await fetch(`${directOrigin}/api/health`).catch(() => null))?.status ?? hub.exitCode).toBe(200);
      // The trusted browser-login proof is signed with this Hub process's key.
      await api('/api/auth/login', { method: 'POST', data: { email: TEST_EMAIL, password: readFileSync(account, 'utf8').trim() } });
      await expect.poll(async () => (await api<Array<{ workerId: string; state: string }>>('/api/workers')).find(w => w.workerId === a)?.state).toBe('online');
      await expect.poll(async () => (await api<Array<{ workerId: string; state: string }>>('/api/workers')).find(w => w.workerId === b)?.state).toBe('online');
      expect(proxy!.upgrades('/worker')).toBeGreaterThanOrEqual(2);
    }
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
    return { root, origin, api, a, b, project, session, current, nested, other, pathA, pathNested, pathB, listener, children, proxy, cleanup };
  } catch (error) {
    const logs = `Hub: ${readHubLog(log)}\nWorker a: ${readHubLog(join(root, 'worker-a.log'))}\nWorker b: ${readHubLog(join(root, 'worker-b.log'))}`;
    await cleanup();
    throw new Error(`fixture failed: ${logs}`, { cause: error });
  }
}

// No production browser installation or external site is used. The opt-in gate requires
// the pinned Linux build; if requested but unavailable, absence of a real frame FAILS.
for (const mode of ['bundled', 'remote'] as const) for (const width of [390, 1280]) {
  test.describe(`Worker 真实浏览器 ${mode} ${width}px`, () => {
    test.use({ viewport: { width, height: 844 }, hasTouch: width === 390, isMobile: width === 390 });
    if (mode === 'remote') test.use({ ignoreHTTPSErrors: true });
    test('从聊天本机链接打开原版画面 → 人工点击 → 开发服务回执 → 返回会话', async ({ page }, info) => {
      test.skip(process.platform !== 'linux' || process.getuid?.() === 0 || !existsSync('/usr/bin/chromium') || !existsSync('/usr/bin/bwrap'), '需要带 Chromium 和 bwrap 的非 root Linux 测试机');
      test.setTimeout(120_000);
      const world = await fixture(page, info, false, mode);
      try {
        const servicePort = await reservePort();
        const mark = join(world.root, 'clicked');
        const typed = join(world.root, 'typed');
        const wrongTarget = join(world.root, 'wrong-target');
        const html = `<!doctype html><meta name="viewport" content="width=device-width"><style>*{margin:0}button{width:100vw;height:100vh;background:#24885c;color:white;font:24px sans-serif}input{position:absolute;left:10%;top:40%;width:80%;height:20%;box-sizing:border-box;font:24px sans-serif}</style>
          <button>测试服务</button><input hidden aria-label="输入测试" placeholder="输入测试"><script>
          const btn=document.querySelector('button'), field=document.querySelector('input');
          btn.onclick=()=>{if(btn.disabled)return;btn.disabled=true;fetch('/clicked',{method:'POST'});btn.style.background='#814ab5';btn.textContent='已点击';field.hidden=false;field.focus()};
          field.onkeydown=e=>{if(e.key==='Enter')fetch('/typed',{method:'POST',body:field.value})};
          </script>`;
        const service = spawnHub(process.execPath, ['-e', `
          require('node:http').createServer((req,res)=>{
            if(req.method==='POST' && req.url==='/clicked'){
              require('node:fs').appendFileSync(${JSON.stringify(mark)}, '1');res.writeHead(204);res.end();
            }else if(req.method==='POST' && req.url==='/typed'){
              let text='';req.setEncoding('utf8');req.on('data',chunk=>{text=(text+chunk).slice(0,100)});
              req.on('end',()=>{require('node:fs').appendFileSync(${JSON.stringify(typed)}, text+'\\n');res.writeHead(204);res.end()});
            }else{res.writeHead(200,{'Content-Type':'text/html;charset=utf-8'});res.end(${JSON.stringify(html)})}
          }).listen(${servicePort},'127.0.0.1');`], { cwd: world.pathA, logFile: join(world.root, 'embedded-service.log') });
        world.children.push(service);
        const otherPort = await reservePort();
        if (mode === 'remote') {
          const otherService = spawnHub(process.execPath, ['-e', `require('node:http').createServer((req,res)=>{require('node:fs').appendFileSync(${JSON.stringify(wrongTarget)}, req.method+' '+req.url+'\\n');res.end('wrong target')}).listen(${otherPort},'127.0.0.1')`], { cwd: world.pathB, logFile: join(world.root, 'other-browser-service.log') });
          world.children.push(otherService);
          await expect.poll(async () => (await world.api<Detail>(`/api/development-services/workers/${world.b}`)).groups.find(g => g.workspaceId === world.other.id)?.services.some(s => s.port === otherPort && s.id)).toBe(true);
          const otherId = (await world.api<Detail>(`/api/development-services/workers/${world.b}`)).groups.find(g => g.workspaceId === world.other.id)!.services.find(s => s.port === otherPort)!.id!;
          const ungranted = await world.api<{ service: { workerId: string; browserAvailable?: boolean } }>(`/api/development-services/services/${encodeURIComponent(otherId)}`);
          expect(ungranted.service.workerId).toBe(world.b);
          expect(ungranted.service.browserAvailable).not.toBe(true);
          expect(existsSync(wrongTarget)).toBe(false);
        }
        await page.goto(`${world.origin}/#/p/${world.project.id}/focus/${world.session.id}`);
        const composer = page.getByRole('textbox', { name: '发送消息' });
        const sibling = await world.listener(world.pathNested, '其他工作目录的服务');
        await composer.fill(`please-test-chat-services:${servicePort},${sibling.port}`);
        await page.getByRole('button', { name: '发送', exact: true }).click();
        const log = page.getByRole('log', { name: '会话记录' });
        const frontend = log.getByRole('button', { name: `http://localhost:${servicePort}`, exact: true });
        const backend = log.getByRole('button', { name: `http://127.0.0.1:${sibling.port}`, exact: true });
        await expect(log).toContainText(`前端 http://localhost:${servicePort}，后端http://127.0.0.1:${sibling.port}）。请检查这两个服务。`);
        await expect(frontend).toBeVisible();
        await expect(backend).toBeVisible();
        // Plain agent output with Chinese punctuation, not a link injected in the DOM.
        await expect(log.locator('a[href^="http://localhost:"],a[href^="http://127.0.0.1:"]')).toHaveCount(0);
        await page.screenshot({ path: info.outputPath(`chat-links-${width}.png`) });
        await composer.fill('保留浏览器测试草稿');
        // Worker.online is not browser readiness: the bundled Worker must first
        // pass both its sandbox and packaged-host checks. Do not race discovery
        // against them, or accept a missing button as a successful installation.
        await expect.poll(async () => (await world.api<Detail>(`/api/development-services/workers/${world.a}`)).groups
          .find(g => g.workspaceId === world.current.id)?.services.some(s => s.port === servicePort && s.id)).toBe(true);
        const selected = (await world.api<Detail>(`/api/development-services/workers/${world.a}`)).groups
          .find((g) => g.workspaceId === world.current.id)?.services.find((s) => s.port === servicePort);
        expect(selected?.id).toBeTruthy();
        if (mode === 'remote') {
          const selectedService = await world.api<{ service: { workerId: string; workspaceId: string; openable: boolean } }>(`/api/development-services/services/${encodeURIComponent(selected!.id!)}`);
          expect(selectedService.service).toMatchObject({ workerId: world.a, workspaceId: world.current.id, openable: false });
        }
        await expect.poll(async () => (await world.api<{ service: { browserAvailable?: true } }>(
          `/api/development-services/services/${encodeURIComponent(selected!.id!)}`,
        )).service.browserAvailable === true, { timeout: 40_000, message: '真实 Worker 必须为该已登记服务报告浏览器可用' }).toBe(true);
        let streamConnections = 0, creates = 0;
        let popups = 0;
        page.on('popup', () => { popups++; });
        page.on('request', (req) => { if (req.method() === 'POST' && new URL(req.url()).pathname === '/api/development-services/browser-tabs') creates++; });
        page.on('websocket', (ws) => { if (new URL(ws.url()).pathname.endsWith('/stream/ws')) streamConnections++; });
        if (width === 390) await backend.tap(); else await backend.click();
        await expect(log.getByRole('status').filter({ hasText: '当前工作目录没有发现此端口的开发服务' })).toBeVisible();
        await expect(page.getByTestId('workspace-resource-view')).toHaveCount(0);
        expect(creates).toBe(0);
        if (width === 390) await frontend.tap(); else await frontend.click();
        const viewer = page.getByTestId('workspace-browser-viewer');
        await expect(viewer.getByRole('status').filter({ hasText: /^页面已连接$/ })).toBeVisible({ timeout: 30_000 });
        const canvas = viewer.locator('canvas').first();
        const keyboard = viewer.getByRole('textbox', { name: '浏览器页面' });
        const expectControl = async () => {
          await expect(viewer.getByRole('status').filter({ hasText: /^你正在控制$/ })).toBeVisible();
          await expect(keyboard).toBeEnabled();
        };
        const center = () => canvas.evaluate((c: HTMLCanvasElement) => Array.from(c.getContext('2d')!.getImageData(Math.floor(c.width / 4), Math.floor(c.height / 4), 1, 1).data).slice(0, 3));
        await expect.poll(async () => { const [, green, blue] = await center(); return green! > blue! + 20; }).toBe(true);
        expect(existsSync(mark)).toBe(false);
        await expectControl();
        if (width === 390) await canvas.tap(); else await canvas.click();
        await expect.poll(() => existsSync(mark) && readFileSync(mark, 'utf8')).toBe('1');
        await expect.poll(async () => { const [, green, blue] = await center(); return blue! > green! + 40; }).toBe(true);
        const focusField = async () => {
          // The input occupies the center of the real target page after the
          // button click. A touch must probe an editable point to focus the
          // viewer's keyboard bridge; focusing that bridge directly is not a tap.
          if (width === 390) await canvas.tap(); else await canvas.click();
          await expect(keyboard).toBeFocused();
        };
        if (width === 1280 || mode === 'remote') {
          await focusField();
          await page.keyboard.type('workbench123', { delay: 35 });
          await page.keyboard.press('Enter');
          await expect.poll(() => existsSync(typed) && readFileSync(typed, 'utf8')).toBe('workbench123\n');
        }
        expect(streamConnections).toBe(1);
        expect(creates).toBe(1);
        if (mode === 'remote') {
          expect(existsSync(wrongTarget)).toBe(false);
          expect(world.proxy!.upgrades('/worker/browser-stream')).toBeGreaterThanOrEqual(1);
          // Drop only the viewer transport, not the Worker or service. Input
          // during the outage must never be replayed to this same live page.
          world.proxy!.disconnectStreams();
          await expect(viewer.getByRole('status').filter({ hasText: /^正在重新连接，等待新画面…$/ })).toBeVisible();
          if (width === 390) await canvas.tap({ force: true }); else await canvas.click({ force: true });
          await page.keyboard.type('must-not-replay');
          await page.keyboard.press('Enter');
          world.proxy!.allowStreams();
          await expect(viewer.getByRole('status').filter({ hasText: /^页面已连接$/ })).toBeVisible({ timeout: 30_000 });
          // A new acknowledged action fences any queued disconnected input.
          await expectControl();
          await focusField();
          await page.keyboard.type('afterreconnect');
          await page.keyboard.press('Enter');
          await expect.poll(() => readFileSync(typed, 'utf8')).toBe('workbench123\nworkbench123afterreconnect\n');
          expect(readFileSync(mark, 'utf8')).toBe('1');
          expect(existsSync(wrongTarget)).toBe(false);
          expect(creates).toBe(1);
          expect(popups).toBe(0);
        }
        await page.screenshot({ path: info.outputPath(`real-t3-viewer-${width}.png`) });
        const closed = page.waitForResponse((r) => r.request().method() === 'DELETE' && r.url().includes('/api/development-services/browser-tabs/') && r.status() === 204);
        await viewer.getByRole('button', { name: '返回来源' }).click(); await closed;
        await expect(page.getByTestId('workspace-web-service-view')).toBeVisible();
        await expect(page.getByTestId('workspace-web-service-open')).toBeDisabled();
        expect(creates).toBe(1);
        await page.getByTestId('workspace-resource-back').click();
        await expectDraft(composer, '保留浏览器测试草稿');
        expect(popups).toBe(0);
        expect(readFileSync(mark, 'utf8')).toBe('1');
        expect((await fetch(`http://127.0.0.1:${servicePort}`)).status).toBe(200);
      } finally { await world.cleanup(); }
    });
  });
}

for (const fallback of ['missing', 'disabled'] as const) test(`本机缺少可信浏览器或管理端关闭时，已有外开路径仍可使用 (${fallback})`, async ({ page }, info) => {
  const world = await fixture(page, info, true, fallback);
  try {
    const service = await world.listener(world.pathA, '缺少浏览器时的开发服务');
    await page.goto(`${world.origin}/#/p/${world.project.id}/focus/${world.session.id}`);
    const panel = await openDevelopmentServices(page);
    const group = panel.getByTestId('development-services-current').locator(`[data-workspace-id="${world.current.id}"]`);
    await expect(group).toContainText(`端口 ${service.port}`);
    await group.getByTestId('development-service-view-tab').click();
    const card = page.getByTestId('workspace-resource-view').getByTestId('workspace-web-document');
    await expect(card.getByTestId('workspace-web-service-open')).toBeEnabled();
    await expect(card.getByTestId('workspace-web-service-view')).toHaveCount(0);
    await expect(page.getByTestId('workspace-browser-viewer')).toHaveCount(0);
    const opened = page.waitForEvent('popup');
    await card.getByTestId('workspace-web-service-open').click();
    const popup = await opened;
    await expect(popup.getByText('缺少浏览器时的开发服务')).toBeVisible();
    await popup.close();
  } finally { await world.cleanup(); }
});

for (const width of [1440, 1280, 390, 320]) {
  test.describe(`开发服务 ${width}px`, () => {
    test.use({ viewport: { width, height: 844 }, hasTouch: width < 640, isMobile: width < 640 });
    test('当前目录优先，其他机器折叠；浏览与检查后只把复现信息带回草稿', async ({ page }, info) => {
      const world = await fixture(page, info, true);
      try {
        const { api, a, b, current, nested, other } = world;
        const first = await world.listener(world.pathA, '当前目录真实服务');
        const second = await world.listener(world.pathNested, '嵌套目录真实服务');
        const third = await world.listener(world.pathB, '另一机器真实服务');
        const detail = (worker: string) => api<Detail>(`/api/development-services/workers/${worker}`);
        const ports = (groups: Group[], id: string) => groups.find((g) => g.workspaceId === id)?.services.map((s) => s.port) ?? [];
        await expect.poll(async () => ports((await detail(a)).groups, current.id)).toEqual([first.port]);
        expect(ports((await detail(a)).groups, nested.id)).toEqual([second.port]);
        expect(ports((await detail(b)).groups, other.id)).toEqual([third.port]);
        expect((await detail(a)).groups.flatMap((g) => g.services.map((s) => s.port))).not.toContain(third.port);
        const selected = (await detail(a)).groups.find((g) => g.workspaceId === current.id)!.services[0]!;
        expect(selected.id).toBeTruthy();
        expect(selected.openable).toBe(true);
        await page.goto(`${world.origin}/#/p/${world.project.id}/focus/${world.session.id}`);
        await expect(page.getByTestId('focus-header')).toBeVisible();
        const composer = page.getByRole('textbox', { name: '发送消息' });
        await composer.fill('保留草稿');
        let promptWrites = 0;
        page.on('request', (request) => { if (request.method() === 'POST' && new URL(request.url()).pathname === `/api/sessions/${world.session.id}/prompt`) promptWrites++; });
        const panel = await openDevelopmentServices(page);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
        if (width === 1440) {
          await expect(page.getByRole('complementary', { name: '开发服务' })).toBeVisible();
          await expect(page.getByRole('log', { name: '会话记录' })).toBeInViewport();
          await expect(page.getByTestId('focus-header').getByRole('button', { name: '对话详情', exact: true })).toBeVisible();
          const thread = await page.getByRole('log', { name: '会话记录' }).boundingBox();
          const dock = await panel.boundingBox();
          expect(thread!.x + thread!.width).toBeLessThanOrEqual(dock!.x + 1);
        } else {
          await expect(page.getByRole('dialog', { name: '开发服务' })).toBeVisible();
        }
        await expect(page.getByTestId('session-tab-preview')).toHaveCount(0);
        await expect(page.getByTestId('session-more-tool-preview')).toHaveCount(0);
        const currentSection = panel.getByTestId('development-services-current');
        const otherSection = panel.getByTestId('development-services-other');
        const machineB = otherSection.locator(`[data-testid="development-services-worker"][data-worker-id="${b}"]`);
        const currentGroup = currentSection.locator(`[data-testid="development-services-group"][data-workspace-id="${current.id}"]`);
        const siblingGroup = otherSection.locator(`[data-testid="development-services-group"][data-workspace-id="${nested.id}"]`);
        await expect(currentGroup).toBeVisible();
        await expect(currentGroup).toContainText(`端口 ${first.port}`);
        await expect(siblingGroup).toBeHidden();
        await otherSection.locator('summary').click();
        await expect(siblingGroup).toContainText(`端口 ${second.port}`);
        await expect(machineB.getByTestId('development-services-worker-toggle')).toHaveAttribute('aria-expanded', 'false');
        await machineB.getByTestId('development-services-worker-toggle').click();
        await expect(machineB.getByTestId('development-services-group')).toContainText(`端口 ${third.port}`);
        await expect(currentGroup).toBeVisible();
        for (const group of [machineB, siblingGroup]) {
          await group.getByTestId('development-service-details').click();
          await expect(group.getByTestId('development-service-bring-to-chat')).toHaveCount(0);
          await group.getByTestId('development-service-details').click();
        }
        const popupPromise = page.waitForEvent('popup');
        await currentGroup.getByTestId('development-service-open').click();
        const popup = await popupPromise;
        await expect(popup.getByText('当前目录真实服务')).toBeVisible();
        expect(new URL(popup.url()).hostname).toMatch(/^dev-\d+\.localhost$/);
        expect(new URL(popup.url()).port).not.toBe(String(first.port));
        await popup.close();
        await currentGroup.getByTestId('development-service-details').click();
        const identityPath = `/api/development-services/services/${encodeURIComponent(selected.id!)}`;
        const checkResponse = page.waitForResponse((response) => new URL(response.url()).pathname === identityPath && response.request().method() === 'GET');
        await panel.getByTestId('development-service-check').click();
        expect((await checkResponse).status()).toBe(200);
        await expect(panel.getByTestId('development-service-check-result')).toContainText(/已确认|仍在监听/);
        await expect(panel.getByTestId('development-service-check-result')).toContainText('页面响应未检查');
        const feedbackPath = panel.getByTestId('development-service-feedback-path');
        const bring = panel.getByTestId('development-service-bring-to-chat');
        await feedbackPath.fill('https://outside.invalid/path');
        await expect(bring).toBeDisabled();
        await feedbackPath.fill('/examples/repro?token=DO_NOT_RETAIN#debug');
        await panel.getByTestId('development-service-feedback-note').fill('表单提交后的按钮没有恢复');
        if (process.env['E2E_SCREENSHOTS']) await page.screenshot({ path: join(process.env['E2E_SCREENSHOTS'], `development-service-check-${width}.png`) });
        await bring.click();
        await expectDraft(composer, /保留草稿[\s\S]*\[\[dev-service:ds_[^\]]+\]\][\s\S]*\/examples\/repro[\s\S]*表单提交后的按钮没有恢复/);
        expect(await draftText(composer)).toContain(`[[dev-service:${selected.id}]]`);
        expect(await draftText(composer)).not.toContain('DO_NOT_RETAIN');
        expect(await draftText(composer)).not.toContain('#debug');
        expect(promptWrites).toBe(0);
        await first.stop();
        const replacement = await world.listener(world.pathA, '替换后的服务不得使用旧标识', first.port);
        const stale = await page.request.post(`${world.origin}/api/development-services/open`, { headers: { origin: world.origin, 'x-hub-csrf': (await page.context().cookies(world.origin)).find((c) => c.name === 'hub_csrf')?.value ?? '' }, data: { id: selected.id } });
        expect(stale.status()).toBe(404);
        await replacement.stop();
      } finally { await world.cleanup(); }
    });
  });
}

test('未启用新监听端口时仍可发现服务但不能打开', async ({ page }, info) => {
  const world = await fixture(page, info, false);
  try {
    const service = await world.listener(world.pathA, '仅发现服务');
    const detail = () => world.api<Detail>(`/api/development-services/workers/${world.a}`);
    await expect.poll(async () => (await detail()).groups.find((g) => g.workspaceId === world.current.id)?.services.map((s) => s.port) ?? []).toEqual([service.port]);
    const discovered = (await detail()).groups.find((g) => g.workspaceId === world.current.id)!.services[0]!;
    expect(discovered.openable).toBe(false);
    expect(discovered.id).toBeTruthy();
    await page.goto(`${world.origin}/#/p/${world.project.id}/focus/${world.session.id}`);
    await openDevelopmentServices(page);
    const current = page.getByTestId('development-services-current');
    await expect(current).toContainText(`端口 ${service.port}`);
    await expect(current.getByTestId('development-service-open')).toHaveCount(0);
  } finally { await world.cleanup(); }
});

// Resource tabs use the real isolated Hub, Worker, ACP and listener fixture above.
for (const width of [1440, 390]) {
  test.describe(`网页标签 ${width}px`, () => {
    test.use({ viewport: { width, height: 844 }, hasTouch: width < 640, isMobile: width < 640 });

    test('普通链接与开发服务共用来源卡，只有主动外开才发起打开', async ({ page }, info) => {
      const world = await fixture(page, info, true);
      try {
        const listener = await world.listener(world.pathA, '网页标签真实开发服务');
        const detail = () => world.api<Detail>(`/api/development-services/workers/${world.a}`);
        await expect.poll(async () => (await detail()).groups.find((g) => g.workspaceId === world.current.id)?.services.map((s) => s.port) ?? []).toEqual([listener.port]);
        const service = (await detail()).groups.find((g) => g.workspaceId === world.current.id)!.services[0]!;
        expect(service.id).toBeTruthy();
        expect(service.openable).toBe(true);
        const requests: { method: string; path: string }[] = [];
        page.on('request', (request) => {
          const url = new URL(request.url());
          if (url.pathname.startsWith('/api/development-services/') || url.hostname === 'example.com') requests.push({ method: request.method(), path: url.hostname === 'example.com' ? 'external' : url.pathname });
        });
        const opens = () => requests.filter((r) => r.method === 'POST' && r.path === '/api/development-services/open').length;
        const identity = `/api/development-services/services/${encodeURIComponent(service.id!)}`;
        await page.goto(`${world.origin}/#/p/${world.project.id}/focus/${world.session.id}`);
        const composer = page.getByRole('textbox', { name: '发送消息' });
        await composer.fill('please-test-workspace-web-links');
        await page.getByRole('button', { name: '发送', exact: true }).click();
        const link = page.getByRole('link', { name: '普通网页', exact: true });
        await expect(link).toBeVisible();
        await link.click();
        const resource = page.getByTestId('workspace-resource-view');
        const card = resource.getByTestId('workspace-web-document');
        await expect(card).toBeVisible();
        await expect(card).toContainText('example.com');
        await expect(card).toContainText('不会加载网页正文');
        await expect(card.getByTestId('workspace-web-link-open')).toHaveAttribute('href', 'https://example.com/path?token=WORKSPACE_WEB_SECRET#fragment');
        expect(requests.filter((r) => r.path === 'external')).toHaveLength(0);
        expect(opens()).toBe(0);
        expect(await page.evaluate(() => JSON.stringify({ local: { ...localStorage }, session: { ...sessionStorage } }))).not.toContain('WORKSPACE_WEB_SECRET');
        await page.screenshot({ path: info.outputPath(`workspace-web-${width}.png`) });
        await page.getByTestId('workspace-resource-back').click();
        const panel = await openDevelopmentServices(page);
        const group = panel.getByTestId('development-services-current').locator(`[data-testid="development-services-group"][data-workspace-id="${world.current.id}"]`);
        await expect(group).toContainText(`端口 ${listener.port}`);
        const initialChecks = requests.filter((r) => r.method === 'GET' && r.path === identity).length;
        await group.getByTestId('development-service-view-tab').click();
        await expect(card).toBeVisible();
        await expect(card).toContainText('开发服务');
        await expect(card).toContainText('页面响应未检查');
        await expect(card).toContainText('不加载服务页面正文');
        await expect.poll(() => requests.filter((r) => r.method === 'GET' && r.path === identity).length).toBe(initialChecks + 1);
        expect(opens()).toBe(0);
        await page.screenshot({ path: info.outputPath(`workspace-service-${width}.png`) });
        const popupPromise = page.waitForEvent('popup');
        await card.getByTestId('workspace-web-service-open').click();
        const popup = await popupPromise;
        await expect(popup.getByText('网页标签真实开发服务')).toBeVisible();
        expect(opens()).toBe(1);
        expect(requests.filter((r) => r.method === 'GET' && r.path === identity)).toHaveLength(initialChecks + 2);
        const openedUrl = popup.url();
        await popup.close();
        const storage = await page.evaluate(() => JSON.stringify({ local: { ...localStorage }, session: { ...sessionStorage } }));
        expect(storage).not.toContain('WORKSPACE_WEB_SECRET');
        expect(storage).not.toContain(openedUrl);
        await page.getByTestId('workspace-resource-back').click();
        expect((await fetch(`http://127.0.0.1:${listener.port}`)).status).toBe(200);
        expect(opens()).toBe(1);

        // Reopen the existing card, then replace the listener at the same port.
        const again = await openDevelopmentServices(page);
        await again.getByTestId('development-services-current').getByTestId('development-service-view-tab').click();
        await expect(card.getByTestId('workspace-web-service-open')).toBeEnabled();
        await listener.stop();
        const replacement = await world.listener(world.pathA, '不得打开替代服务', listener.port);
        const stalePopupPromise = page.waitForEvent('popup');
        await card.getByTestId('workspace-web-service-open').click();
        const stalePopup = await stalePopupPromise;
        await expect(card).toContainText(/身份或打开权限已变化|打开结果未确认/);
        await expect.poll(() => stalePopup.isClosed()).toBe(true);
        expect(opens()).toBe(1);
        await page.getByTestId('workspace-resource-back').click();
        expect((await fetch(`http://127.0.0.1:${replacement.port}`)).status).toBe(200);
      } finally { await world.cleanup(); }
    });

    test('聊天跳到已登记的远端服务；读取失败可重试，无预览能力时不外开', async ({ page }, info) => {
      const world = await fixture(page, info, false);
      try {
        const listener = await world.listener(world.pathA, '不可外开的真实服务');
        const detail = () => world.api<Detail>(`/api/development-services/workers/${world.a}`);
        await expect.poll(async () => (await detail()).groups.find((g) => g.workspaceId === world.current.id)?.services.map((s) => s.port) ?? []).toEqual([listener.port]);
        const service = (await detail()).groups.find((g) => g.workspaceId === world.current.id)!.services[0]!;
        expect(service.id).toBeTruthy();
        expect(service.openable).toBe(false);
        const requests: { method: string; path: string }[] = [];
        page.on('request', (request) => { const path = new URL(request.url()).pathname; if (path.startsWith('/api/development-services/')) requests.push({ method: request.method(), path }); });
        await page.goto(`${world.origin}/#/p/${world.project.id}/focus/${world.session.id}`);
        await world.api(`/api/sessions/${world.session.id}/prompt`, { method: 'POST', status: 202, data: { text: `please-test-chat-services:${listener.port},3002` } });
        const link = page.getByRole('log', { name: '会话记录' }).getByRole('button', { name: '前端入口', exact: true });
        await expect(link).toBeVisible();
        const before = requests.length;
        await page.getByRole('button', { name: '带参数的页面' }).click();
        await expect(page.getByRole('status').filter({ hasText: '不支持路径、查询或片段' })).toBeVisible();
        expect(requests).toHaveLength(before);
        const lookup = `**/api/development-services/workers/${world.a}`;
        await page.route(lookup, (route) => route.fulfill({ status: 503, json: { error: { message: '暂时无法查询服务' } } }));
        await link.click();
        const retry = page.getByRole('log', { name: '会话记录' }).getByRole('button', { name: '重试', exact: true });
        await expect(retry).toBeVisible();
        await page.getByRole('textbox', { name: '发送消息' }).fill('重试前继续编辑草稿');
        await expect(page.getByTestId('workspace-resource-view')).toHaveCount(0);
        await page.unroute(lookup);
        let release!: () => void;
        const held = new Promise<void>((resolve) => { release = resolve; });
        const authorized = `**/api/development-services/services/${service.id}`;
        await page.route(authorized, async (route) => { await held; await route.continue(); }, { times: 1 });
        const pending = page.waitForRequest(authorized);
        await retry.click();
        try {
          await pending;
          // A late answer for the first click must not steal focus from the user's next choice.
          await page.getByRole('button', { name: '带参数的页面' }).click();
        } finally { release(); }
        await expect(page.getByRole('status').filter({ hasText: '会话或选择已变化' })).toBeVisible();
        await expect(page.getByTestId('workspace-resource-view')).toHaveCount(0);
        await link.click();
        const card = page.getByTestId('workspace-resource-view').getByTestId('workspace-web-document');
        await expect(card).toContainText('服务不可用或暂不支持打开');
        await expect(card.getByTestId('workspace-web-service-view')).toHaveCount(0);
        await expect(card.getByTestId('workspace-web-service-open')).toBeDisabled();
        // The resolver validates the live identity, and the selected tab checks its own authority.
        expect(requests.filter((r) => r.method === 'GET' && r.path === `/api/development-services/services/${encodeURIComponent(service.id!)}`).length).toBeGreaterThanOrEqual(2);
        expect(requests.filter((r) => r.method === 'POST')).toHaveLength(0);
        await page.getByTestId('workspace-resource-back').click();
        await expectDraft(page.getByRole('textbox', { name: '发送消息' }), '重试前继续编辑草稿');
        expect((await fetch(`http://127.0.0.1:${listener.port}`)).status).toBe(200);
      } finally { await world.cleanup(); }
    });
  });
}
