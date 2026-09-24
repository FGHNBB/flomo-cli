import { afterEach, describe, expect, it, vi } from 'vitest';
import { printContentEnvelope, printResult, toNoteOutput } from '../src/cli/envelope';
import { printResult as printCliResult } from '../src/cli/output';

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

describe('printContentEnvelope（--content-only 也套信封）', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('多条正文以空行分隔放进 result.text', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    printContentEnvelope('list', [{ content: '甲' }, { content: '乙' }], { raw: false });

    const payload = JSON.parse(String(log.mock.calls[0]?.[0]));
    expect(payload).toMatchObject({
      ok: true,
      command: 'list',
      result: { text: '甲\n\n乙' },
    });
    expect(payload.meta).toMatchObject({ count: 2, raw: false });
  });

  it('没有内容时 text 为空串、count 仍为 0', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    printContentEnvelope('search', []);

    const payload = JSON.parse(String(log.mock.calls[0]?.[0]));
    expect(payload.result.text).toBe('');
    expect(payload.meta.count).toBe(0);
  });
});

describe('printResult（stdout 恒为 JSON，人类可读文本走 stderr）', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('默认只输出 JSON 信封，不写 stderr', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

    printCliResult('doctor', { ok: true }, ['人类可读结果'], false);

    const payload = JSON.parse(String(log.mock.calls[0]?.[0]));
    expect(payload).toMatchObject({ ok: true, command: 'doctor', result: { ok: true } });
    expect(err).not.toHaveBeenCalled();
  });

  it('--human 时 JSON 仍在 stdout，人类可读文本写 stderr', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

    printCliResult('doctor', { ok: true }, ['✔ auth: env:FLOMO_TOKEN'], true);

    expect(JSON.parse(String(log.mock.calls[0]?.[0])).command).toBe('doctor');
    expect(err).toHaveBeenCalledWith('✔ auth: env:FLOMO_TOKEN\n');
  });
});
