import { Command } from 'commander';
import { listTagsWithFallback } from '../../core/tags.js';
import { printResult, renderTags } from '../output.js';
import { commandLabel, humanMode, runAction, withClient } from '../runtime.js';

export function registerTagCommands(program: Command): void {
  const tag = program
    .command('tag')
    .description('标签查询（只读）')
    .addHelpText(
      'after',
      [
        '',
        '说明：',
        '  flomo 服务端的标签表（/tag/tree）在账号尚无标签数据时会返回空数组，',
        '  此时本命令回退为扫描笔记正文里的 #标签 统计，并用 result.source 标明来源：',
        '    "tag-tree" = 来自服务端标签表；"memos" = 回退按笔记内容统计。',
        '',
        '示例：',
        '  flomo tag list',
        '  flomo --human tag list      # 额外在 stderr 打印人类可读列表',
        '  flomo tag get 读书',
      ].join('\n'),
    );

  tag
    .command('list')
    .description('列出全部标签（result: { source, count, tags[] }）')
    .action(async (_options: unknown, cmd: Command) =>
      runAction(cmd, async (globals) => {
        const { client } = await withClient(globals);
        const result = await listTagsWithFallback(client);
        const fallbackNote = result.source === 'memos' ? '（tag/tree 为空，按笔记内容统计）' : '';
        printResult(
          commandLabel(cmd),
          { source: result.source, count: result.tags.length, tags: result.tags },
          [`共 ${result.tags.length} 个标签${fallbackNote}：`, renderTags(result.tags)],
          humanMode(globals),
        );
      }),
    );

  tag
    .command('get <name>')
    .description('查看指定标签，名称可不带 # 前缀；查不到不算错误（result.found 为 null）')
    .action(async (name: string, _options: unknown, cmd: Command) =>
      runAction(cmd, async (globals) => {
        const { client } = await withClient(globals);
        const result = await listTagsWithFallback(client);
        const needle = name.replace(/^#/, '').toLowerCase();
        const found = result.tags.find((item) => item.name.toLowerCase() === needle) ?? null;
        const humanLines = found
          ? [
              `${'  '.repeat(found.depth)}${found.name}${
                found.memoCount === undefined ? '' : ` (${found.memoCount})`
              }`,
            ]
          : [`未找到标签：${name}`];
        printResult(
          commandLabel(cmd),
          { name, source: result.source, found },
          humanLines,
          humanMode(globals),
        );
      }),
    );
}
