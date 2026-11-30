import type { AccountDto, ProviderModelDto } from './api.ts';
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { managementAction, managementDanger, managementField, managementPrimary, ManagementStatus } from '../ui/management.tsx';
import { providersApi, type ProviderDto, type ProviderInputDto } from './api.ts';
import { useWorkers } from './workers.tsx';
import { ModelEditor } from './provider-model-editor.tsx';
import { buildProviderModels, draftFromModels, type ModelDraft } from './provider-models.ts';

const INPUT = `${managementField} w-full min-w-0 [@media(any-pointer:coarse)]:!min-h-[44px]`;
const PRIMARY_BUTTON = `${managementPrimary} [@media(any-pointer:coarse)]:!min-h-[44px]`;
const SECONDARY_BUTTON = `${managementAction} [@media(any-pointer:coarse)]:!min-h-[44px]`;
const SMALL_BUTTON = SECONDARY_BUTTON;

/**
 * 模型提供商（ADR 0013）：个人 / 团队 / 全站三种作用域。
 * 密钥只写不读；选了它的模型开会话时，hub 只把这一个提供商配给 agent（真密钥留在 worker 中继或 hub 里）。
 */
const SCOPE_LABEL = { personal: '个人', team: '团队', hub: '全站' } as const;
const PROTOCOL_LABEL = { 'openai-chat': 'OpenAI Chat Completions', 'openai-responses': 'OpenAI Responses', anthropic: 'Anthropic Messages' } as const;

const blank: ProviderInputDto & { scope: 'personal' | 'team' | 'hub'; apiKey: string } = {
  slug: '',
  name: '',
  protocol: 'openai-chat',
  baseUrl: '',
  models: [],
  routing: 'direct',
  enabled: true,
  scope: 'personal',
  apiKey: ''
};

function errorText(error: unknown): string | null {
  return error ? (error instanceof Error ? error.message : String(error)) : null;
}

export function ProviderSettings({ me }: { me: AccountDto | null }) {
  const queryClient = useQueryClient();
  const list = useQuery({ queryKey: ['providers'], queryFn: providersApi.list });
  const refresh = () => Promise.all([queryClient.invalidateQueries({ queryKey: ['providers'] }), queryClient.invalidateQueries({ queryKey: ['hub-models'] })]);
  const [editing, setEditing] = useState<ProviderDto | 'new' | null>(null);
  const providers = list.data?.providers ?? [];
  return (
    <>
      <p className="text-sub text-primary">模型提供商</p>
      <p className="mt-1 text-meta text-tertiary" title="模型会出现在开会话的模型列表里（显示为 hub-标识/模型）；密钥不会进 agent 的配置文件">
        添加兼容 OpenAI 或 Anthropic 的接口。密钥保存后不可再查看。
      </p>
      {editing ? (
        <ProviderForm
          existing={editing === 'new' ? null : editing}
          canHub={me?.clusterAdmin === true}
          canTeam={me?.role === 'owner' || me?.clusterAdmin === true}
          onDone={async () => {
            setEditing(null);
            await refresh();
          }}
        />
      ) : (
        <div className="mt-3 min-w-0">
          {list.isPending ? <ManagementStatus state="loading" text="加载中…" /> : null}
          {list.error ? <ManagementStatus state="error" text={errorText(list.error) ?? '出错了'} /> : null}
          {providers.length === 0 && !list.isPending && !list.error ? <ManagementStatus text="还没有模型提供商。" /> : null}
          <ul className="flex flex-col gap-2">
            {providers.map((provider) => (
              <ProviderRow key={provider.id} provider={provider} onEdit={() => setEditing(provider)} onChanged={refresh} />
            ))}
          </ul>
          <button className={`mt-3 ${PRIMARY_BUTTON}`} onClick={() => setEditing('new')}>
            添加模型提供商
          </button>
        </div>
      )}
    </>
  );
}

function ProviderRow({ provider, onEdit, onChanged }: { provider: ProviderDto; onEdit: () => void; onChanged: () => Promise<unknown> }) {
  const workers = useWorkers();
  const online = workers.list.filter((worker) => worker.state === 'online');
  const [workerId, setWorkerId] = useState('');
  const target = workerId || online[0]?.workerId || '';
  const test = useMutation({ mutationFn: () => providersApi.test(provider.id, target), onSettled: onChanged });
  const remove = useMutation({ mutationFn: () => providersApi.remove(provider.id), onSuccess: onChanged });
  const check = test.data ?? provider.lastCheck;
  return (
    <li className="min-w-0 rounded-control border border-hair bg-panel p-3 md:p-4" data-testid={`provider-${provider.slug}`}>
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sub text-primary">{provider.name}</span>
        <span className="text-meta text-tertiary">hub-{provider.slug}</span>
        <span className="rounded-sm border border-hair px-1.5 text-meta text-secondary">{SCOPE_LABEL[provider.scope]}</span>
        <span className="text-meta text-tertiary">{PROTOCOL_LABEL[provider.protocol]}</span>
        <span className="text-meta text-tertiary">{provider.routing === 'hub' ? '经 hub 中转' : '机器直连'}</span>
        {!provider.enabled ? <span className="text-meta text-rust">已停用</span> : null}
        {!provider.hasKey ? <span className="text-meta text-rust">未配置密钥</span> : null}
      </div>
      <p className="mt-1 break-all text-meta text-tertiary">
        {provider.baseUrl} · {provider.models.map((model) => model.id).join('、')}
      </p>
      <p className="mt-1 text-meta text-tertiary">
        用量：{provider.usage.sessions} 个会话 · 经 hub {provider.usage.requests} 次请求（{provider.usage.errors} 次失败）
      </p>
      {check ? (
        <p className={`mt-1 text-meta ${check.ok ? 'text-secondary' : 'text-rust'}`} data-testid="provider-check">
          {check.ok ? '✓' : '✗'} {check.message}（{check.via === 'hub' ? 'worker→hub→提供商' : 'worker→提供商'}，{check.workerId}）
        </p>
      ) : null}
      {test.error ? <p className="mt-1 text-meta text-rust">{errorText(test.error)}</p> : null}
      {provider.canManage ? (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <select className={`${INPUT} w-auto py-1 text-meta`} aria-label="从哪台机器测" value={target} onChange={(event) => setWorkerId(event.target.value)}>
            {online.length === 0 ? <option value="">没有在线机器</option> : null}
            {online.map((worker) => (
              <option key={worker.workerId} value={worker.workerId}>
                {worker.label}
              </option>
            ))}
          </select>
          <button className={SMALL_BUTTON} disabled={!target || test.isPending} onClick={() => test.mutate()}>
            {test.isPending ? '测试中…' : '测试连接'}
          </button>
          <button className={SMALL_BUTTON} onClick={onEdit}>
            编辑
          </button>
          <button
            className={`${managementDanger} [@media(any-pointer:coarse)]:!min-h-[44px]`}
            disabled={remove.isPending}
            onClick={() => {
              if (window.confirm(`删除模型提供商「${provider.name}」？用它的会话下次启动会失败。`)) remove.mutate();
            }}
          >
            删除
          </button>
        </div>
      ) : null}
    </li>
  );
}

function ProviderForm({ existing, canHub, canTeam, onDone }: { existing: ProviderDto | null; canHub: boolean; canTeam: boolean; onDone: () => Promise<unknown> | void }) {
  const [form, setForm] = useState(() =>
    existing
      ? { ...blank, ...existing, models: [...existing.models], apiKey: '' }
      : { ...blank }
  );
  // 模型按行编辑：勾选 = 保存，未勾选 = 保存时删除；拉取只补空字段。
  const [drafts, setDrafts] = useState<ModelDraft[]>(() => draftFromModels(existing?.models ?? []));
  const [showAllErrors, setShowAllErrors] = useState(false);
  const set = <K extends keyof typeof form>(key: K, value: (typeof form)[K]) => setForm((current) => ({ ...current, [key]: value }));
  const built = buildProviderModels(drafts);
  const errorsById = new Map(built.errors.map((entry) => [entry.id, entry.errors] as const));
  const modelsInvalid = built.errors.length > 0;
  const save = useMutation({
    mutationFn: async (models: ProviderModelDto[]) => {
      const input: ProviderInputDto = { slug: form.slug, name: form.name, protocol: form.protocol, baseUrl: form.baseUrl, models, routing: form.routing, enabled: form.enabled };
      if (existing) {
        await providersApi.update(existing.id, input);
        if (form.apiKey) await providersApi.setKey(existing.id, form.apiKey);
      } else {
        await providersApi.create({ ...input, scope: form.scope, ...(form.apiKey ? { apiKey: form.apiKey } : {}) });
      }
    },
    onSuccess: () => onDone()
  });
  const label = 'mb-1 mt-3 block text-meta text-secondary';
  return (
    <form
      className="mt-4 min-w-0 rounded-control border border-hair bg-panel p-3 md:p-4"
      onKeyDown={(event) => {
        // 输入框里按回车不要提交整个表单；多行额外参数、按钮和「看示例」的展开保持原生行为。
        const tag = (event.target as HTMLElement).tagName;
        if (event.key === 'Enter' && tag !== 'TEXTAREA' && tag !== 'BUTTON' && tag !== 'SUMMARY') event.preventDefault();
      }}
      onSubmit={(event) => {
        event.preventDefault();
        if (modelsInvalid) {
          setShowAllErrors(true);
          return;
        }
        save.mutate(built.models);
      }}
    >
      <div className="grid grid-cols-1 gap-x-3 sm:grid-cols-2">
        <div>
          <label className={label} htmlFor="provider-name">名称</label>
          <input id="provider-name" className={INPUT} value={form.name} onChange={(event) => set('name', event.target.value)} placeholder="我的网关" />
        </div>
        <div>
          <label className={label} htmlFor="provider-slug">标识（进模型 id：hub-标识/模型）</label>
          <input id="provider-slug" className={INPUT} value={form.slug} disabled={existing !== null} onChange={(event) => set('slug', event.target.value)} placeholder="gw" />
        </div>
        <div>
          <label className={label} htmlFor="provider-scope">作用域</label>
          <select id="provider-scope" className={INPUT} value={form.scope} disabled={existing !== null} onChange={(event) => set('scope', event.target.value as typeof form.scope)}>
            <option value="personal">个人（只有我能用）</option>
            {canTeam ? <option value="team">团队（本团队项目可用）</option> : null}
            {canHub ? <option value="hub">全站（所有人可用）</option> : null}
          </select>
        </div>
        <div>
          <label className={label} htmlFor="provider-protocol">协议</label>
          <select id="provider-protocol" className={INPUT} value={form.protocol} onChange={(event) => set('protocol', event.target.value as typeof form.protocol)}>
            {Object.entries(PROTOCOL_LABEL).map(([value, text]) => (
              <option key={value} value={value}>
                {text}
              </option>
            ))}
          </select>
        </div>
      </div>
      <label className={label} htmlFor="provider-base">Base URL</label>
      <input id="provider-base" className={INPUT} value={form.baseUrl} onChange={(event) => set('baseUrl', event.target.value)} placeholder="https://api.example.com/v1" />
      <label className={label} htmlFor="provider-key">API Key{existing?.hasKey ? '（已配置；留空不改）' : ''}</label>
      <input id="provider-key" className={INPUT} type="password" autoComplete="off" value={form.apiKey} onChange={(event) => set('apiKey', event.target.value)} />
      <p className={label}>模型</p>
      <ModelEditor
        drafts={drafts}
        onChange={setDrafts}
        protocol={form.protocol}
        baseUrl={form.baseUrl}
        apiKey={form.apiKey}
        providerId={existing?.id ?? null}
        hasStoredKey={existing?.hasKey === true}
        errors={errorsById}
        showErrors={showAllErrors}
      />
      {modelsInvalid ? (
        <p className="mt-1 text-meta text-rust">有 {built.errors.length} 个模型的设置要改（标红的行），改好再保存。</p>
      ) : null}
      <label className={label} htmlFor="provider-routing">请求怎么走</label>
      <select id="provider-routing" className={INPUT} value={form.routing} onChange={(event) => set('routing', event.target.value as typeof form.routing)}>
        <option value="direct">机器直连（默认：密钥下发到机器的本机中继）</option>
        <option value="hub">经 hub 中转（密钥不离开 hub；机器要能连到 hub）</option>
      </select>
      <label className="mt-3 flex min-h-[44px] items-center gap-2 text-meta text-secondary md:pointer-fine:min-h-[30px] [@media(any-pointer:coarse)]:!min-h-[44px]">
        <input type="checkbox" checked={form.enabled} onChange={(event) => set('enabled', event.target.checked)} /> 启用
      </label>
      {save.error ? <p className="mt-2 text-meta text-rust">{errorText(save.error)}</p> : null}
      <div className="mt-4 flex justify-end gap-2">
        <button type="button" className={SECONDARY_BUTTON} onClick={() => void onDone()}>
          取消
        </button>
        <button type="submit" className={PRIMARY_BUTTON} disabled={save.isPending}>
          {save.isPending ? '保存中…' : '保存'}
        </button>
      </div>
    </form>
  );
}
