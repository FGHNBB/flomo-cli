import type { FlomoError } from '../core/errors.js';
import type { FlatTag } from '../core/tags.js';

export function printJson(value: unknown): void {
  console.log(JSON.stringify(value, null, 2));
}

export function printError(error: FlomoError, json: boolean): void {
  if (json) {
    printJson({
      ok: false,
      error: {
        kind: error.kind,
        message: error.message,
        details: error.details ?? null,
      },
    });
    return;
  }
  console.error(`✖ ${error.message}`);
}

export function printOk(data: unknown, json: boolean, human: () => void): void {
  if (json) {
    printJson({ ok: true, data });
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
