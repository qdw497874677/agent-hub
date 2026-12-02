import { test, expect, type Page } from '@playwright/test';
import type { AgentDto, CanvasDto, WorkerInfoDto } from '@agent-hub/contract';
import { loginByApi } from './login.ts';

const SHOTS = process.env['E2E_SCREENSHOTS'];

/**
 * 运行面板（「开始会话」）在手机上的信息层级：
 * - 顶上只说「给哪条任务、哪个项目开」，机器 / agent / 模型不在这儿重复；
 * - 机器行里别的机器不可用只留一行汇总（原因、处理办法、重新检测展开才看）；
 * - 常用工作目录方式直接可见、一行一个；「更多创建方式」折叠；
 * - 底部常驻：正在等什么 / 还缺什么 / 这次会开在哪，一个主按钮。
 *   390×430 这种矮视口（键盘弹出后）也点得到「开始」。
 * 桌面保持原样：两个折叠块默认展开、不出现复核行。
 *
 * 不替换机器列表的用例使用 E2E 服务端自带的 worker，不动其生命周期。
 * 需要指定机器状态的用例替换 /api/workers 和画布里的 agent 目录：
 * 不必等待宿主 Worker 或运行时探测，只验界面反馈，不代表 agent 真能启动。
 */

const fixtureWorkerBase = {
  versionStatus: 'current',
  roots: ['/tmp'],
  actions: {
    update: false,
    updateLogs: false,
    disconnect: false,
    rotateCredential: false,
    revokeCredential: false,
    installRuntime: false,
    installComponent: false,
    configureResources: false
  }
} satisfies Pick<WorkerInfoDto, 'versionStatus' | 'roots' | 'actions'>;

/** 登录 + 建项目和任务，先不导航：网络夹具要在页面发请求之前装好。 */
async function preparePanel(page: Page, baseURL: string): Promise<{ projectId: string; name: string }> {
  await loginByApi(page);
  const csrf = (await page.context().cookies()).find((cookie) => cookie.name === 'hub_csrf')?.value ?? '';
  const headers = { origin: baseURL, 'x-hub-csrf': csrf };
  const name = `运行面板 ${Date.now().toString(36)}`;
  const project = (await (await page.request.post('/api/projects', { data: { name }, headers })).json()) as { id: string };
  await page.request.post('/api/tasks', { data: { projectId: project.id, title: '面板里的任务' }, headers });
  return { projectId: project.id, name };
}

async function openCanvas(page: Page, projectId: string): Promise<void> {
  await page.goto(`/#/p/${projectId}/canvas`);
  await page.locator('.react-flow__node-task').filter({ hasText: '面板里的任务' }).getByRole('button', { name: '＋ 会话' }).click();
  await page.getByRole('dialog', { name: '开始会话' }).waitFor();
}

async function openPanel(page: Page, baseURL: string): Promise<string> {
  const { projectId, name } = await preparePanel(page, baseURL);
  await openCanvas(page, projectId);
  return name;
}

/** 抽屉是弹簧上来的：等它停稳再量位置，否则量到的是动画中间帧。 */
async function settleSheet(page: Page): Promise<void> {
  await expect
    .poll(async () =>
      page.evaluate(() => {
        const sheet = document.querySelector('[data-testid="dialog-sheet"]');
        if (sheet === null) return true;
        const transform = getComputedStyle(sheet).transform;
        return transform === 'none' || transform === 'matrix(1, 0, 0, 1, 0, 0)';
      })
    )
    .toBe(true);
}

const FIXTURE_MODEL = 'fixture/ready-model';
const FIXTURE_HINT = 'PATH 里找不到 opencode，可设 OPENCODE_COMMAND 指定路径';
const fixtureAgents = ['A', 'B'].map((label): AgentDto => {
  const capability = { state: 'available' } as const;
  return {
    id: `fixture-agent-${label.toLowerCase()}`,
    label: `测试 Agent ${label}`,
    defaultModel: FIXTURE_MODEL,
    models: [FIXTURE_MODEL],
    options: [],
    capabilities: {
      prompt: capability, interrupt: capability, fork: capability, resume: capability,
      tool_calls: capability, artifacts: capability, structured_events: capability, attachments: capability
    }
  };
});
const fixtureAgentIds = fixtureAgents.map(({ id }) => id);

async function stubAgentCatalog(page: Page, projectId: string): Promise<void> {
  await page.route(`**/api/projects/${projectId}/canvas`, async (route) => {
    const response = await route.fetch();
    const canvas = (await response.json()) as CanvasDto;
    await route.fulfill({ response, json: { ...canvas, agents: fixtureAgents } });
  });
}

/**
 * 两台机器：hub 本机那台 agent 未安装，qdw-nas 正常。项目 / 任务 / 目录使用真服务端。
 */
async function fixtureTwoMachines(page: Page, projectId: string): Promise<void> {
  await stubAgentCatalog(page, projectId);
  const ready: WorkerInfoDto['agentModels'] = fixtureAgentIds.map((agentId) => ({
    agentId,
    models: [FIXTURE_MODEL],
    defaultModel: FIXTURE_MODEL,
    readiness: { state: 'ready' }
  }));
  const down: WorkerInfoDto['agentModels'] = fixtureAgentIds.map((agentId) => ({
    agentId,
    models: [] as string[],
    defaultModel: '',
    readiness: { state: 'unavailable', reason: '未安装', hint: FIXTURE_HINT }
  }));
  const payload: WorkerInfoDto[] = [
    { ...fixtureWorkerBase, workerId: 'fixture-local', label: 'aliyun-server-本机', origin: 'local', state: 'online', agentIds: fixtureAgentIds, agentModels: down },
    { ...fixtureWorkerBase, workerId: 'fixture-nas', label: 'qdw-nas', origin: 'remote', state: 'online', agentIds: fixtureAgentIds, agentModels: ready }
  ];
  await page.route('**/api/workers', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(payload) }));
}

test.describe('390×844', () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test('先看到任务与机器，常用方式直接可见，高级项折叠且选择不丢', async ({ page, baseURL }) => {
    test.setTimeout(180_000);
    const projectName = await openPanel(page, baseURL!);
    const run = page.getByRole('dialog', { name: '开始会话' });

    // 1）目标摘要：任务名 + 项目名。机器 / agent / 模型不在这里重复，下面选择区和底部复核行会写。
    const target = page.getByTestId('derive-target');
    await expect(target).toBeVisible();
    await expect(target).toContainText('面板里的任务');
    await expect(target).toContainText(projectName);
    await expect(target).not.toContainText('自动');
    const workers = (await (await page.request.get('/api/workers')).json()) as Array<{ label: string; state: string; agentIds?: string[] }>;
    const online = workers.find((worker) => worker.state === 'online' && (worker.agentIds?.length ?? 0) > 0);

    // 2）这台机器上默认的 agent 可能暂时用不了（没登录 / 检测超时）：换一个能用的，
    //    再去看工作目录。不然这条用例会被别的机器状态带着跑。
    const agentSection = page.getByTestId('derive-agent-section');
    const agentSelect = page.locator('#derive-agent');
    const wasOpen = (await agentSection.getByRole('button', { name: /agent 与模型/ }).getAttribute('aria-expanded')) === 'true';
    if (!wasOpen) await agentSection.getByRole('button', { name: /agent 与模型/ }).click();
    if ((await agentSelect.locator('option:checked').evaluate((el) => (el as HTMLOptionElement).disabled)) === true) {
      const usable = await agentSelect.locator('option:not([disabled])').first().getAttribute('value');
      if (usable !== null) await agentSelect.selectOption(usable);
    }
    if (!wasOpen) await agentSection.getByRole('button', { name: /agent 与模型/ }).click();

    // 3）机器列表是异步到的：等唯一一台可用机器被选中，再说缺什么（不是只给个灰按钮）。
    //    冷启动时 worker 可能比页面晚十几秒，所以这里轮询，不赌一次渲染。
    await expect
      .poll(async () => (await page.getByTestId('derive-start-hint').innerText()).trim(), { timeout: 60_000 })
      .toContain('工作目录');

    // 4）三种工作目录方式都在明面上，逐个可达（不被折叠藏起来）
    for (const name of [/新建临时工作目录/, /新建隔离目录/, /新建持久工作目录/]) {
      const radio = run.getByRole('radio', { name });
      await radio.scrollIntoViewIfNeeded();
      await expect(radio).toBeVisible();
    }

    // 5）高级方式折进「更多创建方式」；选中项在展开/收起后都不丢
    const advanced = page.getByTestId('ws-advanced');
    await expect(advanced).toBeVisible();
    await expect(advanced.locator('summary')).toContainText('更多创建方式');
    await run.getByRole('radio', { name: /新建临时工作目录/ }).click();
    await expect(run.getByRole('radio', { name: /新建临时工作目录/ })).toHaveAttribute('aria-checked', 'true');
    await advanced.locator('summary').click();
    await expect(page.getByTestId('ws-advanced')).toHaveAttribute('open', '');
    await advanced.locator('summary').click();
    await expect(run.getByRole('radio', { name: /新建临时工作目录/ })).toHaveAttribute('aria-checked', 'true');

    // 6）agent/资产 折叠成摘要，摘要写着当前选择（不用展开就知道会用什么）
    const agent = page.getByTestId('derive-agent-section');
    const assets = page.getByTestId('derive-assets-section');
    await agent.scrollIntoViewIfNeeded();
    await expect(agent.getByRole('button', { name: /agent 与模型/ })).toContainText('agent 与模型');
    await expect(agent.getByRole('button', { name: /agent 与模型/ })).toContainText(' · ');
    // 资产默认收起：摘要写着这次带几项
    await expect(assets).not.toHaveAttribute('open', '');
    await expect(assets.locator('summary')).toContainText('资产');

    // 7）选好临时目录后提示消失、按钮可点；底部复核行念出机器 / 目录 / agent / 模型
    await settleSheet(page);
    const start = run.getByRole('button', { name: '开始', exact: true });
    await expect(start).toBeEnabled();
    await expect(page.getByTestId('derive-start-hint')).toHaveCount(0);
    const review = page.getByTestId('derive-review');
    await expect(review).toBeVisible();
    if (online) await expect(review).toContainText(online.label);
    await expect(review).toContainText('新建临时工作目录');
    await expect(review).toContainText(' · ');
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/390-ready.png`, fullPage: false });
    const box = await start.boundingBox();
    expect(box!.height).toBeGreaterThanOrEqual(43.5);
    expect(box!.y + box!.height).toBeLessThanOrEqual(844);
  });
});

test.describe('390×844 · 唯一在线机器但当前 agent 不可用（网络夹具）', () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test('换 Agent 展开并聚焦原选择器，随后机器、目录和开始都可用', async ({ page, baseURL }) => {
    test.setTimeout(180_000);
    const { projectId } = await preparePanel(page, baseURL!);
    await stubAgentCatalog(page, projectId);
    const [downId, readyId] = fixtureAgentIds;
    const models: NonNullable<WorkerInfoDto['agentModels']> = fixtureAgentIds.map((agentId) =>
      agentId === downId
        ? { agentId, models: [], defaultModel: '', readiness: { state: 'unavailable', reason: '未安装', hint: FIXTURE_HINT } }
        : { agentId, models: [FIXTURE_MODEL], defaultModel: FIXTURE_MODEL, readiness: { state: 'ready' } }
    );
    // 唯一一台在线机器：第一个 Agent 未安装，其余可用。
    const worker: WorkerInfoDto = {
      ...fixtureWorkerBase,
      workerId: 'fixture-only-online',
      label: '唯一在线机',
      origin: 'remote',
      state: 'online',
      agentIds: fixtureAgentIds,
      agentModels: models
    };
    let readinessChanged = false;
    await page.route('**/api/workers', (route) => route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify([readinessChanged ? {
        ...worker,
        agentModels: models.map((model) => model.agentId === readyId
          ? { ...model, models: [], defaultModel: '', readiness: { state: 'unavailable', reason: '未安装', hint: FIXTURE_HINT } }
          : model.agentId === downId ? { ...model, models: [FIXTURE_MODEL], defaultModel: FIXTURE_MODEL, readiness: { state: 'ready' } } : model)
      } : worker])
    }));
    await openCanvas(page, projectId);
    const run = page.getByRole('dialog', { name: '开始会话' });
    await settleSheet(page);

    // 1）默认跳过不可用 Agent。明确选择后，探测变化不应偷偷替换它。
    const section = page.getByTestId('derive-agent-section');
    if ((await section.getByRole('button', { name: /agent 与模型/ }).getAttribute('aria-expanded')) === 'false') await section.getByRole('button', { name: /agent 与模型/ }).click();
    const picker = page.locator('#derive-agent');
    await expect(picker).toHaveValue(readyId!);
    await picker.dispatchEvent('change');
    readinessChanged = true;
    const message = page.getByTestId('machine-availability');
    await expect(message).toHaveAttribute('data-kind', 'agent-unavailable');
    await expect(picker).toHaveValue(readyId!);
    await expect(run.locator('#derive-model')).toBeDisabled();
    await expect(message).toContainText('暂时都用不了');
    await expect(message).not.toContainText('现在没有在线的机器');
    const switchAgent = page.getByTestId('derive-switch-agent');
    await expect(switchAgent).toBeVisible();
    const switchBox = await switchAgent.boundingBox();
    expect(switchBox!.height).toBeGreaterThanOrEqual(43.5);
    const overflow = await page.evaluate(() => {
      const dialog = document.querySelector('[role="dialog"]');
      const pageOverflow = document.documentElement.scrollWidth - document.documentElement.clientWidth;
      return Math.max(pageOverflow, dialog === null ? 0 : dialog.scrollWidth - dialog.clientWidth);
    });
    expect(overflow).toBeLessThanOrEqual(1);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/390-agent-unavailable.png` });

    // 2）先收起手机上的 agent 折叠区，确认「换 Agent」会自己展开并聚焦选择器
    if ((await section.getByRole('button', { name: /agent 与模型/ }).getAttribute('aria-expanded')) === 'true') await section.getByRole('button', { name: /agent 与模型/ }).click();
    await expect(section.getByRole('button', { name: /agent 与模型/ })).toHaveAttribute('aria-expanded', 'false');
    await switchAgent.click();
    await expect(section.getByRole('button', { name: /agent 与模型/ })).toHaveAttribute('aria-expanded', 'true');
    await expect(picker).toBeFocused();
    await expect(picker).toBeVisible();

    // 3）手动换为另一已就绪的 Agent：机器可用，目录可选，开始可用。
    await picker.selectOption(downId!);
    await expect(message).toHaveCount(0);
    await expect(run).toContainText('唯一在线机');
    await expect(page.getByTestId('derive-start-hint')).toContainText('工作目录');
    await run.getByRole('radio', { name: /新建空的临时目录/ }).click();
    const start = run.getByRole('button', { name: '开始', exact: true });
    await expect(start).toBeEnabled();
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/390-agent-switched.png` });
  });

  test('唯一机器离线：说全离线，不给「换 Agent」', async ({ page, baseURL }) => {
    test.setTimeout(120_000);
    const { projectId } = await preparePanel(page, baseURL!);
    await stubAgentCatalog(page, projectId);
    const worker: WorkerInfoDto = {
      ...fixtureWorkerBase,
      workerId: 'fixture-offline',
      label: '离线机',
      origin: 'remote',
      state: 'offline',
      agentIds: fixtureAgentIds,
      agentModels: fixtureAgentIds.map((agentId) => ({ agentId, models: [FIXTURE_MODEL], defaultModel: FIXTURE_MODEL, readiness: { state: 'ready' } }))
    };
    await page.route('**/api/workers', (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([worker]) })
    );
    await openCanvas(page, projectId);
    await settleSheet(page);

    const message = page.getByTestId('machine-availability');
    await expect(message).toHaveAttribute('data-kind', 'all-offline');
    await expect(message).toContainText('现在没有在线的机器');
    // 全离线是机器问题，不是当前 agent 的问题：不要摆一个换了也没用的「换 Agent」
    await expect(page.getByTestId('derive-switch-agent')).toHaveCount(0);
    await expect(page.getByTestId('derive-start-hint')).toContainText('先让一台机器上线');
    const start = page.getByRole('dialog', { name: '开始会话' }).getByRole('button', { name: '开始', exact: true });
    await expect(start).toBeDisabled();
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/390-all-offline.png` });
  });
});

test.describe('390×844 · 多台机器（网络夹具）', () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test('别的机器不可用只留一行汇总，展开才看原因', async ({ page, baseURL }) => {
    test.setTimeout(180_000);
    const { projectId } = await preparePanel(page, baseURL!);
    await fixtureTwoMachines(page, projectId);
    await openCanvas(page, projectId);
    const run = page.getByRole('dialog', { name: '开始会话' });
    await settleSheet(page);

    // 不可用的那台灰掉并带原因；能用的那台自动选中
    await expect(run.getByRole('radio', { name: /aliyun-server-本机/ })).toBeDisabled();
    await expect(run.getByRole('radio', { name: /qdw-nas/ })).toHaveAttribute('aria-checked', 'true');

    // 诊断收成一行入口：灰掉的格子已经写着原因，这里不再把同一句话念一遍；详情默认收着
    const status = run.getByTestId('harness-unavailable');
    await expect(status).toBeVisible();
    const summary = status.locator('summary');
    await expect(summary).toContainText('为什么用不了');
    await expect(summary).toContainText('aliyun-server-本机');
    await expect(summary).not.toContainText('未安装');
    await expect(status).not.toHaveAttribute('open', '');
    await expect(status.getByTestId('harness-unavailable-item')).toBeHidden();
    await expect(status.getByTestId('harness-recheck')).toBeHidden();
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/390-two-machines.png` });

    // 选中机器的工作目录区就在这一行下面，不被警告挤走
    await expect(run.getByTestId('ws-none-linked')).toContainText('这台机器上还没有');
    await expect(run.getByRole('radio', { name: /新建空的临时目录/ })).toBeVisible();

    // 展开才看处理办法与「重新检测」
    await summary.click();
    await expect(status).toHaveAttribute('open', '');
    await expect(status.getByTestId('harness-unavailable-item')).toBeVisible();
    await expect(status.getByTestId('harness-unavailable-item')).toContainText('未安装');
    await expect(status).toContainText('OPENCODE_COMMAND');
    await expect(status.getByTestId('harness-recheck')).toBeVisible();
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/390-two-machines-expanded.png` });

    // 收起后不挡路；主按钮始终在屏内
    await summary.click();
    await expect(status).not.toHaveAttribute('open', '');
    const start = run.getByRole('button', { name: '开始', exact: true });
    await expect(start).toBeVisible();
    await expect(page.getByTestId('derive-start-hint')).toContainText('工作目录');
  });
});

test.describe('320×568 · 多台机器（网络夹具）', () => {
  test.use({ viewport: { width: 320, height: 568 } });

  test('窄屏不横向溢出，状态一行，工作目录区和主按钮都在', async ({ page, baseURL }) => {
    test.setTimeout(180_000);
    const { projectId } = await preparePanel(page, baseURL!);
    await fixtureTwoMachines(page, projectId);
    await openCanvas(page, projectId);
    const run = page.getByRole('dialog', { name: '开始会话' });
    await settleSheet(page);

    const summary = run.getByTestId('harness-unavailable').locator('summary');
    await expect(summary).toBeVisible();
    await expect(summary).toContainText('为什么用不了');
    await expect(summary).toContainText('aliyun-server-本机');
    // 摘要是一行，不是一小段：单行高度（含内边距）不该超过两行
    const summaryBox = await summary.boundingBox();
    expect(summaryBox!.height).toBeLessThan(56);

    // 抽屉里的内容不横向溢出（长机器名截断，不撑破）
    const overflow = await page.evaluate(() => {
      const dialog = document.querySelector('[role="dialog"]');
      return dialog === null ? 0 : dialog.scrollWidth - dialog.clientWidth;
    });
    expect(overflow).toBeLessThanOrEqual(1);
    await expect(run.getByTestId('ws-none-linked')).toBeVisible();
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/320-two-machines.png` });
    const start = run.getByRole('button', { name: '开始', exact: true });
    const box = await start.boundingBox();
    expect(box!.y + box!.height).toBeLessThanOrEqual(568);
  });
});

test.describe('390×430（键盘弹出后的高度）', () => {
  test.use({ viewport: { width: 390, height: 430 } });

  test('底部操作区与禁用原因始终在视口里', async ({ page, baseURL }) => {
    test.setTimeout(180_000);
    await openPanel(page, baseURL!);
    const run = page.getByRole('dialog', { name: '开始会话' });
    const hint = page.getByTestId('derive-start-hint');
    const start = run.getByRole('button', { name: '开始', exact: true });
    await settleSheet(page);
    await expect(hint).toBeVisible();
    await expect(start).toBeVisible();
    const box = await start.boundingBox();
    expect(box!.height).toBeGreaterThanOrEqual(43.5);
    expect(box!.y + box!.height).toBeLessThanOrEqual(430);
    // 内容区是真在滚的，不是被底部挡死
    const scrollable = await page.evaluate(() => {
      const panel = document.querySelector('[role="dialog"]');
      const scroller = [...(panel?.querySelectorAll('div') ?? [])].find((el) => el.scrollHeight > el.clientHeight + 8);
      return scroller === undefined ? 0 : scroller.scrollHeight - scroller.clientHeight;
    });
    expect(scrollable).toBeGreaterThan(0);
  });
});

test.describe('390×844 · 触屏抽屉', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test('短拖松手后复位，长拖关闭', async ({ page, baseURL }) => {
    const { projectId } = await preparePanel(page, baseURL!);
    await fixtureTwoMachines(page, projectId);
    await openCanvas(page, projectId);
    const run = page.getByRole('dialog', { name: '开始会话' });
    const grabber = run.getByTestId('dialog-grabber');
    await expect(run.getByRole('radio', { name: /新建空的临时目录/ })).toBeVisible();
    const cdp = await page.context().newCDPSession(page);
    const dragDown = async (distance: number) => {
      await settleSheet(page);
      const origin = (await grabber.boundingBox())!;
      const x = origin.x + origin.width / 2;
      const y = origin.y + origin.height / 2;
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
      for (let step = 1; step <= 4; step++) {
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: y + distance * step / 4 }] });
      }
      await expect.poll(async () => (await grabber.boundingBox())!.y - origin.y, { timeout: 5000 }).toBeCloseTo(distance, 0);
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      return origin.y;
    };
    const startY = await dragDown(44);
    await expect(run).toBeVisible();
    await settleSheet(page);
    expect((await grabber.boundingBox())!.y).toBeCloseTo(startY, 0);
    await dragDown(110);
    await expect(run).toHaveCount(0);
  });
});

test.describe('1440×900', () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test('桌面不折叠：agent 与资产直接展开，底栏显示复核或未就绪原因', async ({ page, baseURL }) => {
    test.setTimeout(180_000);
    await openPanel(page, baseURL!);
    const run = page.getByRole('dialog', { name: '开始会话' });
    await expect(page.getByTestId('derive-target')).toBeHidden();
    await expect(page.getByTestId('ws-advanced')).toHaveCount(0);
    const agent = page.getByTestId('derive-agent-section');
    await expect(agent.locator(':scope > button[aria-expanded]')).toHaveCount(1);
    await expect(agent.locator(':scope > button[aria-expanded]')).toBeHidden();
    await expect(run.locator('#derive-agent')).toBeVisible();
    await expect(run.locator('#derive-model')).toBeVisible();
    await expect(page.getByTestId('derive-assets-section')).toHaveAttribute('open', '');
    await expect(run.getByRole('button', { name: '开始', exact: true })).toBeVisible();
    // 已就绪时桌面也可在底栏复核选择；未就绪时显示原因。
    if (await page.getByTestId('derive-review').count()) await expect(page.getByTestId('derive-review')).toBeVisible();
    else await expect(page.getByTestId('derive-start-hint')).toBeVisible();
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/desktop-1440.png` });
  });

  for (const reducedMotion of ['no-preference', 'reduce'] as const) {
    test(`桌面弹窗 Escape / 遮罩关闭，焦点回到触发按钮 (${reducedMotion})`, async ({ page, baseURL }) => {
      await page.emulateMedia({ reducedMotion });
      const { projectId } = await preparePanel(page, baseURL!);
      await page.goto(`/#/p/${projectId}/canvas`);
      const trigger = page.locator('.react-flow__node-task').filter({ hasText: '面板里的任务' }).getByRole('button', { name: '＋ 会话' });
      const run = page.getByRole('dialog', { name: '开始会话' });
      await page.evaluate(() => {
        document.addEventListener('transitionrun', (event: TransitionEvent) => {
          if (!(event.target instanceof HTMLElement) || event.target.getAttribute('aria-label') !== '开始会话' || event.propertyName !== 'opacity') return;
          if (!event.target.closest('[data-closing]')) document.documentElement.setAttribute('data-test-dialog-enter', 'true');
        });
        // getAnimations 刷新关闭态的样式，避免机器忙时在绘制下一帧之前就到达退出计时。
        new MutationObserver((records) => {
          for (const { target } of records) {
            if (!(target instanceof HTMLElement) || target.dataset.closing !== 'true') continue;
            const panel = target.querySelector('[role="dialog"][aria-label="开始会话"]');
            if (panel?.getAnimations().some((motion) => motion instanceof CSSTransition && motion.transitionProperty === 'opacity')) {
              document.documentElement.setAttribute('data-test-dialog-exit', 'true');
            }
          }
        }).observe(document.body, { attributes: true, subtree: true, attributeFilter: ['data-closing'] });
      });
      await trigger.focus();
      await page.keyboard.press('Enter');
      await expect(run).toBeFocused();
      if (reducedMotion === 'no-preference') {
        await expect(page.locator('html')).toHaveAttribute('data-test-dialog-enter', 'true');
        await expect(run).toHaveCSS('opacity', '1');
      } else {
        await expect(run).toHaveCSS('transition-duration', '0s');
      }
      await page.keyboard.press('Escape');
      await expect(run).toHaveCount(0);
      await expect(trigger).toBeFocused();
      if (reducedMotion === 'no-preference') {
        await expect(page.locator('html')).toHaveAttribute('data-test-dialog-exit', 'true');
      }

      await page.keyboard.press('Enter');
      await expect(run).toBeFocused();
      await page.getByTestId('dialog-scrim').click({ position: { x: 12, y: 12 } });
      await expect(run).toHaveCount(0);
      await expect(trigger).toBeFocused();
    });
  }
});
