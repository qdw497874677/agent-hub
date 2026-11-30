import { useRef, useState, type ReactNode } from 'react';
import { BuiltinBadge } from '../builtin-badge.tsx';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, assetsApi } from '../api.ts';
import type { AssetsOverviewDto, GitScanDto } from '../api.ts';
import { DialogShell, PRIMARY_BUTTON, SECONDARY_BUTTON } from '../dialog-shell.tsx';
import { INPUT, SMALL, at, errorText, useAdminAction } from './shared.tsx';
import { ManagementSection as Section, ManagementPanel as Panel, ManagementStatus as Empty, managementField, managementAction, managementDanger, managementPrimary, managementRow } from '../../ui/management.tsx';
import { encodeFiles, formatBytes, readPicked, type PickedFile } from './asset-files.ts';
import { MAX_BATCH_ITEMS, combineGitBatch, parseGitBatch, type BatchCombined, type BatchLine } from './asset-git-batch.ts';
import { AssetSets } from './asset-sets.tsx';
import { RuntimeAssetsCatalog } from './runtime-assets.tsx';

/**
 * 资产中心：技能（SKILL.md）、指令和 MCP 服务器配置，钉在不可变版本上，按机器安装。
 * MCP 的密钥单独加密存，配置里只写 ${secret:NAME}；界面从不显示密钥值。
 * 机器把它们同步进自己的 ~/.agent-hub/assets，只对之后新开的会话生效；从不碰机器上原有的技能目录。
 */
type Asset = AssetsOverviewDto['assets'][number];
type WorkerRow = AssetsOverviewDto['workers'][number];
type Kind = 'skill' | 'instruction' | 'mcp';

const KIND_TEXT: Record<Kind, string> = { skill: '技能', instruction: '指令', mcp: 'MCP' };
const MCP_PLACEHOLDER = `{\n  "name": "example",\n  "description": "做什么用的",\n  "transport": "http",\n  "url": "https://example.com/mcp",\n  "headers": { "Authorization": "Bearer \${secret:EXAMPLE_TOKEN}" }\n}`;
const short = (digest: string) => digest.slice(0, 8);
const sourceText = (asset: Asset) =>
  asset.source.type === 'builtin'
    ? `Hub 内置 · ${asset.source.id} ${asset.source.version}`
    : asset.source.type === 'git'
    ? `${asset.source.url.replace(/^https?:\/\//, '')}${asset.source.ref ? `@${asset.source.ref}` : ''}${asset.source.path ? ` · ${asset.source.path}` : ''}`
    : '上传';

function syncText(worker: WorkerRow): { text: string; tone: 'ok' | 'busy' | 'bad' | 'idle' } {
  const sync = worker.sync;
  if (worker.state !== 'online') return { text: worker.assetIds.length ? '离线 · 上线后同步' : '离线', tone: 'idle' };
  if (!sync) return { text: worker.assetIds.length ? '等待同步' : '未装资产', tone: 'idle' };
  if (sync.state === 'failed') return { text: `同步失败：${sync.error ?? '未知原因'}`, tone: 'bad' };
  if (sync.state === 'syncing' || sync.state === 'pending') return { text: '同步中…', tone: 'busy' };
  const count = Object.keys(sync.installed).length;
  return { text: count ? `已同步 ${count} 项 · ${at(sync.at)}` : `已清空 · ${at(sync.at)}`, tone: 'ok' };
}

const TONE: Record<string, string> = {
  ok: 'bg-sage',
  busy: 'bg-accent animate-pulse',
  bad: 'bg-rust',
  idle: 'bg-card-raised border border-strong'
};

/** 后台导航上的小红点：有几个资产的来源出了新版本（服务端定时检查，见 HUB_ASSET_CHECK_MS）。 */
export function useUpgradableCount(enabled: boolean): number {
  const overview = useQuery({ queryKey: ['admin', 'assets'], queryFn: assetsApi.overview, enabled, refetchInterval: 60_000 });
  return (overview.data?.assets ?? []).filter((asset) => asset.latest !== asset.pinned).length;
}

export function Assets() {
  const overview = useQuery({
    queryKey: ['admin', 'assets'],
    queryFn: assetsApi.overview,
    refetchInterval: (query) =>
      query.state.data?.workers.some((worker) => worker.sync?.state === 'syncing' || worker.sync?.state === 'pending')
        ? 1_500
        : 8_000
  });
  const [adding, setAdding] = useState(false);
  const [diffing, setDiffing] = useState<Asset | null>(null);
  const [browsing, setBrowsing] = useState<Asset | null>(null);
  /** 批量导入点「在资产列表里看」时只留这一条；null 就是全部。 */
  const [focus, setFocus] = useState<string | null>(null);
  const assets = overview.data?.assets ?? [];
  const workers = overview.data?.workers ?? [];
  const shown = focus === null ? assets : assets.filter((asset) => asset.name === focus);
  return (
    <>
      <RuntimeAssetsCatalog />
      <Section
        title="资产"
        aside={
          <button data-testid="asset-add" className={managementPrimary} onClick={() => setAdding(true)}>
            添加
          </button>
        }
      >
        {assets.some((asset) => asset.latest !== asset.pinned) ? (
          <div data-testid="asset-update-notice" role="status" className="mb-3 rounded-sm border border-info/60 px-3 py-2 text-sub text-primary">
            有新版本：
            {assets
              .filter((asset) => asset.latest !== asset.pinned)
              .map((asset, index) => (
                <span key={asset.id}>
                  {index > 0 ? '、' : ''}
                  <button className="min-h-[44px] min-w-[44px] px-1 text-link underline-offset-2 [overflow-wrap:anywhere] hover:underline md:pointer-fine:min-h-0 md:pointer-fine:min-w-0" onClick={() => setDiffing(asset)}>
                    {asset.name}
                  </button>
                </span>
              ))}
            。看过差异、确认后才会升级；已装的机器随后自动同步。
          </div>
        ) : null}
        {focus === null ? null : (
          <div
            data-testid="asset-filter"
            data-name={focus}
            className="mb-3 flex flex-wrap items-center gap-2 rounded-sm border border-warning/60 px-3 py-2 text-meta text-secondary"
          >
            只看「<span className="break-all text-primary">{focus}</span>」
            <button className={managementAction} onClick={() => setFocus(null)}>
              显示全部
            </button>
          </div>
        )}
        <Panel>
          {shown.length ? (
            <ul>
              {shown.map((asset) => (
                <AssetItem
                  key={asset.id}
                  asset={asset}
                  workers={workers}
                  onDiff={() => setDiffing(asset)}
                  onBrowse={() => setBrowsing(asset)}
                />
              ))}
            </ul>
          ) : (
            <Empty text={overview.isLoading ? '载入中…' : overview.isError ? '资产读取失败' : focus === null ? '还没有资产。' : `没有叫「${focus}」的资产。`} state={overview.isLoading ? 'loading' : overview.isError ? 'error' : 'empty'} />
          )}
        </Panel>
      </Section>
      <AssetSets />
      <Secrets />
      <Section title="机器同步" aside={<span className="text-meta text-tertiary">{workers.length} 台</span>}>
        <Panel>
          {workers.length ? (
            <ul>
              {workers.map((worker) => {
                const status = syncText(worker);
                return (
                  <li
                    key={worker.workerId}
                    data-testid="asset-sync"
                    className={`${managementRow} flex items-start gap-2`}
                  >
                    <span className={`mt-1.5 h-2 w-2 shrink-0 rounded-full ${TONE[status.tone]}`} />
                    <div className="min-w-0 flex-1">
                      <p className="text-body text-primary [overflow-wrap:anywhere]">{worker.label}</p>
                      <p className={`break-words text-meta ${status.tone === 'bad' ? 'text-rust' : 'text-tertiary'}`}>
                        {worker.assetIds.length} 项已分配 · {status.text}
                      </p>
                    </div>
                  </li>
                );
              })}
            </ul>
          ) : (
            <Empty text={overview.isLoading ? '正在读取机器…' : overview.isError ? '机器同步状态读取失败' : '还没有机器'} state={overview.isLoading ? 'loading' : overview.isError ? 'error' : 'empty'} />
          )}
        </Panel>
      </Section>
      {adding ? <AddDialog onClose={() => setAdding(false)} onShowAsset={setFocus} /> : null}
      {diffing ? <DiffDialog asset={diffing} onClose={() => setDiffing(null)} /> : null}
      {browsing ? <VersionsDialog asset={browsing} onClose={() => setBrowsing(null)} /> : null}
    </>
  );
}

function AssetItem({
  asset,
  workers,
  onDiff,
  onBrowse
}: {
  asset: Asset;
  workers: readonly WorkerRow[];
  onDiff: () => void;
  onBrowse: () => void;
}) {
  const upload = useRef<HTMLInputElement>(null);
  const [note, setNote] = useState<string | null>(null);
  const install = useAdminAction((input: { workerId: string; installed: boolean }) =>
    assetsApi.install(asset.id, input.workerId, input.installed)
  );
  const refresh = useAdminAction(async (files?: PickedFile[]) => {
    const picked = files && asset.kind === 'mcp' ? files.slice(0, 1).map((file) => ({ ...file, path: 'mcp.json' })) : files;
    const result = picked ? await assetsApi.uploadRevision(asset.id, encodeFiles(picked)) : await assetsApi.check(asset.id);
    setNote(result.changed ? '有新版本，确认后才会升级' : '没有变化');
    return result;
  });
  const remove = useAdminAction(() => assetsApi.remove(asset.id));
  const upgradable = asset.latest !== asset.pinned;
  const error = install.error ?? refresh.error ?? remove.error;
  return (
    <li data-testid="asset-item" data-name={asset.name} className={managementRow}>
      <div className="flex flex-wrap items-center gap-2">
        <span className="rounded border border-strong px-1.5 text-meta text-secondary">{KIND_TEXT[asset.kind]}</span>
        <span className="min-w-0 text-body font-medium text-primary [overflow-wrap:anywhere]">{asset.name}</span>
        <ScopeBadge projectId={asset.projectId} />
        {asset.source.type === 'builtin' ? <BuiltinBadge version={asset.source.version} /> : null}
        {upgradable ? (
          <button
            data-testid="asset-upgrade"
            className={managementAction}
            onClick={onDiff}
          >
            有新版本 · 查看并升级
          </button>
        ) : null}
      </div>
      {asset.description ? <p className="mt-0.5 line-clamp-2 text-sub text-secondary">{asset.description}</p> : null}
      <p className="mt-0.5 break-all text-meta text-tertiary">
        {sourceText(asset)} · 版本 <code>{short(asset.pinned)}</code> · {asset.files} 个文件 · {formatBytes(asset.bytes)} ·{' '}
        {at(asset.updatedAt)}
      </p>
      {asset.kind === 'mcp' ? (
        // MCP 不落文件到机器：会话启动时按配置连接，没有「装到机器」这回事
        <p data-testid="asset-mcp-note" className="mt-2 text-meta text-tertiary">
          MCP 不用装到机器，会话开始时按配置启动。
        </p>
      ) : (
      <div className="mt-2 flex flex-wrap gap-1.5" role="group" aria-label={`${asset.name} 装到哪些机器`}>
        {workers.map((worker) => {
          const on = asset.workerIds.includes(worker.workerId);
          const synced = worker.sync?.installed[asset.id] === asset.pinned;
          return (
            <button
              key={worker.workerId}
              data-testid="asset-worker"
              aria-pressed={on}
              disabled={install.isPending}
              title={on ? (synced ? '已同步到这台机器；点一下卸载' : '已分配，等待同步；点一下卸载') : '点一下装到这台机器'}
              className={`flex min-h-[44px] min-w-[44px] max-w-full items-center gap-1.5 rounded-full border px-2.5 py-1 text-meta transition-colors md:pointer-fine:min-h-[30px] ${
                on ? 'border-fg/40 bg-selected text-primary' : 'border-hair text-tertiary hover:border-strong hover:text-secondary'
              } ${worker.state === 'online' ? '' : 'opacity-60'}`}
              onClick={() => install.mutate({ workerId: worker.workerId, installed: !on })}
            >
              <span
                className={`h-1.5 w-1.5 shrink-0 rounded-full ${on ? (synced ? 'bg-sage' : 'bg-accent animate-pulse') : 'bg-strong'}`}
              />
              <span className="min-w-0 text-left [overflow-wrap:anywhere]">{worker.label}</span>
            </button>
          );
        })}
      </div>
      )}
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <button className={managementAction} onClick={onBrowse}>
          版本与文件
        </button>
        {asset.source.type === 'git' ? (
          <button
            data-testid="asset-check"
            className={managementAction}
            disabled={refresh.isPending}
            onClick={() => refresh.mutate(undefined)}
          >
            {refresh.isPending ? '检查中…' : '检查更新'}
          </button>
        ) : (
          <>
            <button className={managementAction} disabled={refresh.isPending} onClick={() => upload.current?.click()}>
              {refresh.isPending ? '上传中…' : '上传新版本'}
            </button>
            <input
              ref={upload}
              data-testid="asset-revision-files"
              type="file"
              multiple
              hidden
              accept={asset.kind === 'instruction' ? '.md,.markdown,.txt' : asset.kind === 'mcp' ? '.json' : undefined}
              onChange={async (event) => {
                const list = event.target.files;
                if (list?.length) refresh.mutate(await readPicked(list));
                event.target.value = '';
              }}
            />
          </>
        )}
        {note ? <span className="text-meta text-tertiary">{note}</span> : null}
        <span className="flex-1" />
        <button
          className={managementDanger}
          disabled={remove.isPending}
          onClick={() => {
            if (window.confirm(`删除「${asset.name}」？已装的机器会在下次同步时把它移除。`)) remove.mutate(undefined);
          }}
        >
          删除
        </button>
      </div>
      {error ? (
        <p role="alert" className="mt-1 text-meta text-rust">
          {errorText(error)}
        </p>
      ) : null}
    </li>
  );
}

/* ── 添加：上传（文件 / 文件夹 / zip / 粘贴）或 Git ── */

function Tabs<T extends string>({
  value,
  options,
  onChange,
  testId
}: {
  value: T;
  options: [T, string][];
  onChange: (v: T) => void;
  /** 给分段控件一个 data-testid，e2e 不用去猜文案。 */
  testId?: string;
}) {
  return (
    <div className="mb-3 flex rounded-sm border border-hair p-0.5" role="tablist" data-testid={testId}>
      {options.map(([id, label]) => (
        <button
          key={id}
          role="tab"
          data-option={id}
          aria-selected={value === id}
          className={`flex-1 whitespace-nowrap rounded-sm px-2 py-1 text-sub ${value === id ? 'bg-card-raised text-primary' : 'text-tertiary hover:text-secondary'}`}
          onClick={() => onChange(id)}
        >
          {label}
        </button>
      ))}
    </div>
  );
}

/** 作用域标记：全局，或只属于某个项目。 */
function ScopeBadge({ projectId }: { projectId: string | null }) {
  const projects = useQuery({ queryKey: ['projects'], queryFn: api.projects, enabled: projectId !== null });
  if (projectId === null) return <span data-testid="asset-scope" className="text-meta text-tertiary">全局</span>;
  const name = projects.data?.find((project) => project.id === projectId)?.name ?? '项目';
  return (
    <span data-testid="asset-scope" className="rounded border border-hair px-1.5 text-meta text-secondary">
      仅项目 · {name}
    </span>
  );
}

/** 添加时选作用域：全局（所有项目默认可用）或只给一个项目。 */
function ScopePicker({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  const projects = useQuery({ queryKey: ['projects'], queryFn: api.projects });
  return (
    <label className="flex items-center gap-2 text-meta text-secondary">
      作用域
      <select data-testid="asset-scope-pick" className={`${INPUT} w-auto`} value={value} onChange={(event) => onChange(event.target.value)}>
        <option value="">全局（所有项目）</option>
        {(projects.data ?? []).map((project) => (
          <option key={project.id} value={project.id}>
            仅项目：{project.name}
          </option>
        ))}
      </select>
    </label>
  );
}

function AddDialog({ onClose, onShowAsset }: { onClose: () => void; onShowAsset?: (name: string) => void }) {
  const [mode, setMode] = useState<'upload' | 'git'>('upload');
  return (
    <DialogShell title="添加资产" onClose={onClose}>
      <h2 className="mb-3 text-head text-primary">添加资产</h2>
      <Tabs
        value={mode}
        onChange={setMode}
        options={[
          ['upload', '上传'],
          ['git', '从 Git 导入']
        ]}
      />
      {mode === 'upload' ? <UploadForm onDone={onClose} /> : <GitForm onDone={onClose} onShowAsset={onShowAsset} />}
    </DialogShell>
  );
}

function UploadForm({ onDone }: { onDone: () => void }) {
  const [kind, setKind] = useState<Kind>('skill');
  const [scope, setScope] = useState('');
  const [files, setFiles] = useState<PickedFile[]>([]);
  const [name, setName] = useState('');
  const [text, setText] = useState('');
  const [readError, setReadError] = useState<string | null>(null);
  const filesInput = useRef<HTMLInputElement>(null);
  const folderInput = useRef<HTMLInputElement>(null);
  const create = useAdminAction(() => {
    const picked =
      kind === 'mcp'
        ? [{ path: 'mcp.json', bytes: text.trim() ? new TextEncoder().encode(text) : (files[0]?.bytes ?? new Uint8Array()) }]
        : kind === 'instruction' && text.trim()
          ? [{ path: `${name || 'instruction'}.md`, bytes: new TextEncoder().encode(text) }]
          : files;
    return assetsApi.upload({ kind, name: name.trim() || undefined, projectId: scope || null, files: encodeFiles(picked) });
  });
  const pick = async (list: FileList | null) => {
    setReadError(null);
    if (!list?.length) return;
    try {
      setFiles(await readPicked(list));
    } catch (error) {
      setReadError(`读不了这些文件：${error instanceof Error ? error.message : String(error)}`);
    }
  };
  const hasSkillMd = files.some((file) => file.path === 'SKILL.md');
  const ready =
    kind === 'skill'
      ? files.length > 0 && hasSkillMd
      : kind === 'mcp'
        ? text.trim() !== '' || files.length === 1
        : /^[a-z0-9]+(-[a-z0-9]+)*$/.test(name) && (text.trim() !== '' || files.length === 1);
  return (
    <div className="space-y-3">
      <Tabs
        value={kind}
        onChange={(value) => {
          setKind(value);
          setFiles([]);
        }}
        options={[
          ['skill', '技能（SKILL.md）'],
          ['instruction', '指令（一段 Markdown）'],
          ['mcp', 'MCP 服务器']
        ]}
      />
      <ScopePicker value={scope} onChange={setScope} />
      {kind !== 'skill' ? (
        <>
          {kind === 'mcp' ? null : (
          <input
            className={INPUT}
            placeholder="名字：小写字母、数字、-，如 house-rules"
            value={name}
            onChange={(event) => setName(event.target.value.trim().toLowerCase())}
          />
          )}
          <textarea
            data-testid="asset-text"
            className={`${INPUT} min-h-[140px] font-mono text-meta`}
            placeholder={kind === 'mcp' ? MCP_PLACEHOLDER : '直接粘贴指令内容，或在下面选一个 .md 文件'}
            value={text}
            onChange={(event) => setText(event.target.value)}
          />
          {kind === 'mcp' ? (
            <p className="text-meta text-tertiary">
              名字写在 name（小写字母、数字、-；工具名会以「名字__」开头）。stdio（command / args / env）或 http（url / headers）。令牌等敏感值写成 <code>{'${secret:NAME}'}</code>
              ，在下方「密钥」里设置。http 服务器由 hub 代连，密钥不出 hub；stdio 服务器在机器上起，密钥只进它的进程环境。
            </p>
          ) : null}
        </>
      ) : (
        <p className="text-meta text-tertiary">选择含 SKILL.md 的文件夹或 zip。</p>
      )}
      <div className="flex flex-wrap gap-2">
        <button className={SECONDARY_BUTTON} onClick={() => filesInput.current?.click()}>
          {kind === 'skill' ? '选文件 / zip' : kind === 'mcp' ? '选 .json 文件' : '选 .md 文件'}
        </button>
        {kind === 'skill' ? (
          <button className={SECONDARY_BUTTON} onClick={() => folderInput.current?.click()}>
            选文件夹
          </button>
        ) : null}
        <input
          ref={filesInput}
          data-testid="asset-files"
          type="file"
          hidden
          multiple={kind === 'skill'}
          accept={kind === 'instruction' ? '.md,.markdown,.txt' : kind === 'mcp' ? '.json' : undefined}
          onChange={(event) => void pick(event.target.files)}
        />
        <input
          ref={folderInput}
          type="file"
          hidden
          multiple
          {...({ webkitdirectory: '' } as Record<string, string>)}
          onChange={(event) => void pick(event.target.files)}
        />
      </div>
      {files.length ? (
        <ul className="max-h-[140px] overflow-auto rounded-sm border border-hair bg-card px-2.5 py-1.5 text-meta text-secondary">
          {files.map((file) => (
            <li key={file.path} className="flex gap-2">
              <span className="min-w-0 flex-1 truncate font-mono">{file.path}</span>
              <span className="text-tertiary">{formatBytes(file.bytes.length)}</span>
            </li>
          ))}
        </ul>
      ) : null}
      {kind === 'skill' && files.length > 0 && !hasSkillMd ? (
        <p className="text-meta text-rust">根目录没有 SKILL.md</p>
      ) : null}
      {readError || create.error ? (
        <p role="alert" className="text-meta text-rust">
          {readError ?? errorText(create.error)}
        </p>
      ) : null}
      <div className="flex justify-end">
        <button
          data-testid="asset-upload"
          className={PRIMARY_BUTTON}
          disabled={!ready || create.isPending}
          onClick={() => create.mutate(undefined, { onSuccess: onDone })}
        >
          {create.isPending ? '上传中…' : '添加'}
        </button>
      </div>
    </div>
  );
}

const BATCH_PLACEHOLDER = `https://github.com/owner/repo.git
https://github.com/owner/another.git skills/foo`;

/**
 * Git 导入：单条（扫描 → 选候选 → 导入）或批量（一行一条，后端逐条判成败）。
 * 版本策略和令牌是两种模式共用的——同一批里令牌一般也是同一个。
 */
function GitForm({ onDone, onShowAsset }: { onDone: () => void; onShowAsset?: (name: string) => void }) {
  const [mode, setMode] = useState<'single' | 'batch'>('single');
  const [url, setUrl] = useState('');
  const [ref, setRef] = useState('');
  const [scan, setScan] = useState<GitScanDto | null>(null);
  const [choice, setChoice] = useState<number>(0);
  const [scope, setScope] = useState('');
  const [policy, setPolicy] = useState<'locked' | 'track'>('locked');
  const [token, setToken] = useState('');
  const [batchText, setBatchText] = useState('');
  const [batchErrors, setBatchErrors] = useState<readonly string[]>([]);
  const [batch, setBatch] = useState<BatchCombined | null>(null);
  const scanning = useAdminAction(async () => {
    const result = await assetsApi.scanGit(url.trim(), ref.trim(), token.trim());
    setScan(result);
    setChoice(0);
    return result;
  });
  const importing = useAdminAction(() => {
    const candidate = scan!.candidates[choice]!;
    return assetsApi.importGit({
      url: url.trim(),
      ref: ref.trim(),
      kind: candidate.kind,
      path: candidate.path,
      policy,
      ...(token.trim() === '' ? {} : { credential: token.trim() }),
      projectId: scope || null
    });
  });
  const queryClient = useQueryClient();
  const importingBatch = useMutation({
    mutationFn: (items: readonly BatchLine[]) =>
      assetsApi.importGitBatch(
        items.map((item) => ({
          url: item.url,
          path: item.path,
          policy,
          projectId: scope || null,
          ...(token.trim() === '' ? {} : { credential: token.trim() })
        }))
      ),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['admin'] })
  });
  const error = scanning.error ?? importing.error;
  const submitBatch = () => {
    const parsed = parseGitBatch(batchText);
    if (!parsed.ok) {
      setBatchErrors(parsed.errors);
      setBatch(null);
      return;
    }
    setBatchErrors([]);
    importingBatch.mutate(parsed.items, {
      onSuccess: (results) => {
        const combined = combineGitBatch(parsed.items, results);
        setBatch(combined);
        // 成功的从输入框里拿掉，失败的原样留着：改一行就能再导一次。
        setBatchText(combined.retryText);
      }
    });
  };
  return (
    <div className="space-y-3">
      <Tabs
        testId="asset-git-mode"
        value={mode}
        onChange={(next) => {
          setMode(next);
          setBatchErrors([]);
        }}
        options={[
          ['single', '单条'],
          ['batch', '批量']
        ]}
      />
      <ScopePicker value={scope} onChange={setScope} />
      {mode === 'single' ? (
        <>
          <input
            data-testid="asset-git-url"
            className={INPUT}
            placeholder="https://github.com/owner/repo"
            value={url}
            onChange={(event) => {
              setUrl(event.target.value);
              setScan(null);
            }}
          />
          <div className="flex gap-2">
            <input
              className={INPUT}
              placeholder="分支 / tag（可空，默认分支）"
              value={ref}
              onChange={(event) => {
                setRef(event.target.value);
                setScan(null);
              }}
            />
            <button
              data-testid="asset-git-scan"
              className={`${SECONDARY_BUTTON} shrink-0 whitespace-nowrap`}
              disabled={!url.trim() || scanning.isPending}
              onClick={() => scanning.mutate(undefined)}
            >
              {scanning.isPending ? '扫描中…' : '扫描'}
            </button>
          </div>
        </>
      ) : (
        <>
          <textarea
            data-testid="asset-git-batch-input"
            aria-label="仓库地址，一行一个（可带路径）"
            className={`${INPUT} min-h-[120px] font-mono text-meta`}
            placeholder={BATCH_PLACEHOLDER}
            spellCheck={false}
            value={batchText}
            onChange={(event) => {
              setBatchText(event.target.value);
              setBatchErrors([]);
            }}
          />
          <p className="break-words text-meta text-tertiary">
            每行一个仓库地址，要在仓库里挑目录就再写一段路径（空格分开）。空行跳过，一次最多 {MAX_BATCH_ITEMS} 行。比如{' '}
            <code className="break-all">https://github.com/owner/repo.git skills/foo</code>
          </p>
        </>
      )}
      <label className="flex items-center gap-2 text-meta text-secondary">
        <span className="shrink-0 text-tertiary">版本</span>
        <select
          data-testid="asset-git-policy"
          className={INPUT}
          value={policy}
          onChange={(event) => setPolicy(event.target.value === 'track' ? 'track' : 'locked')}
        >
          <option value="locked">锁定在导入时的提交（锁住，不会漂移）</option>
          <option value="track">跟随分支（可检查更新，发布会换版本）</option>
        </select>
      </label>
      <input
        data-testid="asset-git-token"
        className={INPUT}
        type="password"
        autoComplete="off"
        placeholder="私有仓库令牌（可空；不会回显，也不进日志）"
        value={token}
        onChange={(event) => setToken(event.target.value)}
      />
      <p className="text-meta text-tertiary">
        {policy === 'locked'
          ? '锁住：以后这个分支再变也不影响已有会话；想升级就重新导入或手动切版本。'
          : '跟随：导入后能用「检查更新」看到新提交，发布会换掉使用中的版本（新会话生效）。'}
        {mode === 'single'
          ? '只读拉取，不执行任何脚本；私有仓库把令牌填在上面（扫描和导入都用它，用过不留）。'
          : '只读拉取，不执行任何脚本；批量里每一项都用上面这个令牌。'}
      </p>
      {mode === 'single' && scan ? (
        scan.candidates.length ? (
          <ul className="max-h-[220px] overflow-auto rounded-sm border border-hair bg-card">
            {scan.candidates.map((candidate, index) => (
              <li key={`${candidate.kind}:${candidate.path}`} className="border-b border-hair last:border-b-0">
                <label className="flex cursor-pointer items-start gap-2 px-2.5 py-2">
                  <input
                    type="radio"
                    name="git-candidate"
                    className="mt-1 accent-[var(--color-fg)]"
                    checked={choice === index}
                    onChange={() => setChoice(index)}
                  />
                  <span className="min-w-0">
                    <span className="block truncate text-sub text-primary">
                      {KIND_TEXT[candidate.kind]} · {candidate.name}
                    </span>
                    <span className="block truncate text-meta text-tertiary">{candidate.path || '（仓库根目录）'}</span>
                    {candidate.description ? (
                      <span className="line-clamp-2 text-meta text-secondary">{candidate.description}</span>
                    ) : null}
                  </span>
                </label>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-meta text-tertiary">这个提交（{short(scan.commit)}）里没找到可导入的技能、指令或 MCP 配置。</p>
        )
      ) : null}
      {mode === 'single' && error ? (
        <p role="alert" className="text-meta text-rust">
          {errorText(error)}
        </p>
      ) : null}
      {mode === 'batch' && (batchErrors.length > 0 || importingBatch.error) ? (
        <div
          data-testid="asset-git-batch-error"
          role="alert"
          className="space-y-1 rounded-sm border border-rust/60 px-2.5 py-2 text-meta text-rust"
        >
          {importingBatch.error ? <p className="break-words">{errorText(importingBatch.error)}</p> : null}
          {batchErrors.map((message) => (
            <p key={message} className="break-words">
              {message}
            </p>
          ))}
        </div>
      ) : null}
      {mode === 'batch' && batch ? (
        <div className="space-y-2">
          <p role="status" data-testid="asset-git-batch-summary" className="break-words text-meta text-secondary">
            成功 {batch.succeeded} 条、失败 {batch.failed} 条
            {batch.failed ? '；失败的已经留在上面，改好可以直接再导一次。' : '。'}
          </p>
          <ul data-testid="asset-git-batch-result" className="max-h-[220px] overflow-auto rounded-sm border border-hair bg-card">
            {batch.outcomes.map((outcome, index) => (
              <li
                key={`${outcome.url}:${outcome.path}:${index}`}
                data-testid="asset-git-batch-row"
                data-ok={String(outcome.ok)}
                className="break-words border-b border-hair px-2.5 py-2 last:border-b-0"
              >
                <p className="text-sub text-primary">
                  <span className={outcome.ok ? 'text-sage' : 'text-rust'}>{outcome.ok ? '成功' : '失败'}</span>
                  <span className="text-tertiary"> · </span>
                  {outcome.ok ? (outcome.name ?? '已导入') : (outcome.error ?? '导入失败')}
                </p>
                <p className="mt-0.5 break-all text-meta text-tertiary">
                  {outcome.url}
                  {outcome.path ? ` · ${outcome.path}` : ''}
                </p>
                {outcome.ok && outcome.name !== null && onShowAsset ? (
                  <button
                    data-testid="asset-git-batch-open"
                    className={`${SMALL} mt-1`}
                    onClick={() => {
                      onShowAsset(outcome.name!);
                      onDone();
                    }}
                  >
                    在资产列表里看
                  </button>
                ) : null}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      <div className="flex justify-end">
        {mode === 'single' ? (
          <button
            data-testid="asset-git-import"
            className={PRIMARY_BUTTON}
            disabled={!scan?.candidates.length || importing.isPending}
            onClick={() => importing.mutate(undefined, { onSuccess: onDone })}
          >
            {importing.isPending ? '导入中…' : '导入'}
          </button>
        ) : (
          <button
            data-testid="asset-git-batch-submit"
            className={PRIMARY_BUTTON}
            disabled={importingBatch.isPending}
            onClick={submitBatch}
          >
            {importingBatch.isPending ? '导入中…' : '批量导入'}
          </button>
        )}
      </div>
    </div>
  );
}

/* ── 差异与升级 ── */

export function Patch({ patch }: { patch: string }) {
  return (
    <pre className="overflow-x-auto whitespace-pre font-mono text-[12px] leading-[1.45]">
      {patch
        .split('\n')
        // 文件名已经在标题里了：去掉 Index / ==== / ---+++ 这几行头
        .filter((line) => !/^(Index: |={10,}$|--- |\+\+\+ )/.test(line))
        .map((line, index) => (
        <div
          key={index}
          className={
            line.startsWith('+') && !line.startsWith('+++')
              ? 'bg-sage/15 text-primary'
              : line.startsWith('-') && !line.startsWith('---')
                ? 'bg-rust/20 text-secondary'
                : line.startsWith('@@')
                  ? 'text-warning'
                  : 'text-tertiary'
          }
        >
          {line || ' '}
        </div>
      ))}
    </pre>
  );
}

export const CHANGE_TEXT = { added: '新增', removed: '删除', modified: '修改', unchanged: '未变' } as const;

function DiffBody({ asset, from, to }: { asset: Asset; from: string; to: string }) {
  const diff = useQuery({ queryKey: ['admin', 'assets', asset.id, 'diff', from, to], queryFn: () => assetsApi.diff(asset.id, from, to) });
  const changed = (diff.data?.files ?? []).filter((file) => file.change !== 'unchanged');
  if (diff.isLoading) return <p className="text-meta text-tertiary">载入差异…</p>;
  if (diff.error) return <p className="text-meta text-rust">{errorText(diff.error)}</p>;
  if (!changed.length) return <p className="text-meta text-tertiary">内容没有变化。</p>;
  return (
    <div className="space-y-2">
      {changed.map((file) => (
        <details key={file.path} open={changed.length <= 4} className="rounded-sm border border-hair bg-card">
          <summary className="cursor-pointer px-2.5 py-1.5 text-sub text-primary">
            <span className="mr-2 text-meta text-tertiary">{CHANGE_TEXT[file.change]}</span>
            <span className="font-mono">{file.path}</span>
          </summary>
          <div className="border-t border-hair px-2.5 py-1.5">
            {file.patch ? <Patch patch={file.patch} /> : <p className="text-meta text-tertiary">二进制或过大，不显示内容</p>}
          </div>
        </details>
      ))}
    </div>
  );
}

function DiffDialog({ asset, onClose }: { asset: Asset; onClose: () => void }) {
  const pin = useAdminAction(() => assetsApi.pin(asset.id, asset.latest));
  return (
    <DialogShell title={`升级 ${asset.name}`} onClose={onClose} wide>
      <h2 className="text-head text-primary">升级「{asset.name}」</h2>
      <p className="mb-3 text-meta text-tertiary">
        <code>{short(asset.pinned)}</code> → <code>{short(asset.latest)}</code> · 确认后，已装的 {asset.workerIds.length}{' '}
        台机器会同步到新版本（只影响之后新开的会话）。
      </p>
      <div className="min-h-0 flex-1 overflow-auto" data-testid="asset-diff">
        <DiffBody asset={asset} from={asset.pinned} to={asset.latest} />
      </div>
      {pin.error ? (
        <p role="alert" className="mt-2 text-meta text-rust">
          {errorText(pin.error)}
        </p>
      ) : null}
      <div className="mt-3 flex justify-end gap-2">
        <button className={SECONDARY_BUTTON} onClick={onClose}>
          先不升级
        </button>
        <button
          data-testid="asset-pin"
          className={PRIMARY_BUTTON}
          disabled={pin.isPending}
          onClick={() => pin.mutate(undefined, { onSuccess: onClose })}
        >
          {pin.isPending ? '升级中…' : '确认升级'}
        </button>
      </div>
    </DialogShell>
  );
}

/* ── 版本与文件 ── */

function VersionsDialog({ asset, onClose }: { asset: Asset; onClose: () => void }) {
  const revisions = useQuery({ queryKey: ['admin', 'assets', asset.id, 'revisions'], queryFn: () => assetsApi.revisions(asset.id) });
  const [digest, setDigest] = useState(asset.pinned);
  const list = revisions.data ?? [];
  const current = list.find((revision) => revision.digest === digest);
  const [path, setPath] = useState<string | null>(null);
  const shown = path ?? current?.files.find((file) => /(^|\/)SKILL\.md$|\.md$/.test(file.path))?.path ?? current?.files[0]?.path ?? null;
  const index = list.findIndex((revision) => revision.digest === digest);
  const previous = index >= 0 ? list[index + 1] : undefined;
  const [view, setView] = useState<'files' | 'diff'>('files');
  const pin = useAdminAction((target: string) => assetsApi.pin(asset.id, target));
  return (
    <DialogShell title={`${asset.name} 的版本`} onClose={onClose} wide>
      <h2 className="mb-2 text-head text-primary">{asset.name} · 版本</h2>
      <div className="mb-2 flex gap-1.5 overflow-x-auto pb-1">
        {list.map((revision) => (
          <button
            key={revision.digest}
            className={`shrink-0 whitespace-nowrap rounded-sm border px-2 py-1 text-left text-meta ${
              revision.digest === digest ? 'border-fg/40 text-primary' : 'border-hair text-tertiary hover:border-strong'
            }`}
            onClick={() => {
              setDigest(revision.digest);
              setPath(null);
            }}
          >
            <code>{short(revision.digest)}</code>
            {revision.digest === asset.pinned ? ' · 使用中' : revision.digest === asset.latest ? ' · 最新' : ''}
            <span className="block">{at(revision.createdAt)}</span>
          </button>
        ))}
      </div>
      {current ? (
        <>
          <Tabs
            value={view}
            onChange={setView}
            options={[
              ['files', '文件'],
              ['diff', '与上一版的差异']
            ]}
          />
          <p className="mb-2 break-all text-meta text-tertiary">
            {current.commit ? `提交 ${current.commit.slice(0, 10)} · ` : ''}
            {current.files.length} 个文件
          </p>
          <div className="min-h-0 flex-1 overflow-auto">
            {view === 'diff' ? (
              previous ? (
                <DiffBody asset={asset} from={previous.digest} to={current.digest} />
              ) : (
                <p className="text-meta text-tertiary">这是第一个版本。</p>
              )
            ) : (
              <div className="flex flex-col gap-2 sm:flex-row">
                <ul className="flex shrink-0 gap-1 overflow-x-auto sm:w-[200px] sm:flex-col sm:overflow-visible">
                  {current.files.map((file) => (
                    <li key={file.path}>
                      <button
                        className={`w-full truncate rounded-sm px-2 py-1 text-left font-mono text-meta ${
                          file.path === shown ? 'bg-card-raised text-primary' : 'text-tertiary hover:text-secondary'
                        }`}
                        onClick={() => setPath(file.path)}
                      >
                        {file.path}
                      </button>
                    </li>
                  ))}
                </ul>
                {shown ? <FileView asset={asset} digest={current.digest} path={shown} /> : null}
              </div>
            )}
          </div>
          {digest !== asset.pinned ? (
            <div className="mt-3 flex items-center justify-end gap-2">
              {pin.error ? <span className="text-meta text-rust">{errorText(pin.error)}</span> : null}
              <button
                className={PRIMARY_BUTTON}
                disabled={pin.isPending}
                onClick={() => {
                  if (window.confirm(`把「${asset.name}」切到 ${short(digest)}？已装的机器会同步到这个版本。`))
                    pin.mutate(digest, { onSuccess: onClose });
                }}
              >
                使用这个版本
              </button>
            </div>
          ) : null}
        </>
      ) : (
        <p className="text-meta text-tertiary">{revisions.isLoading ? '载入中…' : '没有版本'}</p>
      )}
    </DialogShell>
  );
}

function FileView({ asset, digest, path }: { asset: Asset; digest: string; path: string }) {
  const file = useQuery({
    queryKey: ['admin', 'assets', asset.id, 'file', digest, path],
    queryFn: () => assetsApi.file(asset.id, digest, path),
    staleTime: Infinity
  });
  const body: ReactNode = file.isLoading ? (
    <span className="text-tertiary">载入中…</span>
  ) : file.error ? (
    <span className="text-rust">{errorText(file.error)}</span>
  ) : (
    file.data?.text
  );
  return (
    <pre className="min-h-[160px] min-w-0 flex-1 overflow-auto whitespace-pre-wrap break-words rounded-sm border border-hair bg-card p-2.5 font-mono text-[12px] leading-[1.5] text-secondary">
      {body}
    </pre>
  );
}


/* ── 密钥：MCP 配置里 ${secret:NAME} 引用的值。只进不出：这里只显示名字、谁在用、更新时间 ── */

function Secrets() {
  const secrets = useQuery({ queryKey: ['admin', 'assets', 'secrets'], queryFn: assetsApi.secrets });
  const [name, setName] = useState('');
  const [value, setValue] = useState('');
  const save = useAdminAction((input: { name: string; value: string }) => assetsApi.setSecret(input.name, input.value));
  const remove = useAdminAction((target: string) => assetsApi.removeSecret(target));
  const rows = [
    ...(secrets.data?.missing ?? []).map((row) => ({ ...row, missing: true })),
    ...(secrets.data?.secrets ?? []).map((row) => ({ ...row, missing: false }))
  ];
  const error = save.error ?? remove.error;
  const submit = () =>
    save.mutate(
      { name, value },
      {
        onSuccess: () => {
          setName('');
          setValue('');
        }
      }
    );
  return (
    <Section title="密钥" aside={<span className="text-meta text-tertiary">加密保存 · 不回显</span>}>
      <Panel>
        {rows.length ? (
          <ul>
            {rows.map((row) => (
              <li
                key={row.name}
                data-testid="asset-secret"
                data-name={row.name}
                className={`${managementRow} flex flex-wrap items-center gap-2`}
              >
                <code className="text-body text-primary [overflow-wrap:anywhere]">{row.name}</code>
                <span className={`text-meta [overflow-wrap:anywhere] ${row.missing ? 'text-rust' : 'text-tertiary'}`}>
                  {row.missing ? '未设置' : `已设置 · ${at(row.updatedAt)}`}
                  {row.usedBy.length ? ` · 用于 ${row.usedBy.join('、')}` : ' · 没有资产在用'}
                </span>
                <span className="flex-1" />
                <button className={managementAction} onClick={() => setName(row.name)}>
                  {row.missing ? '设置' : '替换'}
                </button>
                {row.missing ? null : (
                  <button
                    className={managementDanger}
                    disabled={remove.isPending}
                    onClick={() => {
                      if (window.confirm(`删除密钥 ${row.name}？用到它的 MCP 服务器在新会话里会被跳过。`)) remove.mutate(row.name);
                    }}
                  >
                    删除
                  </button>
                )}
              </li>
            ))}
          </ul>
        ) : (
          <Empty text={secrets.isLoading ? '载入中…' : secrets.isError ? '密钥列表读取失败' : '还没有密钥。'} state={secrets.isLoading ? 'loading' : secrets.isError ? 'error' : 'empty'} />
        )}
        <div className="flex flex-wrap gap-2 border-t border-hair px-3 py-2.5 md:px-4">
          <input
            data-testid="secret-name"
            className={`${managementField} min-w-0 flex-[1_1_150px] font-mono`}
            placeholder="名字，如 GITHUB_TOKEN"
            value={name}
            onChange={(event) => setName(event.target.value.trim().toUpperCase())}
          />
          <input
            data-testid="secret-value"
            type="password"
            autoComplete="new-password"
            className={`${managementField} min-w-0 flex-[1_1_180px]`}
            placeholder="值（保存后不可再查看）"
            value={value}
            onChange={(event) => setValue(event.target.value)}
          />
          <button data-testid="secret-save" className={managementPrimary} disabled={!name || !value || save.isPending} onClick={submit}>
            保存
          </button>
        </div>
        {error ? (
          <p role="alert" className="px-3 pb-2 text-meta text-rust">
            {errorText(error)}
          </p>
        ) : null}
      </Panel>
    </Section>
  );
}
