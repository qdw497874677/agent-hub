import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { ensureFakeWorker, FAKE_AGENT_ID, stopFakeWorker } from './fake-worker.ts';
import { loginByApi } from './login.ts';
import { openThreadDetails } from './session-tools.ts';

test('组合详情固定工作目录与成员，只读打开正确内容，不恢复另一仓的差异或审阅', async ({ page, baseURL }) => {
  const root = mkdtempSync(join(tmpdir(), 'details-scope-'));
  try {
    await loginByApi(page);
    const workerId = await ensureFakeWorker(page, baseURL!, FAKE_AGENT_ID, { env: { WORKER_GROUPS_DIR: join(root, 'groups') } });
    const headers = { origin: baseURL!, 'x-hub-csrf': (await page.context().cookies()).find(cookie => cookie.name === 'hub_csrf')!.value };
    async function request<T>(path: string, data: object, method = 'POST'): Promise<T> {
      const res = await page.request.fetch(path, { method, data, headers });
      expect(res.ok(), `${path}: ${res.status()} ${await res.text()}`).toBe(true);
      return res.json();
    }
    const projectRoot = join(root, 'project');
    mkdirSync(projectRoot);
    const { id } = await request<{ id: string }>('/api/projects', { name: '详情固定仓库', workerId, rootPath: projectRoot });
    const repos = ['web', 'api'].map(name => ({ name, url: `https://example.invalid/${name}.git`, defaultBranch: 'main' }));
    const projectPath = `/api/projects/${id}`;
    const { repos: saved } = await request<{ repos: { id: string; name: string }[] }>(projectPath, { repos }, 'PATCH');
    await request(projectPath, { primaryRepoId: saved.find(r => r.name === 'web')!.id }, 'PATCH');
    for (const { name, url } of repos) {
      const path = join(root, name);
      mkdirSync(path);
      const git = (...args: string[]) => execFileSync('git', ['-C', path, ...args], { stdio: 'ignore' });
      git('init', '-q', '-b', 'main');
      git('-c', 'user.email=e2e@example.invalid', '-c', 'user.name=e2e', 'commit', '-q', '--allow-empty', '-m', 'init');
      git('remote', 'add', 'origin', url);
      await request('/api/workspaces', { workerId, mode: 'link', path, repoUrl: url, branch: 'main', name, projectId: id });
    }
    const { id: taskId } = await request<{ id: string }>('/api/tasks', { projectId: id, title: '固定成员' });
    const group = await request<{ id: string; root: string; state: string; error?: string; members: { name: string; workspaceId: string }[] }>(
      `${projectPath}/workspace-groups`, { taskId, workerId });
    expect(group.state, group.error).toBe('ready');
    const { id: sessionId } = await request<{ id: string }>('/api/sessions/derive', { taskId, workerId, groupId: group.id, agentId: FAKE_AGENT_ID, model: '' });
    const web = group.members.find(r => r.name === 'web')!.workspaceId;
    const api = group.members.find(r => r.name === 'api')!.workspaceId;
    writeFileSync(join(group.root, 'web', 'web.txt'), 'primary root content');
    writeFileSync(join(group.root, 'repos', 'api', 'api.txt'), 'api-only-change');
    const key = `hub:session-changes:${sessionId}:position`;
    const savedPosition = JSON.stringify({ base: 'head', file: { path: 'web.txt', member: web } });
    const differences: string[] = [], otherReview: string[] = [];
    page.on('request', req => {
      const url = new URL(req.url());
      if (url.pathname === `/api/sessions/${sessionId}/git/diff`) differences.push(`${url.searchParams.get('member')}/${url.searchParams.get('path')}`);
      if (url.pathname.startsWith(`/api/sessions/${sessionId}/git/review`)) otherReview.push(req.method());
    });
    await page.goto(`/#/p/${id}/focus/${sessionId}`);
    await page.evaluate(([k, value]) => sessionStorage.setItem(k, value), [key, savedPosition]);
    const panel = await openThreadDetails(page);
    const returnToPanel = panel.getByRole('button', { name: '返回详情' });
    await panel.getByRole('button', { name: '在 Hub 中查看文件' }).click();
    await panel.getByText('web.txt', { exact: true }).click();
    await expect(panel.getByText('primary root content', { exact: true })).toBeVisible();
    await returnToPanel.click();
    await panel.getByRole('region', { name: '仓库与 Git' }).getByRole('heading', { name: 'api', exact: true }).locator('..').getByRole('button', { name: '查看改动' }).click();
    await panel.getByText('api.txt', { exact: true }).click();
    await expect(panel.getByTestId('diff-view')).toContainText('api-only-change');
    expect(new Set(differences)).toEqual(new Set([`${api}/api.txt`]));
    expect(otherReview).toEqual([]);
    expect(await page.evaluate(k => sessionStorage.getItem(k), key)).toBe(savedPosition);

    // A legit read can come back for a different root after rebinding: never render that scope.
    await returnToPanel.click();
    await page.route(`**/api/sessions/${sessionId}/files/context*`, async route => {
      const res = await route.fetch();
      return route.fulfill({ response: res, json: { ...await res.json(), root: '/not-the-projected-root' } });
    });
    await panel.getByRole('button', { name: '在 Hub 中查看文件' }).click();
    await expect(panel.getByText('无法验证当前工作目录。')).toBeVisible();
    await expect(panel.getByText('web.txt', { exact: true })).toHaveCount(0);
  } finally {
    stopFakeWorker();
    rmSync(root, { recursive: true, force: true });
  }
});
