import type { FlatTag } from '../core/tags.js';
import { printEnvelope } from './envelope.js';

/**
 * 所有命令的统一输出出口。
 *
 * - **stdout 恒为一份 JSON 信封** `{ ok, command, result, meta }`，无论是否传 `--json`
 * - `--human` 时把人类可读文本**额外**写到 stderr，stdout 不受影响
 *
 * 这样 MCP / agent 侧无论怎么拼命令，stdout 都是可解析的 JSON。
 */
export function printResult(
  command: string,
  result: unknown,
  humanLines: string[],
  humanMode: boolean,
  meta: Record<string, unknown> = {},
): void {
  printEnvelope(command, result, meta);
  if (humanMode && humanLines.length > 0) {
    process.stderr.write(`${humanLines.join('\n')}\n`);
  }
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
