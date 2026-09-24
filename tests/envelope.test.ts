import { afterEach, describe, expect, it, vi } from 'vitest';
import { printContents, toNoteOutput } from '../src/cli/envelope';

const MEMO = {
  slug: 'MjU4MTA0MjM0',
  content: '<p>正文第一段</p><p>正文第二段</p>',
  created_at: '2026-09-24 14:00:37',
  updated_at: '2026-09-24 14:03:00',
  tags: ['flomo-cli'],
};

describe('toNoteOutput', () => {
  it('默认对 HTML 去壳', () => {
    expect(toNoteOutput(MEMO)).toEqual({
      id: 'MjU4MTA0MjM0',
      created_at: '2026-09-24 14:00:37',
      updated_at: '2026-09-24 14:03:00',
      tags: ['flomo-cli'],
      content: '正文第一段\n正文第二段',
    });
  });

  it('--raw 时原样输出 HTML', () => {
    expect(toNoteOutput(MEMO, { raw: true }).content).toBe(MEMO.content);
  });

  it('没有 source 时不输出该字段，有则保留', () => {
    expect(toNoteOutput(MEMO)).not.toHaveProperty('source');
    expect(toNoteOutput({ ...MEMO, source: 'android' }).source).toBe('android');
  });

  it('缺少字段时给出空值而不是抛错', () => {
    expect(toNoteOutput({ slug: 'x' })).toMatchObject({
      id: 'x',
      created_at: '',
      updated_at: '',
      tags: [],
      content: '',
    });
  });
});

describe('printContents', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('多条之间用空行分隔', () => {
    const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    printContents([{ content: '甲' }, { content: '乙' }]);
    expect(write).toHaveBeenCalledWith('甲\n\n乙\n');
  });

  it('空内容时不输出任何字符', () => {
    const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    printContents([{ content: '' }]);
    expect(write).toHaveBeenCalledWith('');
  });
});
