import { expect, test } from '@playwright/test';
import { loginByApi } from './login.ts';

for (const width of [1280, 390]) {
  test.describe(`空对话与工具设置 ${width}px`, () => {
    test.use({ viewport: { width, height: 844 }, isMobile: width < 600, hasTouch: width < 600 });
    test('空对话只在首条明确发送时提交，失败不重复发送', async ({ page }) => {
      await loginByApi(page);
      let sends = 0;
      await page.route('**/api/threads/empty-ui', async (route) => route.fulfill({ json: { thread: { state: 'empty', threadId: 'empty-ui', projectId: 'p', agentId: 'agent', model: 'model', canSend: true, title: '准备中的对话' } } }));
      let messageId = '';
      await page.route('**/api/threads/empty-ui/first-turn', async (route) => {
        sends++;
        expect(route.request().headers()['x-hub-expected-account']).toBeTruthy();
        expect(route.request().headers()['x-hub-csrf']).toBeTruthy();
        messageId = route.request().postDataJSON().messageId;
        await route.abort();
      });
      await page.route('**/api/threads/empty-ui/first-turn/receipts/*', async (route) => {
        expect(route.request().url()).toContain(encodeURIComponent(messageId));
        expect(route.request().method()).toBe('GET');
        await route.fulfill({ json: { receipt: null } });
      });
      await page.goto('/#/threads/empty-ui');
      await expect(page.getByRole('heading', { name: '准备中的对话' })).toBeVisible();
      expect(sends).toBe(0);
      await page.getByRole('textbox', { name: '消息' }).fill('第一条任务');
      await page.getByRole('button', { name: '发送', exact: true }).click();
      await expect(page.getByRole('alert')).toContainText('未确认');
      await expect(page.getByRole('button', { name: '发送', exact: true })).toBeDisabled();
      await page.reload();
      await page.getByRole('button', { name: '核对发送结果' }).click();
      await expect(page.getByRole('alert')).toContainText('仍未确认');
      expect(sends).toBe(1);
      expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
    });
    test('无发送权限不提供写操作，真实首发回执后重读同一对话', async ({ page }) => {
      await loginByApi(page);
      let reads = 0;
      let sends = 0;
      let canSend = false;
      let accepted = false;
      await page.route('**/api/threads/accepted-ui', async (route) => {
        reads++;
        if (accepted) return route.fulfill({ status: 403, json: {} });
        return route.fulfill({ json: { thread: { state: 'empty', threadId: 'accepted-ui', projectId: 'p', agentId: 'agent', model: 'model', canSend } } });
      });
      await page.route('**/api/threads/accepted-ui/first-turn', async (route) => {
        sends++;
        accepted = true;
        await route.fulfill({ status: 202, json: { receipt: { threadId: 'accepted-ui', turnId: 'turn', deliveryId: 'delivery', state: 'accepted' } } });
      });
      await page.goto('/#/threads/accepted-ui');
      await expect(page.getByText('你可以查看此对话，但没有发送权限。')).toBeVisible();
      await expect(page.getByRole('button', { name: '发送', exact: true })).toHaveCount(0);
      expect(sends).toBe(0);
      canSend = true;
      await page.reload();
      await page.getByRole('textbox', { name: '消息' }).fill('开始任务');
      await page.getByRole('button', { name: '发送', exact: true }).click();
      await expect(page.getByRole('alert')).toContainText('对话不存在或无权访问');
      expect(reads).toBeGreaterThanOrEqual(3);
      expect(sends).toBe(1);
      await expect(page).toHaveURL(/#\/threads\/accepted-ui$/);
    });
    test('丢失响应后按原消息身份核对回执，不重复首发', async ({ page }) => {
      await loginByApi(page);
      let sends = 0;
      let messageId = '';
      let accepted = false;
      await page.route('**/api/threads/recovered-ui', async (route) => {
        if (accepted) return route.fulfill({ status: 403, json: {} });
        return route.fulfill({ json: { thread: { state: 'empty', threadId: 'recovered-ui', projectId: 'p', agentId: 'agent', model: 'model', canSend: true } } });
      });
      await page.route('**/api/threads/recovered-ui/first-turn', async (route) => { sends++; messageId = route.request().postDataJSON().messageId; await route.abort(); });
      await page.route('**/api/threads/recovered-ui/first-turn/receipts/*', async (route) => {
        expect(route.request().url()).toContain(encodeURIComponent(messageId));
        accepted = true;
        await route.fulfill({ json: { receipt: { threadId: 'recovered-ui', turnId: 'turn', deliveryId: 'delivery', state: 'accepted' } } });
      });
      await page.goto('/#/threads/recovered-ui');
      await page.getByRole('textbox', { name: '消息' }).fill('原请求');
      await page.getByRole('button', { name: '发送', exact: true }).click();
      await expect(page.getByRole('alert')).toContainText('未确认');
      await page.getByRole('button', { name: '核对发送结果' }).click();
      await expect(page.getByRole('alert')).toContainText('对话不存在或无权访问');
      expect(sends).toBe(1);
    });
    test('错误形态或其他对话的回执不能当作首发成功', async ({ page }) => {
      await loginByApi(page);
      let reads = 0;
      await page.route('**/api/threads/invalid-receipt', async (route) => { reads++; await route.fulfill({ json: { thread: { state: 'empty', threadId: 'invalid-receipt', projectId: 'p', agentId: 'agent', model: 'model', canSend: true } } }); });
      await page.route('**/api/threads/invalid-receipt/first-turn', (route) => route.fulfill({ status: 202, json: { receipt: { threadId: 'invalid-receipt', firstTurn: { turnId: 'turn', deliveryId: 'delivery', state: 'accepted' } } } }));
      await page.route('**/api/threads/invalid-receipt/first-turn/receipts/*', (route) => route.fulfill({ json: { receipt: { threadId: 'other', turnId: 'turn', deliveryId: 'delivery', state: 'accepted' } } }));
      await page.goto('/#/threads/invalid-receipt');
      await page.getByRole('textbox', { name: '消息' }).fill('保留');
      await page.getByRole('button', { name: '发送', exact: true }).click();
      await expect(page.getByRole('alert')).toContainText('未确认');
      await page.getByRole('button', { name: '核对发送结果' }).click();
      await expect(page.getByRole('alert')).toContainText('仍未确认');
      expect(reads).toBe(1);
    });
    test('超长和确定未受理均保留可编辑草稿，不自动重发', async ({ page }) => {
      await loginByApi(page);
      let sends = 0;
      await page.route('**/api/threads/validation-ui', (route) => route.fulfill({ json: { thread: { state: 'empty', threadId: 'validation-ui', projectId: 'p', agentId: 'agent', model: 'model', canSend: true } } }));
      await page.route('**/api/threads/validation-ui/first-turn', (route) => { sends++; return route.fulfill({ status: 413, json: {} }); });
      await page.goto('/#/threads/validation-ui');
      const input = page.getByRole('textbox', { name: '消息' });
      await input.fill('x'.repeat(32001));
      await page.getByRole('button', { name: '发送', exact: true }).click();
      await expect(page.getByText('消息超过 32000 字符，请缩短后再发送。')).toBeVisible();
      expect(sends).toBe(0);
      await input.fill('保留并修改');
      await page.getByRole('button', { name: '发送', exact: true }).click();
      await expect(page.getByText('消息未受理，请检查内容或缩短后手动重试。')).toBeVisible();
      await expect(input).toBeEditable();
      await page.reload();
      await expect(input).toHaveValue('保留并修改');
      await expect(input).toBeEditable();
      expect(sends).toBe(1);
    });
    test('首轮冲突先只读核对，另一端已发送时保留本地草稿', async ({ page }) => {
      await loginByApi(page);
      let opened = false, sends = 0, receiptReads = 0;
      await page.route('**/api/threads/conflict-ui', (route) => route.fulfill({ json: { thread: opened ? { threadId: 'conflict-ui', projectId: 'p', sessionId: 'session', agentId: 'agent', model: 'model', canSend: true } : { state: 'empty', threadId: 'conflict-ui', projectId: 'p', agentId: 'agent', model: 'model', canSend: true } } }));
      await page.route('**/api/threads/conflict-ui/first-turn', (route) => { sends++; opened = true; return route.fulfill({ status: 409, json: { error: { message: '首轮已被占用' } } }); });
      await page.route('**/api/threads/conflict-ui/first-turn/receipts/*', (route) => { receiptReads++; return route.fulfill({ json: { receipt: null } }); });
      await page.goto('/#/threads/conflict-ui');
      await page.getByRole('textbox', { name: '消息' }).fill('另一条未发送的草稿');
      await page.getByRole('button', { name: '发送', exact: true }).click();
      await expect(page.getByLabel('本设备保留的文字')).toHaveValue('另一条未发送的草稿');
      expect(receiptReads).toBe(1); expect(sends).toBe(1);
    });
    test('冲突后仍为空时只读核对并恢复草稿，网络错误保持锁定', async ({ page }) => {
      await loginByApi(page);
      let sends = 0, receipts = 0, reads = 0;
      await page.route('**/api/threads/reconcile-ui', (route) => { reads++; return route.fulfill({ json: { thread: { state: 'empty', threadId: 'reconcile-ui', projectId: 'p', agentId: 'agent', model: 'model', canSend: true } } }); });
      await page.route('**/api/threads/reconcile-ui/first-turn', (route) => { sends++; return sends === 1 ? route.fulfill({ status: 409, json: { error: { message: '首轮已被占用或授权已变化' } } }) : route.abort(); });
      await page.route('**/api/threads/reconcile-ui/first-turn/receipts/*', (route) => { receipts++; return route.fulfill({ json: { receipt: null } }); });
      await page.goto('/#/threads/reconcile-ui');
      const input = page.getByRole('textbox', { name: '消息' });
      await input.fill('需要保留');
      await page.getByRole('button', { name: '发送', exact: true }).click();
      await expect(page.getByText('首条消息未受理，请检查授权后手动发送。')).toBeVisible();
      await expect(input).toBeEditable();
      expect(receipts).toBe(1); expect(reads).toBe(2); expect(sends).toBe(1);
      await page.getByRole('button', { name: '发送', exact: true }).click();
      await expect(page.getByRole('alert')).toContainText('未确认');
      await expect(input).toBeDisabled();
      expect(sends).toBe(2);
    });
    test('Agent 预留首条时仅允许历史授权，不展示输入或预留内容', async ({ page }) => {
      await loginByApi(page);
      let granted = false, gets = 0, posts = 0, sends = 0;
      await page.route('**/api/threads/reserved-ui', (route) => route.fulfill({ json: { thread: { state: 'empty', threadId: 'reserved-ui', projectId: 'p', agentId: 'target', model: 'model', canSend: false, context: 'fork', pendingAgentFirst: true } } }));
      await page.route('**/api/threads/reserved-ui/first-turn', (route) => { sends++; return route.abort(); });
      await page.route('**/api/threads/reserved-ui/fork-consent', (route) => {
        expect(route.request().headers()['x-hub-expected-account']).toBeTruthy();
        if (route.request().method() === 'POST') {
          posts++; expect(route.request().postDataJSON()).toEqual({ confirm: true }); expect(route.request().headers()['x-hub-csrf']).toBeTruthy(); granted = true;
          return route.fulfill({ json: { approved: true } });
        }
        gets++; return route.fulfill({ json: { threadId: 'reserved-ui', source: { threadId: null, sessionId: 's', turn: 1, endedSeq: 2, agentId: 'a', model: 'm' }, target: { agentId: 'target', model: 'model' }, allowedByPolicy: true, consent: granted ? 'granted' : 'required', contextState: 'pending' } });
      });
      await page.goto('/#/threads/reserved-ui');
      await expect(page.getByText('首条任务已由 Agent 预留，请等待原 Agent 明确继续。')).toBeVisible();
      await page.getByRole('checkbox', { name: '我同意将上述历史发送给此目标 Agent。' }).check();
      await page.getByRole('button', { name: '确认授权' }).click();
      await expect(page.getByText('历史授权已确认，请等待原 Agent 明确继续。')).toBeVisible();
      await expect(page.getByRole('textbox', { name: '消息' })).toHaveCount(0);
      await expect(page.getByRole('button', { name: '发送', exact: true })).toHaveCount(0);
      expect(gets).toBe(2); expect(posts).toBe(1); expect(sends).toBe(0);
    });
    test('只读或损坏的预留标记不触发历史授权读取', async ({ page }) => {
      await loginByApi(page);
      let marker: unknown = 'true', reads = 0;
      await page.route('**/api/threads/bad-reserved-ui', (route) => route.fulfill({ json: { thread: { state: 'empty', threadId: 'bad-reserved-ui', projectId: 'p', agentId: 'target', model: 'model', canSend: false, context: 'fork', pendingAgentFirst: marker } } }));
      await page.route('**/api/threads/bad-reserved-ui/fork-consent', (route) => { reads++; return route.abort(); });
      await page.goto('/#/threads/bad-reserved-ui');
      await expect(page.getByText('你可以查看此对话，但没有发送权限。')).toBeVisible();
      await expect(page.getByRole('region', { name: '分叉历史授权' })).toHaveCount(0);
      marker = undefined; await page.reload();
      await expect(page.getByText('你可以查看此对话，但没有发送权限。')).toBeVisible();
      await expect(page.getByRole('region', { name: '分叉历史授权' })).toHaveCount(0);
      expect(reads).toBe(0);
    });
    test('确定未受理时不会移除另一标签页更新过的发送记录', async ({ page }) => {
      await loginByApi(page);
      await page.route('**/api/threads/other-tab-ui', (route) => route.fulfill({ json: { thread: { state: 'empty', threadId: 'other-tab-ui', projectId: 'p', agentId: 'agent', model: 'model', canSend: true } } }));
      await page.route('**/api/threads/other-tab-ui/first-turn', async (route) => {
        await page.evaluate(() => {
          const key = Object.keys(localStorage).find((value) => value.startsWith('agent-hub.first-turn:') && value.endsWith(':other-tab-ui'))!;
          localStorage.setItem(key, JSON.stringify({ messageId: 'other-tab', text: 'other draft' }));
        });
        await route.fulfill({ status: 400, json: {} });
      });
      await page.goto('/#/threads/other-tab-ui');
      await page.getByRole('textbox', { name: '消息' }).fill('我的草稿');
      await page.getByRole('button', { name: '发送', exact: true }).click();
      await expect(page.getByRole('alert')).toContainText('发送记录已变化');
      expect(await page.evaluate(() => Object.values(localStorage).some((value) => value.includes('other-tab')))).toBe(true);
    });
    test('发送被拒后隐藏本设备文字且不自动重发', async ({ page }) => {
      await loginByApi(page);
      let sends = 0;
      await page.route('**/api/threads/revoked-ui', (route) => route.fulfill({ json: { thread: { state: 'empty', threadId: 'revoked-ui', projectId: 'p', agentId: 'agent', model: 'model', canSend: true } } }));
      await page.route('**/api/threads/revoked-ui/first-turn', (route) => { sends++; return route.fulfill({ status: 403, json: {} }); });
      await page.goto('/#/threads/revoked-ui');
      await page.getByRole('textbox', { name: '消息' }).fill('仅本人文字');
      await page.getByRole('button', { name: '发送', exact: true }).click();
      await expect(page.getByRole('alert')).toContainText('无法访问');
      await expect(page.getByRole('textbox', { name: '消息' })).toHaveCount(0);
      expect(sends).toBe(1);
    });
    test('分叉历史必须明确授权，失败保留草稿并重读确认', async ({ page }) => {
      await loginByApi(page);
      let granted = false, failed = true, posts = 0, sends = 0;
      await page.route('**/api/threads/fork-ui', (route) => route.fulfill({ json: { thread: { state: 'empty', threadId: 'fork-ui', projectId: 'p', agentId: 'target', model: 'target-model', canSend: true, context: 'fork' } } }));
      await page.route('**/api/threads/fork-ui/first-turn', (route) => { sends++; return route.abort(); });
      await page.route('**/api/threads/fork-ui/fork-consent', async (route) => {
        expect(route.request().headers()['x-hub-expected-account']).toBeTruthy();
        if (route.request().method() === 'POST') {
          posts++;
          expect(route.request().headers()['x-hub-csrf']).toBeTruthy();
          expect(route.request().postDataJSON()).toEqual({ confirm: true });
          if (failed) return route.fulfill({ status: 409, json: {} });
          granted = true;
          return route.fulfill({ json: { approved: true } });
        }
        await route.fulfill({ json: { threadId: 'fork-ui', source: { threadId: 'source', sessionId: 'session', turn: 3, endedSeq: 7, agentId: 'source-agent', model: 'source-model' }, target: { agentId: 'target', model: 'target-model' }, allowedByPolicy: true, consent: granted ? 'granted' : 'required', contextState: 'pending' } });
      });
      await page.goto('/#/threads/fork-ui');
      await page.getByRole('textbox', { name: '消息' }).fill('保留的草稿');
      await expect(page.getByText('截止第 3 轮（结束序号 7）')).toBeVisible();
      await expect(page.getByText('接收：target · target-model')).toBeVisible();
      await expect(page.getByRole('button', { name: '发送', exact: true })).toBeDisabled();
      await expect(page.getByRole('button', { name: '确认授权' })).toBeDisabled();
      await page.getByRole('checkbox', { name: '我同意将上述历史发送给此目标 Agent。' }).check();
      await page.getByRole('button', { name: '确认授权' }).click();
      await expect(page.getByRole('alert')).toContainText('授权未确认');
      await expect(page.getByRole('textbox', { name: '消息' })).toHaveValue('保留的草稿');
      await page.getByRole('button', { name: '重新读取授权' }).click();
      await page.getByRole('checkbox', { name: '我同意将上述历史发送给此目标 Agent。' }).check();
      failed = false;
      await page.getByRole('button', { name: '确认授权' }).click();
      await expect(page.getByText('历史授权已确认，可以发送首条消息。')).toBeVisible();
      await expect(page.getByRole('button', { name: '发送', exact: true })).toBeEnabled();
      expect(posts).toBe(2); expect(sends).toBe(0);
      expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
    });
    test('策略禁止或无发送权限时不允许历史授权或发送', async ({ page }) => {
      await loginByApi(page);
      let canSend = true, reads = 0;
      await page.route('**/api/threads/fork-blocked', (route) => route.fulfill({ json: { thread: { state: 'empty', threadId: 'fork-blocked', projectId: 'p', agentId: 'target', model: 'model', canSend, context: 'fork' } } }));
      await page.route('**/api/threads/fork-blocked/fork-consent', (route) => { reads++; return route.fulfill({ json: { threadId: 'fork-blocked', source: { threadId: null, sessionId: 's', turn: 1, endedSeq: 2, agentId: 'a', model: 'm' }, target: { agentId: 'target', model: 'model' }, allowedByPolicy: false, consent: 'required', contextState: 'pending' } }); });
      await page.goto('/#/threads/fork-blocked');
      await page.getByRole('textbox', { name: '消息' }).fill('任务');
      await expect(page.getByRole('alert')).toContainText('策略不允许');
      await expect(page.getByRole('button', { name: '发送', exact: true })).toBeDisabled();
      await expect(page.getByRole('button', { name: '确认授权' })).toHaveCount(0);
      canSend = false; await page.reload();
      await expect(page.getByText('你可以查看此对话，但没有发送权限。')).toBeVisible();
      expect(reads).toBe(1);
    });
    test('个人与管理员工具设置依据服务器结果显示', async ({ page }) => {
      await loginByApi(page);
      let personal = 'inherit';
      let enabled = true;
      await page.route('**/api/me/thread-tool-policy', async (route) => {
        if (route.request().method() === 'PATCH') personal = route.request().postDataJSON().personal;
        await route.fulfill({ json: { personal, globalEnabled: enabled, effective: enabled && personal === 'inherit' } });
      });
      await page.route('**/api/admin/thread-tool-policy', async (route) => {
        if (route.request().method() === 'PATCH') enabled = route.request().postDataJSON().enabled;
        await route.fulfill({ json: { enabled } });
      });
      await page.goto('/#/settings/personal/thread-tools');
      await expect(page.getByText('当前可用', { exact: true })).toBeVisible();
      await page.getByLabel('个人设置').selectOption('disabled');
      await expect(page.getByText('当前不可用', { exact: true })).toBeVisible();
      await page.goto('/#/admin/settings');
      const toggle = page.getByRole('switch', { name: '允许 Agent 使用对话工具' });
      await expect(toggle).toBeChecked();
      const saved = page.waitForResponse((response) => response.url().endsWith('/api/admin/thread-tool-policy') && response.request().method() === 'PATCH');
      await toggle.click();
      expect((await saved).status()).toBe(200);
      await expect(toggle).not.toBeChecked();
    });
    test('保存失败后只读回当前值，不假报成功', async ({ page }) => {
      await loginByApi(page);
      let writes = 0;
      await page.route('**/api/me/thread-tool-policy', async (route) => {
        if (route.request().method() === 'PATCH') { writes++; return route.fulfill({ status: 403, json: {} }); }
        return route.fulfill({ json: { personal: 'inherit', globalEnabled: false, effective: false } });
      });
      await page.goto('/#/settings/personal/thread-tools');
      await expect(page.getByText('当前不可用', { exact: true })).toBeVisible();
      await page.getByLabel('个人设置').selectOption('disabled');
      await expect(page.getByText('保存未确认，已重新读取当前设置，请核对。')).toBeVisible();
      await expect(page.getByLabel('个人设置')).toHaveValue('inherit');
      expect(writes).toBe(1);
    });
    test('不存在的旧 Session 不显示为空对话', async ({ page }) => {
      await loginByApi(page);
      await page.route('**/api/threads/nonexistent-ui', (route) => route.fulfill({ status: 404, json: {} }));
      await page.goto('/#/threads/nonexistent-ui');
      await expect(page.getByRole('heading', { name: '开始对话' })).toHaveCount(0);
      await expect(page.getByRole('textbox', { name: '消息' })).toHaveCount(0);
    });
    test('另一端开始对话时保留本设备草稿，不自动发送', async ({ page }) => {
      await loginByApi(page);
      let opened = false;
      let writes = 0;
      await page.route('**/api/threads/other-first', async (route) => {
        if (route.request().method() !== 'GET') writes++;
        return route.fulfill({ json: { thread: opened
          ? { threadId: 'other-first', projectId: 'p', sessionId: 'session', agentId: 'agent', model: 'model', canSend: true }
          : { state: 'empty', threadId: 'other-first', projectId: 'p', agentId: 'agent', model: 'model', canSend: true } } });
      });
      await page.goto('/#/threads/other-first');
      await page.getByRole('textbox', { name: '消息' }).fill('留在本设备的任务');
      opened = true;
      await page.reload();
      await expect(page.getByLabel('本设备保留的文字')).toHaveValue('留在本设备的任务');
      expect(writes).toBe(0);
    });
  });
}
