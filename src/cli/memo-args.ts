import { FlomoError } from '../core/errors.js';

export const DEFAULT_LIST_COUNT = 50;

/** list 条数：默认 50；接受数字或 all（`--list` 与位置参数等价）。 */
export function parseListCount(positional?: string, option?: string): number | 'all' {
  const raw = (option ?? positional ?? '').trim().toLowerCase();
  if (raw === '') return DEFAULT_LIST_COUNT;
  if (raw === 'all' || raw === '*') return 'all';
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new FlomoError('USAGE', `列表条数需要是正整数或 all，收到：${option ?? positional}`);
  }
  return parsed;
}

export function requireIds(values: string[], command: string): string[] {
  const cleaned = values.map((value) => value.trim()).filter((value) => value.length > 0);
  if (cleaned.length === 0) {
    throw new FlomoError('USAGE', `${command} 需要至少一个参数`);
  }
  return cleaned;
}

/** `--id` 支持重复传入与逗号分隔。 */
export function collectIds(value: string, previous: string[] = []): string[] {
  const parts = value
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  return [...previous, ...parts];
}

export interface WriteInput {
  /** 空数组表示新建笔记 */
  ids: string[];
  context: string;
}

/**
 * 解析 write 的输入，规则：
 * - `--context` 给出时，位置参数全部视为 ID
 * - 否则位置参数沿用兼容写法：最后一个视为内容，其余视为 ID
 * - 只有一个位置参数且未提供 `--id` 时，视为"无 ID + 内容" → 新建笔记
 * - 有 ID 却没有内容 → 报错
 */
export function resolveWriteInput(
  positionals: string[],
  options: { id?: string[] | undefined; context?: string | undefined } = {},
): WriteInput {
  const ids = [...(options.id ?? [])];
  let context = options.context;

  if (positionals.length > 0) {
    if (context !== undefined) {
      ids.push(...positionals);
    } else if (positionals.length === 1 && ids.length > 0) {
      context = positionals[0];
    } else if (positionals.length === 1) {
      // 只给内容、没给 ID → 新建
      context = positionals[0];
    } else {
      context = positionals[positionals.length - 1];
      ids.push(...positionals.slice(0, -1));
    }
  }

  const uniqueIds = [...new Set(ids.map((id) => id.trim()).filter((id) => id.length > 0))];

  if (context === undefined) {
    throw new FlomoError(
      'USAGE',
      uniqueIds.length > 0
        ? '只传入了笔记 ID 而没有内容：追加/替换需要 --context'
        : '缺少内容：请用 --context "<内容>" 指定（无 ID 时将新建笔记）',
    );
  }

  return { ids: uniqueIds, context };
}
