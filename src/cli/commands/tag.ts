import { Command } from 'commander';
import { listTagsWithFallback } from '../../core/tags.js';
import { printOk, renderTags } from '../output.js';
import { commandLabel, runAction, withClient } from '../runtime.js';

export function registerTagCommands(program: Command): void {
  const tag = program.command('tag').description('标签查询');

  tag
    .command('list')
    .description('列出全部标签')
    .action(async (_options: unknown, cmd: Command) =>
      runAction(cmd, async (globals) => {
        const { client } = await withClient(globals);
        const result = await listTagsWithFallback(client);
        printOk(
          commandLabel(cmd),
          { source: result.source, count: result.tags.length, tags: result.tags },
          Boolean(globals.json),
          () => {
            const fallbackNote = result.source === 'memos' ? '（tag/tree 为空，按笔记内容统计）' : '';
            console.log(`共 ${result.tags.length} 个标签${fallbackNote}：`);
            console.log(renderTags(result.tags));
          },
        );
      }),
    );

  tag
    .command('get <name>')
    .description('查看指定标签（名称可不带 # 前缀）')
    .action(async (name: string, _options: unknown, cmd: Command) =>
      runAction(cmd, async (globals) => {
        const { client } = await withClient(globals);
        const result = await listTagsWithFallback(client);
        const needle = name.replace(/^#/, '').toLowerCase();
        const found = result.tags.find((tag) => tag.name.toLowerCase() === needle) ?? null;
        printOk(commandLabel(cmd), { name, source: result.source, found }, Boolean(globals.json), () => {
          if (!found) {
            console.log(`未找到标签：${name}`);
            return;
          }
          console.log(`${'  '.repeat(found.depth)}${found.name}${found.memoCount === undefined ? '' : ` (${found.memoCount})`}`);
        });
      }),
    );
}
