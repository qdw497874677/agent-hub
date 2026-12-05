import { z } from 'zod';
import type { RpcMethod } from './rpc/port.ts';
/**
 * 方法要的能力。与 domain 的 WorkerMethodCapability 同一组字面量（drift.ts 校验两边一致）；
 * 这里不 import domain：web 也吃 contract，不该被拖进 domain 的 node 依赖。
 */
export type WorkerMethodCapability = 'sessions' | 'files.read' | 'files.write' | 'git' | 'git.remote' | 'runtimes' | 'update' | 'service' | 'control';

/**
 * /worker 长连接上的 RPC 方法表：两端唯一的约定。新加请求-回复就在这里加一项，不再新造帧。
 * 方向：hub→worker 的是 fs.*；worker→hub 的是 mcp.*。
 */
/** capability 必填（ADR 0030 D3）：漏写编译不过，参照 t3code「每个工具必须声明访问级别」。 */
const method = <P extends z.ZodType, R extends z.ZodType>(name: string, capability: WorkerMethodCapability, params: P, result: R): RpcMethod<P, R> & { readonly capability: WorkerMethodCapability } => ({
  name,
  capability,
  params,
  result
});

/** Optional, read-only snapshot from a currently hosted Codex generation. */
export const providerLimitsRead = method('session.provider_limits_read', 'sessions', z.object({
  sessionId:z.string().min(1).max(128),startAttemptId:z.string().min(1).max(128),
  workspaceRoot:z.string().min(1).max(4096),agentSessionRef:z.string().min(1).max(2048)
}).strict(), z.object({limits:z.array(z.object({
  label:z.string().regex(/^Codex (primary|secondary) \([1-9][0-9]{0,5} min\)$/),
  remaining:z.number().int().min(0).max(100),total:z.literal(100),resetsAt:z.number().int().positive().max(8640000000000000).optional()
}).strict()).min(1).max(2).nullable()}).strict());

/** Read-only native approval ownership proof; journal sequence remains Hub-only. */
export const turnApprovalInspect = method('session.turn_approval_inspect', 'sessions', z.object({
  sessionId:z.string().min(1).max(128), startAttemptId:z.string().min(1).max(128),
  dispatchAttemptId:z.string().min(1).max(128), deliveryId:z.string().min(1).max(128), approvalId:z.string().min(1).max(256)
}).strict(), z.object({matched:z.boolean()}).strict());

const steerTarget=z.object({sessionId:z.string().min(1).max(128),startAttemptId:z.string().min(1).max(128),dispatchAttemptId:z.string().min(1).max(128),deliveryId:z.string().min(1).max(128),agentId:z.literal('codex'),model:z.string().min(1).max(2048)}).strict();
export const threadSteerInspect=method('session.thread_steer_inspect','sessions',steerTarget,z.object({matched:z.boolean()}).strict());
export const threadSteerWrite=method('session.thread_steer','sessions',steerTarget.extend({messageId:z.string().regex(/^[a-zA-Z0-9_.:-]{1,128}$/),text:z.string().min(1).max(65536).refine(s=>new TextEncoder().encode(s).byteLength<=65536 && s.trim().length>0)}).strict(),z.object({outcome:z.enum(['accepted','not_sent','unknown'])}).strict());

/** A socket-bound, short-lived reservation precedes the explicitly accepted idle cutover. */
export const modelResumePrepare = method('session.model_resume_prepare', 'sessions', z.object({
  phase: z.enum(['reserve', 'cutover']), sessionId: z.string().min(1),
  attemptId: z.string().min(1).max(128), agentId: z.literal('opencode'),
  workspaceRoot: z.string().min(1), agentSessionRef: z.string().min(1).max(2048),
  model: z.string().min(1).max(2048),
  expectedLiveModelResume: z.union([z.object({ generation: z.string().min(1).max(128), model: z.string().min(1).max(2048) }).strict(), z.object({ absent: z.literal(true) }).strict()]).optional()
}), z.object({ accepted: z.literal(true) }));

/** Read-only proof of an already running OpenCode session. */
export const modelResumeInspect = method('session.model_resume_inspect', 'sessions', z.object({
  sessionId: z.string().min(1), workspaceRoot: z.string().min(1), agentSessionRef: z.string().min(1).max(2048), model: z.string().min(1).max(2048)
}), z.discriminatedUnion('state', [
  z.object({ state: z.literal('matched'), generation: z.string().min(1).max(128) }),
  z.object({ state: z.enum(['absent', 'busy', 'unverified', 'mismatch']) })
]));

/**
 * 私有 HTTPS 仓库的鉴权头（`Authorization: Basic …`）：hub 从密钥箱解出来、只交给那台机器的 git。
 * **不进日志、不进错误信息、不回给浏览器**。不传 = 用 Worker 本机的 git 凭据（SSH key / agent）。
 * `url` = hub 解析令牌时绑定的预期 HTTPS 仓库地址；可选只为滚动升级兼容旧 hub，
 * 新 Worker 收到没有 `url` 的 auth 会拒绝使用（失败关闭）。
 */
const gitAuth = z.object({ header: z.string().min(1).max(4096), url: z.string().min(1).max(2000).optional() }).optional();

const entry = z.object({ name: z.string(), path: z.string(), isGit: z.boolean().optional(), modifiedAt: z.number().optional(), hidden: z.boolean().optional() });

export const fsListDirectories = method(
  'fs.list_directories', 'files.read',
  /** 空串 = 这台机器的默认起点（roots[0]）。 */
  z.object({ path: z.string() }),
  z.object({ path: z.string(), exists: z.boolean(), entries: z.array(entry) })
);

/** Worker 用 realpath 校验仍在 WORKER_ROOTS 里；不合法回 invalid。 */
export const fsMakeDirectory = method(
  'fs.make_directory', 'files.write',
  z.object({ parent: z.string(), name: z.string() }),
  z.object({ path: z.string() })
);

export const fsListFiles = method(
  'fs.list_files', 'files.read',
  z.object({ root: z.string(), limit: z.number().int().positive() }),
  z.object({ files: z.array(z.string()), truncated: z.boolean() })
);

/** data 为 null = 文件不存在；base64。 */
export const fsReadFile = method(
  'fs.read_file', 'files.read',
  z.object({ path: z.string(), maxBytes: z.number().int().positive() }),
  z.object({ data: z.string().nullable() })
);

/**
 * 一条 MCP JSON-RPC 消息原样过隧道。hub 按 token 认授权、核对会话托管在这台 Worker 上，
 * 再交给既有的 MCP 服务端。通知没有回复：message 为 null。token 不许进日志。
 */
export const mcpMessage = method(
  'mcp.message', 'sessions',
  /** server：MCP 资产名（远端 http 服务器，hub 代连）；不填 = hub 自己的工具。 */
  z.object({ token: z.string().min(1), server: z.string().min(1).max(64).optional(), message: z.record(z.string(), z.unknown()) }),
  z.object({ message: z.record(z.string(), z.unknown()).nullable() })
);

/* ── 工作空间（docs/design/workspaces.md §3）：在目录所在的那台机器上跑 git。Worker 侧都过 WORKER_ROOTS。 ── */

export const wsInspect = method(
  'ws.inspect', 'files.read',
  z.object({ path: z.string() }),
  z.object({ exists: z.boolean(), isGit: z.boolean(), remoteUrl: z.string().nullable(), branch: z.string().nullable() })
);

/** 默认用 Worker 本机的 git 凭据（SSH key / agent）；私有 HTTPS 仓库由 hub 解出 `auth` 传下来。 */
export const wsClone = method(
  'ws.clone', 'git',
  z.object({ repoUrl: z.string().min(1), parent: z.string(), name: z.string(), branch: z.string().nullable().optional(), auth: gitAuth, recurseSubmodules: z.boolean().optional() }),
  z.object({ path: z.string(), branch: z.string().nullable() })
);

/**
 * 保存项目仓库前先问一下远端（docs/design/multi-repo.md §11.2）：地址连不连得上、默认分支是什么、
 * 填的分支存不存在。只读、不改任何东西；失败不抛，reachable=false + message 说原因。
 */
export const wsCheckRepo = method(
  'ws.check_repo', 'git',
  z.object({ repoUrl: z.string().min(1).max(2000), branch: z.string().max(200).nullable().optional(), auth: gitAuth }),
  z.object({
    reachable: z.boolean(),
    defaultBranch: z.string().nullable(),
    branchExists: z.boolean(),
    message: z.string().max(2000).nullable()
  })
);

export const wsAddWorktree = method(
  'ws.add_worktree', 'git',
  z.object({ repoPath: z.string(), path: z.string(), branch: z.string().min(1), base: z.string().nullable().optional(), existing: z.boolean().optional(), auth: gitAuth, recurseSubmodules: z.boolean().optional() }),
  z.object({ path: z.string(), branch: z.string() })
);

const plannedInspection = z.object({ sourcePath: z.string().min(1), startRef: z.string().nullable(), expectedOriginUrl: z.string().min(1).optional() });
export const wsInspectPlannedWorktree = method(
  'ws.inspect_planned_worktree', 'git', plannedInspection,
  z.object({ topLevel: z.string(), commonDir: z.string(), identity: z.string().regex(/^[0-9a-f]{64}$/), oid: z.string().regex(/^[0-9a-f]{40}$/), managedRoot: z.string() })
);
const plannedCreateInput = plannedInspection.extend({
    expectedTopLevel: z.string().min(1), expectedCommonDir: z.string().min(1), expectedIdentity: z.string().regex(/^[0-9a-f]{64}$/),
    expectedOid: z.string().regex(/^[0-9a-f]{40}$/), targetPath: z.string().min(1),
    branch: z.string().min(1), operationId: z.string().min(1).max(200), reconcileOnly: z.boolean().optional()
  });
const plannedOutcome = z.object({ path: z.string(), branch: z.string(), oid: z.string().regex(/^[0-9a-f]{40}$/), alreadyCreated: z.boolean() });
export const wsCreatePlannedWorktree = method('ws.create_planned_worktree', 'git', plannedCreateInput, plannedOutcome);
export const wsVerifyPlannedWorktree = method('ws.verify_planned_worktree', 'git', plannedCreateInput, plannedOutcome);
export const wsResolvePlannedBase = method(
  'ws.resolve_planned_base', 'git.remote',
  z.object({ repoUrl: z.string().min(1).max(2000), startRef: z.string().nullable(), auth: gitAuth }),
  z.object({ managedRoot: z.string(), startRef: z.string(), oid: z.string().regex(/^[0-9a-f]{40}$/) })
);
export const wsPreparePlannedBase = method(
  'ws.prepare_planned_base', 'git.remote',
  z.object({ repoUrl: z.string().min(1).max(2000), startRef: z.string().min(1), auth: gitAuth, operationId: z.string().min(1).max(200), targetPath: z.string().min(1), expectedOid: z.string().regex(/^[0-9a-f]{40}$/), reconcileOnly: z.boolean().optional() }),
  z.object({ topLevel: z.string(), commonDir: z.string(), identity: z.string().regex(/^[0-9a-f]{64}$/), oid: z.string().regex(/^[0-9a-f]{40}$/), managedRoot: z.string() })
);

/* ── 组合工作空间（docs/design/multi-repo.md §11.3 / §12.1 / §12.5）：容器目录 + 成员 worktree。 ── */

const groupRoot = z.string().min(1).max(4096);
const groupId = z.string().min(1).max(200);

/**
 * 建容器目录：根路径**由 Worker 算**（`<WORKER_GROUPS_DIR>/<slug>/<name>`），hub 不猜——
 * `WORKER_GROUPS_DIR` 只有那台机器知道，运维随时可能改。段名的字符集由 Worker 严格校验
 * （`[a-z0-9-]`、非空、无 `..`/`/`）。目录已存在（哪怕空）回 conflict；重试走「继续用已有容器」。
 */
export const wsGroupInit = method(
  'ws.group_init', 'git',
  z.object({ slug: z.string().min(1).max(64), name: z.string().min(1).max(64), id: groupId }),
  z.object({ root: z.string() })
);

/** 删容器目录：只删 WORKER_GROUPS_DIR 下的、group.json 的 id 对得上的真实目录（不跟符号链接）。 */
export const wsGroupRemove = method(
  'ws.group_remove', 'git',
  z.object({ root: groupRoot, id: groupId }),
  z.object({ removed: z.boolean() })
);

/**
 * 在容器里给成员开新分支的 worktree：path 必须在 WORKER_GROUPS_DIR 下、且当时不存在。
 * 与 ws.add_worktree 的区别：不经过 relocateWorktree（落点只信调用方算好的容器路径）。
 */
export const wsNewWorktree = method(
  'ws.new_worktree', 'git',
  z.object({ repoPath: z.string(), path: z.string(), branch: z.string().min(1), base: z.string().nullable().optional(), auth: gitAuth, recurseSubmodules: z.boolean().optional() }),
  z.object({ path: z.string(), branch: z.string() })
);

/** 在工作空间里跑项目配置的准备命令（docs/design/worktree.md §4）。只认项目配置，不接受逐次传入。 */
export const wsRunSetup = method(
  'ws.run_setup', 'git',
  z.object({ path: z.string(), command: z.string().min(1), timeoutMs: z.number().int().positive(), env: z.record(z.string(), z.string()).optional() }),
  z.object({ exitCode: z.number().int(), output: z.string(), timedOut: z.boolean() })
);

export const wsRunProjectScript = method(
  'ws.run_project_script', 'git',
  z.object({ path: z.string().min(1).max(4096), command: z.string().min(1).max(300), timeoutMs: z.number().int().positive().max(600000), expectedIdentity: z.string().regex(/^[0-9a-f]{64}$/) }).strict(),
  z.object({ exitCode: z.number().int(), output: z.string(), timedOut: z.boolean() })
);

export const wsStatus = method(
  'ws.status', 'files.read',
  z.object({ path: z.string() }),
  z.object({
    dirty: z.boolean().nullable(),
    untracked: z.number().int(),
    unpushed: z.number().int(),
    branch: z.string().nullable(),
    upstream: z.string().nullable(),
    head: z.string().nullable().optional(),
    sizeBytes: z.number().nullable().optional(),
    files: z.number().int().nullable().optional()
  })
);

export const wsSaveWip = method(
  'ws.save_wip', 'git.remote',
  z.object({ path: z.string(), message: z.string().min(1), auth: gitAuth }),
  z.object({ committed: z.boolean(), pushed: z.boolean(), branch: z.string().nullable(), reason: z.string().nullable() })
);

/* ── ADR 0027 阶段 2：提交 / 推送 / gh 开 PR ── */
const remotePr = z.object({
  number: z.number().int(),
  url: z.string(),
  state: z.enum(['open', 'closed', 'merged']),
  headSha: z.string().nullable(),
  mergedAt: z.number().nullable(),
  base: z.string().nullable().optional(),
  /** head 所在仓库（owner/name）；老 Worker 不带，自动认领会因此跳过（#269）。 */
  repo: z.string().nullable().optional(),
  /** head 分支名；老 Worker 不带，自动认领会因此跳过（#269）。 */
  headRef: z.string().nullable().optional(),
  /** 草稿 PR（workspace-delegation step B）；老 Worker 不带。 */
  draft: z.boolean().optional(),
  /** base 所在仓库；跨 fork 时和 origin 不同，拿不到 = null。 */
  baseRepo: z.string().nullable().optional()
});

export const wsPreview = method(
  'ws.preview', 'files.read',
  /** auth 只为两端形状一致：预览只读本地，不需要令牌。redactSensitive=false（默认）保持旧行为。 */
  z.object({ path: z.string(), maxPatchBytes: z.number().int().min(0).max(1 << 20), auth: gitAuth, redactSensitive: z.boolean().optional() }),
  z.object({
    isGit: z.boolean(),
    branch: z.string().nullable(),
    defaultBranch: z.string().nullable(),
    remoteUrl: z.string().nullable(),
    upstream: z.string().nullable(),
    ahead: z.number().int(),
    head: z.string().nullable(),
    files: z.array(z.object({ path: z.string(), status: z.string() })),
    patch: z.string(),
    truncated: z.boolean(),
    redactedSensitive: z.boolean().optional(),
    notice: z.string().optional()
  })
);

export const wsCommit = method(
  'ws.commit', 'git',
  z.object({ path: z.string(), message: z.string().min(1).max(8000), authorName: z.string().max(200), authorEmail: z.string().max(320) }),
  z.object({ committed: z.boolean(), sha: z.string().nullable(), reason: z.string().nullable() })
);

export const wsPush = method(
  'ws.push', 'git.remote',
  z.object({ path: z.string(), auth: gitAuth }),
  z.object({ pushed: z.boolean(), branch: z.string().nullable(), reason: z.string().nullable() })
);

/**
 * workspace-delegation step B：把已批准的 SHA 发布成远端功能分支。
 * 单独立方法而不是给 ws.push 加可选 sha：老 Worker 会静默忽略多余字段并按本地分支推送。
 * expectedUrl / baseBranch 必须由 domain 显式给出，Worker 不猜。
 */
export const wsPublishRef = method(
  'ws.publish_ref', 'git.remote',
  z.object({
    path: z.string().min(1),
    branch: z.string().min(1).max(255),
    sha: z.string().regex(/^[0-9a-f]{40}$/),
    expectedUrl: z.string().min(1).max(2000),
    baseBranch: z.string().min(1).max(255),
    auth: gitAuth,
    verifyOnly: z.boolean().optional()
  }),
  z.object({
    sha: z.string(),
    branch: z.string(),
    published: z.boolean(),
    pushed: z.boolean(),
    baseBranch: z.string(),
    baseSha: z.string(),
    defaultBranch: z.string(),
    remoteSha: z.string().nullable(),
    uncertain: z.boolean(),
    reason: z.string().nullable()
  })
);

/**
 * workspace-delegation step A4：为委派严格准备 worktree。
 * 单独立方法而不是给 ws.add_worktree 加参数：老 Worker 会静默采用已有目录 / 分支或回退本地 ref。
 * repoPath / path / expectedUrl / baseBranch 全由 domain 显式给出，Worker 不猜，也不重定位目录。
 */
export const wsPrepareDelegationWorktree = method(
  'ws.prepare_delegation_worktree', 'git.remote',
  z.object({
    repoPath: z.string().min(1),
    path: z.string().min(1),
    branch: z.string().min(1).max(255),
    baseBranch: z.string().min(1).max(255),
    expectedUrl: z.string().min(1).max(2000),
    auth: gitAuth
  }),
  z.object({
    path: z.string(),
    branch: z.string(),
    baseSha: z.string().regex(/^[0-9a-f]{40}$/)
  })
);

/**
 * 委派 step B 的本地传递：把源 clone 里尚未推送的提交导入目标 clone 的专用 ref。
 * 单独立方法而不是复用 fetch / push：老 Worker 没有这个方法，不能退回联网路径。
 * sourcePath / targetPath / sourceBranch / expectedUrl 全由 domain 显式给出，Worker 不猜。
 *
 * ref 的命名空间固定为 `refs/agent-hub/imports/<id>/<sha>`，且末尾 SHA 必须等于要导入的 sha：
 * 这是「只写一个专用 ref」的协议约束，Worker 端再按同一规则失败关闭。
 */
export const importCommitRefPattern = /^refs\/agent-hub\/imports\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})\/([0-9a-f]{40})$/;

export const wsImportCommit = method(
  'ws.import_commit', 'git',
  z.object({
    sourcePath: z.string().min(1),
    targetPath: z.string().min(1),
    sourceBranch: z.string().min(1).max(255),
    sha: z.string().regex(/^[0-9a-f]{40}$/),
    ref: z.string().min(1).max(1024).regex(importCommitRefPattern, 'ref 必须是 refs/agent-hub/imports/<id>/<sha>'),
    expectedUrl: z.string().min(1).max(2000)
  }).refine((value) => importCommitRefPattern.exec(value.ref)?.[2] === value.sha, {
    message: 'ref 末尾的 SHA 必须等于 sha',
    path: ['ref']
  }),
  z.object({
    ref: z.string(),
    sha: z.string().regex(/^[0-9a-f]{40}$/),
    alreadyPresent: z.boolean()
  })
);

/**
 * 项目 Git 对象交付（docs/design/project-git-access.md「第二个增量」）：Hub 在隔离执行器里抓取登记仓库，
 * 把 bundle 交给 Worker，由 Worker 在空暂存仓库验证后只建一个 `refs/agent-hub/fetch/<projectId>/<sha>`。
 *
 * 和 `ws.import_commit` 的区别：这里是**不带凭据**的对象导入，且必须显式 opt-in——
 * hub 侧先看 live hello 能力，老 / 未启用隔离的 Worker 直接拒绝，不回退到带凭据的 RPC。
 *
 * 协议硬上限固定 8 MiB 原始对象（base64 上限 11,184,812 字节），没有调用方可传的 maxBundleBytes /
 * 凭据 / 额外字段：`.strict()` 直接拒掉。ref 末尾 SHA 必须等于 tipSha，Worker 端再按同一规则失败关闭。
 */
export const PROJECT_GIT_BUNDLE_MAX_BASE64_BYTES = 11_184_812;

export const projectGitBundleRefPattern = /^refs\/agent-hub\/fetch\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})\/([0-9a-f]{40})$/;

export const wsImportProjectGitBundle = method(
  'ws.import_project_git_bundle', 'git',
  z
    .object({
      path: z.string().min(1).max(4096),
      expectedUrl: z.string().min(1).max(2000),
      /** 原始对象 ≤ 8 MiB；base64 字符串本身不得超过固定上限。 */
      bundleBase64: z.string().min(1).max(PROJECT_GIT_BUNDLE_MAX_BASE64_BYTES).regex(/^[A-Za-z0-9+/]*={0,2}$/, 'bundleBase64 必须是标准 base64'),
      bundleSha256: z.string().regex(/^[0-9a-f]{64}$/),
      tipSha: z.string().regex(/^[0-9a-f]{40}$/),
      ref: z.string().min(1).max(1024).regex(projectGitBundleRefPattern, 'ref 必须是 refs/agent-hub/fetch/<projectId>/<sha>')
    })
    .strict()
    .refine((value) => projectGitBundleRefPattern.exec(value.ref)?.[2] === value.tipSha, {
      message: 'ref 末尾的 SHA 必须等于 tipSha',
      path: ['ref']
    }),
  z
    .object({
      ref: z.string().regex(projectGitBundleRefPattern),
      tipSha: z.string().regex(/^[0-9a-f]{40}$/),
      alreadyPresent: z.boolean()
    })
    .refine((value) => projectGitBundleRefPattern.exec(value.ref)?.[2] === value.tipSha, {
      message: 'ref 末尾的 SHA 必须等于 tipSha',
      path: ['ref']
    })
);

export const wsGh = method(
  'ws.gh', 'git.remote',
  z.object({
    path: z.string(),
    request: z.discriminatedUnion('action', [
      z.object({ action: z.literal('create'), base: z.string().min(1), head: z.string().min(1), title: z.string().min(1).max(300), body: z.string().max(65_536) }),
      z.object({ action: z.literal('view'), number: z.number().int().positive() }),
      z.object({ action: z.literal('list'), head: z.string().min(1), repo: z.string().min(1).optional() })
    ])
  }),
  z.union([z.object({ ok: z.literal(true), pr: remotePr }), z.object({ ok: z.literal(true), prs: z.array(remotePr) }), z.object({ ok: z.literal(false), reason: z.string() })])
);

/** Worker 删之前会再查一次；有改动就回 removed:false + 原因（不是错误）。 */
export const wsRemove = method(
  'ws.remove', 'git',
  z.object({ path: z.string(), kind: z.enum(['worktree', 'directory']), force: z.boolean().optional(), mergedHead: z.string().optional() }),
  z.union([z.object({ removed: z.literal(true) }), z.object({ removed: z.literal(false), reason: z.string() })])
);

/* ── 资产中心（docs/design/asset-hub.md）：hub 推清单，Worker 按哈希来取内容，落到自己的资产目录 ── */

const sha = z.string().regex(/^[0-9a-f]{64}$/);
const assetEntry = z.object({
  assetId: z.string(),
  kind: z.enum(['skill', 'instruction']),
  name: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(64),
  /** 落地名（项目级 = name--<id 前 8 位>）；旧 hub 不发，按 name。 */
  slot: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*(?:--[a-z0-9]{1,8})?$/).max(74).optional(),
  description: z.string(),
  digest: sha,
  files: z.array(z.object({ path: z.string(), sha256: sha, size: z.number().int().nonnegative() })).max(200)
});
export type AssetManifestEntryWire = z.infer<typeof assetEntry>;

/** 一个会话想要的资产（#226 P4）：Worker 在 sessions/<sessionId>/ 下建视图，链接指向不可变版本目录。 */
const assetSession = z.object({
  /** 会话 id：Worker 当目录名用（只允许字母数字与 . _ -，不以 . 开头）。 */
  sessionId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/),
  assetIds: z.array(z.string().min(1)).max(500),
  /** assetId → digest：换钉后仍按会话钉住的那一版；不传 = 清单里的当前版本。 */
  digests: z.record(z.string(), sha).optional()
});
export type SessionAssetRequestWire = z.infer<typeof assetSession>;

/** hub→worker：这台机器该有的全部资产（不在清单里的就改指向新版本）。
 * `retain` = 这台机器上还有会话在用、但已不在清单里的版本 digest（#225 M2）：
 * Worker 保留这些版本目录，其余旧版本清掉；不传 = 只保证当前清单可用（旧 hub 行为）。
 * `sessions`（v7） = 这台机器上还活着的会话及其资产：Worker 一并原子重建每会话视图，
 * 并清掉不在列表里的孤儿视图；不传 = 不动视图。 */
export const assetsSync = method(
  'assets.sync', 'control',
  z.object({
    entries: z.array(assetEntry).max(500),
    retain: z.array(sha).max(2000).optional(),
    sessions: z.array(assetSession).max(200).optional()
  }),
  z.object({
    root: z.string(),
    installed: z.record(z.string(), sha),
    /** 每个会话的视图位置（v7）；旧 hub 不看这个字段。 */
    views: z.record(z.string(), z.object({ skillsDir: z.string(), instructionsDir: z.string() })).optional()
  })
);

/** worker→hub：按 sha256 取内容（base64）。hub 只给这台机器清单里有的。 */
export const assetsFetch = method(
  'assets.fetch', 'control',
  z.object({ hashes: z.array(sha).min(1).max(200) }),
  z.object({ blobs: z.array(z.object({ sha256: sha, data: z.string() })) })
);

/**
 * hub→worker：从这台机器测一下模型提供商通不通（GET <baseUrl>/models）。
 * baseUrl 以 / 开头 = 经 hub 中转（worker 按自己连的 hub 地址补全），apiKey 是一次性中转令牌。
 */
export const providerTest = method(
  'provider.test', 'sessions',
  z.object({ protocol: z.enum(['openai-chat', 'openai-responses', 'anthropic']), baseUrl: z.string().min(1).max(2000), apiKey: z.string().min(1).max(4096) }),
  z.object({ ok: z.boolean(), status: z.number().int(), message: z.string(), models: z.array(z.string()).max(500) })
);

/* ── 工作空间文件浏览（ADR 0025）：hub→worker 的 files.*，worker→hub 的 files.changed。Worker 侧都过 WORKER_ROOTS + realpath。 ── */

const gitStatus = z.enum(['modified', 'added', 'deleted', 'renamed', 'untracked', 'conflicted']);
const browserEntry = z.object({
  name: z.string(),
  path: z.string(),
  type: z.enum(['file', 'dir', 'symlink']),
  size: z.number(),
  modifiedAt: z.number(),
  ignored: z.boolean(),
  sensitive: z.boolean(),
  git: gitStatus.nullable()
});

export const filesList = method(
  'files.list', 'files.read',
  z.object({ root: z.string(), path: z.string(), limit: z.number().int().positive() }),
  z.object({ path: z.string(), entries: z.array(browserEntry), truncated: z.boolean(), isGit: z.boolean() })
);

/** data：base64；binary 时为空串。 */
export const filesRead = method(
  'files.read', 'files.read',
  z.object({ root: z.string(), path: z.string(), maxBytes: z.number().int().positive() }),
  z.object({ path: z.string(), size: z.number(), modifiedAt: z.number(), binary: z.boolean(), truncated: z.boolean(), data: z.string() })
);

export const filesFind = method(
  'files.find', 'files.read',
  z.object({ root: z.string(), query: z.string(), limit: z.number().int().positive() }),
  z.object({ files: z.array(z.string()) })
);

export const filesChanges = method(
  'files.changes', 'files.read',
  z.object({ root: z.string(), base: z.string().nullable(), target: z.string().nullable().optional() }),
  z.object({ files: z.array(z.object({ path: z.string(), status: gitStatus, additions: z.number(), deletions: z.number(), oldPath: z.string().optional() })) })
);

export const filesDiff = method(
  'files.diff', 'files.read',
  z.object({ root: z.string(), path: z.string(), base: z.string().nullable(), maxBytes: z.number().int().positive(), target: z.string().nullable().optional() }),
  z.object({ path: z.string(), patch: z.string(), truncated: z.boolean(), binary: z.boolean() })
);

/** 回合检查点（ADR 0027）：临时 index 写树 + commit-tree + update-ref。老 Worker 没有 = unsupported，hub 照常跑，只是没有「本轮」。 */
export const filesCheckpoint = method('files.checkpoint', 'files.write', z.object({ root: z.string(), ref: z.string().max(200) }), z.object({ commit: z.string().nullable() }));
export const filesDropRefs = method('files.drop_refs', 'files.write', z.object({ root: z.string(), prefix: z.string().max(200) }), z.object({ dropped: z.number() }));

export const filesRestore = method(
  'files.restore', 'files.write',
  z.object({ root: z.string(), commit: z.string().max(64), safetyRef: z.string().max(200) }),
  z.object({ safety: z.string(), restored: z.number(), removed: z.number() })
);
export const filesHead = method('files.head', 'files.read', z.object({ root: z.string() }), z.object({ head: z.string().nullable() }));

/** 「这条分支长出来的地方」：默认分支名 + 与 HEAD 的 merge-base；都没有 = 两个 null（不是错误）。 */
export const filesBranchBase = method(
  'files.branch_base', 'files.read',
  z.object({ root: z.string() }),
  z.object({ branch: z.string().nullable(), commit: z.string().nullable() })
);

export const filesCompareBranch = method(
  'files.compare_branch', 'files.read',
  z.object({ root: z.string(), branch: z.string().min(1).max(200), expectedRepo: z.string().min(1).max(2048) }),
  z.object({ commit: z.string(), changedFiles: z.number().int().nonnegative() })
);

/** 开始盯：watchId 由 hub 起，变化用 files.changed 回报。 */
export const filesWatch = method(
  'files.watch', 'files.read',
  z.object({ watchId: z.string().min(1).max(80), root: z.string(), paths: z.array(z.string()).max(200) }),
  z.object({})
);
export const filesUnwatch = method('files.unwatch', 'files.read', z.object({ watchId: z.string().min(1).max(80) }), z.object({}));

/** worker→hub：某个订阅下有东西变了（已防抖）。 */
export const filesChanged = method(
  'files.changed', 'files.read',
  z.object({ watchId: z.string().min(1).max(80), paths: z.array(z.string()).max(1000) }),
  z.object({})
);

/**
 * 交互式终端（docs/design/terminal.md）。cwd 不进协议：worker 用自己的会话工作空间 Map 决定，
 * 并过 WorkerFiles.check()。不支持 PTY 的 worker 回 unsupported，hub 据此隐藏页签。
 */
const terminalId = z.string().min(1).max(120);

export const terminalOpen = method(
  'terminal.open', 'sessions',
  z.object({
    terminalId,
    sessionId: terminalId,
    cols: z.number().int().min(1).max(1000),
    rows: z.number().int().min(1).max(1000),
    /** hub 已算好的会话工作空间目录；给了就用它，省得 worker 依赖本进程的 sessions 表（会话结束后仍在）。 */
    cwd: z.string().min(1).max(4096).optional()
  }),
  z.object({
    cols: z.number(),
    rows: z.number(),
    reused: z.boolean(),
    /**
     * 复用一个还活着的终端时，带上最近的输出（base64，≤256 KB 原始数据），
     * 让刷新后的页面能把滚屏接上。新开的终端没有这个字段。
     */
    scrollback: z.string().max(400_000).optional()
  })
);

export const terminalResize = method(
  'terminal.resize', 'sessions',
  z.object({ terminalId, cols: z.number().int().min(1).max(1000), rows: z.number().int().min(1).max(1000) }),
  z.object({ ok: z.literal(true) })
);

export const terminalClose = method('terminal.close', 'sessions', z.object({ terminalId }), z.object({ ok: z.literal(true) }));

/** 对账：hub 重启后用它找出自己不认识、还活着的 PTY。 */
export const terminalList = method('terminal.list', 'sessions', z.object({}), z.object({ terminals: z.array(z.object({ terminalId, sessionId: terminalId })).max(200) }));

/** Isolated, versioned workdir PTYs; these IDs are never session terminal IDs. */
export const workdirTerminalId = z.string().regex(/^wdt_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
export const workdirTerminalEpoch = z.string().uuid();
const wdtSize = { cols: z.number().int().min(1).max(1000), rows: z.number().int().min(1).max(1000) };
const wdtKey = { terminalId: workdirTerminalId, epoch: workdirTerminalEpoch };
export const workdirTerminalInventory = method('workdir_terminal.v1.inventory', 'sessions', z.object({}).strict(), z.object({ epoch: workdirTerminalEpoch, terminals: z.array(z.object({ terminalId: workdirTerminalId, workspaceId: z.string().min(1).max(120), state: z.enum(['running', 'closing']) })).max(200) }));
export const workdirTerminalCreate = method('workdir_terminal.v1.create', 'sessions', z.object({ ...wdtKey, workspaceId: z.string().min(1).max(120), cwd: z.string().min(1).max(4096) }).strict(), z.object({ state: z.enum(['running', 'closing', 'ended']) }));
export const workdirTerminalAttach = method('workdir_terminal.v1.attach', 'sessions', z.object({ ...wdtKey, ...wdtSize }).strict(), z.object({ ...wdtSize, reused: z.boolean(), scrollback: z.string().max(400_000).optional() }));
export const workdirTerminalResize = method('workdir_terminal.v1.resize', 'sessions', z.object({ ...wdtKey, ...wdtSize }).strict(), z.object({ ok: z.literal(true) }));
export const workdirTerminalClose = method('workdir_terminal.v1.close', 'sessions', z.object(wdtKey).strict(), z.object({ exited: z.boolean() }));

/** 应用层回声（ADR 0030 D1）：hub 定时问一句，量的是「对端事件循环真的在处理帧」，不只是 TCP 活着。 */
export const linkEcho = method('link.echo', 'control', z.object({ at: z.number() }), z.object({ at: z.number() }));

/**
 * 会话服务（docs/design/session-service.md §4）：hub 记账，worker 拉起 / 收起长驻进程。
 * root 的合法性（必须落在 WORKER_ROOTS 内）由 worker realpath 后判定，hub 只做非空校验。
 */
const serviceId = z.string().regex(/^svc_[0-9a-f]{8}$/);
const serviceEnv = z.record(z.string().min(1).max(200), z.string().max(4000));

export const serviceStart = method(
  'ws.service.start', 'service',
  z.object({
    serviceId,
    root: z.string().min(1).max(4096),
    command: z.string().min(1).max(2000),
    port: z.number().int().min(1024).max(65535).nullable().optional(),
    env: serviceEnv.optional(),
    restart: z.enum(['always', 'on-demand', 'never'])
  }),
  z.object({
    pid: z.number().int().positive(),
    port: z.number().int().min(1024).max(65535).nullable().optional()
  })
);

export const serviceStop = method(
  'ws.service.stop', 'service',
  z.object({ serviceId, signal: z.enum(['TERM', 'KILL']).optional() }),
  z.object({ exited: z.boolean() })
);

export const serviceList = method(
  'ws.service.list', 'service',
  z.object({}),
  z.object({
    services: z
      .array(
        z.object({
          serviceId,
          pid: z.number().int().positive().nullable(),
          state: z.enum(['starting', 'running', 'failed', 'stopped']),
          port: z.number().int().min(1024).max(65535).nullable().optional()
        })
      )
      .max(200)
  })
);

export const serviceLogs = method(
  'ws.service.logs', 'service',
  z.object({ serviceId, maxBytes: z.number().int().min(0).max(65536).optional() }),
  z.object({ tail: z.string().max(65536) })
);

/**
 * 只读的进程 / 端口清单：worker 只报 cwd 落在 WORKER_ROOTS 里的进程，命令行已脱敏并截断。
 * 不登记、不托管，hub 拿了只展示。
 */
export const procList = method(
  'proc.list', 'service',
  z.object({}),
  z.object({
    processes: z
      .array(
        z.object({
          pid: z.number().int().positive(),
          ppid: z.number().int().nonnegative(),
          /** 已过 scrubCredentials，长度 ≤ 200。 */
          cmd: z.string().max(200),
          cwd: z.string().max(8192),
          cwdVerified: z.literal(true).optional(),
          ports: z.array(z.number().int().min(1).max(65535)).max(256),
          listeners: z.array(z.object({ port: z.number().int().min(1).max(65535), identity: z.string().regex(/^[0-9a-f]{64}$/) })).max(256).optional()
        })
      )
      .max(200)
  })
);

export const developmentRoots = method(
  'development.roots', 'service',
  z.object({ paths: z.array(z.string().max(8192)).max(256) }),
  z.object({ paths: z.array(z.string().max(8192).nullable()).max(256) })
);

/** Opt-in, connection-scoped managed runtime assets protocol. */
export const WORKER_CAPABILITY_MANAGED_RUNTIME_ASSETS_V1 = 'managed_runtime_assets_v1';
const managedAssetId = z.enum(['opencode-2.4.2', 'opencode-2.4.2-omo-slim-3.0.8']);
const managedOperationId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/);
export const managedRuntimeAssetStateSchema = z.object({
  installed: z.array(managedAssetId).max(2),
  operation: z.object({
    id: managedOperationId,
    releaseId: managedAssetId,
    state: z.enum(['installing', 'installed', 'failed', 'interrupted']),
    reason: z.string().max(1000).optional()
  }).strict().nullable()
}).strict();
export type ManagedRuntimeAssetState = {
  readonly installed: readonly string[];
  readonly operation: { readonly id: string; readonly releaseId: string; readonly state: 'installing' | 'installed' | 'failed' | 'interrupted'; readonly reason?: string } | null;
};
export const managedRuntimeAssetStatus = method('runtime.assets.status.v1', 'runtimes', z.object({}).strict(), managedRuntimeAssetStateSchema);
export const managedRuntimeAssetInstall = method('runtime.assets.install.v1', 'runtimes', z.object({
  requestId: managedOperationId,
  releaseId: z.literal('opencode-2.4.2')
}).strict(), managedRuntimeAssetStateSchema);
