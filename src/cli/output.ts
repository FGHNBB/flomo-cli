import type { FlatTag } from '../core/tags.js';
import { printEnvelope } from './envelope.js';

/**
 * 统一的成功输出：--json 时走 { ok, command, result, meta } 信封，否则走人类可读输出。
 * 笔记类命令恒为 JSON，不经过这里。
 */
export function printOk(
  command: string,
  result: unknown,
  json: boolean,
  human: () => void,
  meta: Record<string, unknown> = {},
): void {
  if (json) {
    printEnvelope(command, result, meta);
    return;
  }
  human();
}

export function renderTags(tags: FlatTag[]): string {
  if (tags.length === 0) return '（没有标签）';
  return tags
    .map((tag) => {
      const indent = '  '.repeat(tag.depth);
      const count = tag.memoCount === undefined ? '' : ` (${tag.memoCount})`;
      return `${indent}${tag.name}${count}`;
    })
    .join('\n');
}
