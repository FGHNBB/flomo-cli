import type { FlomoError } from '../core/errors.js';
import {
  contentToPlainText,
  effectiveTags,
  memoContent,
  memoCreatedAt,
  memoSlug,
  memoUpdatedAt,
  type FlomoMemo,
} from '../core/memos.js';

/** 对外输出的笔记结构：默认 content 为去壳后的正文，--raw 时为原始 HTML。 */
export interface NoteOutput {
  id: string;
  created_at: string;
  updated_at: string;
  tags: string[];
  content: string;
  source?: string;
}

export function toNoteOutput(memo: FlomoMemo, options: { raw?: boolean } = {}): NoteOutput {
  const note: NoteOutput = {
    id: memoSlug(memo),
    created_at: memoCreatedAt(memo),
    updated_at: memoUpdatedAt(memo),
    tags: effectiveTags(memo),
    content: options.raw === true ? memoContent(memo) : contentToPlainText(memoContent(memo)),
  };
  const source = memo.source;
  if (typeof source === 'string' && source.length > 0) note.source = source;
  return note;
}

/** 成功信封：{ ok, command, result, meta } */
export function printEnvelope(
  command: string,
  result: unknown,
  meta: Record<string, unknown> = {},
): void {
  console.log(JSON.stringify({ ok: true, command, result, meta }, null, 2));
}

/** 失败信封：结构一致，result 恒为 null。 */
export function printErrorEnvelope(
  command: string,
  error: FlomoError,
  meta: Record<string, unknown> = {},
): void {
  console.log(
    JSON.stringify(
      {
        ok: false,
        command,
        result: null,
        ...(Object.keys(meta).length > 0 ? { meta } : {}),
        error: {
          kind: error.kind,
          message: error.message,
          details: error.details ?? null,
        },
      },
      null,
      2,
    ),
  );
}

/**
 * --content-only：仍然套信封，只是把"纯正文"放进 result.text
 * （多条之间空行分隔），这样 stdout 始终可被 JSON 解析。
 */
export function printContentEnvelope(
  command: string,
  items: { content: string }[],
  meta: Record<string, unknown> = {},
): void {
  const text = items
    .map((item) => item.content)
    .filter((value) => value.length > 0)
    .join('\n\n');
  printEnvelope(command, { text }, { count: items.length, ...meta });
}

/** 内部过程只写 stderr，保证 stdout 始终是可解析的 JSON。 */
export function makeLogger(visible: boolean): (message: string) => void {
  return (message: string) => {
    if (visible) console.error(`· ${message}`);
  };
}
