import { test } from 'node:test';
import assert from 'node:assert/strict';
import { QueryClient } from '@tanstack/react-query';
import {
  agentDraft,
  defaultAgentSummary,
  draftAgent,
  hasDefaultAgent,
  modelChoices,
  optionChoices,
  runtimeChoices,
  sameDefaultAgent,
  sameDraft,
  thinkingOption,
  trustedQueryData,
  type DefaultAgentRef,
  type RuntimeOptionLike
} from './default-agent.ts';

test('已认证候选在后台刷新与过期计时期间保留，显式失效、失败和移除立即撤销', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const key = ['workers'];
  const reports = [{ state: 'online', agentModels: [{ agentId: 'codex', models: ['reported'] }] }];
  client.setQueryData(key, reports, { updatedAt: 1 });
  const choices = () => modelChoices(trustedQueryData<typeof reports>(client.getQueryState(key)) ?? [], 'codex', [], []);
  assert.equal(client.getQueryCache().find({ queryKey: key })?.isStaleByTime(30_000), true);
  assert.deepEqual(choices().map((choice) => choice.id), ['reported']);
  let finish!: (value: typeof reports) => void;
  const pending = client.fetchQuery({ queryKey: key, queryFn: () => new Promise<typeof reports>((resolve) => { finish = resolve; }) });
  assert.equal(client.getQueryState(key)?.fetchStatus, 'fetching');
  assert.deepEqual(choices().map((choice) => choice.id), ['reported']);
  finish(reports);
  await pending;
  await client.invalidateQueries({ queryKey: key, refetchType: 'none' });
  assert.deepEqual(choices(), []);
  client.setQueryData(key, reports);
  await assert.rejects(client.fetchQuery({ queryKey: key, queryFn: async () => { throw new Error('denied'); }, staleTime: 0 }));
  assert.deepEqual(choices(), []);
  client.setQueryData(key, reports);
  client.removeQueries({ queryKey: key });
  assert.deepEqual(choices(), []);
});

test('Hub 缓存按项目隔离，项目权限失效不复用旧结果', async () => {
  const client = new QueryClient();
  const a = ['hub-models', 'project', 'a'];
  const b = ['hub-models', 'project', 'b'];
  client.setQueryData(a, { providers: ['a-only'] });
  assert.equal(trustedQueryData(client.getQueryState(b)), undefined);
  await client.invalidateQueries({ queryKey: a, refetchType: 'none' });
  assert.equal(trustedQueryData(client.getQueryState(a)), undefined);
  client.setQueryData(b, { providers: ['b-only'] });
  assert.deepEqual(trustedQueryData(client.getQueryState(b)), { providers: ['b-only'] });
});

const opt = (id: string, choices: Record<string, string>, extra: Partial<RuntimeOptionLike> = {}): RuntimeOptionLike => ({
  id,
  choices: Object.entries(choices).map(([value, label]) => ({ kind: 'value' as const, value: { value, label } })),
  ...extra
});

test('运行时候选：agentIds 去重保序，离线机器也算，没有在线机器认领的标离线', () => {
  const choices = runtimeChoices([
    { state: 'online', agentIds: ['opencode', 'codex'], agentModels: [{ agentId: 'opencode', models: ['m'] }] },
    { state: 'offline', agentIds: ['grok'] },
    // 老 Worker 只报 agentModels，没有 agentIds
    { state: 'online', agentModels: [{ agentId: 'pi', models: [] }, { agentId: 'opencode', models: [] }] }
  ]);
  assert.deepEqual(choices, [
    { runtimeId: 'opencode', offline: false },
    { runtimeId: 'codex', offline: false },
    { runtimeId: 'grok', offline: true },
    { runtimeId: 'pi', offline: false }
  ]);
});

test('运行时候选：正在用的运行时不在任何机器上（机器下线/删了）时补一条并标离线，空白忽略', () => {
  const choices = runtimeChoices([{ state: 'online', agentIds: ['  ', 'codex '] }], ['hermes', 'codex']);
  assert.deepEqual(choices, [
    { runtimeId: 'codex', offline: false },
    { runtimeId: 'hermes', offline: true }
  ]);
});

test('模型候选：精确在线上报，目录和兼容协议 Hub 保留各自来源', () => {
  const models = modelChoices(
    [
      { state: 'online', label: '一号', agentModels: [{ agentId: 'opencode', models: ['a', 'b'], providers: ['openai-chat'] }] },
      { state: 'online', label: '二号', agentModels: [{ agentId: 'opencode', models: ['a'] }] },
      { state: 'offline', agentModels: [{ agentId: 'opencode', models: ['离线才有'] }] },
      { agentModels: [{ agentId: 'opencode', models: ['未知状态'] }] },
      { state: 'online', agentModels: [{ agentId: 'codex', models: ['别家的'] }] }
    ],
    'opencode',
    [{ id: 'opencode', models: ['b', 'c'] }],
    [{ protocol: 'openai-chat', models: [{ id: 'hub-team/d' }, { id: 'a' }] }, { protocol: 'anthropic', models: [{ id: 'hub-other/no' }] }]
  );
  assert.deepEqual(models, [
    { id: 'a', machines: ['一号', '二号'], catalog: false, hub: true },
    { id: 'b', machines: ['一号'], catalog: true, hub: false },
    { id: 'hub-team/d', machines: [], catalog: false, hub: true }
  ]);
});

test('Hub 协议必须来自同一在线机器的目标运行时，目录和缺失协议不能证明兼容', () => {
  const hub = [{ protocol: 'openai-chat', models: [{ id: 'hub-x/m' }] }];
  assert.deepEqual(modelChoices([
    { state: 'offline', agentModels: [{ agentId: 'opencode', providers: ['openai-chat'] }] },
    { state: 'online', agentModels: [{ agentId: 'codex', providers: ['openai-chat'] }] },
    { agentModels: [{ agentId: 'opencode', providers: ['openai-chat'] }] }
  ], 'opencode', [], hub), []);
});

test('模型候选：没选运行时就是空，界面纯手填', () => {
  assert.deepEqual(modelChoices([{ state: 'online', agentIds: ['opencode'] }], '', [], []), []);
});

test('思考强度：优先按 category 认，其次按 id 兜底，boolean 开关不算', () => {
  const byCategory = [opt('reasoning', { low: '低', high: '高' }, { category: 'thought_level' }), opt('effort', { x: 'X' })];
  assert.equal(thinkingOption(byCategory)?.id, 'reasoning');
  const byId = [opt('mode', { fast: '快' }), opt('thinking', { on: '开' }), opt('sandbox', { off: '关' }, { kind: 'boolean' })];
  assert.equal(thinkingOption(byId)?.id, 'thinking');
  // 只有 boolean 的 thought_level 不当作档位下拉
  const flagOnly = [opt('effort', { a: 'A' }, { kind: 'boolean' })];
  assert.equal(thinkingOption(flagOnly), null);
  assert.equal(thinkingOption(undefined), null);
});

test('档位候选：group 拆平、空值丢弃、标签保留', () => {
  const option: RuntimeOptionLike = {
    id: 'effort',
    choices: [
      { kind: 'value', value: { value: 'low', label: '低' } },
      { kind: 'group', label: '更多', values: [{ value: 'high', label: '高' }, { value: 'low', label: '低' }, { value: '', label: '空' }] }
    ]
  };
  assert.deepEqual(optionChoices(option), [
    { value: 'low', label: '低' },
    { value: 'high', label: '高' }
  ]);
});

test('草稿 ↔ 请求体：空运行时 = null；模型去首尾空白；同运行时保留其它 options', () => {
  const stored: DefaultAgentRef = {
    runtime: 'opencode',
    model: 'gpt-5.5',
    options: { effort: 'high', preset: 'fast', sandbox: true }
  };
  const draft = agentDraft(stored, 'effort');
  assert.deepEqual(draft, { runtime: 'opencode', model: 'gpt-5.5', effort: 'high', effortKey: 'effort' });
  assert.deepEqual(draftAgent(stored, { ...draft, model: '  a  ', effort: 'low' }), {
    runtime: 'opencode',
    model: 'a',
    options: { effort: 'low', preset: 'fast', sandbox: true }
  });
  // 换了运行时：不带旧运行时的 options
  assert.deepEqual(draftAgent(stored, { ...draft, runtime: 'codex', effort: 'x' }), {
    runtime: 'codex',
    model: 'gpt-5.5',
    options: { effort: 'x' }
  });
  // 不支持思考强度：不写 options，原有 options 原样带回去
  assert.deepEqual(draftAgent(stored, { ...draft, effortKey: '', effort: '' }), stored);
  assert.equal(draftAgent(null, { ...draft, runtime: '  ' }), null);
});

test('草稿：没有 category 的老数据按 options 里的思考键读回，其它键不算', () => {
  assert.deepEqual(agentDraft({ runtime: 'codex', model: '', options: { thinking: 'low', follow: 'x' } }), {
    runtime: 'codex',
    model: '',
    effort: 'low',
    effortKey: 'thinking'
  });
  assert.deepEqual(agentDraft(null), { runtime: '', model: '', effort: '', effortKey: '' });
  assert.deepEqual(agentDraft({ runtime: 'codex', model: '', options: {} }), {
    runtime: 'codex',
    model: '',
    effort: '',
    effortKey: ''
  });
});

test('比较：草稿只看三件套；服务端值忽略 undefined 与空运行时', () => {
  const draft = { runtime: 'pi', model: 'm', effort: 'x', effortKey: 'effort' };
  assert.equal(sameDraft(draft, { ...draft, effortKey: 'other' }), true);
  assert.equal(sameDraft(draft, { ...draft, effort: 'y' }), false);
  assert.equal(hasDefaultAgent({ runtime: '  ', model: '', options: {} }), false);
  assert.equal(hasDefaultAgent(undefined), false);
  assert.equal(sameDefaultAgent(undefined, null), true);
  assert.equal(
    sameDefaultAgent({ runtime: 'pi', model: '', options: { a: '1' } }, { runtime: 'pi', model: '', options: { a: '1' } }),
    true
  );
  assert.equal(
    sameDefaultAgent({ runtime: 'pi', model: '', options: { a: '1' } }, { runtime: 'pi', model: '', options: { a: '2' } }),
    false
  );
});

test('任务详情摘要：没配 = 跟随项目；配了 = 运行时 · 模型 · 思考强度（档位有标签就用标签）', () => {
  const options = [opt('effort', { high: '高', low: '低' }, { category: 'thought_level' })];
  assert.equal(defaultAgentSummary(null), '跟随项目');
  assert.equal(defaultAgentSummary({ runtime: 'opencode', model: '', options: {} }), 'OpenCode · 运行时默认模型');
  assert.equal(
    defaultAgentSummary({ runtime: 'opencode', model: 'gpt-5.5', options: { effort: 'high' } }, options),
    'OpenCode · gpt-5.5 · 思考：高'
  );
  assert.equal(defaultAgentSummary({ runtime: 'pi', model: 'm', options: { effort: 'odd' } }), 'Pi · m · 思考：odd');
});
