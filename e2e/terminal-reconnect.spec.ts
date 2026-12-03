import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, expect, type Page } from '@playwright/test';
import { readHubLog, reservePort, spawnHub, stop } from '../apps/server/src/test-support/spawn.ts';
import { ensureFakeWorker, FAKE_AGENT_ID, stopFakeWorker } from './fake-worker.ts';
import { TEST_EMAIL } from './login.ts';
import { openDocumentNewMenu } from './document-tabs.ts';

// Real Hub, worker and /bin/sh. Only the browser socket is controlled; commands are
// verified through files written by the shell, not just through UI state or frames.
async function fixture(page: Page, root: string, kind: 'session' | 'workdir') {
  const port = await reservePort();
  const origin = `http://127.0.0.1:${port}`;
  const home = join(root, 'home');
  const passwordFile = join(root, 'password');
  const log = join(root, 'hub.log');
  mkdirSync(home);
  const start = async (grants: unknown[] = []) => {
    const hub = spawnHub(process.execPath, ['apps/server/src/main.ts'], {
      env: { PATH: process.env.PATH, HOME: home, TMPDIR: root, HUB_HOST: '127.0.0.1', HUB_PORT: String(port), HUB_PUBLIC_URL: origin,
        HUB_DATA_DIR: join(root, 'data'), HUB_TEST_ACCOUNT_FILE: passwordFile, HUB_SPAWN_WORKER: '0', HUB_WORKDIR_TERMINALS: '1', HUB_WORKDIR_SHELL_GRANTS: JSON.stringify(grants) }, logFile: log
    });
    try {
      await expect.poll(async () => (await fetch(`${origin}/api/health`).catch(() => null))?.status ?? hub.exitCode, { timeout: 30_000 }).toBe(200);
      return hub;
    } catch (error) {
      await stop(hub);
      throw new Error(`isolated hub failed: ${readHubLog(log)}`, { cause: error });
    }
  };
  let hub = await start();
  const api = async <T>(path: string, data?: unknown, status = data === undefined ? 200 : 201) => {
    const csrf = (await page.context().cookies(origin)).find((cookie) => cookie.name === 'hub_csrf')?.value ?? '';
    const response = data === undefined ? await page.request.get(`${origin}${path}`) : await page.request.post(`${origin}${path}`, { data, headers: { origin, 'x-hub-csrf': csrf } });
    expect(response.status(), `${path}: ${await response.text()}`).toBe(status);
    return await response.json() as T;
  };
  const login = () => api('/api/auth/login', { email: TEST_EMAIL, password: readFileSync(passwordFile, 'utf8').trim() }, 200);
  try {
    await login();
    const { user } = await api<{ user: { id: string } }>('/api/auth/state');
    const workerId = await ensureFakeWorker(page, origin, FAKE_AGENT_ID, { env: { TERMINAL_SHELL: '/bin/sh', WORKER_WORKDIR_TERMINAL: kind === 'workdir' ? '1' : '0' } });
    const project = await api<{ id: string }>('/api/projects', { name: `terminal reconnect ${Date.now()}` });
    const path = join(root, 'checkout');
    mkdirSync(path);
    const workspace = await api<{ id: string }>(`/api/projects/${project.id}/workspaces`, { kind: 'long_lived', mode: 'link', workerId, path });
    const task = await api<{ id: string }>('/api/tasks', { projectId: project.id, title: 'terminal reconnect' });
    const session = await api<{ id: string }>('/api/sessions/derive', { taskId: task.id, agentId: FAKE_AGENT_ID, model: '', workerId, workspaceId: workspace.id });
    await stop(hub);
    hub = await start([{ userId: user.id, workerId }]);
    await login();
    await expect.poll(async () => (await api<Array<{ id?: string; workerId?: string; state: string }>>('/api/workers')).some((w) => (w.workerId ?? w.id) === workerId && w.state === 'online'), { timeout: 35_000 }).toBe(true);
    return { origin, projectId: project.id, workspaceId: workspace.id, sessionId: session.id, path, api, stop: () => stop(hub) };
  } catch (error) {
    await stop(hub);
    throw error;
  }
}

type SocketControl = {
  sockets: WebSocket[];
  handlers: Array<((event: MessageEvent) => void) | null>;
  readyCount: number;
  hold: boolean;
  held: Array<() => void>;
  fail: number;
};

declare global { interface Window { terminalControl: SocketControl } }

for (const width of [1280, 390]) {
  const touch = width < 640;
  test.describe(`terminal reconnect ${width}px`, () => {
    test.use({ viewport: { width, height: 844 }, hasTouch: touch, isMobile: touch });
    for (const kind of ['session', 'workdir'] as const) {
      test(`${kind}: ready gates input, retry budget resets, manual retry`, async ({ page }) => {
        test.setTimeout(180_000);
        const root = mkdtempSync(join(tmpdir(), 'terminal-reconnect-'));
        let world: Awaited<ReturnType<typeof fixture>> | null = null;
        try {
          world = await fixture(page, root, kind);
          const { origin, projectId, workspaceId, sessionId, path, api } = world;
          await page.addInitScript(() => {
            const Native = window.WebSocket;
            const control: SocketControl = { sockets: [], handlers: [], readyCount: 0, hold: true, held: [], fail: 0 };
            window.terminalControl = control;
            window.WebSocket = class extends Native {
              constructor(...args: ConstructorParameters<typeof WebSocket>) {
                super(...args);
                const pathname = new URL(String(args[0]), location.href).pathname;
                if (!pathname.endsWith('/terminal') && !pathname.endsWith('/socket')) return;
                const index = control.sockets.push(this) - 1;
                control.handlers[index] = null;
                Object.defineProperty(this, 'onmessage', {
                  configurable: true,
                  get: () => control.handlers[index],
                  set: (handler: ((event: MessageEvent) => void) | null) => { control.handlers[index] = handler; }
                });
                this.addEventListener('open', () => {
                  if (control.fail > 0) { control.fail--; this.close(); }
                });
                this.addEventListener('message', (event) => {
                  let type = '';
                  try { type = JSON.parse(event.data).t; } catch { /* ignore */ }
                  const deliver = () => control.handlers[index]?.call(this, event);
                  if (type === 'ready') {
                    control.readyCount++;
                    if (control.hold) { control.held.push(deliver); return; }
                  }
                  deliver();
                });
              }
            };
          });
          await page.goto(kind === 'session' ? `${origin}/#/p/${projectId}/focus/${sessionId}` : `${origin}/#/p/${projectId}/workdir/${workspaceId}`);
          const tabs = page.getByTestId('session-document-tabs');
          if (kind === 'session') await openDocumentNewMenu(page, tabs, { compact: touch, touch });
          else await tabs.getByTestId('session-tab-add').click();
          await page.getByTestId('session-tab-new-terminal').click();
          const status = page.getByTestId('terminal-status');
          await expect(page.getByTestId('terminal-pane')).toBeVisible();
          await expect.poll(() => page.evaluate(() => window.terminalControl.held.length)).toBe(1);
          const input = page.locator('.xterm-helper-textarea');
          const type = async (command: string) => {
            await input.focus();
            await page.keyboard.insertText(command);
            await page.keyboard.press('Enter');
          };
          await type('echo bad >pre-ready');
          await page.evaluate(() => { const c = window.terminalControl; c.hold = false; c.held.splice(0).forEach((deliver) => deliver()); });
          await expect(status).toContainText('已连接');
          await type('echo good >initial-proof');
          await expect.poll(() => existsSync(join(path, 'initial-proof'))).toBe(true);
          expect(existsSync(join(path, 'pre-ready'))).toBe(false);
          const inventory = `/api/projects/${projectId}/workdir-tabs/${workspaceId}/terminals`;
          const initial = kind === 'workdir' ? (await api<{ terminals: Array<{ id: string }> }>(inventory)).terminals.map((terminal) => terminal.id) : null;
          for (let cycle = 0; cycle < 7; cycle++) {
            const before = await page.evaluate(() => window.terminalControl.readyCount);
            await page.evaluate(() => { const c = window.terminalControl; c.hold = true; c.sockets.at(-1)!.close(); });
            await expect(status).toContainText('重连');
            await type(`echo bad >disconnected-${cycle}`);
            await expect.poll(() => page.evaluate(() => window.terminalControl.readyCount)).toBe(before + 1);
            await type(`echo bad >not-ready-${cycle}`);
            // An old socket's late exit must not affect the replacement socket.
            await page.evaluate(() => { const c = window.terminalControl; c.handlers.at(-2)?.(new MessageEvent('message', { data: '{"t":"exit","code":9}' })); });
            await page.evaluate(() => { const c = window.terminalControl; c.hold = false; c.held.splice(0).forEach((deliver) => deliver()); });
            await expect(status).toContainText('已连接');
            await type(`echo good >cycle-${cycle}`);
            await expect.poll(() => existsSync(join(path, `cycle-${cycle}`))).toBe(true);
            expect(existsSync(join(path, `disconnected-${cycle}`))).toBe(false);
            expect(existsSync(join(path, `not-ready-${cycle}`))).toBe(false);
          }
          if (initial) expect((await api<{ terminals: Array<{ id: string }> }>(inventory)).terminals.map((terminal) => terminal.id)).toEqual(initial);
          await page.evaluate(() => { const c = window.terminalControl; c.fail = 5; c.sockets.at(-1)!.close(); });
          await expect(status).toContainText('自动重连已停止', { timeout: 35_000 });
          expect(await page.evaluate(() => window.terminalControl.fail)).toBe(0);
          await type('echo bad >stopped');
          await page.getByTestId('terminal-reconnect').click();
          await expect(status).toContainText('已连接');
          await type('echo good >manual-proof');
          await expect.poll(() => existsSync(join(path, 'manual-proof'))).toBe(true);
          expect(existsSync(join(path, 'stopped'))).toBe(false);
          if (initial) expect((await api<{ terminals: Array<{ id: string }> }>(inventory)).terminals.map((terminal) => terminal.id)).toEqual(initial);
          if (kind === 'session') {
            await type('exit 7');
            await expect(status).toContainText('进程已退出（code 7）');
            await expect(page.getByTestId('terminal-reconnect')).toHaveText('新开一个');
          }
        } finally {
          stopFakeWorker();
          if (world) await world.stop();
          rmSync(root, { recursive: true, force: true });
        }
      });
    }
  });
}
