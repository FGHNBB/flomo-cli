import { describe, expect, it } from 'vitest';
import {
  DEFAULT_LIST_COUNT,
  collectIds,
  parseListCount,
  requireIds,
  resolveWriteInput,
} from '../src/cli/memo-args';

describe('parseListCount', () => {
  it('缺省时为 50', () => {
    expect(parseListCount()).toBe(DEFAULT_LIST_COUNT);
    expect(DEFAULT_LIST_COUNT).toBe(50);
  });

  it('位置参数传数字', () => {
    expect(parseListCount('120')).toBe(120);
  });

  it('all 与 * 都表示全部', () => {
    expect(parseListCount('all')).toBe('all');
    expect(parseListCount('ALL')).toBe('all');
    expect(parseListCount('*')).toBe('all');
  });

  it('--list 优先于位置参数', () => {
    expect(parseListCount('10', 'all')).toBe('all');
    expect(parseListCount('10', '3')).toBe(3);
  });

  it('非法值抛用法错误', () => {
    expect(() => parseListCount('abc')).toThrowError(/正整数或 all/);
    expect(() => parseListCount('0')).toThrowError(/正整数或 all/);
    expect(() => parseListCount('-3')).toThrowError(/正整数或 all/);
  });
});

describe('collectIds', () => {
  it('支持逗号分隔与累积', () => {
    expect(collectIds('a,b', ['c'])).toEqual(['c', 'a', 'b']);
    expect(collectIds(' a , b ')).toEqual(['a', 'b']);
  });
});

describe('resolveWriteInput', () => {
  it('--id + --context：追加到指定笔记', () => {
    expect(resolveWriteInput([], { id: ['a'], context: '内容' })).toEqual({ ids: ['a'], context: '内容' });
  });

  it('多个 --id 去重后批量写入', () => {
    expect(resolveWriteInput([], { id: ['a', 'b', 'a'], context: 'x' })).toEqual({
      ids: ['a', 'b'],
      context: 'x',
    });
  });

  it('无 ID 只有 context：新建（ids 为空）', () => {
    expect(resolveWriteInput([], { context: '新建内容' })).toEqual({ ids: [], context: '新建内容' });
  });

  it('位置参数单个内容且无 ID：视为新建', () => {
    expect(resolveWriteInput(['新建内容'], {})).toEqual({ ids: [], context: '新建内容' });
  });

  it('位置参数单个内容 + --id：视为追加内容', () => {
    expect(resolveWriteInput(['内容'], { id: ['a'] })).toEqual({ ids: ['a'], context: '内容' });
  });

  it('兼容写法：最后一个位置参数是内容，其余是 ID', () => {
    expect(resolveWriteInput(['a', 'b', '内容'], {})).toEqual({ ids: ['a', 'b'], context: '内容' });
  });

  it('--context 给出时，位置参数全部视为 ID', () => {
    expect(resolveWriteInput(['a', 'b'], { id: ['c'], context: '内容' })).toEqual({
      ids: ['c', 'a', 'b'],
      context: '内容',
    });
  });

  it('只传 ID 没有内容 → 报错', () => {
    expect(() => resolveWriteInput([], { id: ['a'] })).toThrowError(/只传入了笔记 ID 而没有内容/);
  });

  it('两个位置参数且无 --context：最后一个视为内容', () => {
    expect(resolveWriteInput(['a', 'b'], { context: undefined })).toEqual({
      ids: ['a'],
      context: 'b',
    });
  });

  it('什么参数都没有 → 报错', () => {
    expect(() => resolveWriteInput([], {})).toThrowError(/缺少内容/);
  });
});

describe('requireIds', () => {
  it('过滤空白项', () => {
    expect(requireIds([' a ', '', '  ', 'b'], 'get')).toEqual(['a', 'b']);
  });

  it('全部为空时抛错', () => {
    expect(() => requireIds([' ', ''], 'get')).toThrowError(/至少一个参数/);
  });
});
