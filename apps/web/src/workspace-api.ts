/**
 * 浏览器端 Pi Workspace HTTP 客户端（同源）。
 *
 * 约定：
 * - 默认打本机 `/api/v1`；传入 `machineId` 后业务请求改走
 *   `/api/v1/machines/<id>/proxy`，认证与机器目录始终留在本机；
 * - 仅通过浏览器 Cookie 鉴权，使用 `credentials: 'same-origin'`，客户端不保存任何凭据；
 * - 不记录密码、Cookie 或原始响应体，错误统一收敛为 {@link WorkspaceApiError}；
 * - 写请求由浏览器自动附带同源 Origin，服务端据此做 CSRF 校验；
 * - 各方法可传入 `signal` 以取消进行中的请求。
 *
 * 服务端契约见 `apps/server/src/admin-auth.ts`、`project-http.ts`、`session-http.ts`、
 * `git-http.ts`、`git-write.ts`、`files-http.ts`、`worktree-http.ts`、`models-http.ts`、
 * `resources-http.ts`、`tasks-http.ts` 与 `runtime-stats-http.ts`。
 */

import {
  ActiveModelResultSchema,
  AdminAuthResponseSchema,
  ApiErrorProjectionSchema,
  FileContentResultSchema,
  FileListingResultSchema,
  FileSearchResultSchema,
  GitBranchCreatedResultSchema,
  GitCheckoutResultSchema,
  GitCommitResultSchema,
  GitDiffResultSchema,
  GitStatusResultSchema,
  LOCAL_MACHINE_CATALOG_ID,
  MachineListSchema,
  MachineParamsSchema,
  ModelCatalogSchema,
  ProjectCreateResultSchema,
  ProjectListSchema,
  ProjectResultSchema,
  ResourceCatalogSchema,
  RuntimeStatsSchema,
  SessionCreateResultSchema,
  SessionForkEntriesResultSchema,
  SessionListSchema,
  SessionResultSchema,
  SessionTaskListSchema,
  SnapshotSchema,
  TaskCancelResultSchema,
  TaskCreateResultSchema,
  WorkflowResultSchema,
  WorktreeCreateResultSchema,
  WorktreeListSchema,
  WorktreeRemoveResultSchema,
  WorkspaceListSchema,
} from '@pi-workspace/shared';
import type {
  FileContentResult,
  FileListingResult,
  FileSearchResult,
  GitBranchCreated,
  GitCommit,
  GitDiff,
  GitRepository,
  GitStatus,
  MachineList,
  MachineSummary,
  ModelCatalog,
  Project,
  ProjectCreateBody,
  ResourceCatalog,
  RuntimeStats,
  Session,
  SessionForkEntry,
  Snapshot,
  Task,
  WorkflowCreateBody,
  WorkflowResult,
  Workspace,
  Worktree,
} from '@pi-workspace/shared';

/** 固定 API 前缀；同源部署下无需可配置。 */
const API_BASE = '/api/v1';

/**
 * 远端机器的 API 前缀：本机只做转发，远端仍按自己的 `/api/v1` 处理。
 *
 * 返回 `null` 表示 `machineId` 不可用于路径拼接：先过 shared 的机器参数校验
 * （长度与控制字符），再用与部署方 `remote-machines.json` 相同的字符集
 * `/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/` 兜住 URL 段安全。
 *
 * 不能只靠「编码后与原值一致」：`!`、`'`、`*`、`(`、`)` 这类字符不会被编码，
 * 却既不是合法机器 ID，也不在服务端代理的段字符集内。校验失败绝不拼接。
 */
const MACHINE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

function remoteApiBase(machineId: string): string | null {
  const parsed = MachineParamsSchema.safeParse({ machineId });
  if (!parsed.success) return null;
  const id = parsed.data.machineId;
  if (!MACHINE_ID_PATTERN.test(id)) return null;
  return `${API_BASE}/machines/${id}/proxy`;
}

/** 机器 ID 是否可作为 API 路径段使用；`local` 恒合法（不需要前缀）。 */
export function isValidMachineId(machineId: string): boolean {
  return machineId === LOCAL_MACHINE_CATALOG_ID || remoteApiBase(machineId) !== null;
}

export type { Project, Session, Snapshot, SnapshotPage, Workspace } from '@pi-workspace/shared';
export type { GitDiff, GitRepository, GitStatus, GitStatusEntry } from '@pi-workspace/shared';
export type { GitBranchCreated, GitCommit, GitCommitResult } from '@pi-workspace/shared';
export type { Worktree, WorktreeCreateResult, WorktreeList } from '@pi-workspace/shared';
export type { ModelCatalog } from '@pi-workspace/shared';
export type { ResourceCatalog, ResourceKind, ResourceSummary } from '@pi-workspace/shared';
export type { RuntimeStats, RuntimeStatsProcess, RuntimeStatsUsage } from '@pi-workspace/shared';
export type { MachineList, MachineSummary } from '@pi-workspace/shared';
export type { SessionForkEntry } from '@pi-workspace/shared';
export type { Task, TaskStatus } from '@pi-workspace/shared';
export type {
  FileContentResult,
  FileEntryDto,
  FileEntryKindDto,
  FileListingResult,
  FileSearchHit,
  FileSearchResult,
} from '@pi-workspace/shared';

/** 登记项目的入参；直接复用请求 schema 推导的类型，`authorize` 必须是显式 `true`。 */
export type CreateProjectInput = ProjectCreateBody;

/** 提交入参；`paths` 为仓库相对路径，服务端会再校验一次。 */
export type CreateCommitInput = { message: string; paths: string[] };

/**
 * 创建工作树入参。
 *
 * `name` 省略表示由服务端从 `branch` 派生目录名；空串与省略含义不同，
 * 因此不做任何默认值填充。
 */
export type CreateWorktreeInput = { branch: string; name?: string };

/**
 * 创建会话分支的入参。
 *
 * `entryId` 省略表示复制整个会话；提供时服务端从该条消息（含）之前截取上下文。
 * `title` 省略由服务端派生，显式提供时按创建会话的同一规则校验。
 */
export type ForkSessionInput = { entryId?: string; title?: string };

/**
 * 入队任务的入参。
 *
 * `requestId` 是幂等键：同一会话内相同 requestId 与相同内容会返回同一个任务，
 * 因此网络中断后可以原样重试；内容不同则被服务端拒绝（409 `REQUEST_ID_CONFLICT`）。
 */
export type CreateTaskInput = { requestId: string; title: string; prompt: string };


/** 请求级选项，`signal` 用于取消。 */
export type RequestOptions = { signal?: AbortSignal };

/**
 * 响应体 schema 的最小结构化契约。
 *
 * zod schema 实例直接满足该形状：只依赖 `safeParse` 的结果，浏览器端无需把 zod 列为直接依赖。
 */
type ResponseSchema<T> = {
  safeParse(input: unknown): { success: true; data: T } | { success: false };
};

/** 统一的 HTTP/客户端错误；`status` 为 0 表示请求因本地前置校验未发出。 */
export class WorkspaceApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly requestId?: string;
  /**
   * 服务端可选的稳定补充信息（例如 `index.intent-to-add:src/a.ts,src/b.ts`）。
   *
   * 只用于向用户说明「哪些路径被登记成意图」这类事实，不参与任何控制流判断；
   * 缺失时保持 undefined，界面自行回落到通用文案。
   */
  readonly detail?: string;

  constructor(status: number, code: string, message: string, requestId?: string, detail?: string) {
    super(message);
    this.name = 'WorkspaceApiError';
    this.status = status;
    this.code = code;
    this.requestId = requestId;
    this.detail = detail;
  }
}

export type WorkspaceApiOptions = {
  /** 注入 fetch 实现以便测试；默认使用全局 fetch。 */
  fetch?: typeof fetch;
  /**
   * 目标机器：缺省或 `local` 使用本机 `/api/v1`（与原行为一致）；
   * 其余机器改用 `/api/v1/machines/<machineId>/proxy`。非法值在构造时抛错。
   */
  machineId?: string;
};

/** 安全解析错误响应：字段缺失时回退到通用信息，绝不回显原始响应体。 */
async function toApiError(response: Response): Promise<WorkspaceApiError> {
  let code = `HTTP_${response.status}`;
  let message = 'Request failed';
  let requestId: string | undefined;
  let detail: string | undefined;
  try {
    const parsed = ApiErrorProjectionSchema.safeParse(await response.json());
    if (parsed.success) {
      // 四个字段各自回退：任一缺失都不影响其余字段的可用性。
      const error = parsed.data.error;
      if (error?.code !== undefined) code = error.code;
      if (error?.message !== undefined) message = error.message;
      if (error?.requestId !== undefined) requestId = error.requestId;
      if (error?.detail !== undefined) detail = error.detail;
    }
  } catch {
    // 非 JSON 错误体：保留状态码派生的通用 code，不泄漏响应内容。
  }
  return new WorkspaceApiError(response.status, code, message, requestId, detail);
}

/** 拼接 API 前缀与路径；查询参数仅在提供（已定义）时拼入。 */
function buildUrl(
  prefix: string,
  path: string,
  query?: Record<string, string | number | undefined>,
): string {
  const base = `${prefix}${path}`;
  if (!query) return base;
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined) params.set(key, String(value));
  }
  const qs = params.toString();
  return qs.length > 0 ? `${base}?${qs}` : base;
}

/** 浏览器端 API 客户端。每个方法只在成功时返回解析后的数据，失败统一抛 {@link WorkspaceApiError}。 */
export class WorkspaceApi {
  private readonly fetchImpl: typeof fetch;
  /** 业务请求的 API 前缀：本机 `/api/v1`，远端 `/api/v1/machines/<id>/proxy`。 */
  private readonly base: string;
  /** 当前实例的目标机器 ID；`local` 表示本机。 */
  readonly machineId: string;

  constructor(options: WorkspaceApiOptions = {}) {
    // 默认路径必须绑定 globalThis：原生 fetch 作为对象方法调用时 receiver 会变成
    // WorkspaceApi 实例，浏览器抛出 "Illegal invocation"。注入实现保持原样。
    if (options.fetch === undefined && typeof globalThis.fetch !== 'function') {
      throw new Error('fetch 不可用');
    }
    const impl = options.fetch ?? globalThis.fetch.bind(globalThis);
    if (typeof impl !== 'function') throw new Error('fetch 不可用');
    this.fetchImpl = impl;
    const machineId = options.machineId ?? LOCAL_MACHINE_CATALOG_ID;
    const remote = machineId === LOCAL_MACHINE_CATALOG_ID ? null : remoteApiBase(machineId);
    if (remote === null && machineId !== LOCAL_MACHINE_CATALOG_ID) {
      throw new RangeError('Invalid machine id');
    }
    this.machineId = machineId;
    this.base = remote ?? API_BASE;
  }

  private async request<T>(
    method: string,
    path: string,
    options: RequestOptions & {
      body?: unknown;
      query?: Record<string, string | number | undefined>;
      /** 响应体 schema；解析失败即按契约错误处理，返回解析后的值。 */
      schema?: ResponseSchema<T>;
      /** 覆盖 API 前缀；只用于本机专属端点（认证、机器目录）。 */
      prefix?: string;
    } = {},
  ): Promise<T> {
    const headers: Record<string, string> = { accept: 'application/json' };
    const init: RequestInit = { method, credentials: 'same-origin', headers };
    if (options.body !== undefined) {
      headers['content-type'] = 'application/json';
      init.body = JSON.stringify(options.body);
    }
    if (options.signal) init.signal = options.signal;
    const response = await this.fetchImpl(
      buildUrl(options.prefix ?? this.base, path, options.query),
      init,
    );
    if (!response.ok) throw await toApiError(response);
    if (response.status === 204) return undefined as unknown as T;
    const body: unknown = await response.json();
    if (options.schema) {
      const parsed = options.schema.safeParse(body);
      if (!parsed.success) {
        throw new WorkspaceApiError(response.status, 'PROTOCOL_ERROR', 'Invalid response');
      }
      return parsed.data;
    }
    return body as T;
  }

  /**
   * 查询当前是否已登录：200 为 true，401 为 false，其余状态抛错。
   *
   * 认证恒走本机 `/api/v1`：代理白名单不含 `admin`，远端机器复用同一份管理员会话。
   */
  async getAdminSession(options: RequestOptions = {}): Promise<boolean> {
    const init: RequestInit = {
      method: 'GET',
      credentials: 'same-origin',
      headers: { accept: 'application/json' },
    };
    if (options.signal) init.signal = options.signal;
    const response = await this.fetchImpl(buildUrl(API_BASE, '/admin/session'), init);
    if (response.status === 401) return false;
    if (!response.ok) throw await toApiError(response);
    if (!AdminAuthResponseSchema.safeParse(await response.json()).success) {
      throw new WorkspaceApiError(response.status, 'PROTOCOL_ERROR', 'Invalid response');
    }
    return true;
  }

  /** 使用管理员密码登录；密码只放进请求体，不保存、不记录。 */
  async login(password: string, options: RequestOptions = {}): Promise<void> {
    await this.request<{ authenticated: boolean }>('POST', '/admin/login', {
      body: { password },
      signal: options.signal,
      schema: AdminAuthResponseSchema,
      prefix: API_BASE,
    });
  }

  /** 注销当前管理员会话。 */
  async logout(options: RequestOptions = {}): Promise<void> {
    await this.request<{ authenticated: boolean }>('POST', '/admin/logout', {
      signal: options.signal,
      schema: AdminAuthResponseSchema,
      prefix: API_BASE,
    });
  }

  /**
   * 列出可切换的机器目录（本机 + 部署方配置的远端）。
   *
   * 目录是部署事实，恒走本机 `/api/v1`：代理白名单同样不含 `machines`。
   */
  async listMachines(options: RequestOptions = {}): Promise<MachineSummary[]> {
    const data = await this.request<MachineList>('GET', '/machines', {
      signal: options.signal,
      schema: MachineListSchema,
      prefix: API_BASE,
    });
    return data.machines;
  }

  /**
   * 当前机器同一 API 根下的实时通道地址（http->ws、https->wss）。
   *
   * 本机为 `/api/v1/ws`，远端为 `/api/v1/machines/<id>/proxy/ws`；
   * `origin` 缺省取 `window.location.origin`，便于测试与同源之外的部署。
   *
   * @throws {Error} 无法确定 origin 时抛出。
   */
  getWebSocketUrl(origin?: string): string {
    const resolved = origin !== undefined && origin.length > 0
      ? origin
      : (globalThis as { location?: { origin?: string } }).location?.origin;
    if (typeof resolved !== 'string' || resolved.length === 0) {
      throw new Error('无法确定 WebSocket 地址');
    }
    const url = new URL(`${this.base}/ws`, resolved);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    return url.toString();
  }

  /** 列出本机项目。 */
  async listProjects(options: RequestOptions = {}): Promise<Project[]> {
    const data = await this.request<{ projects: Project[] }>('GET', '/projects', {
      signal: options.signal,
      schema: ProjectListSchema,
    });
    return data.projects;
  }

  /**
   * 在用户明确授权后登记项目（可同时创建 primary workspace）。
   * `authorize` 必须显式为 `true`，否则在本地直接拒绝、不发请求。
   */
  async createProject(
    input: CreateProjectInput,
    options: RequestOptions = {},
  ): Promise<{ project: Project; workspace: Workspace }> {
    if (input.authorize !== true) {
      throw new WorkspaceApiError(0, 'CONFIRMATION_REQUIRED', 'Explicit authorization is required');
    }
    const body: Record<string, unknown> = { name: input.name, rootPath: input.rootPath, authorize: true };
    if (input.workspaceName !== undefined) body.workspaceName = input.workspaceName;
    return this.request<{ project: Project; workspace: Workspace }>('POST', '/projects', {
      body,
      signal: options.signal,
      schema: ProjectCreateResultSchema,
    });
  }

  /** 更新项目显示名称。 */
  async renameProject(projectId: string, name: string, options: RequestOptions = {}): Promise<Project> {
    const data = await this.request<{ project: Project }>('PATCH', `/projects/${encodeURIComponent(projectId)}`, {
      body: { name },
      signal: options.signal,
      schema: ProjectResultSchema,
    });
    return data.project;
  }

  /** 列出指定项目的工作区。 */
  async listWorkspaces(projectId: string, options: RequestOptions = {}): Promise<Workspace[]> {
    const data = await this.request<{ workspaces: Workspace[] }>(
      'GET',
      `/projects/${encodeURIComponent(projectId)}/workspaces`,
      { signal: options.signal, schema: WorkspaceListSchema },
    );
    return data.workspaces;
  }

  /** 列出指定工作区的会话索引。 */
  async listSessions(workspaceId: string, options: RequestOptions = {}): Promise<Session[]> {
    const data = await this.request<{ sessions: Session[] }>(
      'GET',
      `/workspaces/${encodeURIComponent(workspaceId)}/sessions`,
      { signal: options.signal, schema: SessionListSchema },
    );
    return data.sessions;
  }

  /**
   * 读取工作区 Git 状态。
   *
   * 只读：服务端固定 `GIT_OPTIONAL_LOCKS=0`，不会刷新索引或写入工作区。
   */
  async getGitStatus(workspaceId: string, options: RequestOptions = {}): Promise<GitStatus> {
    const data = await this.request<{ status: GitStatus }>(
      'GET',
      `/workspaces/${encodeURIComponent(workspaceId)}/git/status`,
      { signal: options.signal, schema: GitStatusResultSchema },
    );
    return data.status;
  }

  /**
   * 读取单个文件的统一 diff。
   *
   * `path` 必须是仓库相对路径（由服务端再校验一次）；`staged` 区分暂存区与工作区方向。
   * 服务端对未跟踪文件返回空补丁，由调用方给出「尚未纳入版本库」的说明。
   */
  async getGitDiff(
    workspaceId: string,
    target: { path: string; staged?: boolean },
    options: RequestOptions = {},
  ): Promise<GitDiff> {
    const data = await this.request<{ diff: GitDiff }>(
      'GET',
      `/workspaces/${encodeURIComponent(workspaceId)}/git/diff`,
      {
        query: { path: target.path, staged: target.staged === undefined ? undefined : String(target.staged) },
        signal: options.signal,
        schema: GitDiffResultSchema,
      },
    );
    return data.diff;
  }

  /**
   * 提交指定路径的改动。
   *
   * 服务端只提交 `paths` 里的内容，无关的暂存内容原样留在索引中；
   * pre-commit hook 拒绝或无改动时回 409 `GIT_CONFLICT`，索引被占用同样回 409。
   */
  async createCommit(
    workspaceId: string,
    input: CreateCommitInput,
    options: RequestOptions = {},
  ): Promise<GitCommit> {
    const data = await this.request<{ commit: GitCommit }>(
      'POST',
      `/workspaces/${encodeURIComponent(workspaceId)}/git/commits`,
      {
        // 只发两个已知字段：客户端无法借此指定作者、起点或 force。
        body: { message: input.message, paths: input.paths },
        signal: options.signal,
        schema: GitCommitResultSchema,
      },
    );
    return data.commit;
  }

  /**
   * 从当前 HEAD 创建本地分支。
   *
   * 分支名合法性由服务端判定，非法时回 400 `INVALID_REF_NAME`，已存在回 409 `GIT_REF_EXISTS`。
   */
  async createBranch(
    workspaceId: string,
    name: string,
    options: RequestOptions = {},
  ): Promise<GitBranchCreated> {
    const data = await this.request<{ branch: GitBranchCreated }>(
      'POST',
      `/workspaces/${encodeURIComponent(workspaceId)}/git/branches`,
      { body: { name }, signal: options.signal, schema: GitBranchCreatedResultSchema },
    );
    return data.branch;
  }

  /**
   * 切换到已存在的本地分支。
   *
   * 本地改动与目标分支冲突时服务端回 409 `GIT_CONFLICT` 且不动工作区；
   * 分支不存在回 404 `REF_NOT_FOUND`。
   */
  async checkoutBranch(
    workspaceId: string,
    name: string,
    options: RequestOptions = {},
  ): Promise<GitRepository> {
    const data = await this.request<{ repository: GitRepository }>(
      'POST',
      `/workspaces/${encodeURIComponent(workspaceId)}/git/checkout`,
      { body: { name }, signal: options.signal, schema: GitCheckoutResultSchema },
    );
    return data.repository;
  }

  /**
   * 列出项目下经本应用登记的工作树。
   *
   * 未经 API 登记的工作树不会出现；项目没有主工作区时返回空数组。
   */
  async listWorktrees(projectId: string, options: RequestOptions = {}): Promise<Worktree[]> {
    const data = await this.request<{ worktrees: Worktree[] }>(
      'GET',
      `/projects/${encodeURIComponent(projectId)}/worktrees`,
      { signal: options.signal, schema: WorktreeListSchema },
    );
    return data.worktrees;
  }

  /**
   * 在主工作区下创建并登记一个工作树。
   *
   * `workspaceId` 必须是该项目的主工作区，否则回 409 `WORKSPACE_NOT_PRIMARY`。
   * `name` 省略时由服务端从 `branch` 派生目录名；提供时必须是合法单段目录名。
   */
  async createWorktree(
    workspaceId: string,
    input: CreateWorktreeInput,
    options: RequestOptions = {},
  ): Promise<Worktree> {
    const body: Record<string, unknown> = { branch: input.branch };
    // 省略与空串语义不同：未提供时不发送该键，交给服务端派生。
    if (input.name !== undefined) body.name = input.name;
    const data = await this.request<{ worktree: Worktree }>(
      'POST',
      `/workspaces/${encodeURIComponent(workspaceId)}/worktrees`,
      { body, signal: options.signal, schema: WorktreeCreateResultSchema },
    );
    return data.worktree;
  }

  /**
   * 删除工作树并清理登记行。
   *
   * 有未提交改动、仍有会话、目录已不由 Git 记录时服务端回 409；
   * 成功时返回 `removed`（`false` 表示目录本就不存在，仅清理了元数据）。
   */
  async removeWorktree(
    workspaceId: string,
    worktreeId: string,
    options: RequestOptions = {},
  ): Promise<boolean> {
    const data = await this.request<{ removed: boolean }>(
      'DELETE',
      `/workspaces/${encodeURIComponent(workspaceId)}/worktrees/${encodeURIComponent(worktreeId)}`,
      { signal: options.signal, schema: WorktreeRemoveResultSchema },
    );
    return data.removed;
  }

  /**
   * 列出工作区内某个目录的直接子项。
   *
   * `path` 为空串或缺省表示工作区根目录；服务端自行解析根目录，客户端只给相对路径。
   */
  async listFiles(
    workspaceId: string,
    path: string,
    options: RequestOptions = {},
  ): Promise<FileListingResult> {
    return this.request<FileListingResult>(
      'GET',
      `/workspaces/${encodeURIComponent(workspaceId)}/files`,
      { query: { path: path.length > 0 ? path : undefined }, signal: options.signal, schema: FileListingResultSchema },
    );
  }

  /**
   * 读取工作区内单个文件的文本内容。
   *
   * 超过上限、二进制与非普通文件由服务端回 413/415/400，客户端只按错误码提示。
   */
  async readFile(
    workspaceId: string,
    path: string,
    options: RequestOptions = {},
  ): Promise<FileContentResult> {
    return this.request<FileContentResult>(
      'GET',
      `/workspaces/${encodeURIComponent(workspaceId)}/files/content`,
      { query: { path }, signal: options.signal, schema: FileContentResultSchema },
    );
  }

  /** 按文件名搜索工作区；`limit` 缺省用服务端默认值。 */
  async searchFiles(
    workspaceId: string,
    query: string,
    options: RequestOptions & { limit?: number } = {},
  ): Promise<FileSearchResult> {
    return this.request<FileSearchResult>(
      'GET',
      `/workspaces/${encodeURIComponent(workspaceId)}/files/search`,
      {
        query: { q: query, limit: options.limit },
        signal: options.signal,
        schema: FileSearchResultSchema,
      },
    );
  }

  /** 在指定工作区创建会话，`title` 可选。 */
  async createSession(
    workspaceId: string,
    input: { title?: string } = {},
    options: RequestOptions = {},
  ): Promise<{ session: Session; state: string }> {
    const body = input.title !== undefined ? { title: input.title } : undefined;
    return this.request<{ session: Session; state: string }>(
      'POST',
      `/workspaces/${encodeURIComponent(workspaceId)}/sessions`,
      { body, signal: options.signal, schema: SessionCreateResultSchema },
    );
  }

  /**
   * 读取当前会话可用的分支条目（按会话文件顺序，旧 → 新，最多 200 条）。
   *
   * `preview` 由服务端截断，客户端不再二次改写；401 原样抛出，交给统一登录失效处理。
   */
  async listForkEntries(
    sessionId: string,
    options: RequestOptions = {},
  ): Promise<SessionForkEntry[]> {
    const data = await this.request<{ entries: SessionForkEntry[] }>(
      'GET',
      `/sessions/${encodeURIComponent(sessionId)}/fork-entries`,
      { signal: options.signal, schema: SessionForkEntriesResultSchema },
    );
    return data.entries;
  }

  /**
   * 从整个会话或指定条目创建分支会话。
   *
   * 只发送 `entryId` 与 `title` 两个已知字段：不传 `entryId` 表示复制整个会话，
   * 不提供 `before`/`position`；服务端负责互斥与源会话保护，成功后原会话保持不变。
   */
  async forkSession(
    sessionId: string,
    input: ForkSessionInput = {},
    options: RequestOptions = {},
  ): Promise<{ session: Session; state: string }> {
    const body: Record<string, unknown> = {};
    if (input.entryId !== undefined) body.entryId = input.entryId;
    if (input.title !== undefined) body.title = input.title;
    return this.request<{ session: Session; state: string }>(
      'POST',
      `/sessions/${encodeURIComponent(sessionId)}/fork`,
      {
        // 两个字段都缺省时不发请求体：服务端把无 body 与 `{}` 视为同一种「复制整个会话」。
        body: Object.keys(body).length > 0 ? body : undefined,
        signal: options.signal,
        schema: SessionCreateResultSchema,
      },
    );
  }

  /** 更新会话显示标题。 */
  async renameSession(sessionId: string, title: string, options: RequestOptions = {}): Promise<Session> {
    const data = await this.request<{ session: Session }>('PATCH', `/sessions/${encodeURIComponent(sessionId)}`, {
      body: { title },
      signal: options.signal,
      schema: SessionResultSchema,
    });
    return data.session;
  }

  /**
   * 列出会话的持久任务（服务端按 `createdAt` 升序给出）。
   *
   * 只读：状态以 DTO 为准，客户端不推断执行进度，也不回传 prompt。
   */
  async listTasks(sessionId: string, options: RequestOptions = {}): Promise<Task[]> {
    const data = await this.request<{ tasks: Task[] }>(
      'GET',
      `/sessions/${encodeURIComponent(sessionId)}/tasks`,
      { signal: options.signal, schema: SessionTaskListSchema },
    );
    return data.tasks;
  }

  /**
   * 入队一个持久任务。
   *
   * 只发送 `requestId`、`title`、`prompt` 三个已知字段；新建回 201，
   * 相同 requestId 与相同内容重放回 200，两者响应体同形。
   */
  async createTask(
    sessionId: string,
    input: CreateTaskInput,
    options: RequestOptions = {},
  ): Promise<Task> {
    const data = await this.request<{ task: Task }>(
      'POST',
      `/sessions/${encodeURIComponent(sessionId)}/tasks`,
      {
        body: { requestId: input.requestId, title: input.title, prompt: input.prompt },
        signal: options.signal,
        schema: TaskCreateResultSchema,
      },
    );
    return data.task;
  }

  /**
   * 取消排队中或运行中的任务，返回取消后的任务状态。
   *
   * 服务端对已终态的任务幂等返回 200 与真实终态（`completed`/`failed`/...），
   * 因此调用方必须按响应里的 `status` 判断是否真的取消了，不能假定一定是 `aborted`；
   * 只有任务不存在才回 404 `RESOURCE_NOT_FOUND`。
   */
  async cancelTask(taskId: string, options: RequestOptions = {}): Promise<Task> {
    const data = await this.request<{ task: Task }>(
      'POST',
      `/tasks/${encodeURIComponent(taskId)}/cancel`,
      { signal: options.signal, schema: TaskCancelResultSchema },
    );
    return data.task;
  }

  /**
   * 读取会话快照（消息分页）。
   * `limit` 与 `before` 仅在提供时拼入查询串，交由服务端校验范围。
   */
  async getSnapshot(
    sessionId: string,
    page: { limit?: number; before?: number } = {},
    options: RequestOptions = {},
  ): Promise<Snapshot> {
    return this.request<Snapshot>('GET', `/sessions/${encodeURIComponent(sessionId)}/snapshot`, {
      query: { limit: page.limit, before: page.before },
      signal: options.signal,
      schema: SnapshotSchema,
    });
  }

  /**
   * 读取本机模型目录（离线内置目录 + 部署配置状态）。
   *
   * 只读且不含凭据：`providers[].credentialConfigured` 只表达是否已配置，
   * 服务端不会返回 API Key，客户端也不做任何模型回退。
   */
  async getModelCatalog(options: RequestOptions = {}): Promise<ModelCatalog> {
    return this.request<ModelCatalog>('GET', '/models', {
      signal: options.signal,
      schema: ModelCatalogSchema,
    });
  }

  /** 读取当前部署选中的模型；未配置文本模型时为 `null`，不伪造默认值。 */
  async getActiveModel(options: RequestOptions = {}): Promise<ModelCatalog['active']> {
    const data = await this.request<{ active: ModelCatalog['active'] }>('GET', '/models/active', {
      signal: options.signal,
      schema: ActiveModelResultSchema,
    });
    return data.active;
  }

  /**
   * 读取部署方配置的资源清单（技能、扩展与 MCP 端点）。
   *
   * 只读摘要：`kind` 只表达配置类型，条目不含路径、端点或连接状态，
   * 也不代表对应资源在运行时已加载或已连接。
   */
  async getResources(options: RequestOptions = {}): Promise<ResourceCatalog> {
    return this.request<ResourceCatalog>('GET', '/resources', {
      signal: options.signal,
      schema: ResourceCatalogSchema,
    });
  }

  /**
   * 读取本机运行资源统计（进程累计采样与已加载会话的用量）。
   *
   * 只读、整机口径，与当前会话无关；响应按 `packages/shared` 的 `RuntimeStatsSchema`
   * 逐字段校验，结构不符即抛 `PROTOCOL_ERROR`，界面不会拿到半份数据。
   */
  async getRuntimeStats(options: RequestOptions = {}): Promise<RuntimeStats> {
    return this.request<RuntimeStats>('GET', '/runtime/stats', {
      signal: options.signal,
      schema: RuntimeStatsSchema,
    });
  }

  /**
   * 创建显式顺序工作流：`steps` 顺序即执行顺序，服务端按依赖链逐步串行。
   *
   * `requestId` 由调用方生成并且必须保留：同一 requestId 与相同步骤幂等重放，
   * 内容不同则回 409 `REQUEST_ID_CONFLICT`；它同时就是返回的 `workflowId`。
   */
  async createWorkflow(
    body: WorkflowCreateBody,
    options: RequestOptions = {},
  ): Promise<WorkflowResult> {
    return this.request<WorkflowResult>('POST', '/workflows', {
      body,
      signal: options.signal,
      schema: WorkflowResultSchema,
    });
  }

  /** 读取工作流当前的任务集合（顺序同提交顺序）；不存在回 404 `RESOURCE_NOT_FOUND`。 */
  async getWorkflow(workflowId: string, options: RequestOptions = {}): Promise<WorkflowResult> {
    return this.request<WorkflowResult>('GET', `/workflows/${encodeURIComponent(workflowId)}`, {
      signal: options.signal,
      schema: WorkflowResultSchema,
    });
  }

  /**
   * 取消工作流中所有未结束的步骤，返回取消后的任务集合。
   *
   * 无请求体：路径即全部参数，服务端 strict 校验，不得附加 requestId 等字段。
   * 返回里已结束的步骤保持原终态，调用方需按每个 `task.status` 判断，不能假定都是 aborted。
   */
  async cancelWorkflow(workflowId: string, options: RequestOptions = {}): Promise<WorkflowResult> {
    return this.request<WorkflowResult>('POST', `/workflows/${encodeURIComponent(workflowId)}/cancel`, {
      signal: options.signal,
      schema: WorkflowResultSchema,
    });
  }
}
