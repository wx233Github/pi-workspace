import { spawn } from 'node:child_process';
import { homedir } from 'node:os';

/**
 * Git CLI 的唯一调用入口。
 *
 * 只读切片的两条硬约束都在这里落地：
 * - 参数一律走参数数组，永不拼接 shell 字符串；
 * - 环境从零构造，不继承 `process.env`，避免 `GIT_DIR`、`GIT_WORK_TREE`、
 *   `GIT_INDEX_FILE`、`GIT_CONFIG_*` 等变量把操作重定向到别的仓库或注入配置。
 */

/** 单次 Git 调用默认超时；读操作必须在有限时间内返回。 */
export const DEFAULT_GIT_TIMEOUT_MS = 10_000;
/** 单次 Git 调用默认输出上限；超出即截断并终止进程。 */
export const DEFAULT_GIT_MAX_BYTES = 2 * 1024 * 1024;

/** 本机没有可用的 git 可执行文件。 */
export class GitUnavailableError extends Error {
  readonly code = 'GIT_UNAVAILABLE';

  constructor() {
    super('Git executable is not available');
    this.name = 'GitUnavailableError';
  }
}

export type GitRunInput = {
  /** 子进程工作目录；调用方负责保证它已授权且规范化。 */
  cwd: string;
  /** 子命令与参数，逐项传入。 */
  args: readonly string[];
  timeoutMs?: number;
  maxBytes?: number;
  /** 仅测试使用：替换 git 可执行文件；生产路径始终使用 `git`。 */
  executable?: string;
  /**
   * 已打开的目录描述符，作为子进程固定 fd 3 传入。
   *
   * 唯一用途是让 git 通过 `/proc/self/fd/3`（或 `/dev/fd/3`）访问一个
   * **调用方已校验并持有**的目录，从而不受该目录路径事后被换成符号链接的影响。
   * 只传递描述符，不关闭、不改变其状态；生命周期归调用方。
   *
   * 不开放任意 stdio 或环境注入：除 0/1/2 之外，子进程只会多出这一个描述符。
   */
  directoryFd?: number;
};

export type GitRunResult = {
  /** 退出码；被信号终止（超时/截断）时为 null。 */
  code: number | null;
  stdout: string;
  /** 输出达到上限被截断。 */
  truncated: boolean;
  /** 超时被终止。 */
  timedOut: boolean;
};

/**
 * 构造子进程环境。
 *
 * 白名单只有 PATH、HOME、LANG 与三个固定的 Git 开关：
 * - `GIT_CONFIG_NOSYSTEM` 跳过系统级配置；
 * - `GIT_TERMINAL_PROMPT=0` 避免任何交互式等待；
 * - `GIT_OPTIONAL_LOCKS=0` 让 status 等读操作不刷新索引，读路径不写工作区。
 */
export function buildGitEnv(): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    HOME: homedir(),
    LANG: process.env.LANG ?? 'C.UTF-8',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
  };
}

/**
 * 执行一次 Git 调用并返回有界结果。
 *
 * stderr 只丢弃不回传：其中可能含本机绝对路径，错误信息由调用方按退出码归类。
 * 输出超限或超时都会终止子进程，调用方据 `truncated`/`timedOut` 决定响应语义。
 */
export function runGit(input: GitRunInput): Promise<GitRunResult> {
  const maxBytes = input.maxBytes ?? DEFAULT_GIT_MAX_BYTES;
  const timeoutMs = input.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;

  return new Promise<GitRunResult>((resolve, reject) => {
    // detached 让子进程成为独立进程组组长，超时或截断时可以连同它派生的子进程一起杀掉；
    // 否则 git 的孙进程会继续占着 stdout 管道，close 事件迟迟不触发。
    const child = spawn(input.executable ?? 'git', ['--no-pager', ...input.args], {
      cwd: input.cwd,
      env: buildGitEnv(),
      // 未传 directoryFd 时保持原样；传入时它固定占据子进程 fd 3。
      stdio: input.directoryFd === undefined
        ? ['ignore', 'pipe', 'pipe']
        : ['ignore', 'pipe', 'pipe', input.directoryFd],
      detached: true,
    });

    const chunks: Buffer[] = [];
    let bytes = 0;
    let truncated = false;
    let timedOut = false;
    let settled = false;

    const finish = (): void => {
      settled = true;
      clearTimeout(timer);
    };

    /** 终止整个进程组；组不存在（已退出或平台不支持）时退回单进程终止。 */
    const terminate = (): void => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
    };

    const timer = setTimeout(() => {
      timedOut = true;
      terminate();
    }, timeoutMs);

    child.stderr?.resume();
    child.stdout?.on('data', (chunk: Buffer) => {
      if (truncated) return;
      const remaining = maxBytes - bytes;
      if (chunk.length >= remaining) {
        if (remaining > 0) chunks.push(chunk.subarray(0, remaining));
        bytes = maxBytes;
        truncated = true;
        terminate();
        return;
      }
      chunks.push(chunk);
      bytes += chunk.length;
    });

    child.on('error', (error) => {
      if (settled) return;
      finish();
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') reject(new GitUnavailableError());
      else reject(error);
    });

    child.on('close', (code) => {
      if (settled) return;
      finish();
      resolve({ code, stdout: Buffer.concat(chunks).toString('utf8'), truncated, timedOut });
    });
  });
}
