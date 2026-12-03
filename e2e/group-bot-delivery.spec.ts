import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type APIResponse } from '@playwright/test';
import type { GroupDeliveryDto, GroupPostDto, GroupThreadDto, GroupViewDto, SessionDto } from '@agent-hub/contract';
import { ensureFakeWorker, FAKE_AGENT_ID, stopFakeWorker } from './fake-worker.ts';
import { loginByApi } from './login.ts';

type Id = { id: string };
type Entry = { seq: number; event: { kind: string; text?: string; deliveryId?: string; outcome?: string } };
type Receipt = { id: string; sessionId: string; seq: number; state: string; attempt: number };
type Chain = { thread: GroupThreadDto & { rootPostId: string }; deliveries: GroupDeliveryDto[] };

async function json<T>(request: Promise<APIResponse>): Promise<T> {
  const response = await request;
  expect(response.ok(), `${response.url()}: ${await response.text()}`).toBe(true);
  return response.json();
}

for (const mode of ['direct', 'host'] as const) {
  test(`首条群消息经 ${mode === 'direct' ? '@' : '主持人'} 真实投递并恰好回复一次`, async ({ page, baseURL }, info) => {
    test.setTimeout(90_000);
    await loginByApi(page);
    const csrf = (await page.context().cookies()).find((c) => c.name === 'hub_csrf')!.value;
    const headers = { origin: baseURL!, 'x-hub-csrf': csrf };
    const post = (path: string, data: object) => page.request.post(path, { data, headers });
    const get = <T>(path: string) => json<T>(page.request.get(path));
    const rootPath = mkdtempSync(join(tmpdir(), 'group-delivery-'));
    const tag = Date.now().toString(36);
    const member = `member${tag}`;
    const host = `host${tag}`;
    const roles = mode === 'direct' ? [member] : [host, member];
    const markCount = (key: string) => {
      const file = join(rootPath, `mark-${key}.started`);
      return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').length : 0;
    };
    // The journal prompt, durable delivery and worker terminal must be the *same* turn, not three unrelated events.
    const verifyTurn = async (sessionId: string, key: string, acceptedId?: string) => {
      const api = `/api/sessions/${sessionId}`;
      await expect.poll(async () => {
        const entries = await get<Entry[]>(`${api}/events`);
        return entries.filter((e) => e.event.kind === 'ended').map((e) => e.event.outcome);
      }, { message: `terminal for ${key} on ${sessionId}`, timeout: 20_000 }).toEqual(['done']);
      const entries = await get<Entry[]>(`${api}/events`);
      const prompts = entries.filter((e) => e.event.kind === 'prompt');
      expect(prompts).toHaveLength(1);
      expect(prompts[0].event.text).toContain(`please-mark:${key}`);
      await expect.poll(async () => (await get<Receipt[]>(`${api}/deliveries`)).map((d) => d.state),
        { message: `delivery for ${key} on ${sessionId}` }).toEqual(['delivered']);
      const deliveries = await get<Receipt[]>(`${api}/deliveries`);
      expect(deliveries).toHaveLength(1);
      expect(deliveries[0]).toMatchObject({ sessionId, seq: prompts[0].seq, state: 'delivered', attempt: 1 });
      const ended = entries.filter((e) => e.event.kind === 'ended').map((e) => [e.event.deliveryId, e.event.outcome]);
      expect(ended).toEqual([[deliveries[0].id, 'done']]);
      if (acceptedId) expect(deliveries[0].id).toBe(acceptedId);
      console.log(`turn ${key}: session=${sessionId} prompt=${prompts[0].seq} delivery=${deliveries[0].id} delivered/1 ended=done`);
    };

    try {
      const workerId = await ensureFakeWorker(page, baseURL!, FAKE_AGENT_ID, { agentArgs: ['--gate-dir', rootPath, '--group-assignee', member] });
      const project = await json<Id>(post('/api/projects', { name: `group ${mode} ${tag}`, rootPath, workerId }));
      const task = await json<Id>(post('/api/tasks', { projectId: project.id, title: '同机、同 agent 正控制' }));
      const control = await json<SessionDto>(post('/api/sessions/derive', { taskId: task.id, agentId: FAKE_AGENT_ID, model: '', workerId }));
      expect(control).toMatchObject({ taskId: task.id, agentId: FAKE_AGENT_ID, workerId, workspaceId: expect.any(String) });
      const accepted = await json<{ deliveryId: string }>(post(`/api/sessions/${control.id}/prompt`, { text: 'please-mark:control', attachments: [] }));
      await verifyTurn(control.id, 'control', accepted.deliveryId);
      expect(markCount('control')).toBe(1);

      await json(page.request.put(`/api/projects/${project.id}/messaging`, {
        headers, data: { roles: roles.map((name) => ({ name, agentId: FAKE_AGENT_ID, model: '' })), limits: {} }
      }));
      const directory = await get<{ bots: { id: string; name: string }[] }>(`/api/bots?projectId=${project.id}`);
      const bot = directory.bots.find((b) => b.name === member)!;
      let assigned: { sessionId: string; deliveryId: string } | undefined;
      if (mode === 'direct') {
        // Same member, same project, two genuinely independent channels.
        await page.setViewportSize({ width: 390, height: 844 });
        await page.goto(`/#/bots/${project.id}`);
        await page.locator(`[data-testid="bot-item"][data-name="${member}"] a`).click();
        await page.getByTestId('bot-direct-draft').fill('please-mark:assigned');
        const sending = page.waitForResponse(r => r.request().method() === 'POST' &&
          new URL(r.url()).pathname === `/api/projects/${project.id}/bots/${bot.id}/conversation/messages`);
        await page.getByTestId('bot-direct-send').click();
        const accepted = await sending;
        expect(accepted.status()).toBe(202);
        assigned = await accepted.json() as { sessionId: string; deliveryId: string };
        await verifyTurn(assigned.sessionId, 'assigned', assigned.deliveryId);
        await expect(page.getByTestId('bot-journal')).toContainText('marked:assigned');
      }
      const group = await json<Id>(post(`/api/projects/${project.id}/groups`, {
        name: mode, members: roles, ...(mode === 'host' ? { hostRole: host } : {})
      }));
      const api = `/api/groups/${group.id}`;
      await page.goto(`/#/messages/${project.id}/${group.id}`);
      const body = `${mode === 'direct' ? `@${member} ` : ''}please-mark:group`;
      await page.getByTestId('group-input').fill(body);
      const sent = page.waitForResponse((r) => new URL(r.url()).pathname === `${api}/posts` && r.request().method() === 'POST');
      await page.getByTestId('group-send').click();
      const response = await sent;
      expect(response.status()).toBe(201);
      const root = await response.json() as GroupPostDto;
      expect(root).toMatchObject({ author: { kind: 'user' }, body });
      // A client that did not see this response can check or retry the same intent. Neither
      // duplicate (even if concurrent) may create another thread, ACP prompt, or Bot reply.
      const { clientMessageId } = response.request().postDataJSON() as { clientMessageId: string };
      expect(typeof clientMessageId).toBe('string');
      expect(clientMessageId.length).toBeGreaterThan(0);
      expect(await get(`${api}/post-receipts/${encodeURIComponent(clientMessageId)}`)).toMatchObject({ postId: root.id });
      for (const replay of await Promise.all([1, 2].map(() => json<GroupPostDto>(post(`${api}/posts`, { body, clientMessageId }))))) {
        expect(replay.id).toBe(root.id);
      }
      const chains = async () => (await get<{ chains: Chain[] }>(`${api}/chains`)).chains;
      await expect.poll(async () => (await chains()).filter((c) => c.thread.rootPostId === root.id && c.thread.status !== 'running').length,
        { message: '群调用链收尾', timeout: 30_000 }).toBe(1);
      const allChains = await chains();
      expect(allChains).toHaveLength(1);
      const [chain] = allChains;
      const { sessions } = await get<GroupViewDto>(api);
      const { posts } = await get<{ posts: GroupPostDto[] }>(`${api}/posts`);
      expect(posts.filter((p) => p.author.kind === 'user').map((p) => p.id)).toEqual([root.id]);
      const replies = posts.filter((p) => p.author.kind === 'agent');
      console.log(`group ${mode}: POST=${response.status()} thread=${chain.thread.id}/${chain.thread.status} roles=${sessions.map((s) => s.role)} deliveries=${chain.deliveries.length} acp=${markCount('group')} replies=${replies.length}`);
      await page.screenshot({ path: info.outputPath('group.png') });

      const system = posts.filter((p) => p.author.kind === 'system').map((p) => p.body).join('\n');
      expect(sessions.map((s) => s.role).sort(), `群角色会话创建：${system}`).toEqual([...roles].sort());
      expect(chain.thread).toMatchObject({ rootPostId: root.id, status: 'done', messages: 1 });
      expect(chain.deliveries).toHaveLength(roles.length);
      expect(markCount('group'), 'ACP 收到的 prompt 数').toBe(roles.length);
      for (const role of roles) {
        const sid = sessions.find((s) => s.role === role)!.sessionId;
        const session = await get<SessionDto>(`/api/sessions/${sid}`);
        expect(session).toMatchObject({ id: sid, taskId: null, agentId: FAKE_AGENT_ID, workerId, workspaceId: control.workspaceId });
        const delivery = chain.deliveries.find((d) => d.role === role)!;
        expect(delivery).toMatchObject({ sessionId: sid, purpose: role === host ? 'host' : 'member', status: 'done', round: role === host ? 0 : 1 });
        if (role === host) expect(JSON.parse(delivery.result!)).toMatchObject({ assignees: [member] });
        else expect(delivery.result).toBe('marked:group 开跑');
        await verifyTurn(sid, 'group');
      }
      // The member's work view must trace this exact group execution, not the
      // unrelated task on the same machine or another member of the same group.
      const memberSession = sessions.find((s) => s.role === member)!.sessionId;
      const receipts = await get<Receipt[]>(`/api/sessions/${memberSession}/deliveries`);
      const work = await get<{ items: unknown[] }>(`/api/projects/${project.id}/bots/${bot.id}/work`);
      expect(work.items).toHaveLength(assigned ? 2 : 1);
      expect(work.items).toContainEqual(expect.objectContaining({
        sessionId: memberSession, source: { kind: 'group', id: group.id, label: mode }, artifacts: [],
        latestDelivery: expect.objectContaining({ deliveryId: receipts[0].id, state: 'delivered', outcome: 'done' })
      }));
      expect(markCount('group')).toBe(roles.length);
      expect(replies).toHaveLength(1);
      expect(replies[0]).toMatchObject({
        body: 'marked:group 开跑', threadId: chain.thread.id,
        author: { kind: 'agent', role: member, sessionId: sessions.find((s) => s.role === member)!.sessionId }
      });
      await expect(page.locator('[data-testid="group-post"][data-author="agent"]')).toHaveText(/marked:group 开跑/);
      if (assigned) {
        expect(memberSession).not.toBe(assigned.sessionId);
        expect(receipts[0].id).not.toBe(assigned.deliveryId);
        expect(work.items).toContainEqual(expect.objectContaining({ sessionId: assigned.sessionId,
          source: { kind: 'direct', id: assigned.sessionId },
          latestDelivery: expect.objectContaining({ deliveryId: assigned.deliveryId, state: 'delivered', outcome: 'done' })
        }));
        for (const width of [390, 1280]) {
          await page.setViewportSize({ width, height: 844 });
          await page.goto(`/#/bots/${project.id}/member/${bot.id}/work`);
          const items = page.getByTestId('bot-work-item');
          await expect(items).toHaveCount(2);
          for (const [source, sid] of [['群', memberSession], ['直接交办', assigned.sessionId]]) {
            const row = items.filter({ has: page.getByRole('link', { name: '查看会话' }).and(page.locator(`[href="#/p/${project.id}/focus/${sid}"]`)) });
            await expect(row).toContainText(source);
            await expect(row).toContainText('本轮已结束');
          }
          await expect(items.getByRole('link', { name: '查看来源群' })).toHaveAttribute('href', `#/messages/${project.id}/${group.id}`);
          await page.screenshot({ path: info.outputPath(`member-two-channels-${width}.png`) });
        }
        expect(markCount('assigned')).toBe(1);
        expect(markCount('group')).toBe(1);
      }
    } finally {
      stopFakeWorker();
      rmSync(rootPath, { recursive: true, force: true });
    }
  });
}
