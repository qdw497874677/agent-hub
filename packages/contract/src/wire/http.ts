import { workerInventorySchema } from './worker.ts';
import { workerResourcesSchema } from './resources.ts';
import { z } from 'zod';
import { id, epochMs } from './common.ts';
import { agentReadinessSchema, defaultAgentSchema, runtimeProvisionSchema, attachmentInputSchema, optionValuesSchema, pointSchema, projectSchema, sessionEventSchema, sessionStatusSchema, sizeSchema, taskStatusSchema, workspaceSchema } from './entities.ts';

/** HTTP API 的请求与响应。 */

// ---- 请求 ----

/** 删除项目：项目名得一字不差地再输一遍。 */
export const deleteProjectRequest = z.object({ confirmName: z.string().min(1).max(500) });

/** 改项目说明：null 或空串 = 清掉。 */
export const setProjectDescriptionRequest = z.object({ description: z.string().max(8000).nullable() });

/** 开放 API：一次改项目说明、检查命令或默认 Agent（至少给一项）。 */
export const updateProjectRequest = z
  .object({
    description: z.string().max(8000).nullable().optional(),
    checks: z.array(z.string().max(300)).max(5).optional(),
    /** 项目默认 Agent；`null` = 清掉。 */
    defaultAgent: defaultAgentSchema.nullable().optional()
  })
  .refine((v) => v.description !== undefined || v.checks !== undefined || v.defaultAgent !== undefined, {
    message: '至少给 description、checks 或 defaultAgent'
  });


/**
 * 项目仓库清单里的一项（docs/design/multi-repo.md §11.2）：绑定、检查、独立设置共用同一形状。
 * `credential` 明文只在这一次请求里出现：非空 = 存进密钥箱；空串 = 清掉；省略 = 不动已有的。
 */
export const projectRepoInput = z.object({
  id: z.string().max(64).optional(),
  name: z.string().max(41).optional(),
  url: z.string().min(1).max(500),
  defaultBranch: z.string().max(200).nullable().optional(),
  /**
   * 私有 HTTPS 仓库的令牌（明文只在这一次请求里出现）：非空 = 存进密钥箱；
   * 空串 = 清掉这个仓库的令牌；省略 = 不动已有的。响应里只有 `hasToken`。
   */
  credential: z.string().max(512).optional()
});

export const createProjectRequest = z.object({
  name: z.string().min(1).max(80),
  /** 不给 / 空串 = 先不选目录：开始任务时再选机器和工作空间。 */
  rootPath: z.string().optional(),
  workerId: z.string().min(1).nullable().optional(),
  /** 可选单仓库（老写法）：以后新建工作空间时 clone 它；与 repos 互斥。 */
  repoUrl: z.string().max(500).nullable().optional(),
  defaultBranch: z.string().max(200).nullable().optional(),
  /** 多仓库清单（docs/design/multi-repo.md §11.2）；空数组 = 不绑仓库；与 repoUrl 互斥。 */
  repos: z.array(projectRepoInput).max(8).optional(),
  /** 组合会话的主仓库（必须是 repos 里的 id；没给 repos 时不能指定）。 */
  primaryRepoId: z.string().nullable().optional(),
  /** 可选的项目说明（markdown），会交给 agent。 */
  description: z.string().max(8000).nullable().optional()
});

/** 只改仓库清单（不动 worktree / 预览端口 / 检查命令）：空数组 = 解除全部绑定。 */
export const setProjectReposRequest = z.object({
  repos: z.array(projectRepoInput).max(8),
  /** 组合会话的主仓库；null = 不指定。省略 = 保持原值（若该仓已不在清单里会在服务端清掉）。 */
  primaryRepoId: z.string().nullable().optional()
});

/** 改项目级 worktree 配置（docs/design/worktree.md §3）：null = 没配，按 shared 处理。 */
export const setProjectWorktreeRequest = z.object({
  /** 预览表单的默认端口；`null` 清空。 */
  previewPort: z.number().int().min(1024).max(65535).nullable().optional(),
  worktree: z
    .object({
      mode: z.enum(['shared', 'isolated']),
      setup: z
        .object({
          /** 准备命令（项目管理员写，worker 用户执行）。 */
          command: z.string().max(4000),
          waitForSetup: z.boolean().default(false),
          timeoutSeconds: z.number().int().min(30).max(1800).default(600)
        })
        .nullable()
        .default(null)
    })
    .nullable()
    .optional(),
  /**
   * 仓库清单（docs/design/multi-repo.md §11.2）：空数组 = 不绑仓库。
   * 与 worktree 至少给一个；name / id 可省略（服务端派生）。
   */
  repos: z.array(projectRepoInput).max(8).optional(),
  /** 组合会话的主仓库；null = 不指定。省略且本次没改 repos 时保持原值。 */
  primaryRepoId: z.string().nullable().optional(),
  /** 项目声明的检查命令（issue #216 P1）：空数组 = 清掉，最多 5 条，一条一行（不能有换行）。 */
  checks: z.array(z.string()).max(5).optional(),
  /** 项目默认 Agent（runtime + 模型 + 启动选项）：`null` 清掉。 */
  defaultAgent: defaultAgentSchema.nullable().optional(),
  /** 项目默认引用的资产组合（按顺序叠加）：空数组 = 清掉。 */
  assetSetIds: z.array(z.string().min(1)).max(8).optional(),
  /** 克隆 / 建 worktree 时的子模块策略；off = 不拉（默认），recursive = 递归初始化。 */
  submodules: z.enum(['off', 'recursive']).optional()
});

/** 绑定 / 改 / 解除项目仓库：repoUrl 为 null 或空串 = 解除。 */
export const setProjectRepoRequest = z.object({
  repoUrl: z.string().max(500).nullable(),
  defaultBranch: z.string().max(200).nullable().optional()
});

/**
 * 保存前检查仓库清单（POST /api/projects/:projectId/repos/check）。
 * 形状与 PATCH 的 repos 一致；workerId 省略 = 自动挑一台在线的、有 git 能力的机器。
 */
export const checkProjectReposRequest = z.object({
  repos: z.array(projectRepoInput).max(8),
  workerId: z.string().min(1).max(120).nullable().optional()
});

/**
 * 新建项目前检查（POST /api/repo-check）：形状与保存前检查一致，但还没有项目可归属，
 * 所以只会用请求里显式给的 `credential`，绝不读取任何已保存的令牌，也不落盘。
 * 权限是 project.create。
 */
export const repoCheckRequest = z.object({
  repos: z.array(projectRepoInput).max(8),
  workerId: z.string().min(1).max(120).nullable().optional()
});

/**
 * 这次检查实际选了哪种凭据（不代表后端真的接受了它）：
 * - `draft`：请求里显式带的令牌（还没保存）；
 * - `saved`：按项目 / 仓库解析到的已保存令牌；
 * - `worker`：不带令牌，靠那台机器自己的 SSH key / agent。
 */
export const repoCheckCredentialSource = z.enum(['draft', 'saved', 'worker']);

/**
 * 失败类别（保守分类，不是精确诊断）：只有能确定时才给。
 * - `authentication`：上游明确说认证失败；**不把「仓库不存在」这类模糊结果算成认证失败**；
 * - `branch_missing`：连得上，但填的分支不在；
 * - `unreachable`：连不上 / 超时 / 其它非认证失败；
 * - `credential_unavailable`：项目里记了令牌，但密钥箱里已经找不到它（不会静默改用机器凭据）。
 */
export const repoCheckFailureKind = z.enum(['authentication', 'branch_missing', 'unreachable', 'credential_unavailable']);

/**
 * 排障用的结构化诊断（只在失败时给；老客户端忽略）。
 * - stage：失败发生在哪一层（凭据 / 机器 / git 传输 / 分支）
 * - code：保守分类后的安全代码；`unknown` 就是暂时无法确定
 * - transport：这个仓库走的是 HTTPS 还是 SSH
 * - durationMs：这次检查（含网络探测）花了多久，仅用于排障
 * - httpStatus：只有 git 真给了明确 HTTP 状态码时才出现（401 / 403）
 *
 * 这里只放固定枚举与数字；不包含地址、分支、上游原文或任何凭据。
 */
export const repoCheckDiagnosticStage = z.enum(['credential', 'worker', 'git', 'branch']);
export const repoCheckDiagnosticCode = z.enum([
  'credential_unavailable',
  'worker_unavailable',
  'http_401',
  'http_403',
  'authentication_unknown',
  'dns',
  'tls',
  'timeout',
  'network',
  'branch_missing',
  'unknown'
]);
export const repoCheckDiagnosticTransport = z.enum(['https', 'ssh']);
export const repoCheckDiagnostic = z.object({
  id: z.string().min(1).max(80),
  stage: repoCheckDiagnosticStage,
  code: repoCheckDiagnosticCode,
  transport: repoCheckDiagnosticTransport,
  durationMs: z.number().int().nonnegative(),
  httpStatus: z.union([z.literal(401), z.literal(403)]).optional()
});

/** 检查结果：不可用（没有在线机器）不是错误，unavailable 给文案、results 为空。 */
export const projectReposCheckDto = z.object({
  workerId: z.string().nullable(),
  workerLabel: z.string().nullable(),
  unavailable: z.string().nullable(),
  results: z.array(
    z.object({
      name: z.string(),
      url: z.string(),
      branch: z.string().nullable(),
      ok: z.boolean(),
      defaultBranch: z.string().nullable(),
      message: z.string().nullable(),
      /** 本次检查选用的凭据来源；新增字段，老客户端忽略。 */
      credentialSource: repoCheckCredentialSource.optional(),
      /** 失败类别；只在能可靠归类时给，新增字段，老客户端忽略。 */
      failureKind: repoCheckFailureKind.optional(),
      /** 结构化排障信息；只在失败时给，内容是固定枚举 + 时长，不含地址 / 分支 / 原始 stderr。 */
      diagnostic: repoCheckDiagnostic.optional()
    })
  )
});

/** 设置项目 / 任务的默认 Agent（`null` = 清掉，往下回落）。 */
export const setDefaultAgentRequest = z.object({ defaultAgent: defaultAgentSchema.nullable() });

export const createTaskRequest = z.object({
  projectId: id,
  title: z.string().min(1).max(200),
  goal: z.string().max(2000).optional()
});

/** 起一条会话服务（docs/design/session-service.md §4）：root 必须落在 Worker 的 WORKER_ROOTS 内。 */
export const createServiceRequest = z.object({
  /** 从哪条会话发起；给了就按会话授权并复用它的机器与工作空间。 */
  sessionId: id.nullable().optional(),
  /** 不跟会话绑定时用它定位机器与目录。 */
  workspaceId: id.nullable().optional(),
  workerId: z.string().min(1).max(120).optional(),
  root: z.string().min(1).max(4096).optional(),
  command: z.string().min(1).max(2000),
  port: z.number().int().min(1024).max(65535).nullable().optional(),
  env: z.record(z.string().min(1).max(200), z.string().max(4000)).optional(),
  restart: z.enum(['always', 'on-demand', 'never']).optional()
});
export type CreateServiceRequestDto = z.infer<typeof createServiceRequest>;

export const setTaskSummaryRequest = z.object({ summary: z.string().max(2000) });
export const setTaskStatusRequest = z.object({ status: taskStatusSchema, note: z.string().max(2000).optional() });
export const setTaskArchivedRequest = z.object({ archived: z.boolean() });

// ── 工作日志（tasks-and-capabilities.md §2.2）──────────────────
export const logLinkSchema = z.object({
  kind: z.enum(['session', 'artifact', 'file', 'commit', 'pr', 'url']),
  ref: z.string().min(1).max(2000),
  label: z.string().max(200).optional()
});
export const logAuthorSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('user'), userId: z.string().nullable(), name: z.string().nullable() }),
  z.object({ kind: z.literal('agent'), sessionId: z.string(), agentId: z.string(), model: z.string() }),
  z.object({ kind: z.literal('system') })
]);
export const workLogEntrySchema = z.object({
  id,
  taskId: id,
  seq: z.number().int().positive(),
  author: logAuthorSchema,
  body: z.string(),
  links: z.array(logLinkSchema),
  attachments: z.array(z.string()),
  sessionId: z.string().nullable(),
  createdAt: epochMs,
  supersedes: z.string().nullable(),
  supersededBy: z.string().nullable()
});
export const appendLogRequest = z.object({
  // 日志没有种类了：旧客户端带的 kind 会被 zod 默认剥掉
  body: z.string().min(1).max(32 * 1024),
  links: z.array(logLinkSchema).max(20).optional(),
  sessionId: z.string().min(1).optional()
});
export const editLogRequest = z.object({ body: z.string().min(1).max(32 * 1024) });
export const workLogPage = z.object({ entries: z.array(workLogEntrySchema), nextBeforeSeq: z.number().int().nullable() });
export type WorkLogEntryDto = z.infer<typeof workLogEntrySchema>;

export const createSessionTabRequest = z.object({
  taskId: id,
  agentId: id,
  model: z.string().optional(),
  workerId: z.string().min(1),
  placement: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('workspace'), workspaceId: z.string().min(1) }).strict(),
    z.object({ kind: z.literal('group'), groupId: z.string().min(1) }).strict(),
    z.object({ kind: z.literal('chat-only') }).strict()
  ])
}).strict();

const modelSelectionSchema = z.object({ agentId: z.string().min(1).max(200), model: z.string().min(1).max(2048) }).strict();
export type TurnModelSelection = Readonly<z.infer<typeof modelSelectionSchema>>;
const firstPromptRequest = z.object({
  text: z.string().max(100_000).refine((text) => text.trim() !== '', '第一条消息不能为空'),
  clientMessageId: z.string().min(1).max(200).optional()
});

export const deriveSessionRequest = z.object({
  taskId: id,
  agentId: id,
  // 省略或空字符串 = 按默认 Agent 层级解析（任务默认 > 项目默认 > 团队运行时默认）；内部派生对话框仍传空串 = 用 agent 自己的默认模型
  model: z.string().optional(),
  /** 点名交给哪台 Worker；不给就按落点规则挑。 */
  workerId: z.string().min(1).nullable().optional(),
  /** 运行面板里选的工作空间；会话跟着它落到那台机器、那个目录。 */
  workspaceId: z.string().min(1).nullable().optional(),
  /** 新建临时工作空间时的档位：shared = 复用长期空间；isolated = 新开 worktree。不给按项目配置。 */
  workspaceMode: z.enum(['shared', 'isolated']).optional(),
  /** 组合工作空间（多仓库）：跟着整组走，workspaceId 会被忽略。 */
  groupId: z.string().min(1).optional(),
  /** 要求的能力（ADR 0021 §8）：只落到这些能力可信的机器上。 */
  requires: z.array(z.string().regex(/^[a-z][a-z0-9-]*(:[a-z0-9][a-z0-9._-]*)+$/).max(128)).max(16).optional(),
  /** 用一份 Agent 配置启动；profile 里的 agent/model/options 作为默认。 */
  profileId: z.string().min(1).optional(),
  /** 直接指定启动选项；会覆盖 profile 里的同名选项。 */
  options: optionValuesSchema.optional(),
  /** 侧聊（I4）：挂在一条已有会话上，继承它的工作空间 / 机器 / agent / model / 选项。 */
  kind: z.literal('side').optional(),
  parentSessionId: id.optional(),
  /**
   * 只带这些资产（asset id）：不传 = 按项目生效集。用来让「这条会话不用某个技能」，
   * 或只带一组资产。不可见 / 已停用的会在解析时被丢掉。
   */
  assetIds: z.array(z.string().min(1)).max(200).optional(),
  /** 显式选的资产组合（覆盖项目默认组合）；空数组 = 不带组合，只按项目生效集。 */
  assetSetIds: z.array(z.string().min(1)).max(8).optional(),
  /** 会话通信 P1b · 一仓一会话：只为项目里这个仓库（id 或仓库名）新开隔离 worktree；和 workspaceId / groupId 互斥。 */
  repoId: z.string().min(1).max(80).optional(),
  /** 任务内短名（peer:<handle>）；小写字母开头，a-z 0-9 -，2–32 个字符。 */
  handle: z.string().min(2).max(32).optional(),
  /** 建好后和这些会话（同项目）连线，连上就能互发消息。 */
  linkWith: z.array(z.string().min(1)).max(8).optional(),
  /**
   * 草稿会话（设计 04）：会话建好后在同一个请求里把这条作为第一条消息记下并排进送达队列，
   * 免得「会话建了、第一句没发出去」。只收文字；不给 = 旧行为。
   */
  firstPrompt: firstPromptRequest.optional()
});
export const selectedHumanDeriveSessionRequest = deriveSessionRequest.extend({
  firstPrompt: firstPromptRequest.extend({ modelSelection: modelSelectionSchema.optional() }).optional()
});

/** 新建工作空间：持久的（新建托管目录 / 关联已有目录）或临时的（为某个任务开 worktree / 临时目录）。 */
export const createWorkspaceRequest = z.discriminatedUnion('kind', [
  z.object({
    workerId: z.string().min(1).nullable().default(null),
    kind: z.literal('long_lived'),
    mode: z.enum(['create', 'link', 'empty']),
    path: z.string().optional()
  }),
  z.object({
    workerId: z.string().min(1).nullable().default(null),
    kind: z.literal('temporary'),
    taskId: id,
    /**
     * 显式要一个临时空间时默认隔离（现建 worktree）；要共用长期目录才写 shared。
     * empty = 明确只要一个空的临时目录（纯聊天），不碰仓库、不跑准备命令。
     */
    mode: z.enum(['shared', 'isolated', 'empty']).optional()
  })
]);

/** 移除工作空间：只移除登记，或连目录一起删（force = 二次确认过，有改动也删）。 */
/** 团队页新建工作空间（ADR 0026）：在团队里建，可选顺手关联一个项目。 */
export const createTeamWorkspaceRequest = z.object({
  workerId: z.string().min(1).nullable().default(null),
  mode: z.enum(['create', 'link']),
  path: z.string().optional(),
  repoUrl: z.string().max(500).optional(),
  branch: z.string().max(200).optional(),
  name: z.string().max(100).optional(),
  projectId: z.string().optional()
});

/** 项目清理规则（ADR 0027 阶段 3 / D6）。 */
export const cleanupPolicyRequest = z.object({
  prMerged: z.boolean().optional(),
  taskEndedClean: z.boolean().optional(),
  idleDays: z.number().int().nullable().optional(),
  deleteWorktreeOnSessionDelete: z.boolean().optional()
});

export const deleteSessionRequest = z.object({
  /** 同时拆掉这条会话独占的临时 worktree；不传则跟项目清理规则走。 */
  removeWorktree: z.boolean().optional()
});

export const removeWorkspaceRequest = z.object({
  deleteDirectory: z.boolean().default(false),
  force: z.boolean().default(false)
});

/** 同步项目仓库到已有工作空间的结果：新克隆 / 本来就在 / 有意跳过（带原因）。 */
export const syncWorkspaceResultSchema = z.object({
  workspace: workspaceSchema,
  added: z.array(z.object({ name: z.string(), path: z.string() })),
  present: z.array(z.object({ name: z.string(), path: z.string() })),
  skipped: z.array(z.object({ name: z.string(), reason: z.string() })),
  failed: z.array(z.object({ name: z.string(), message: z.string() }))
});

export const workspaceChangesSchema = z.object({
  status: z.object({
    dirty: z.boolean().nullable(),
    untracked: z.number(),
    unpushed: z.number(),
    branch: z.string().nullable(),
    upstream: z.string().nullable()
  }),
  reason: z.string().nullable()
});

/** 会话改名；空串 = 清掉。长度上限和领域层一致（SESSION_TITLE_MAX）。 */
export const renameSessionRequest = z.object({ title: z.string().max(200) });

/** 收起 / 恢复一条会话（docs/design/interaction-borrowing.md §1）。 */
export const settleSessionRequest = z.object({ settled: z.boolean() });
/** 改一条还在排队的消息（设计 01）：只换文字，附件沿用；已发出返回 409。 */
export const editDeliveryRequest = z.object({ text: z.string().max(100_000) });
/** 排队队首「中断并发送」：显式写明会中断，免得被当成不打断的追加。 */
export const promoteDeliveryRequest = z.object({ interrupt: z.literal(true) });

/** 常驻 / 取消常驻：一个任务下留一条长期用的会话。 */
export const pinSessionRequest = z.object({ pinned: z.boolean() });

/** 按会话关掉的 MCP 服务器（元素格式由领域层校验）：空数组 = 全部开启。 */
export const setSessionMcpRequest = z.object({ disabled: z.array(z.string()).max(50) });

/** 这条会话能用的 MCP 服务器（来自会话资产快照 + 机器上已安装的版本），以及关掉了哪些。 */
export const sessionMcpServer = z.object({
  name: z.string(),
  transport: z.enum(['stdio', 'http']),
  assetId: z.string(),
  assetName: z.string()
});
export const sessionMcpView = z.object({
  servers: z.array(sessionMcpServer),
  disabled: z.array(z.string()),
  /** 机器不在线 / 还没托管时拿不到版本：servers 为空，这里说明原因。 */
  note: z.string().nullable().default(null)
});

export const forkSessionRequest = z.object({
  sessionId: id,
  /** 已忽略：服务端一律从来源的最新处分叉。留着只为老客户端不报错。 */
  atSeq: z.number().int().positive().optional(),
  agentId: id,
  // 空字符串 = 用 agent 自己的默认模型（见 apps/web 的派生对话框）
  model: z.string()
});

/** 换个地方继续：已有工作空间，或在某台机器上新开临时工作空间；可选先提交 WIP 并推送分支。 */
export const continueElsewhereRequest = z.object({
  target: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('workspace'), workspaceId: id }),
    z.object({ kind: z.literal('temporary'), workerId: z.string().min(1).nullable().default(null) })
  ]),
  saveWip: z.boolean().default(false)
});

const promptRequestObject = z.object({
    text: z.string(),
    attachments: z.array(attachmentInputSchema).default([]),
    /** 客户端生成的消息 id：同一条消息重试（超时、断网）时带着它，服务端不会重复落库。 */
    clientMessageId: z.string().min(1).max(80).optional()
  });
const nonEmptyPrompt = (value: { text: string; attachments: unknown[] }) => value.text.trim() !== '' || value.attachments.length > 0;
export const promptRequest = promptRequestObject.refine(nonEmptyPrompt, { message: '消息不能为空' });
export const selectedHumanPromptRequest = promptRequestObject.extend({ modelSelection: modelSelectionSchema.optional() })
  .refine(nonEmptyPrompt, { message: '消息不能为空' });

/** `@` 引用选择器：项目内文件的相对路径。 */
export const projectFilesSchema = z.object({ files: z.array(z.string()), truncated: z.boolean() });

export const saveLayoutRequest = z.object({
  positions: z.record(id, pointSchema).optional(),
  sizes: z.record(id, sizeSchema).optional()
});

/** 画布拖线 / 对话页“连接会话”：两端都是同项目会话。 */
export const createSessionLinkRequest = z.object({ aSessionId: id, bSessionId: id });

// ---- 响应 ----

/** 一条会话服务（`logTail` 不进 HTTP DTO，日志单独走 /logs）。 */
export const serviceSchema = z.object({
  id: z.string().regex(/^svc_[0-9a-f]{8}$/),
  projectId: id,
  taskId: id.nullable(),
  workspaceId: id.nullable(),
  sessionId: id.nullable(),
  workerId: z.string().min(1).max(120),
  root: z.string().min(1).max(4096),
  command: z.string().min(1).max(2000),
  port: z.number().int().min(1024).max(65535).nullable(),
  /**
   * 只回键名：env 的值是 Worker 起进程用的密钥，绝不进 HTTP DTO。
   * 暂时可选：apps/web 的旧字面量还没补这个字段（另一个 lane 在改）；服务端始终会回。
   */
  envKeys: z.array(z.string()).optional(),
  /**
   * 历史字段：服务端已不再返回 env（只回 envKeys）。保留可选声明只为不让旧客户端
   * 的类型立刻炸；新的调用方不要读它。
   */
  env: z.record(z.string(), z.string()).optional(),
  restart: z.enum(['always', 'on-demand', 'never']),
  state: z.enum(['starting', 'running', 'failed', 'stopped']),
  pid: z.number().int().positive().nullable(),
  detail: z.string().max(500).nullable(),
  startedAt: epochMs.nullable(),
  updatedAt: epochMs
});
export type ServiceDto = z.infer<typeof serviceSchema>;

export const apiErrorSchema = z.object({
  error: z.object({ code: z.string(), message: z.string() })
});

/**
 * 发送回执（design/message-send-feedback.md §5.1）：202 只表示「已接收」，
 * 不代表 agent 已经跑完；真实送达状态看 /deliveries。
 */
export const promptAckSchema = z.object({
  ok: z.literal(true),
  seq: z.number().int(),
  deliveryId: z.string().nullable(),
  state: z.enum(['queued', 'sending']),
  /** 这句问话开启了第几轮；配 `events?sinceTurn=` 跟这一轮。 */
  turn: z.number().int().nonnegative()
});
export type PromptAckDto = z.infer<typeof promptAckSchema>;

/**
 * 会话环境（资产 / MCP / 启动配置）的状态：
 * revision 是「现在重新托管会用的版本」，appliedRevision 是「上次派发成功时记下的版本」。
 * supported=false 表示这个部署没有环境适配器（单测 / 老部署），此时 pending 恒为 false。
 */
export const sessionEnvironmentSchema = z.object({
  revision: z.string().nullable(),
  appliedRevision: z.string().nullable(),
  pending: z.boolean(),
  supported: z.boolean()
});
export type SessionEnvironmentDto = z.infer<typeof sessionEnvironmentSchema>;

export const sessionStreamFrameSchema = z.object({
  type: z.literal('event'),
  sessionId: id,
  seq: z.number().int().positive(),
  event: sessionEventSchema,
  status: sessionStatusSchema
});

/**
 * 首页要的东西：项目 + 有多少活在里面。
 * 单独的 DTO 而不是让前端逐个项目拉 canvas：首页不该为了显示「3 个任务」去解 30 个会话。
 */
export const projectSummarySchema = projectSchema.extend({
  taskCount: z.number().int().nonnegative(),
  sessionCount: z.number().int().nonnegative(),
  lastActivityAt: epochMs.nullable()
});
/**
 * 首页第二栏：最近的会话，跨项目。
 *
 * 重度用户回到工作台时想的是「昨天那条跑到哪了」，不是「我有几个项目」。
 * 所以首页得能直接列出会话，点一下回到它所在的画布。
 */
export const recentSessionSchema = z.object({
  sessionId: id,
  taskId: id.nullable(),
  taskTitle: z.string(),
  /** 会话自己的名字；缺省 = 没起名，界面回退到短标识 / 首句。老服务端不发这个字段。 */
  sessionTitle: z.string().optional(),
  projectId: id,
  projectName: z.string(),
  agentId: id,
  status: sessionStatusSchema,
  lastSeq: z.number().int().nonnegative(),
  /** 收起时间（I1）：首页仍列出来，但视觉上退到背景。 */
  settledAt: epochMs.nullable().optional(),
  updatedAt: epochMs
});

export const homeSchema = z.object({
  worktreePlansAvailable: z.boolean().optional(),
  projects: z.array(projectSummarySchema),
  recentSessions: z.array(recentSessionSchema)
});

/** 目录选择器：只列子目录。`parent` 为 null 表示已经在根。 */
export const directoryEntrySchema = z.object({
  name: z.string(),
  path: z.string(),
  isGit: z.boolean().default(false),
  modifiedAt: z.number().default(0),
  hidden: z.boolean().default(false)
});
export const directoryListingSchema = z.object({
  path: z.string(),
  parent: z.string().nullable(),
  entries: z.array(directoryEntrySchema),
  /** 在哪台 Worker 上浏览的；null = Server 本机。 */
  workerId: z.string().nullable().default(null),
  /** 这台机器允许浏览的根：面包屑从这里开始，不能再往上。 */
  roots: z.array(z.string()).default([]),
  /** 项目托管目录 `<roots[0]>/agent-hub-workspaces/<slug>`（请求带了项目名才有，不一定已存在）。 */
  managed: z.string().nullable().default(null)
});

export const makeDirectoryRequest = z.object({
  workerId: z.string().nullable().default(null),
  parent: z.string().min(1),
  name: z.string().min(1).max(255)
});

/**
 * 这台机器相对 hub 的版本关系。只给关系，不带 hub 的版本 / 提交号；
 * 供看不到运营后台的普通成员判断「落后 / 最新 / 版本未知」。
 */
export const workerVersionStatusSchema = z.enum(['current', 'outdated', 'unknown']);

/**
 * 当前登录的人对这台机器能做哪些管理动作。权限和状态都在服务端算好：
 * 页面只按 true / false 决定显示什么，不自己推断角色或凭据。
 */
export const workerActionsSchema = z.object({
  /** 触发远程自更新（运营后台权限 + 在线 + 不是本机 + 未在更新 / 试运行 + Worker 允许自更新）。 */
  update: z.boolean(),
  /** 能看这次更新的日志（只有 hub 管理员，且确实有日志）。 */
  updateLogs: z.boolean(),
  /** 断开在线远端机器（运营后台权限）。 */
  disconnect: z.boolean(),
  /** 轮换这台机器正在用的凭据。 */
  rotateCredential: z.boolean(),
  /** 吊销这台机器的凭据 / 让它别再连回来。 */
  revokeCredential: z.boolean(),
  /** 在这台机器上装卸 agent 运行时（runtime.install，不含组件）。 */
  installRuntime: z.boolean(),
  /** 在这台机器上装卸运行时组件（runtime.component.install，不含运行时）。 */
  installComponent: z.boolean(),
  /** 修改机器满了以后是否拒绝新会话。 */
  configureResources: z.boolean()
});

/** `/api/workers` 的响应：UI 靠它区分「它挂了」和「我改坏了配置」（S1.2）。 */
export const workerInfoSchema = z.object({
  workerId: z.string(),
  label: z.string(),
  origin: z.enum(['local', 'remote']),
  state: z.enum(['online', 'offline']),
  /** 相对 hub 的版本关系；不暴露 hub build。 */
  versionStatus: workerVersionStatusSchema,
  /** 当前登录的人在这台机器上能做什么；按服务端权限与机器状态算好。 */
  actions: workerActionsSchema,
  reason: z.string().optional(),
  agentIds: z.array(z.string()).optional(),
  /** 每个 agent 在这台机器上的模型清单：派生对话框按选中的机器列模型。 */
  agentModels: z
    .array(
      z.object({
        agentId: z.string(),
        models: z.array(z.string()),
        defaultModel: z.string(),
        nativeHandoff: z.literal(true).optional(),
        readiness: agentReadinessSchema.optional(),
        provision: runtimeProvisionSchema.optional(),
        providers: z.array(z.enum(['openai-chat', 'openai-responses', 'anthropic'])).optional()
      })
    )
    .optional(),
  hostname: z.string().optional(),
  platform: z.string().optional(),
  roots: z.array(z.string()).optional(),
  lastSeenAt: epochMs.optional(),
  /** 连接健康（ADR 0030 D1）；老 hub 没有。 */
  link: z
    .object({ state: z.enum(['connecting', 'syncing', 'live', 'degraded', 'disconnected', 'rejected']), since: z.number(), rttMs: z.number().nullable(), connectedAt: z.number().nullable() })
    .optional(),
  /** 这次连接的来历（ADR 0030 D3）。 */
  connection: z.object({ connectedAt: z.number(), address: z.string().nullable(), version: z.string().nullable() }).optional(),
  /** 凭据允许的能力；不给 = 不限。 */
  capabilities: z.array(z.string()).optional(),
  /** 最近一次远程更新（含 ADR 0030 D2 的试运行）；日志只给管理员看，这里不带。 */
  update: z
    .object({ state: z.string(), message: z.string(), at: z.number(), trialRemainingMs: z.number().optional() })
    .optional(),
  sessionCount: z.number().int().nonnegative().optional(),
  /** 最近一次运行时安装 / 卸载任务。 */
  runtimeJob: z
    .object({
      jobId: z.string(),
      agentId: z.string(),
      action: z.enum(['install', 'uninstall', 'switch', 'install_component', 'uninstall_component']),
      version: z.string().nullable(),
      componentId: z.string().optional(),
      state: z.enum(['running', 'succeeded', 'failed', 'refused']),
      message: z.string(),
      log: z.string(),
      startedAt: epochMs,
      endedAt: epochMs.nullable(),
      actorEmail: z.string()
    })
    .optional(),
  /** 机器资源（ADR 0014）；老 Worker 不报就没有。 */
  resources: workerResourcesSchema.optional(),
  /** 运行时套件清单（ADR 0021）；老 Worker 不报就没有。 */
  inventory: workerInventorySchema.optional(),
  /** 漂移检测结果：外部组件只列出；missing / mismatch 的能力不可信。 */
  drift: z
    .object({
      items: z.array(
        z.object({
          kind: z.enum(['missing', 'mismatch', 'external', 'unexpected']),
          componentId: z.string(),
          runtime: z.string(),
          expected: z.string().optional(),
          actual: z.string().optional()
        })
      ),
      trusted: z.array(z.object({ capability: z.string(), mode: z.string().optional(), via: z.string() })),
      untrusted: z.array(z.object({ capability: z.string(), mode: z.string().optional(), via: z.string() }))
    })
    .optional()
});

/**
 * 开放 API `/openapi/v1/workers` 的响应投影：和 `/api/workers` 共用机器字段，
 * 但动作与版本关系是「当前登录会话」的事，令牌接口不下发，保持既有的对外形状。
 */
export const publicWorkerInfoSchema = workerInfoSchema.omit({ actions: true, versionStatus: true });

/** 在一台机器上装 / 卸 / 切换 agent 运行时；version 不填 = 推荐版本，switch 要指明 source。 */
export const runtimeJobRequest = z
  .object({
    action: z.enum(['install', 'uninstall', 'switch']),
    version: z
      .string()
      .regex(/^\d{1,4}\.\d{1,4}\.\d{1,6}(-[0-9A-Za-z][0-9A-Za-z.-]{0,39})?$/)
      .optional(),
    /** switch 时必填，其余动作忽略。 */
    source: z.enum(['machine', 'hub']).optional()
  })
  .refine((value) => value.action !== 'switch' || value.source !== undefined, {
    message: 'switch 要指明 source（machine 或 hub）'
  });

/** 组件目录（ADR 0021 P2）：cluster_admin 提交一个确切版本的 npm 包，hub 去 registry 钉死制品。 */
export const componentSubmitRequest = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/),
  packageName: z.string().regex(/^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]{0,213}$/),
  version: z.string().regex(/^\d{1,4}\.\d{1,4}\.\d{1,6}(-[0-9A-Za-z][0-9A-Za-z.-]{0,39})?$/),
  provides: z
    .array(z.object({ capability: z.string().regex(/^[a-z][a-z0-9-]*(:[a-z0-9][a-z0-9._-]*)+$/).max(128), mode: z.string().max(64).optional() }))
    .max(16)
    .default([]),
  /** 组件给哪个运行时（P3 起有 opencode 插件）；默认 pi。 */
  runtime: z.enum(['pi', 'opencode']).default('pi'),
  /** git 来源（P4）：https 地址 + 40 位提交号；有它就不查 npm registry。 */
  git: z
    .object({ url: z.string().regex(/^https:\/\/[A-Za-z0-9.-]+(:\d{1,5})?\/[A-Za-z0-9._~\/-]{1,300}$/), commit: z.string().regex(/^[0-9a-f]{40}$/) })
    .optional()
});
/** 整套安装（P3）：一组目录组件，全有或全无。 */
export const bundleInstallRequest = z.object({
  components: z
    .array(z.object({ componentId: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/), version: z.string().regex(/^\d{1,4}\.\d{1,4}\.\d{1,6}(-[0-9A-Za-z][0-9A-Za-z.-]{0,39})?$/) }))
    .min(1)
    .max(16)
});
export const componentReviewRequest = z.object({ approve: z.boolean(), note: z.string().max(500).optional() });
export const componentJobRequest = z.object({
  action: z.enum(['install', 'uninstall']),
  version: z
    .string()
    .regex(/^\d{1,4}\.\d{1,4}\.\d{1,6}(-[0-9A-Za-z][0-9A-Za-z.-]{0,39})?$/)
    .optional()
});
export const catalogComponentSchema = z.object({
  id: z.string(),
  runtime: z.enum(['pi', 'opencode']),
  source: z.enum(['npm', 'git']).optional(),
  gitUrl: z.string().optional(),
  commit: z.string().optional(),
  approvals: z.array(z.object({ by: z.string(), at: epochMs, note: z.string().nullable() })).optional(),
  requiredApprovals: z.number().int().positive().optional(),
  packageName: z.string(),
  version: z.string(),
  resolved: z.string(),
  integrity: z.string(),
  provides: z.array(z.object({ capability: z.string(), mode: z.string().optional() })),
  scripts: z.record(z.string(), z.string()),
  dependencyCount: z.number().int().nonnegative(),
  status: z.enum(['pending', 'approved', 'rejected']),
  submittedBy: z.string(),
  submittedAt: epochMs,
  reviewedBy: z.string().nullable(),
  reviewedAt: epochMs.nullable(),
  reviewNote: z.string().nullable()
});

/** 只换模型（含换提供商：服务端会重启这条会话的进程并用 resume 接回）。 */
export const setSessionModelRequest = z.object({ model: z.string().min(1).max(200) });

/** 团队级的运行时默认模型：key 是运行时 id，value 是模型名；空对象 = 全部清空。 */
export const setAgentDefaultsRequest = z.object({
  defaults: z.record(z.string(), z.string()).default({})
});
export type SetAgentDefaultsRequest = z.infer<typeof setAgentDefaultsRequest>;

/** 团队级运行时默认模型的读/写响应。 */
export const teamAgentDefaultsSchema = z.object({
  defaults: z.record(z.string(), z.string())
});

/**
 * 新会话不显式点名模型时会用到的有效默认 Agent。
 * `effective.runtime` / `model` 都可能是空串（层层都没配）。
 */
export const resolvedDefaultAgentSchema = z.object({
  effective: z.object({
    runtime: z.string().max(64),
    model: z.string().max(200),
    options: optionValuesSchema
  }),
  layers: z.object({
    project: defaultAgentSchema.nullable(),
    task: defaultAgentSchema.nullable(),
    teamDefaults: z.record(z.string(), z.string()),
    teamModel: z.string().nullable()
  }),
  sources: z.object({
    runtime: z.enum(['explicit', 'task', 'project', 'unset']),
    model: z.enum(['explicit', 'task', 'project', 'team', 'unset'])
  })
});

/** 改一项可调项：值可以是模型串、也可以是思考强度的档位名。 */
export const changeOptionRequest = z.object({
  optionId: z.string().min(1),
  value: z.union([z.string(), z.boolean()])
});
