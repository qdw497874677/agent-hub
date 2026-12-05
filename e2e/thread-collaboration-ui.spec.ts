import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { ensureFakeWorker, stopFakeWorker } from './fake-worker.ts';
import { loginByApi } from './login.ts';

test.afterAll(() => stopFakeWorker());
for (const width of [1280, 390]) {
  test(`协作收件箱未知结果只读核对 ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await loginByApi(page);
    let decision = 'pending';
    let present = true;
    let posts = 0;
    await page.route('**/api/me/thread-collaboration/**', async route => {
      const path = new URL(route.request().url()).pathname;
      if (route.request().method() === 'POST') { posts++; present = false; return route.abort('failed'); }
      if (path.endsWith('/invites/invite-a')) return route.fulfill({ json: { decision } });
      if (path.endsWith('/threads')) return route.fulfill({ json: { threads: [{ threadId: 'shared-one', teamId: 'team-a', scope: 'read', title: '设计讨论' }, { threadId: 'shared-two', teamId: 'team-a', scope: 'read' }] } });
      if (path.endsWith('/invites')) return route.fulfill({ json: { invites: present ? [{ id: 'invite-a', teamId: 'team-a', scope: 'read', status: 'pending', expiresAt: Date.now() + 60000 }] : [] } });
      if (path.endsWith('/approvals')) return route.fulfill({ json: { invites: [] } });
      return route.fulfill({ status: 404, json: {} });
    });
    await page.goto('/#/');
    const inbox = page.getByRole('region', { name: '协作邀请' });
    await expect(inbox.getByRole('link', { name: /设计讨论/ })).toHaveAttribute('href', '#/threads/shared-one');
    await expect(inbox.getByRole('link', { name: /对话 shared-two/ })).toHaveAttribute('href', '#/threads/shared-two');
    await expect(inbox.getByText('团队 team-a · 只读 · pending')).toBeVisible();
    await expect(inbox.getByRole('button', { name: '接受邀请' })).toBeVisible();
    await inbox.getByRole('button', { name: '接受邀请' }).click();
    await expect(inbox.getByRole('button', { name: '核对结果' })).toBeVisible();
    await page.reload();
    const check = inbox.getByRole('button', { name: '核对结果' });
    await expect(check).toBeVisible();
    expect((await check.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await check.click();
    await expect(inbox.getByText('暂时无法确认结果，请稍后再次核对。')).toBeVisible();
    expect(posts).toBe(1);
    decision = 'accepted';
    await check.click();
    await expect(inbox.getByText('核对结果：已接受。')).toBeVisible();
    await expect(check).toHaveCount(0);
    expect(posts).toBe(1);
    await page.reload();
    await expect(inbox.getByRole('button', { name: '核对结果' })).toHaveCount(0);
  });
}
for (const width of [1280, 390]) {
  test.describe(`共享对话 ${width}`, () => {
    test.use({ viewport: { width, height: 844 }, hasTouch: width < 600, isMobile: width < 600 });
    test('只读者看到真实作者，撤权后不显示缓存内容', async ({ page, baseURL }) => {
      const dir = mkdtempSync(join(tmpdir(), 'thread-collaboration-'));
      try {
        await loginByApi(page);
        const account = (await (await page.request.get('/api/auth/state')).json()).user as { id: string };
        const workerId = await ensureFakeWorker(page, baseURL!, 'opencode');
        const csrf = (await page.context().cookies()).find(c => c.name === 'hub_csrf')!.value;
        const headers = { origin: baseURL!, 'x-hub-csrf': csrf };
        const project = await (await page.request.post('/api/projects', { data: { name: `collaboration ${Date.now()}`, rootPath: dir, workerId }, headers })).json() as { id: string };
        const task = await (await page.request.post('/api/tasks', { data: { projectId: project.id, title: 'collaboration fixture' }, headers })).json() as { id: string };
        const sessionResponse = await page.request.post('/api/sessions/derive', { data: { taskId: task.id, agentId: 'opencode', workerId, model: '' }, headers });
        expect(sessionResponse.status()).toBe(201);
        const session = await sessionResponse.json() as { id: string };
        const id = `collaboration-mock-${width}`;
        await page.route(`**/api/sessions/${session.id}`, async route => {
          const response = await route.fetch();
          return route.fulfill({ response, json: { ...await response.json(), humanThread: { threadId: id, projectId: project.id } } });
        });
        let revoked = false;
        let enrolled = false;
        let transfer: boolean | undefined;
        let refuseAction = false;
        let metadataFailure = false;
        let metadataReads = 0;
        let approvalRefused = false;
        const approvalExpiry = Date.now() + 600000;
        const paths: string[] = [];
        const raw: string[] = [];
        page.on('request', request => { const path = new URL(request.url()).pathname; if (/^\/api\/(sessions|projects)(\/|$)/.test(path)) raw.push(path); });
        const writes: { body: Record<string, unknown>; account?: string }[] = [];
        await page.route(`**/api/threads/${id}**`, async route => {
          const url = new URL(route.request().url()); paths.push(url.pathname);
          if (revoked) return route.fulfill({ status: 403, json: {} });
          if (url.pathname.endsWith('/approvals/approval-1')) { expect(route.request().headers()['x-hub-expected-account']).toBe(account.id); approvalRefused = true; return route.fulfill({ status: 403, json: {} }); }
          if (url.pathname.endsWith('/approvals/approval-2')) { revoked = true; return route.fulfill({ status: 403, json: {} }); }
          if (url.pathname.endsWith('/collaboration/transfer')) { expect(route.request().headers()['x-hub-expected-account']).toBe(account.id); expect(route.request().postDataJSON()).toEqual({ accountId: 'next-owner', version: 4 }); refuseAction = true; transfer = false; return route.fulfill({ status: 403, json: {} }); }
          if (url.pathname.endsWith('/collaboration/invites')) { writes.push({ body: route.request().postDataJSON(), account: route.request().headers()['x-hub-expected-account'] }); return route.fulfill({ status: 202, json: {} }); }
          if (url.pathname.endsWith('/collaboration')) { metadataReads++; expect(route.request().headers()['x-hub-expected-account']).toBe(account.id); if (metadataFailure) return route.abort('failed'); return route.fulfill({ json: { enrolled, canInvite: true, canManage: enrolled, ...(transfer === undefined ? {} : { canTransfer: transfer }), audience: 'project', teamId: 'team-a', projectId: project.id, version: enrolled ? 4 : null, stewardId: account.id, archived: false, environment: { state: 'unavailable' } } }); }
          if (url.pathname.endsWith('/events')) { const events = [
            { cursor: 1, at: 1, event: { kind: 'prompt', text: '我的消息', author: { id: account.id, name: '自己' } } },
            { cursor: 2, at: 2, event: { kind: 'prompt', text: '同事的消息', author: { id: 'colleague', name: '小李' } } },
            { cursor: 3, at: 3, event: { kind: 'prompt', text: '旧消息' } },
            { cursor: 4, at: 4, event: { kind: 'approval', phase: 'request', expiresAt: approvalExpiry }, action: { bindingId: 'original', approvalId: 'approval-1', turnId: 'turn-a', deliveryId: 'delivery-a', sourceSeq: 1 } },
            { cursor: 5, at: 5, event: { kind: 'turn-not-sent', turnId: 'turn-b', messageId: 'message-b', author: { id: 'colleague', name: '小李' }, reason: 'author-or-environment-unavailable', text: '不应展示的正文' } },
            { cursor: 6, at: 6, event: { kind: 'approval', title: '第二项审批', phase: 'request', expiresAt: approvalExpiry }, action: { bindingId: 'original', approvalId: 'approval-2', turnId: 'turn-a', deliveryId: 'delivery-a', sourceSeq: 2 } }
          ]; const after = Number(url.searchParams.get('after')); return route.fulfill({ json: { events: events.filter(e => e.cursor > after).slice(0, url.searchParams.has('limit') ? 1 : undefined), nextCursor: 6, hasMore: false } }); }
          return route.fulfill({ json: { thread: { threadId: id, projectId: project.id, sessionId: session.id, agentId: 'opencode', model: 'fake/m2', canSend: false, managed: true, collaborative: true, bindingId: 'b' } } });
        });
        await page.goto(`/#/threads/${id}`);
        await expect(page.getByRole('heading', { name: '团队对话' })).toBeVisible();
        await expect(page.getByRole('link', { name: '返回首页' })).toBeVisible();
        expect(raw).toEqual([]);
        await expect(page.getByText('此对话为只读。')).toBeVisible();
        await expect(page.locator('article').filter({ hasText: '我的消息' }).getByRole('heading', { name: '你' })).toBeVisible();
        await expect(page.locator('article').filter({ hasText: '同事的消息' }).getByRole('heading', { name: '小李' })).toBeVisible();
        await expect(page.locator('article').filter({ hasText: '旧消息' }).getByRole('heading', { name: '发送者' })).toBeVisible();
        await expect(page.getByText('小李的排队消息未发送。参与资格或执行环境已变化。',{exact:true})).toBeVisible();
        await expect(page.getByText('不应展示的正文')).toHaveCount(0);
        const approval = page.locator('article').filter({ hasText: '审批记录' }).filter({ hasNotText: '第二项审批' });
        await expect(approval.getByRole('button', { name: '允许' })).toBeVisible();
        await approval.getByRole('button', { name: '允许' }).click();
        await expect.poll(() => approvalRefused).toBe(true);
        await expect(approval.getByText('此审批不可操作或已过期。')).toBeVisible();
        await expect(page.getByText('同事的消息')).toBeVisible();
        expect(paths.some(path => /\/(choices|steer|receipts)/.test(path))).toBe(false);
        await expect(page.getByLabel('继续对话')).toHaveCount(0);
        const button = page.getByRole('button', { name: '邀请协作', exact: true });
        expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(44);
        await button.click();
        await expect(page.getByText(/原有项目读者、受邀成员及团队管理员/)).toBeVisible();
        await expect(page.getByText('尚无已验证团队执行环境，成员暂不能发送。')).toBeVisible();
        await page.getByLabel('邮箱或账号 ID').fill('Teammate@example.test');
        await page.getByLabel('权限').selectOption('write');
        await page.getByRole('button', { name: '确认邀请' }).click();
        await expect(page.getByText('请求已提交，是否生效以服务端后续状态为准。')).toBeVisible();
        expect(writes).toHaveLength(1);
        expect(writes[0].account).toBe(account.id);
        expect(writes[0].body).toMatchObject({ email: 'teammate@example.test', scope: 'write', version: null, teamId: 'team-a', projectId: project.id });
        expect(writes[0].body.expiresAt).toEqual(expect.any(Number));
        await page.keyboard.press('Escape');
        await expect(page.getByRole('dialog')).toHaveCount(0);
        enrolled = true;
        await button.click();
        await expect(page.getByText('管理协作')).toBeVisible();
        await expect(page.getByLabel('移交负责人账号 ID')).toHaveCount(0);
        await expect(page.getByRole('button', { name: '移交负责人' })).toHaveCount(0);
        await page.keyboard.press('Escape');
        await expect(page.getByRole('dialog')).toHaveCount(0);
        transfer = true;
        await button.click();
        await page.getByLabel('移交负责人账号 ID').fill('next-owner');
        page.once('dialog', dialog => void dialog.accept());
        const beforeRefusal = metadataReads;
        await page.getByRole('button', { name: '移交负责人' }).click();
        await expect.poll(() => refuseAction && metadataReads > beforeRefusal).toBe(true);
        await expect(page.getByText('操作未获授权，正在重新核对访问权限。')).toBeVisible();
        await expect(page.getByRole('button', { name: '移交负责人' })).toHaveCount(0);
        await page.keyboard.press('Escape');
        await expect(page.getByRole('dialog')).toHaveCount(0);
        await expect(page.getByText('同事的消息')).toBeVisible();
        metadataFailure = true;
        await button.click();
        await expect(page.getByText('无法读取协作信息，请重试。')).toBeVisible();
        await expect(page.getByRole('button', { name: '移交负责人' })).toHaveCount(0);
        await page.keyboard.press('Escape');
        await expect(page.getByRole('dialog')).toHaveCount(0);
        await expect(page.getByText('同事的消息')).toBeVisible();
        await page.screenshot({ path: test.info().outputPath(`shared-read-${width}.png`) });
        const approval2 = page.locator('article').filter({ hasText: '第二项审批' });
        await expect(approval2.getByRole('button', { name: '拒绝' })).toBeVisible();
        await approval2.getByRole('button', { name: '拒绝' }).click();
        await expect(page.getByText(/当前账号无法访问此对话。|对话不存在或无权访问。/)).toBeVisible({ timeout: 12000 });
        await expect(page.getByText('同事的消息')).toHaveCount(0);
        await expect(page.getByLabel('继续对话')).toHaveCount(0);
      } finally { rmSync(dir, { recursive: true, force: true }); }
    });
  });
}
