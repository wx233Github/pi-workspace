import { homedir } from 'node:os';
import { isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { createReadToolDefinition } from '@earendil-works/pi-coding-agent';
import { readFileContent, WorkspaceFileError } from '../../workspace-files.ts';

/**
 * P4 Skills 所需的受限 read 工具。
 *
 * 复用 SDK 的 `createReadToolDefinition`，因此 offset/limit 选取、截断与续读提示
 * 全部由 SDK 负责；本模块只替换 `operations` 并包装 `execute`，让任何文件访问
 * 都落在两个允许的根内：
 *
 * - 调用方传入的已授权 workspace 目录；
 * - 应用自有技能根 `<dataDir>/pi-agent/skills`。
 *
 * SDK 在调用 `operations.access` 之前会自行用 `fs.access` 探测路径。包装后的
 * `execute` 先按允许根解析输入，做一次安全读取校验，再把已验证的绝对路径交给 SDK，
 * 因此授权外路径在 SDK 内部探测之前就被拒绝；`operations` 仍保留同一套校验，
 * 用于缩小入口校验与最终读取之间的替换窗口。
 *
 * 实际读取复用 {@link readFileContent} 的逐级 fd 相对访问，不另写
 * realpath + `fs.readFile` 的实现，也不缓存任何状态；符号链接仍按该函数的
 * 单根边界处理，跨根链接被拒绝。个人 Pi 配置与任意宿主文件不在允许根内，
 * 一律以固定安全文案拒绝，错误信息不含绝对路径。
 * 最终内容边界由 fd 相对打开兜底，同权限进程在读取途中的路径替换不在本模块保证范围内。
 */

export type CreateResourceReadToolOptions = {
  /** 已授权的会话工作目录（绝对路径），同时用于解析相对路径。 */
  cwd: string;
  /** 应用自有的技能根目录（绝对路径），通常为 `<dataDir>/pi-agent/skills`。 */
  skillsDir: string;
};

/** 与 SDK `normalizePath` 相同的 Unicode 空格集合：绝对路径也会被归一。 */
const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

/** 校验允许根：必须是非根目录的绝对路径。 */
function requireRoot(value: string, field: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.includes('\u0000') || !isAbsolute(value)) {
    throw new Error(`${field} 必须是绝对路径`);
  }
  const resolved = resolve(value);
  if (resolved === parse(resolved).root) {
    throw new Error(`${field} 不能是文件系统根目录`);
  }
  return resolved;
}

/** 在允许根中定位绝对路径；不在任何根内时以固定文案拒绝。 */
function locate(roots: readonly string[], absolutePath: string): { root: string; relativePath: string } {
  for (const root of roots) {
    const relativePath = relative(root, absolutePath);
    if (relativePath === '') {
      return { root, relativePath };
    }
    if (relativePath !== '..' && !relativePath.startsWith(`..${sep}`) && !isAbsolute(relativePath)) {
      return { root, relativePath };
    }
  }
  throw new WorkspaceFileError('PATH_ESCAPE', 'Path is not inside an allowed root');
}

/**
 * 按 SDK 的解析规则把工具输入转成绝对路径。
 *
 * SDK 的 `normalizePath` 对绝对路径同样生效：先把 Unicode 空格归一为普通空格，
 * 再去掉一个前导 `@`、展开 `~`/`~/`，最后相对 cwd 解析。这里镜像这些步骤，
 * 否则入口校验用的路径会和 SDK 实际解析出的路径不同，预检就失去意义。
 * NFD 变体未镜像：这类文件名会在入口安全失败为资源不存在，不会越权。
 */
function toAbsolute(raw: string, baseDir: string): string {
  const normalized = raw.replace(UNICODE_SPACES, ' ');
  const stripped = normalized.startsWith('@') ? normalized.slice(1) : normalized;
  const expanded = stripped === '~' ? homedir() : stripped.startsWith('~/') ? join(homedir(), stripped.slice(2)) : stripped;
  return resolve(baseDir, expanded);
}

/**
 * 创建受限 read 工具定义。
 *
 * @param options 已授权 workspace 根与应用自有技能根，均为绝对路径。
 * @returns 可直接注册给 Pi 的 `read` ToolDefinition；文本侧行为与 SDK 一致，
 * 图片一律按非图片处理，读取结果不会把二进制内容当作图片返回。
 * @throws {Error} 任一允许根缺失、不是绝对路径或是文件系统根目录。
 */
export function createResourceReadTool(options: CreateResourceReadToolOptions) {
  const cwd = requireRoot(options.cwd, 'cwd');
  const skillsDir = requireRoot(options.skillsDir, 'skillsDir');
  // 更深的根优先匹配：技能根落在 workspace 内时按技能根计算相对路径。
  const roots = [cwd, skillsDir].sort((left, right) => right.length - left.length);

  const read = async (absolutePath: string) => {
    const target = locate(roots, absolutePath);
    return readFileContent(target.root, target.relativePath);
  };

  const definition = createReadToolDefinition(cwd, {
    operations: {
      // 不能直接调用 fs.access：那会探测允许根之外的真实存在性。这里做同一条安全读取。
      access: async (absolutePath) => {
        await read(absolutePath);
      },
      // readFileContent 已拒绝二进制与超限文件；非法 UTF-8 字节在解码时被替换为 U+FFFD，
      // 所以这里只保证文本语义，不保证逐字节往返。
      readFile: async (absolutePath) => Buffer.from((await read(absolutePath)).text, 'utf8'),
      // 始终返回 undefined：文本模型场景不需要图片附件，二进制会被 readFileContent 拒绝。
      detectImageMimeType: async () => undefined,
    },
  });

  // 入口校验：先确认路径在允许根内且可安全读取，再让 SDK 用它自己的相对/绝对解析
  // 处理已验证的绝对路径（绝对路径解析后仍是自身）。入口读取与下方 operations 的读取
  // 是两次独立校验，中间仍可能有同权限替换；最终以 readFileContent 的 fd 边界为准。
  const execute: typeof definition.execute = async (toolCallId, params, signal, onUpdate, ctx) => {
    // 与 SDK 相同的基准目录回退语义（空字符串也回退到工具 cwd）。
    const absolutePath = toAbsolute(params.path, ctx?.cwd || cwd);
    await read(absolutePath);
    return definition.execute(toolCallId, { ...params, path: absolutePath }, signal, onUpdate, ctx);
  };

  return { ...definition, execute };
}
