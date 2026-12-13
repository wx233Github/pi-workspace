import { realpath, stat } from 'node:fs/promises';
import { and, eq } from 'drizzle-orm';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  FileContentQuerySchema,
  FileListQuerySchema,
  FileSearchQuerySchema,
  WorkspaceParamsSchema,
  type FileContentResult,
  type FileListingResult,
  type FileSearchResult,
} from '@pi-workspace/shared';
import type { AdminAuthGuard } from './admin-auth.ts';
import { searchWorkspaceFiles } from './file-search.ts';
import { projects, workspaces, type StorageDatabase } from './storage.ts';
import {
  listDirectory,
  readFileContent,
  WorkspaceFileError,
  type WorkspaceFileErrorCode,
} from './workspace-files.ts';

/**
 * 工作区文件只读 HTTP 路由。
 *
 * 浏览器只提交 workspaceId 与工作区相对路径；根目录一律由服务端从存储解析，
 * 不接受调用方传入任何绝对路径。路径安全由 workspace-files 的逐级 fd 遍历保证，
 * 本模块只负责归属校验、参数校验与错误到状态码的安全映射。
 */

/**
 * 文件错误码到 HTTP 状态码的固定映射；未列出的底层错误一律按不可读资源处理。
 *
 * 导出以便测试直接断言映射完整：`Record<WorkspaceFileErrorCode, ...>` 保证新增错误码
 * 必须在此处给出状态码，否则编译失败，不会静默落进兜底分支。
 */
export const ERROR_STATUS: Record<WorkspaceFileErrorCode, { status: number; code: string }> = {
  INVALID_PATH: { status: 400, code: 'INVALID_PATH' },
  PATH_ESCAPE: { status: 400, code: 'INVALID_PATH' },
  NOT_A_DIRECTORY: { status: 400, code: 'NOT_A_DIRECTORY' },
  NOT_A_FILE: { status: 400, code: 'NOT_A_FILE' },
  TOO_MANY_SYMLINKS: { status: 400, code: 'INVALID_PATH' },
  RESOURCE_NOT_FOUND: { status: 404, code: 'RESOURCE_NOT_FOUND' },
  FILE_TOO_LARGE: { status: 413, code: 'FILE_TOO_LARGE' },
  BINARY_FILE: { status: 415, code: 'BINARY_FILE' },
  WORKSPACE_UNAVAILABLE: { status: 409, code: 'WORKSPACE_UNAVAILABLE' },
  UNSUPPORTED_PLATFORM: { status: 501, code: 'UNSUPPORTED_PLATFORM' },
};

/**
 * 安全文案：与错误码一一对应，不含路径、errno 与底层 message。
 *
 * 越界与非法路径合并为同一文案，避免通过文案差异探测工作区外是否存在某个路径。
 */
const ERROR_MESSAGE: Record<string, string> = {
  INVALID_PATH: 'Invalid path',
  NOT_A_DIRECTORY: 'Path is not a directory',
  NOT_A_FILE: 'Path is not a regular file',
  RESOURCE_NOT_FOUND: 'Resource not found',
  FILE_TOO_LARGE: 'File exceeds the size limit',
  BINARY_FILE: 'File appears to be binary',
  WORKSPACE_UNAVAILABLE: 'Workspace is not accessible',
  UNSUPPORTED_PLATFORM: 'Platform does not support safe file access',
};

/** 可映射为明确 HTTP 响应的路由错误；message 为固定安全文案。 */
class FilesRouteError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'FilesRouteError';
    this.status = status;
    this.code = code;
  }
}

/** 与其余路由一致的安全错误响应，不含密钥、内部路径或环境变量。 */
function sendError(
  reply: FastifyReply,
  request: FastifyRequest,
  status: number,
  code: string,
  message: string,
): FastifyReply {
  return reply.code(status).send({ error: { code, message, requestId: request.id } });
}

type RouteHandler = (request: FastifyRequest, reply: FastifyReply) => Promise<unknown>;

/** 把文件错误映射为明确状态码，其余未预期异常收敛为安全的 500。 */
function handle(fn: RouteHandler): RouteHandler {
  return async (request, reply) => {
    try {
      return await fn(request, reply);
    } catch (error) {
      if (error instanceof FilesRouteError) {
        return sendError(reply, request, error.status, error.code, error.message);
      }
      if (error instanceof WorkspaceFileError) {
        const mapped = ERROR_STATUS[error.code] ?? ERROR_STATUS.RESOURCE_NOT_FOUND;
        return sendError(reply, request, mapped.status, mapped.code, ERROR_MESSAGE[mapped.code] ?? 'Resource not found');
      }
      request.log.error('File request failed');
      return sendError(reply, request, 500, 'INTERNAL_ERROR', 'Internal server error');
    }
  };
}

/**
 * 工作区根仍必须是登记时的规范绝对路径：目录存在，且 realpath 与库内值完全一致。
 * 事后被替换为符号链接或整体搬走时一律视为不再授权，回 409 而不是继续按路径访问。
 */
async function isCanonicalDirectory(path: string): Promise<boolean> {
  try {
    const info = await stat(path);
    if (!info.isDirectory()) return false;
    return (await realpath(path)) === path;
  } catch {
    return false;
  }
}

/**
 * 解析工作区并确认它属于本机、路径仍规范化。
 *
 * 归属经 Project.machineId 判定：未知工作区与别台机器的工作区都回同一个 404，
 * 不区分两者，避免据此枚举别台机器的资源 ID。
 */
async function resolveWorkspaceRoot(
  db: StorageDatabase,
  machineId: string,
  workspaceId: string,
): Promise<string> {
  const rows = await db
    .select({ id: workspaces.id, path: workspaces.path })
    .from(workspaces)
    .innerJoin(projects, eq(workspaces.projectId, projects.id))
    .where(and(eq(workspaces.id, workspaceId), eq(projects.machineId, machineId)))
    .limit(1);
  const workspace = rows[0];
  if (!workspace) {
    throw new FilesRouteError(404, 'RESOURCE_NOT_FOUND', 'Workspace not found');
  }
  if (!(await isCanonicalDirectory(workspace.path))) {
    throw new WorkspaceFileError('WORKSPACE_UNAVAILABLE', 'Workspace is not accessible');
  }
  return workspace.path;
}

export type FilesHttpOptions = {
  /** 已打开的存储数据库。 */
  db: StorageDatabase;
  /** 稳定的本机 Machine ID；工作区归属按它判定。 */
  machineId: string;
  /** 管理员认证守卫，与其余路由复用。 */
  guard: AdminAuthGuard['guard'];
};

/**
 * 注册只读文件 HTTP 路由：
 * - GET /api/v1/workspaces/:workspaceId/files          目录列举，返回 `{ entries, truncated }`
 * - GET /api/v1/workspaces/:workspaceId/files/content  文件文本，返回 `{ file: { path, text, size } }`
 * - GET /api/v1/workspaces/:workspaceId/files/search   按文件名搜索，返回 `FileSearchResult`
 *
 * 三条路由都只读；根目录由存储解析，客户端只提交工作区相对路径与查询串。
 */
export function registerFilesHttp(app: FastifyInstance, options: FilesHttpOptions): void {
  const { db, machineId, guard } = options;

  /** 路由参数校验 + 归属解析，两个路由共用，保证错误形状一致。 */
  const resolve = async (request: FastifyRequest): Promise<string> => {
    const params = WorkspaceParamsSchema.safeParse(request.params);
    if (!params.success) {
      throw new FilesRouteError(400, 'INVALID_INPUT', 'Invalid request');
    }
    return resolveWorkspaceRoot(db, machineId, params.data.workspaceId);
  };

  const getListing = handle(async (request, reply) => {
    const query = FileListQuerySchema.safeParse(request.query ?? {});
    if (!query.success) {
      throw new FilesRouteError(400, 'INVALID_INPUT', 'Invalid request');
    }
    const root = await resolve(request);
    const listing = await listDirectory(root, query.data.path ?? '');
    const body: FileListingResult = { entries: listing.entries, truncated: listing.truncated };
    return reply.code(200).send(body);
  });

  const getContent = handle(async (request, reply) => {
    const query = FileContentQuerySchema.safeParse(request.query ?? {});
    if (!query.success) {
      throw new FilesRouteError(400, 'INVALID_INPUT', 'Invalid request');
    }
    const root = await resolve(request);
    const content = await readFileContent(root, query.data.path);
    const body: FileContentResult = {
      // 原样回显请求里的相对路径（schema 只校验不改写），不返回任何本机绝对路径。
      file: { path: query.data.path, text: content.text, size: content.size },
    };
    return reply.code(200).send(body);
  });

  const getSearch = handle(async (request, reply) => {
    const query = FileSearchQuerySchema.safeParse(request.query ?? {});
    if (!query.success) {
      throw new FilesRouteError(400, 'INVALID_INPUT', 'Invalid request');
    }
    const root = await resolve(request);
    const result = await searchWorkspaceFiles(root, {
      query: query.data.q,
      ...(query.data.limit === undefined ? {} : { maxResults: query.data.limit }),
    });
    // 逐字段投影到共享契约：诊断字段（limitReached 等）照常回传，
    // 只剔除服务端内部字段（如竞态标记 raceProtected）不发给浏览器。
    const body: FileSearchResult = {
      query: result.query,
      hits: result.hits,
      truncated: result.truncated,
      limitReached: result.limitReached,
      scannedNodes: result.scannedNodes,
      skippedDirectories: result.skippedDirectories,
      unreadableDirectories: result.unreadableDirectories,
    };
    return reply.code(200).send(body);
  });

  app.get('/api/v1/workspaces/:workspaceId/files', { preHandler: guard }, getListing);
  app.get('/api/v1/workspaces/:workspaceId/files/content', { preHandler: guard }, getContent);
  app.get('/api/v1/workspaces/:workspaceId/files/search', { preHandler: guard }, getSearch);
}
