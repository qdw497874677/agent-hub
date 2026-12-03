import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { ensureFakeWorker, FAKE_AGENT_ID, stopFakeWorker } from './fake-worker.ts';
import { loginByApi } from './login.ts';
import { draftText, expectDraft } from './composer-draft.ts';

/**
 * 照 t3code 补上的四件事：富文本输入框、消息下方的时间 + 操作行、玻璃质感、动效（含减少动态效果）。
 * 全程假 agent，不调用任何真实模型。
 */
const shots = process.env['E2E_SCREENSHOTS'];

async function seed(page: Page, baseURL: string, label: string) {
  const dir = mkdtempSync(join(tmpdir(), 'e2e-t3-extras-'));
  writeFileSync(join(dir, 'README.md'), '# demo\n');
  writeFileSync(join(dir, 'notes.txt'), 'notes\n');
  await loginByApi(page);
  const workerId = await ensureFakeWorker(page, baseURL);
  const csrf = (await page.context().cookies()).find((cookie) => cookie.name === 'hub_csrf')!.value;
  const headers = { origin: baseURL, 'x-hub-csrf': csrf };
  const post = async (url: string, data: object) => {
    const response = await page.request.post(url, { data, headers });
    expect(response.ok(), await response.text()).toBe(true);
    return response.json();
  };
  const project = await post('/api/projects', { name: `t3 补充 ${label}`, rootPath: dir, workerId }) as { id: string };
  const task = await post('/api/tasks', { projectId: project.id, title: '富文本与操作行' }) as { id: string };
  const session = await post('/api/sessions/derive', { taskId: task.id, agentId: FAKE_AGENT_ID, model: '' }) as { id: string };
  return { dir, project, session, post };
}

for (const width of [1280, 390]) {
  test.describe(`t3 补充 ${width}px`, () => {
    test.use({ viewport: { width, height: 844 }, hasTouch: width < 600, isMobile: width < 600 });
    test.afterEach(stopFakeWorker);

    test('富文本输入框：样式就地渲染，发出去的是原文；@ / 菜单、换行、粘贴、草稿都照旧', async ({ page, baseURL }) => {
      const { dir, project, session } = await seed(page, baseURL!, `输入框 ${width}`);
      try {
        await page.goto(`/#/p/${project.id}/focus/${session.id}`);
        const box = page.getByRole('textbox', { name: '发送消息' });
        await expect(box).toBeVisible();
        await expect(box).toHaveAttribute('contenteditable', 'true');
        await expect(box).toHaveAttribute('aria-multiline', 'true');
        await box.click();

        // 打 **粗体** 和 `代码`：就地变样式，草稿还是原文
        await page.keyboard.type('先说 **重点** 再看 `a.ts` 结束');
        await expect(box.locator('strong')).toHaveText('重点');
        await expect(box.locator('code')).toHaveText('a.ts');
        await expectDraft(box, '先说 **重点** 再看 `a.ts` 结束');

        // Enter 换行（不发送），Shift+Enter 也是换行
        await page.keyboard.press('Enter');
        await page.keyboard.type('第二行');
        await page.keyboard.press('Shift+Enter');
        await page.keyboard.type('第三行');
        await expectDraft(box, '先说 **重点** 再看 `a.ts` 结束\n第二行\n第三行');

        // 输入法直接上屏的中文（insertText，和 IME 提交同一条路）
        await page.keyboard.insertText('，中文输入');
        await expectDraft(box, '先说 **重点** 再看 `a.ts` 结束\n第二行\n第三行，中文输入');

        // 粘贴多行纯文字：原样，空行和多空格都在
        await box.fill('');
        await expectDraft(box, '');
        await page.evaluate(() => {
          const target = document.querySelector('[data-testid="composer-editor"]')!;
          const data = new DataTransfer();
          data.setData('text/plain', 'a  b\n\n**不解析**');
          data.setData('text/html', '<h1>标题</h1>');
          target.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
        });
        await expectDraft(box, 'a  b\n\n**不解析**');
        await expect(box.locator('h1')).toHaveCount(0);

        // @ 引用文件：菜单出现，选中后变成待发附件
        await box.fill('');
        await page.keyboard.type('@READ');
        const files = page.getByRole('listbox', { name: '项目文件' });
        await expect(files.getByRole('option', { name: /README\.md/ })).toBeVisible();
        await page.keyboard.press('Enter');
        await expect(page.getByRole('list', { name: '待发送的附件' })).toContainText('README.md');
        await expectDraft(box, '');

        // / 命令：只在开头触发，Escape 收起
        await page.keyboard.type('/ne');
        const commands = page.getByRole('listbox', { name: '命令' });
        await expect(commands.getByRole('option', { name: /\/new/ })).toBeVisible();
        await page.keyboard.press('Escape');
        await expect(commands).toHaveCount(0);
        await box.fill('');

        // 代码块：``` + 空格
        await page.keyboard.type('``` ');
        await expect(box.locator('pre')).toHaveCount(1);
        await page.keyboard.type('const x = 1;');
        await expectDraft(box, '```\nconst x = 1;\n```');
        if (shots) await page.screenshot({ path: join(shots, `t3-extras-composer-${width}.png`) });

        // ⌘/Ctrl+Enter 发送：服务端收到的就是原文
        await box.fill('');
        await page.keyboard.type('发出 **原文**');
        const sent = page.waitForRequest((request) => request.method() === 'POST' && new URL(request.url()).pathname === `/api/sessions/${session.id}/prompt`);
        await page.keyboard.press('ControlOrMeta+Enter');
        const body = (await sent).postDataJSON() as { text: string; attachments: { kind: string; path?: string }[] };
        expect(body.text).toBe('发出 **原文**');
        expect(body.attachments.map((item) => item.path)).toEqual(['README.md']);
        await expectDraft(box, '');
        await expect(page.getByRole('log', { name: '会话记录' }).getByTestId('msg-user').last()).toContainText('发出 **原文**');

        // 草稿换会话保留：离开再回来，原文和样式都在
        await box.click();
        await page.keyboard.type('留着 **草稿**');
        await page.goto('/#/home');
        await page.goto(`/#/p/${project.id}/focus/${session.id}`);
        await expectDraft(page.getByRole('textbox', { name: '发送消息' }), '留着 **草稿**');
        await expect(page.getByRole('textbox', { name: '发送消息' }).locator('strong')).toHaveText('草稿');
        expect(await draftText(page.getByRole('textbox', { name: '发送消息' }))).toBe('留着 **草稿**');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    test('消息下方：时间 + 操作图标，「⋯」和「从这里重来」照旧', async ({ page, baseURL }) => {
      const { dir, project, session, post } = await seed(page, baseURL!, `操作行 ${width}`);
      try {
        await page.goto(`/#/p/${project.id}/focus/${session.id}`);
        await post(`/api/sessions/${session.id}/prompt`, { text: 'please-test-message-actions\n用户正文', briefing: false });
        const log = page.getByRole('log', { name: '会话记录' });
        const user = log.getByTestId('msg-user').filter({ hasText: '用户正文' });
        const assistant = log.getByTestId('msg-assistant').filter({ hasText: '第一行' });
        await expect(assistant.getByText('第二行', { exact: true })).toBeVisible();
        const clock = /^\d{2}:\d{2}$/;
        await expect(user.getByTestId('message-time')).toHaveText(clock);
        await expect(assistant.getByTestId('message-time')).toHaveText(clock);
        const userFooter = (await user.getByTestId('message-footer').boundingBox())!;
        const bubble = (await user.getByText('用户正文').boundingBox())!;
        const row = (await user.boundingBox())!;
        expect(userFooter.y, '时间行在气泡下面').toBeGreaterThan(bubble.y + bubble.height - 1);
        expect(Math.abs(userFooter.x + userFooter.width - (row.x + row.width)), '用户消息的操作行靠右').toBeLessThan(2);
        const assistantFooter = (await assistant.getByTestId('message-footer').boundingBox())!;
        expect(Math.abs(assistantFooter.x - (await assistant.boundingBox())!.x), '助手消息的操作行靠左').toBeLessThan(2);

        if (width < 600) {
          // 触屏：常显，⋯ 至少 44px，菜单里有复制 / 引用 / 从这里重来
          await expect(user.getByTestId('message-time')).toHaveCSS('opacity', '1');
          const trigger = user.getByTestId('message-actions-trigger');
          const size = (await trigger.boundingBox())!;
          expect(size.width).toBeGreaterThanOrEqual(44);
          await trigger.tap();
          const menu = page.getByRole('menu', { name: '消息操作' });
          await expect(menu.getByTestId('message-copy')).toBeFocused();
          await expect(menu.getByTestId('message-quote')).toBeVisible();
          await expect(menu.getByTestId('msg-rewind')).toBeVisible();
          if (shots) await page.screenshot({ path: join(shots, `t3-extras-footer-menu-${width}.png`) });
          await menu.getByTestId('msg-rewind').tap();
        } else {
          // 桌面：平时淡出，悬停淡入；图标是复制 / 引用 / 从这里重来，⋯ 里是同样的动作
          await page.mouse.move(0, 0);
          await expect(user.getByTestId('message-actions')).toHaveCSS('opacity', '0');
          await user.hover();
          await expect(user.getByTestId('message-actions')).toHaveCSS('opacity', '1');
          await expect(user.getByTestId('message-time')).toHaveCSS('opacity', '1');
          await expect(user.getByRole('button', { name: '复制消息' })).toBeVisible();
          await expect(user.getByRole('button', { name: '引用到输入框' })).toBeVisible();
          await expect(user.getByRole('button', { name: '从这里重来' })).toBeVisible();
          await expect(assistant.getByRole('button', { name: '从这里重来' })).toHaveCount(0);
          if (shots) await page.screenshot({ path: join(shots, `t3-extras-footer-${width}.png`) });
          await user.getByTestId('msg-menu').click();
          const menu = page.getByRole('menu', { name: '消息操作' });
          await expect(menu.getByTestId('msg-rewind')).toBeVisible();
          await page.keyboard.press('Escape');
          await expect(menu).toHaveCount(0);
          await user.hover();
          await user.getByTestId('message-rewind').click();
        }
        await expect(page.getByTestId('rewind-dialog')).toBeVisible();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    test('玻璃质感与动效：浮层 / 遮罩 / 输入框模糊；减少动态效果时不动', async ({ page, baseURL }) => {
      const { dir, project, session, post } = await seed(page, baseURL!, `玻璃 ${width}`);
      try {
        await page.goto(`/#/p/${project.id}/focus/${session.id}`);
        await post(`/api/sessions/${session.id}/prompt`, { text: 'please-test-message-actions\n用户正文', briefing: false });
        const log = page.getByRole('log', { name: '会话记录' });
        const user = log.getByTestId('msg-user').filter({ hasText: '用户正文' });
        await expect(user).toBeVisible();
        const blur = (selector: string) => page.locator(selector).first().evaluate((node) => getComputedStyle(node).backdropFilter);
        expect(await blur('[data-testid="composer-surface"]')).toContain('blur(');

        const openMenu = async () => {
          if (width < 600) await user.getByTestId('message-actions-trigger').tap();
          else { await user.hover(); await user.getByTestId('msg-menu').click(); }
          const menu = page.getByRole('menu', { name: '消息操作' });
          await expect(menu).toBeVisible();
          return menu;
        };
        let menu = await openMenu();
        const style = await menu.evaluate((node) => ({ blur: getComputedStyle(node).backdropFilter, transition: getComputedStyle(node).transitionDuration, background: getComputedStyle(node).backgroundColor }));
        expect(style.blur, '深色 16px / 浅色 12px 模糊').toMatch(/blur\(1[26]px\)/);
        expect(style.transition).toContain('0.12s');
        expect(style.background, '半透明底').toMatch(/rgba?\(.*,\s*0?\.\d+\)|color\(srgb .* \/ 0\.\d+\)|oklab\(.* \/ 0\.\d+\)/);
        if (shots) await page.screenshot({ path: join(shots, `t3-extras-glass-menu-${width}.png`) });
        await page.keyboard.press('Escape');

        // 对话框遮罩：压暗 + 模糊
        if (width < 600) { await user.getByTestId('message-actions-trigger').tap(); await page.getByRole('menu', { name: '消息操作' }).getByTestId('msg-rewind').tap(); }
        else { await user.hover(); await user.getByTestId('message-rewind').click(); }
        await expect(page.getByTestId('rewind-dialog')).toBeVisible();
        const scrim = await page.locator('.glass-backdrop').first().evaluate((node) => getComputedStyle(node).backdropFilter);
        expect(scrim).toContain('blur(4px)');
        if (shots) await page.screenshot({ path: join(shots, `t3-extras-glass-dialog-${width}.png`) });
        await page.keyboard.press('Escape');
        await expect(page.getByTestId('rewind-dialog')).toHaveCount(0);

        // 减少动态效果：浮层直接出现，没有过渡
        await page.emulateMedia({ reducedMotion: 'reduce' });
        menu = await openMenu();
        expect(await menu.evaluate((node) => getComputedStyle(node).transitionDuration)).toBe('0s');
        await page.keyboard.press('Escape');
        await page.emulateMedia({ reducedMotion: 'no-preference' });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
}
