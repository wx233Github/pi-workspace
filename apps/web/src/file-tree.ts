/**
 * 文件面板的纯数据层（无 DOM、无 React）。
 *
 * 只做路径换算与展示分级：拼接/拆分工作区相对路径、目录优先排序、文件大小文案。
 * 路径一律以 `/` 分隔且不以 `/` 开头，与服务端 `WorkspaceFilePathSchema` 的口径一致。
 */

/** 拼接父路径与单层条目名；父路径为空表示工作区根。 */
export function joinPath(parent: string, name: string): string {
  return parent.length === 0 ? name : `${parent}/${name}`;
}

/** 取父目录；根目录的父目录仍是根（`''`）。 */
export function parentPath(path: string): string {
  const index = path.lastIndexOf('/');
  return index <= 0 ? '' : path.slice(0, index);
}

/** 取最后一段名称；根目录返回空串。 */
export function baseName(path: string): string {
  if (path.length === 0) return '';
  return path.slice(path.lastIndexOf('/') + 1);
}

/** 面包屑分段：根用空串表示，其余按层级累积。 */
export function breadcrumbs(path: string): { label: string; path: string }[] {
  const segments = path.length === 0 ? [] : path.split('/');
  const crumbs: { label: string; path: string }[] = [{ label: '工作区', path: '' }];
  let accumulated = '';
  for (const segment of segments) {
    accumulated = joinPath(accumulated, segment);
    crumbs.push({ label: segment, path: accumulated });
  }
  return crumbs;
}

/** 目录在前、名称升序；与服务端列举的排序保持同一口径，避免前后两次顺序跳动。 */
export function sortEntries<T extends { name: string; kind: string }>(entries: readonly T[]): T[] {
  return [...entries].sort((left, right) => {
    const leftDir = left.kind === 'directory' ? 0 : 1;
    const rightDir = right.kind === 'directory' ? 0 : 1;
    if (leftDir !== rightDir) return leftDir - rightDir;
    return left.name < right.name ? -1 : left.name > right.name ? 1 : 0;
  });
}

/** 字节数的人类可读文案；目录与未知大小返回空串，由调用方决定是否显示。 */
export function formatSize(size: number | null): string {
  if (size === null) return '';
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KiB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MiB`;
}

/** 条目类型的中文说明，供无障碍名称与提示使用。 */
export function kindLabel(kind: string): string {
  switch (kind) {
    case 'directory':
      return '目录';
    case 'symlink':
      return '链接';
    case 'file':
      return '文件';
    default:
      return '特殊文件';
  }
}

/** 搜索结果的分级文案：说明为什么结果不完整，而不是只给一个 truncated 标记。 */
export function searchNote(result: {
  truncated: boolean;
  limitReached: string;
  skippedDirectories: number;
  unreadableDirectories: number;
}): string | null {
  if (!result.truncated && result.skippedDirectories === 0 && result.unreadableDirectories === 0) return null;
  const reasons: string[] = [];
  if (result.limitReached === 'results') reasons.push('命中数量达到上限');
  else if (result.limitReached === 'nodes') reasons.push('扫描节点达到上限');
  else if (result.limitReached === 'time') reasons.push('搜索超时');
  if (result.skippedDirectories > 0) reasons.push(`跳过 ${result.skippedDirectories} 个目录`);
  if (result.unreadableDirectories > 0) reasons.push(`${result.unreadableDirectories} 个目录不可读`);
  return reasons.length > 0 ? `结果不完整：${reasons.join('，')}。` : null;
}
