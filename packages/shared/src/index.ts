/**
 * 跨端共享的 HTTP 契约：请求 schema 与响应 DTO。
 *
 * 服务端用同一份 schema 做运行时校验，浏览器用同一份 schema 解析响应；
 * 两侧类型一律由 schema 推导，避免手写重复定义漂移。
 */
import { z } from 'zod';

/** 资源 ID 长度上限，与路由参数、实时事件信封保持一致。 */
export const MAX_ID_LENGTH = 64;
/** 项目名、工作区名与会话标题的长度上限。 */
export const MAX_NAME_LENGTH = 200;
/** 登录密码请求体长度上限。 */
export const MAX_PASSWORD_LENGTH = 1024;
/** 项目根路径字符串长度上限；真实路径校验由服务端规范化逻辑负责。 */
export const MAX_ROOT_PATH_LENGTH = 4096;
/** 快照分页条数上限。 */
export const MAX_PAGE_LIMIT = 200;
/** 快照分页条数默认值。 */
export const DEFAULT_PAGE_LIMIT = 50;

/** 控制字符：只用于安全令牌类字段。 */
const CONTROL_CHAR = /[\u0000-\u001f\u007f]/;

/** 非空、长度受限且不含控制字符的字符串，用于 ID 与命令类型等安全令牌。 */
export function safeToken(maxLength: number) {
  return z
    .string()
    .min(1)
    .max(maxLength)
    .refine((value) => !CONTROL_CHAR.test(value));
}

/** 统一错误响应体，字段与 docs/API_SPEC.md 一致；服务端按此形状产出。 */
export const ApiErrorSchema = z.strictObject({
  error: z.strictObject({
    code: z.string().min(1),
    message: z.string().min(1),
    requestId: z.string(),
  }),
});

export type ApiError = z.infer<typeof ApiErrorSchema>;

/**
 * 客户端读取错误体用的宽容投影。
 *
 * 字段缺失或出现未知键时逐字段回退，保证 code、message、requestId 各自独立可用，
 * 不因为其中一个缺失就丢掉其余信息。
 */
export const ApiErrorProjectionSchema = z.object({
  error: z
    .object({
      code: z.string().min(1).optional(),
      message: z.string().min(1).optional(),
      // 可选的稳定补充信息（例如 index.intent-to-add:<paths>）；缺失时逐字段回退。
      detail: z.string().min(1).optional(),
      requestId: z.string().optional(),
    })
    .optional(),
});

export type ApiErrorProjection = z.infer<typeof ApiErrorProjectionSchema>;

/** 项目白名单字段；不含本机绝对路径。 */
export const ProjectSchema = z.strictObject({
  id: safeToken(MAX_ID_LENGTH),
  name: z.string().min(1).max(MAX_NAME_LENGTH),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});

export type Project = z.infer<typeof ProjectSchema>;

/** Project 改名请求体；服务端使用其规范化后的名称更新元数据。 */
export const ProjectRenameBodySchema = z.strictObject({
  name: z.string().trim().min(1).max(MAX_NAME_LENGTH).refine((value) => !CONTROL_CHAR.test(value)),
});

export type ProjectRenameBody = z.infer<typeof ProjectRenameBodySchema>;

/**
 * 工作区白名单字段；不含本机绝对路径。
 *
 * kind 与 gitBranch 保持数据库透传的宽口径：合法 kind 由写入侧约束，
 * 读取侧收紧会让历史数据整体不可展示。
 */
export const WorkspaceSchema = z.strictObject({
  id: safeToken(MAX_ID_LENGTH),
  projectId: safeToken(MAX_ID_LENGTH),
  name: z.string().min(1).max(MAX_NAME_LENGTH),
  kind: z.string().min(1).max(MAX_ID_LENGTH),
  gitBranch: z.string().nullable(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});

export type Workspace = z.infer<typeof WorkspaceSchema>;

/**
 * 会话白名单字段；不含 Pi 会话文件路径。
 *
 * status 保留字符串口径，避免历史库中的状态值导致整条会话不可展示。
 */
export const SessionSchema = z.strictObject({
  id: safeToken(MAX_ID_LENGTH),
  workspaceId: safeToken(MAX_ID_LENGTH),
  piSessionId: z.string().min(1),
  title: z.string().max(MAX_NAME_LENGTH),
  status: z.string().min(1).max(MAX_ID_LENGTH),
  modelProvider: z.string().nullable(),
  modelId: z.string().nullable(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
  lastActiveAt: z.number().int().nonnegative(),
});

export type Session = z.infer<typeof SessionSchema>;

/** Session 改名请求体；仅修改应用索引标题，不触碰 Pi 原生会话文件。 */
export const SessionRenameBodySchema = z.strictObject({
  title: z.string().trim().min(1).max(MAX_NAME_LENGTH).refine((value) => !CONTROL_CHAR.test(value)),
});

export type SessionRenameBody = z.infer<typeof SessionRenameBodySchema>;

/** 快照分页信息；before/nextBefore 用 null 表示边界。 */
export const SnapshotPageSchema = z.strictObject({
  limit: z.number().int().min(1).max(MAX_PAGE_LIMIT),
  total: z.number().int().nonnegative(),
  before: z.number().int().nonnegative().nullable(),
  nextBefore: z.number().int().nonnegative().nullable(),
});

export type SnapshotPage = z.infer<typeof SnapshotPageSchema>;

/** 会话快照；消息正文由 Pi 文件读取，条目结构在此保持 unknown。 */
export const SnapshotSchema = z.strictObject({
  session: SessionSchema,
  messages: z.array(z.unknown()),
  page: SnapshotPageSchema,
});

export type Snapshot = z.infer<typeof SnapshotSchema>;

/** 管理员登录请求体。 */
export const AdminLoginBodySchema = z.strictObject({
  password: z.string().min(1).max(MAX_PASSWORD_LENGTH),
});

export type AdminLoginBody = z.infer<typeof AdminLoginBodySchema>;

/** 管理员登录/注销响应体。 */
export const AdminAuthResponseSchema = z.strictObject({
  authenticated: z.boolean(),
});

export type AdminAuthResponse = z.infer<typeof AdminAuthResponseSchema>;

/**
 * 项目登记请求体。
 *
 * authorize 用字面量 true：缺失、false 与其它类型一律不通过，
 * 不存在任何默认授权。字段顺序与错误码映射由调用方按 path 决定。
 */
export const ProjectCreateBodySchema = z.strictObject({
  name: z.string().min(1).max(MAX_NAME_LENGTH),
  rootPath: z.string().min(1).max(MAX_ROOT_PATH_LENGTH),
  authorize: z.literal(true),
  workspaceName: z.string().min(1).max(MAX_NAME_LENGTH).optional(),
});

export type ProjectCreateBody = z.infer<typeof ProjectCreateBodySchema>;

/** 项目登记响应体。 */
export const ProjectCreateResultSchema = z.strictObject({
  project: ProjectSchema,
  workspace: WorkspaceSchema,
});

export type ProjectCreateResult = z.infer<typeof ProjectCreateResultSchema>;

/** 项目列表响应体。 */
export const ProjectListSchema = z.strictObject({
  projects: z.array(ProjectSchema),
});

/** 单个项目响应体。 */
export const ProjectResultSchema = z.strictObject({
  project: ProjectSchema,
});

/** 项目工作区列表响应体。 */
export const WorkspaceListSchema = z.strictObject({
  workspaces: z.array(WorkspaceSchema),
});

/** 项目 ID 路由参数。 */
export const ProjectParamsSchema = z.strictObject({
  projectId: z.string().min(1).max(MAX_ID_LENGTH),
});

/** 工作区 ID 路由参数。 */
export const WorkspaceParamsSchema = z.strictObject({
  workspaceId: z.string().min(1).max(MAX_ID_LENGTH),
});

/** 会话 ID 路由参数。 */
export const SessionParamsSchema = z.strictObject({
  sessionId: z.string().min(1).max(MAX_ID_LENGTH),
});

/**
 * 会话创建请求体。
 *
 * 无请求体（undefined）与 JSON null 都视为"未提供标题"，与既有实现一致。
 */
export const SessionCreateBodySchema = z
  .strictObject({
    title: z
      .string()
      .min(1)
      .max(MAX_NAME_LENGTH)
      .refine((value) => !CONTROL_CHAR.test(value))
      .optional(),
  })
  .nullish();

export type SessionCreateBody = z.infer<typeof SessionCreateBodySchema>;

/** 会话创建响应体。 */
export const SessionCreateResultSchema = z.strictObject({
  session: SessionSchema,
  state: z.string().min(1).max(MAX_ID_LENGTH),
});

export type SessionCreateResult = z.infer<typeof SessionCreateResultSchema>;

/** 工作区会话列表响应体。 */
export const SessionListSchema = z.strictObject({
  sessions: z.array(SessionSchema),
});

/** 单个会话响应体。 */
export const SessionResultSchema = z.strictObject({
  session: SessionSchema,
});

/** 分支入口预览长度上限；与标题上限数值相同但语义独立。 */
export const MAX_FORK_PREVIEW_LENGTH = 200;
/** 单次返回的分支入口上限；超出时适配器只返回最近的部分。 */
export const MAX_FORK_ENTRIES = 200;
/** 分支入口 ID 长度上限；Pi entry ID 是不透明字符串，不假定固定位数的十六进制。 */
export const MAX_FORK_ENTRY_ID_LENGTH = 200;

/**
 * 会话分支入口。
 *
 * 只投影用户与助手的文本消息，不含工具调用、参数、结果或任何本机路径；
 * preview 已在服务端截断到上限，timestamp 为毫秒时间戳。
 */
export const SessionForkEntrySchema = z.strictObject({
  entryId: safeToken(MAX_FORK_ENTRY_ID_LENGTH),
  role: z.enum(['user', 'assistant']),
  preview: z.string().max(MAX_FORK_PREVIEW_LENGTH),
  timestamp: z.number().nonnegative(),
});

export type SessionForkEntry = z.infer<typeof SessionForkEntrySchema>;

/** 会话分支入口列表响应体。 */
export const SessionForkEntriesResultSchema = z.strictObject({
  entries: z.array(SessionForkEntrySchema).max(MAX_FORK_ENTRIES),
});

export type SessionForkEntriesResult = z.infer<typeof SessionForkEntriesResultSchema>;

/**
 * 会话 Fork 请求体；无请求体与空对象都表示复制整个会话。
 *
 * entryId 为 Pi 原生入口 ID，语义是 at-entry：包含该 user/assistant 文本消息
 * 及其之前的历史（不实现 before/position）。title 与改名共用同一约束（trim 后非空）。
 */
export const SessionForkBodySchema = z
  .strictObject({
    entryId: safeToken(MAX_FORK_ENTRY_ID_LENGTH).optional(),
    title: SessionRenameBodySchema.shape.title.optional(),
  })
  .nullish();

export type SessionForkBody = z.infer<typeof SessionForkBodySchema>;

/** 纯数字字符串转整数；与既有分页解析一致，接受前导零。 */
const digitString = z
  .string()
  .regex(/^\d+$/)
  .transform(Number);

/**
 * 快照分页查询。
 *
 * 未知查询参数按既有行为忽略（非严格对象）；limit 缺省 50，
 * 越界或非纯数字一律拒绝。before 只接受非负整数字符串。
 */
export const SnapshotQuerySchema = z.object({
  limit: digitString
    .pipe(z.number().int().min(1).max(MAX_PAGE_LIMIT))
    .default(DEFAULT_PAGE_LIMIT),
  // before 只要求纯数字，与既有实现一致：超出安全整数范围时按 Number 语义参与分页计算，
  // 由调用方的 Math.min(before, total) 收敛，不在此处额外收窄。
  before: digitString.optional(),
});

export type SnapshotQuery = z.infer<typeof SnapshotQuerySchema>;

/** Git 状态条目上限；超出时服务端截断并置 truncated，不返回无界列表。 */
export const MAX_GIT_STATUS_ENTRIES = 1000;

/** Git 状态条目类型，对应 porcelain v2 的行首标记。 */
export const GitEntryKindSchema = z.enum(['changed', 'renamed', 'unmerged', 'untracked']);

export type GitEntryKind = z.infer<typeof GitEntryKindSchema>;

/**
 * 仓库身份。
 *
 * branch 为 null 表示分离 HEAD；headOid 为 null 表示仓库尚无提交。
 */
export const GitRepositorySchema = z.strictObject({
  branch: z.string().min(1).max(MAX_NAME_LENGTH).nullable(),
  headOid: z.string().regex(/^[0-9a-f]{40,64}$/).nullable(),
  detached: z.boolean(),
});

export type GitRepository = z.infer<typeof GitRepositorySchema>;

/**
 * 单个变更条目；path 为仓库相对路径，不含本机绝对路径。
 *
 * 未跟踪目录沿用 git 默认折叠，此时 path 以 `/` 结尾表示它是目录而非文件，
 * 不能作为 diff 目标；需要逐文件视图时由上层改用 `--untracked-files=all`。
 */
export const GitStatusEntrySchema = z.strictObject({
  path: z.string().min(1).max(MAX_ROOT_PATH_LENGTH),
  indexStatus: z.string().min(1).max(2),
  worktreeStatus: z.string().min(1).max(2),
  kind: GitEntryKindSchema,
  originalPath: z.string().min(1).max(MAX_ROOT_PATH_LENGTH).optional(),
});

export type GitStatusEntry = z.infer<typeof GitStatusEntrySchema>;

/** 工作区 Git 状态。 */
export const GitStatusSchema = z.strictObject({
  repository: GitRepositorySchema,
  entries: z.array(GitStatusEntrySchema).max(MAX_GIT_STATUS_ENTRIES),
  truncated: z.boolean(),
});

export type GitStatus = z.infer<typeof GitStatusSchema>;

/** Git 状态响应体。 */
export const GitStatusResultSchema = z.strictObject({
  status: GitStatusSchema,
});

export type GitStatusResult = z.infer<typeof GitStatusResultSchema>;

/**
 * 仓库相对路径。
 *
 * 只接受非空、无控制字符、非绝对、非短横线开头且不含空段/`.`/`..` 的路径：
 * 客户端只传文件路径，不传任何可被解析成选项或逃逸出仓库的字符串。
 */
export const GitPathSchema = z
  .string()
  .min(1)
  .max(MAX_ROOT_PATH_LENGTH)
  .refine((value) => !CONTROL_CHAR.test(value))
  .refine((value) => !value.startsWith('/') && !value.startsWith('-'))
  .refine((value) => value.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..'));

export type GitPath = z.infer<typeof GitPathSchema>;

/** 单个文件的 diff 查询；staged 区分暂存区与工作区方向。 */
export const GitDiffQuerySchema = z.object({
  path: GitPathSchema,
  staged: z.enum(['true', 'false']).optional().transform((value) => value === 'true'),
});

export type GitDiffQuery = z.infer<typeof GitDiffQuerySchema>;

/** 单个文件的补丁结果；truncated 表示补丁被上限截断，binary 表示非文本差异。 */
export const GitDiffSchema = z.strictObject({
  path: z.string().min(1).max(MAX_ROOT_PATH_LENGTH),
  staged: z.boolean(),
  binary: z.boolean(),
  truncated: z.boolean(),
  patch: z.string(),
});

export type GitDiff = z.infer<typeof GitDiffSchema>;

/** Git diff 响应体。 */
export const GitDiffResultSchema = z.strictObject({
  diff: GitDiffSchema,
});

export type GitDiffResult = z.infer<typeof GitDiffResultSchema>;

/** 单次目录列举返回的最大条目数；超出时服务端置 truncated。 */
export const MAX_DIRECTORY_ENTRIES = 2000;
/** 单文件读取上限（字节）；超出时服务端回 413。 */
export const MAX_FILE_CONTENT_BYTES = 2 * 1024 * 1024;

/**
 * 工作区内的相对路径。
 *
 * 只接受无控制字符、非绝对、不含空段/`.`/`..` 的路径；空串表示工作区根目录本身。
 * 这些是拦截明显错误与早退的手段：
 * 空段与 `..` 在到达文件系统之前就被拒绝，真正的越界判定由服务端逐级 fd 遍历完成。
 */
export const WorkspaceFilePathSchema = z
  .string()
  .max(MAX_ROOT_PATH_LENGTH)
  .refine((value) => !CONTROL_CHAR.test(value))
  .refine((value) => !value.startsWith('/') && !value.startsWith('\\') && !value.includes('\u0000'))
  .refine((value) => !/^[a-zA-Z]:/.test(value))
  // 空串是根目录；非空时每个 `/` 分隔段都不得为空、`.` 或 `..`。
  .refine(
    (value) =>
      value === '' ||
      value.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..'),
  );

export type WorkspaceFilePath = z.infer<typeof WorkspaceFilePathSchema>;

/**
 * 目录列举查询。
 *
 * 未知查询参数忽略；`path` 缺省（或空串）表示工作区根目录。
 * 同名参数重复出现时 Fastify 会解析成数组，校验失败即 400，不做取首值之类的猜测。
 */
export const FileListQuerySchema = z.object({
  path: WorkspaceFilePathSchema.optional(),
});

export type FileListQuery = z.infer<typeof FileListQuerySchema>;

/** 文件内容查询；`path` 必填，缺失即 400。 */
export const FileContentQuerySchema = z.object({
  path: WorkspaceFilePathSchema,
});

export type FileContentQuery = z.infer<typeof FileContentQuerySchema>;

/** 条目类型；symbolic link 不跟随，避免循环与越界。 */
export const FileEntryKindSchema = z.enum(['file', 'directory', 'symlink', 'other']);

export type FileEntryKindDto = z.infer<typeof FileEntryKindSchema>;

/** 目录条目：name 为单层条目名，size 仅普通文件有值。 */
export const FileEntrySchema = z.strictObject({
  name: z.string().min(1),
  kind: FileEntryKindSchema,
  size: z.number().int().nonnegative().nullable(),
});

export type FileEntryDto = z.infer<typeof FileEntrySchema>;

/** 目录列举响应体；truncated 表示条目数达到上限，未返回的部分不静默丢弃。 */
export const FileListingResultSchema = z.strictObject({
  entries: z.array(FileEntrySchema).max(MAX_DIRECTORY_ENTRIES),
  truncated: z.boolean(),
});

export type FileListingResult = z.infer<typeof FileListingResultSchema>;

/** 单文件文本内容；path 回显请求时的相对路径，不含本机绝对路径。 */
export const FileContentResultSchema = z.strictObject({
  file: z.strictObject({
    path: z.string(),
    text: z.string(),
    size: z.number().int().nonnegative().max(MAX_FILE_CONTENT_BYTES),
  }),
});

export type FileContentResult = z.infer<typeof FileContentResultSchema>;

/** 单次文件名搜索返回的命中上限；超出时服务端置 truncated。 */
export const MAX_SEARCH_RESULTS = 500;
/** 搜索查询串长度上限。 */
export const MAX_SEARCH_QUERY_LENGTH = 200;

/**
 * 文件名搜索查询。
 *
 * `q` 必填，去除首尾空白后须为 1..200 字符；`limit` 为纯数字字符串，缺省用服务端默认值。
 * 同名参数重复出现会被解析成数组，校验失败即 400，不猜测取首值。
 */
export const FileSearchQuerySchema = z.object({
  q: z
    .string()
    .max(MAX_SEARCH_QUERY_LENGTH)
    .transform((value) => value.trim())
    .refine((value) => value.length > 0 && value.length <= MAX_SEARCH_QUERY_LENGTH),
  limit: z
    .string()
    .regex(/^\d+$/)
    .transform(Number)
    .pipe(z.number().int().min(1).max(MAX_SEARCH_RESULTS))
    .optional(),
});

export type FileSearchQuery = z.infer<typeof FileSearchQuerySchema>;

/** 搜索命中的节点类型；符号链接单列，便于 UI 区分。 */
export const FileSearchHitSchema = z.strictObject({
  /** 工作区相对路径，'/' 分隔，不含本机绝对路径。 */
  path: z.string(),
  kind: FileEntryKindSchema,
  /** 普通文件字节数；目录、符号链接与特殊文件为 null。 */
  size: z.number().int().nonnegative().nullable(),
});

export type FileSearchHit = z.infer<typeof FileSearchHitSchema>;

/**
 * 搜索结果。
 *
 * `truncated` 是 `limitReached !== 'none'` 的投影：调用方据此提示“结果不完整”，
 * 诊断字段让前端能说明是哪一项上限触顶。服务端不返回内部竞态标记。
 */
export const FileSearchResultSchema = z.strictObject({
  query: z.string(),
  hits: z.array(FileSearchHitSchema).max(MAX_SEARCH_RESULTS),
  truncated: z.boolean(),
  limitReached: z.enum(['none', 'results', 'nodes', 'time']),
  scannedNodes: z.number().int().nonnegative(),
  skippedDirectories: z.number().int().nonnegative(),
  unreadableDirectories: z.number().int().nonnegative(),
});

export type FileSearchResult = z.infer<typeof FileSearchResultSchema>;

/** 单次提交允许同时提交的最大路径数；超出要求分批提交。 */
export const MAX_COMMIT_PATHS = 100;
/** 提交说明长度上限（字符），避免把大段正文塞进一次 `-m`。 */
export const MAX_COMMIT_MESSAGE_LENGTH = 4000;

/**
 * 提交说明里禁止出现的控制字符：除换行与回车外的 C0 与 DEL。
 *
 * 放行 LF(0x0a) 与 CR(0x0d)：多行说明（主题 + 正文）是常规写法，
 * 且用户常从 Windows 环境粘贴 CRLF 文本。其余控制字符一律拒绝，
 * 其中 NUL(0x00) 尤其会被 git 当作提交对象里的字符串终止符。
 * 独立的 `CONTROL_CHAR` 仍用于安全令牌与路径类字段，不受此处放宽影响。
 */
const CONTROL_CHAR_EXCEPT_NEWLINE = /[\u0000-\u0009\u000b\u000c\u000e-\u001f\u007f]/;

/**
 * 提交说明（主题行 + 可选正文）。
 *
 * 可含换行；拒绝空白、超长与换行以外的控制字符。
 * 通过 `git commit -m` 的参数数组传入，不经过 shell，多行内容不会被二次解释。
 * 与分支名的区别：这里只做长度与字符检查，ref 合法性由服务端谓词判定，
 * 以便所有非法 ref 统一回到 `INVALID_REF_NAME`。
 */
export const GitCommitMessageSchema = z
  .string()
  .min(1)
  .max(MAX_COMMIT_MESSAGE_LENGTH)
  .refine((value) => value.trim().length > 0, { error: 'Commit message must not be blank' })
  .refine((value) => !CONTROL_CHAR_EXCEPT_NEWLINE.test(value), {
    error: 'Commit message contains control characters',
  });

export type GitCommitMessage = z.infer<typeof GitCommitMessageSchema>;

/**
 * 提交请求体。
 *
 * paths 为仓库相对路径，逐条经过 {@link GitPathSchema} 校验，不会被解析成选项或逃逸仓库。
 * strictObject：未知字段一律拒绝，客户端无法借此指定作者、起点或 force。
 */
export const GitCommitBodySchema = z.strictObject({
  message: GitCommitMessageSchema,
  paths: z.array(GitPathSchema).min(1).max(MAX_COMMIT_PATHS),
});

export type GitCommitBody = z.infer<typeof GitCommitBodySchema>;

/**
 * 分支名请求体；未知字段一律拒绝，避免客户端以为能指定起点或 force。
 *
 * 长度只做上限：空串等「名字不合法」的情形统一交给服务端的 ref 校验谓词，
 * 让所有非法 ref 都返回同一个 `INVALID_REF_NAME`，客户端不必区分两套错误码。
 */
export const GitBranchNameBodySchema = z.strictObject({
  name: z.string().max(MAX_NAME_LENGTH),
});

export type GitBranchNameBody = z.infer<typeof GitBranchNameBodySchema>;

/** 提交结果；paths 为实际落地进本次提交的仓库相对路径。 */
export const GitCommitSchema = z.strictObject({
  oid: z.string().min(1),
  branch: z.string().nullable(),
  summary: z.string(),
  paths: z.array(GitPathSchema),
});

export type GitCommit = z.infer<typeof GitCommitSchema>;

/** 提交响应体。 */
export const GitCommitResultSchema = z.strictObject({
  commit: GitCommitSchema,
});

export type GitCommitResult = z.infer<typeof GitCommitResultSchema>;

/** 创建分支结果；created 恒为 true，表示这是一次新建而不是复用已有分支。 */
export const GitBranchCreatedSchema = z.strictObject({
  name: z.string().min(1),
  headOid: z.string().min(1),
  created: z.literal(true),
});

export type GitBranchCreated = z.infer<typeof GitBranchCreatedSchema>;

/** 创建分支响应体。 */
export const GitBranchCreatedResultSchema = z.strictObject({
  branch: GitBranchCreatedSchema,
});

export type GitBranchCreatedResult = z.infer<typeof GitBranchCreatedResultSchema>;

/** 切换分支响应体；repository 与只读 status 的 repository 同构。 */
export const GitCheckoutResultSchema = z.strictObject({
  repository: GitRepositorySchema,
});

export type GitCheckoutResult = z.infer<typeof GitCheckoutResultSchema>;

/** 工作树目录名上限：单段目录名，比显示名更紧，避免接近 NAME_MAX。 */
export const MAX_WORKTREE_NAME_LENGTH = 64;

/**
 * 工作树视图；不含任何本机绝对路径。
 *
 * `branch` 允许空串：历史行可能没有记录分支，服务端原样透传 `gitBranch ?? ''`。
 * `kind` 固定为 `worktree`，与 primary 工作区区分。`headOid` 为 null 表示
 * 该目录当前不在 `git worktree list` 中（如已被手工 prune）。
 */
export const WorktreeSchema = z.strictObject({
  workspaceId: safeToken(MAX_ID_LENGTH),
  projectId: safeToken(MAX_ID_LENGTH),
  name: z.string().min(1).max(MAX_NAME_LENGTH),
  branch: z.string(),
  kind: z.literal('worktree'),
  headOid: z.string().nullable(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});

export type Worktree = z.infer<typeof WorktreeSchema>;

/**
 * 创建工作树请求体。
 *
 * `name` 为单段目录名，缺省由 `branch` 派生；只做长度上限，
 * 目录名与 ref 的合法性统一由服务端谓词判定，返回同一套错误码。
 * `branch` 为要检出或创建的分支名。
 */
export const WorktreeCreateBodySchema = z.strictObject({
  name: z.string().min(1).max(MAX_WORKTREE_NAME_LENGTH).optional(),
  branch: z.string().min(1).max(MAX_NAME_LENGTH),
});

export type WorktreeCreateBody = z.infer<typeof WorktreeCreateBodySchema>;

/** 工作树 ID 路由参数；与 workspaceId 一起构成删除目标。 */
export const WorktreeParamsSchema = z.strictObject({
  workspaceId: z.string().min(1).max(MAX_ID_LENGTH),
  worktreeId: z.string().min(1).max(MAX_ID_LENGTH),
});

export type WorktreeParams = z.infer<typeof WorktreeParamsSchema>;

/** 项目工作树列表响应体；没有主工作区时为空数组。 */
export const WorktreeListSchema = z.strictObject({
  worktrees: z.array(WorktreeSchema),
});

export type WorktreeList = z.infer<typeof WorktreeListSchema>;

/** 创建工作树响应体（201）。 */
export const WorktreeCreateResultSchema = z.strictObject({
  worktree: WorktreeSchema,
});

export type WorktreeCreateResult = z.infer<typeof WorktreeCreateResultSchema>;

/** 删除工作树响应体；removed 为 true 表示本次确实移除了目录与登记行。 */
export const WorktreeRemoveResultSchema = z.strictObject({
  removed: z.boolean(),
});

export type WorktreeRemoveResult = z.infer<typeof WorktreeRemoveResultSchema>;

/**
 * 模型与 provider 标识长度上限。
 *
 * 内置目录里的模型 ID 可能带 `/`、`:` 等字符，按展示标识而非路由资源 ID 处理；
 * 用 {@link safeToken} 只拦截控制字符与超长值，不额外收窄 SDK 的合法取值。
 */
export const MAX_MODEL_ID_LENGTH = 200;

/**
 * 模型目录条目。
 *
 * 只含展示字段；baseUrl、headers、cost 与任何凭据都不进入 DTO。
 * `input` 为 SDK 的输入模态列表（如 `text`、`image`），保持字符串口径，
 * 避免 SDK 新增模态时整份目录被 schema 拒绝。
 */
export const ModelInfoSchema = z.strictObject({
  provider: safeToken(MAX_MODEL_ID_LENGTH),
  id: safeToken(MAX_MODEL_ID_LENGTH),
  name: z.string().min(1).max(MAX_NAME_LENGTH),
  reasoning: z.boolean(),
  contextWindow: z.number().int().nonnegative(),
  maxTokens: z.number().int().nonnegative(),
  input: z.array(z.string().min(1).max(64)).max(16),
});

export type ModelInfo = z.infer<typeof ModelInfoSchema>;

/**
 * provider 目录条目。
 *
 * `credentialConfigured` 只表示应用部署变量为该 provider 提供了配置，
 * 不代表凭据已通过验证，也不反映本机个人环境或 Pi 个人凭据状态。
 */
export const ModelProviderInfoSchema = z.strictObject({
  id: safeToken(MAX_MODEL_ID_LENGTH),
  credentialConfigured: z.boolean(),
});

export type ModelProviderInfo = z.infer<typeof ModelProviderInfoSchema>;

/** 当前生效的模型；`null` 表示应用未配置文本模型。 */
export const ActiveModelSchema = z.strictObject({
  provider: safeToken(MAX_MODEL_ID_LENGTH),
  id: safeToken(MAX_MODEL_ID_LENGTH),
});

export type ActiveModel = z.infer<typeof ActiveModelSchema>;

/** 模型目录响应体；即使未配置部署模型也返回 SDK 内置目录。 */
export const ModelCatalogSchema = z.strictObject({
  models: z.array(ModelInfoSchema),
  providers: z.array(ModelProviderInfoSchema),
  active: ActiveModelSchema.nullable(),
});

export type ModelCatalog = z.infer<typeof ModelCatalogSchema>;

/** 当前模型响应体；只返回 active 子树，不重复整份目录。 */
export const ActiveModelResultSchema = z.strictObject({
  active: ActiveModelSchema.nullable(),
});

export type ActiveModelResult = z.infer<typeof ActiveModelResultSchema>;

/**
 * 部署资源条目的标识长度上限。
 *
 * 扩展 id 来自配置中的文件名（最长 128 字符含后缀），因此这里不沿用
 * {@link MAX_ID_LENGTH}，避免合法配置被 DTO 拒绝。
 */
export const MAX_RESOURCE_ID_LENGTH = 128;

/** 部署资源展示标题长度上限，与部署配置中的 title 一致。 */
export const MAX_RESOURCE_TITLE_LENGTH = 80;

/** 部署资源清单条目上限；防止异常来源返回无界数组。 */
export const MAX_RESOURCES = 200;

/** 部署资源类型：技能、扩展、MCP 端点。 */
export const ResourceKindSchema = z.enum(['skill', 'extension', 'mcp']);

export type ResourceKind = z.infer<typeof ResourceKindSchema>;

/**
 * 一条部署资源的安全摘要。
 *
 * 只有展示用的 id、类型与可选标题；文件路径、端点 URL、header 名/值、环境变量名
 * 与实际连接状态都不进入 DTO，也不代表资源已成功加载或连通。
 */
export const ResourceSummarySchema = z.strictObject({
  id: safeToken(MAX_RESOURCE_ID_LENGTH),
  kind: ResourceKindSchema,
  title: safeToken(MAX_RESOURCE_TITLE_LENGTH).optional(),
});

export type ResourceSummary = z.infer<typeof ResourceSummarySchema>;

/** 部署资源清单响应体；只读，不代表运行时加载或连接结果。 */
export const ResourceCatalogSchema = z.strictObject({
  resources: z.array(ResourceSummarySchema).max(MAX_RESOURCES),
});

export type ResourceCatalog = z.infer<typeof ResourceCatalogSchema>;

/** 任务 prompt 长度上限；与现有最长文本输入（提交说明）保持一致。 */
export const MAX_TASK_PROMPT_LENGTH = 4000;

/** 任务 requestId 长度上限；与实时协议的命令 requestId 一致，便于前端复用。 */
export const MAX_TASK_REQUEST_ID_LENGTH = 128;

/** 任务列表默认条数与单次上限；与队列内部有界查询保持一致。 */
export const DEFAULT_TASK_LIST_LIMIT = 100;
export const MAX_TASK_LIST_LIMIT = 200;

/**
 * 持久任务状态。
 *
 * 终态为 completed / failed / aborted / interrupted：
 * 中止语义统一用 aborted，进程重启遗留的运行中任务由服务端标记 interrupted。
 */
export const TaskStatusSchema = z.enum([
  'queued',
  'running',
  'completed',
  'failed',
  'aborted',
  'interrupted',
]);

export type TaskStatus = z.infer<typeof TaskStatusSchema>;

/**
 * 任务白名单字段；不含 prompt、requestId 与本机路径。
 *
 * 时间戳为 Unix 毫秒，与 Project/Session DTO 口径一致；
 * startedAt / finishedAt / summary 在任务尚未进入对应阶段时为 null。
 */
export const TaskSchema = z.strictObject({
  id: safeToken(MAX_ID_LENGTH),
  sessionId: safeToken(MAX_ID_LENGTH),
  title: z.string().max(MAX_NAME_LENGTH),
  status: TaskStatusSchema,
  createdAt: z.number().int().nonnegative(),
  startedAt: z.number().int().nonnegative().nullable(),
  finishedAt: z.number().int().nonnegative().nullable(),
  summary: z.string().nullable(),
});

export type Task = z.infer<typeof TaskSchema>;

/** 任务创建请求体；requestId 用于幂等去重，prompt 只入队不进入 DTO。 */
export const TaskCreateBodySchema = z.strictObject({
  requestId: safeToken(MAX_TASK_REQUEST_ID_LENGTH),
  title: z.string().trim().min(1).max(MAX_NAME_LENGTH).refine((value) => !CONTROL_CHAR.test(value)),
  prompt: z.string().min(1).max(MAX_TASK_PROMPT_LENGTH),
});

export type TaskCreateBody = z.infer<typeof TaskCreateBodySchema>;

/**
 * 任务列表查询。
 *
 * 与快照分页一致：未知查询参数忽略，limit 缺省 100，越界或非纯数字一律拒绝。
 */
export const TaskListQuerySchema = z.object({
  limit: digitString
    .pipe(z.number().int().min(1).max(MAX_TASK_LIST_LIMIT))
    .default(DEFAULT_TASK_LIST_LIMIT),
});

export type TaskListQuery = z.infer<typeof TaskListQuerySchema>;

/** 任务取消请求体：不接受任何字段；缺失、null 与空对象都视为未提供载荷。 */
export const TaskCancelBodySchema = z.strictObject({}).nullish();

/** 会话任务列表响应体；顺序由服务端按 createdAt 升序给出。 */
export const SessionTaskListSchema = z.strictObject({
  tasks: z.array(TaskSchema),
});

export type SessionTaskList = z.infer<typeof SessionTaskListSchema>;

/** 任务创建响应体；新建与幂等重放使用同一形状，仅状态码不同。 */
export const TaskCreateResultSchema = z.strictObject({
  task: TaskSchema,
});

export type TaskCreateResult = z.infer<typeof TaskCreateResultSchema>;

/** 任务取消响应体；返回取消后的任务终态。 */
export const TaskCancelResultSchema = z.strictObject({
  task: TaskSchema,
});

export type TaskCancelResult = z.infer<typeof TaskCancelResultSchema>;

/** 任务 ID 路由参数。 */
export const TaskParamsSchema = z.strictObject({
  taskId: z.string().min(1).max(MAX_ID_LENGTH),
});

// 运行统计 schema 由 p6-stats 独立维护，统一从共享入口再导出。
export * from './runtime-stats.ts';

/** 显式顺序工作流的单次步骤上限；超出要求客户端拆分多次提交。 */
export const MAX_WORKFLOW_STEPS = 16;

/**
 * 工作流单步。
 *
 * 复用任务创建契约（title/prompt 同一份边界），只把 requestId 换成会话 ID：
 * 步骤的 requestId 由服务端按 `workflow:<requestId>:<index>` 生成，客户端无法指定。
 */
export const WorkflowStepSchema = TaskCreateBodySchema.omit({ requestId: true }).extend({
  sessionId: safeToken(MAX_ID_LENGTH),
});

export type WorkflowStep = z.infer<typeof WorkflowStepSchema>;

/**
 * 工作流创建请求体。
 *
 * requestId 必须是 UUID，并直接作为 workflowId：同 requestId 同步骤即幂等重放，
 * 内容不同则冲突。steps 顺序即执行顺序，服务端按依赖链逐步串行。
 */
export const WorkflowCreateBodySchema = z.strictObject({
  requestId: z.uuid(),
  steps: z.array(WorkflowStepSchema).min(1).max(MAX_WORKFLOW_STEPS),
});

export type WorkflowCreateBody = z.infer<typeof WorkflowCreateBodySchema>;

/** 工作流 ID 路由参数；与创建请求的 requestId 同值。 */
export const WorkflowParamsSchema = z.strictObject({
  workflowId: safeToken(MAX_ID_LENGTH),
});

export type WorkflowParams = z.infer<typeof WorkflowParamsSchema>;

/** 工作流响应体：只含工作流 ID 与白名单任务，不含 prompt、requestId 与本机路径。 */
export const WorkflowResultSchema = z.strictObject({
  workflowId: safeToken(MAX_ID_LENGTH),
  tasks: z.array(TaskSchema),
});

export type WorkflowResult = z.infer<typeof WorkflowResultSchema>;

// 远程机器 schema 由 p6-remote 独立维护，统一从共享入口再导出。
export * from './machines.ts';
