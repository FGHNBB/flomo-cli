import { Command } from 'commander';
import { createClient, type FlomoClient } from '../../core/client.js';
import { FlomoError, toFlomoError, type FlomoErrorKind } from '../../core/errors.js';
import {
  appendToContent,
  batchDeleteMemos,
  contentToPlainText,
  createMemo,
  deleteMemo,
  getMemo,
  listMemos,
  memoContent,
  memoSlug,
  updateMemo,
} from '../../core/memos.js';
import { resolveDataDir } from '../../core/paths.js';
import {
  makeLogger,
  printContentEnvelope,
  printEnvelope,
  printErrorEnvelope,
  toNoteOutput,
  type NoteOutput,
} from '../envelope.js';
import {
  DEFAULT_LIST_COUNT,
  collectIds,
  parseListCount,
  requireIds,
  resolveWriteInput,
} from '../memo-args.js';
import { readStdinUntilEnd } from '../runtime.js';
import { stdinEndHint } from '../../core/platform.js';

interface CommonFlags {
  raw?: boolean;
  contentOnly?: boolean;
  dryRun?: boolean;
  visible?: boolean;
}

interface ResolvedFlags {
  raw: boolean;
  contentOnly: boolean;
  dryRun: boolean;
  visible: boolean;
}

interface Context {
  client: FlomoClient;
  dataDir: string;
  flags: ResolvedFlags;
  log: (message: string) => void;
}

interface Failure {
  id: string | null;
  message: string;
  kind?: FlomoErrorKind;
}

function addContentOptions(command: Command): Command {
  return command
    .option('--raw', '输出服务端原始 HTML 内容，不做任何修改')
    .option('--content-only', '只输出正文：正文放在 result.text（仍是 JSON 信封）');
}

function addDebugOptions(command: Command): Command {
  return command
    .option('--dry-run', '只输出内部请求计划，不发起请求或写操作')
    .option('--visible', '把内部处理过程打印到 stderr');
}

async function run(
  command: string,
  cmd: Command,
  flags: CommonFlags,
  action: (context: Context) => Promise<void>,
): Promise<void> {
  const globals = cmd.optsWithGlobals() as { dataDir?: string };
  const resolved: ResolvedFlags = {
    raw: flags.raw === true,
    contentOnly: flags.contentOnly === true,
    dryRun: flags.dryRun === true,
    visible: flags.visible === true,
  };
  const log = makeLogger(resolved.visible);

  try {
    const dataDir = resolveDataDir(globals.dataDir);
    const { client, warnings } = await createClient({
      dataDir,
      onWarn: (message) => console.error(`! ${message}`),
      // dry-run 承诺"不发起请求"，因此不做联网校验
      verifyAuth: !resolved.dryRun,
    });
    for (const warning of warnings) console.error(`! ${warning}`);
    log(`数据目录：${dataDir}`);
    await action({ client, dataDir, flags: resolved, log });
  } catch (error) {
    const flomoError = toFlomoError(error);
    printErrorEnvelope(command, flomoError);
    process.exitCode = flomoError.exitCode;
  }
}

function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 回读校验：写入内容与回读内容都去壳后比较（容忍换行/空白规整差异）。 */
function isSameContent(sent: string, stored: string): boolean {
  return contentToPlainText(sent) === contentToPlainText(stored);
}

/**
 * 批量命令收尾：
 * - 全部失败 → 错误信封 + 退出码 1
 * - 部分失败 → 成功信封（failures 记录在 meta）+ 退出码 1
 * - 全部成功 → 成功信封 + 退出码 0
 */
function finishBatch(
  command: string,
  targets: string[],
  succeeded: number,
  failures: Failure[],
  printSuccess: () => void,
  extraMeta: Record<string, unknown> = {},
): void {
  if (failures.length === 0) {
    printSuccess();
    return;
  }

  if (succeeded === 0) {
    printErrorEnvelope(
      command,
      new FlomoError('API', `全部 ${failures.length} 项处理失败：${failures[0]!.message}`, {
        details: { failures },
      }),
      { requested: targets, failures, ...extraMeta },
    );
    process.exitCode = 1;
    return;
  }

  printSuccess();
  process.exitCode = 1;
}

/** 这里只定义命令；实际挂载到 flomo 根命令，见文件末尾 registerMemoCommands。 */
const program = new Command();

/* ---------------------------------------------------------------- list */

interface ListOptions extends CommonFlags {
  list?: string;
  tag?: string;
}

addDebugOptions(
  addContentOptions(
    program
      .command('list [count]')
      .description(`列出笔记（默认最近 ${DEFAULT_LIST_COUNT} 条；count 可传数字或 all）`)
      .addHelpText(
        'after',
        [
          '',
          '结果结构：',
          '  result[]  每条：{ id, created_at, updated_at, tags[], content, source? }',
          '  meta      { requested, count, tag, raw }',
          '',
          '说明：',
          '  默认对 HTML 去壳，content 是纯正文；--raw 保留服务端原始 HTML。',
          '  基于服务端 /memo/updated/ 逐页同步；标签过滤在本地完成，含子标签',
          '  （--tag 读书 也会匹配 读书/小说）。已删除的墓碑记录会被过滤掉。',
          '',
          '示例：',
          '  flomo list                     # 最近 50 条',
          '  flomo list 200                 # 最近 200 条',
          '  flomo list all                 # 全部（逐页拉取，笔记多时较慢）',
          '  flomo list --list all          # 等价写法',
          '  flomo list --tag 读书 --raw',
          '  flomo list 5 --content-only    # 只要正文（读 result.text）',
          '  flomo list --dry-run           # 只看内部请求计划（含签名参数）',
        ].join('\n'),
      )
      .option('--list <count|all>', '显式指定条数或 all，等价于位置参数')
      .option('--tag <tag>', '只列出带该标签的笔记'),
  ),
).action(async (count: string | undefined, options: ListOptions, cmd: Command) =>
  run('list', cmd, options, async ({ client, flags, log }) => {
    const requested = parseListCount(count, options.list);
    const all = requested === 'all';

    if (flags.dryRun) {
      const plan = client.plan('GET', '/memo/updated/', {
        params: { limit: 200, latest_updated_at: 0, tz: client.timezone },
      });
      printEnvelope('list', null, {
        dryRun: true,
        requested: all ? 'all' : requested,
        tag: options.tag ?? null,
        plan: [{ method: plan.method, url: plan.url }],
      });
      return;
    }

    log(all ? '拉取全部笔记' : `拉取最近 ${requested} 条`);
    const memos = await listMemos(client, {
      tag: options.tag,
      ...(all ? {} : { limit: requested }),
      onProgress: (info) => log(`第 ${info.page} 页：累计 ${info.fetched} 条`),
    });
    const notes = memos.map((memo) => toNoteOutput(memo, { raw: flags.raw }));
    log(`返回 ${notes.length} 条`);

    if (flags.contentOnly) {
      printContentEnvelope('list', notes, {
        requested: all ? 'all' : requested,
        tag: options.tag ?? null,
        raw: flags.raw,
      });
      return;
    }
    printEnvelope('list', notes, {
      requested: all ? 'all' : requested,
      count: notes.length,
      tag: options.tag ?? null,
      raw: flags.raw,
    });
  }),
);

/* ----------------------------------------------------------------- get */

addDebugOptions(
  addContentOptions(
    program
      .command('get <ids...>')
      .description('按笔记 ID 精确获取内容（支持多个 ID）')
      .addHelpText(
        'after',
        [
          '',
          '结果结构：',
          '  result[]  笔记对象数组，顺序与入参一致；全部失败时 result 为 null 且 ok=false',
          '  meta      { requested[], count, failures[], raw }',
          '',
          '说明：',
          '  笔记不存在或已删除（服务端 code -1）会记入 meta.failures：',
          '  部分失败 → ok=true + 退出码 1；全部失败 → ok=false + 退出码 1。',
          '',
          '示例：',
          '  flomo get MjU4MTA0MjM0',
          '  flomo get <id1> <id2>                 # 批量',
          '  flomo get <id> --raw                  # 原始 HTML',
          '  flomo get <id> --content-only         # 只输出正文',
          '  flomo get <id> --raw --content-only   # 只输出原始内容',
          '  flomo get <id> --dry-run              # 只看请求计划',
        ].join('\n'),
      ),
  ),
).action(async (ids: string[], options: CommonFlags, cmd: Command) =>
  run('get', cmd, options, async ({ client, flags, log }) => {
    const targets = requireIds(ids, 'get');

    if (flags.dryRun) {
      const plans = targets.map((id) => client.plan('GET', `/memo/${encodeURIComponent(id)}`));
      printEnvelope('get', null, {
        dryRun: true,
        ids: targets,
        plan: plans.map((plan) => ({ method: plan.method, url: plan.url })),
      });
      return;
    }

    const notes: NoteOutput[] = [];
    const failures: Failure[] = [];

    for (const id of targets) {
      log(`GET /memo/${id}`);
      try {
        notes.push(toNoteOutput(await getMemo(client, id), { raw: flags.raw }));
      } catch (error) {
        const message = errorMessageOf(error);
        failures.push({ id, message });
        log(`✗ ${id}：${message}`);
      }
    }

    if (flags.contentOnly) {
      printContentEnvelope('get', notes, { requested: targets, raw: flags.raw, failures });
      if (notes.length === 0 && failures.length > 0) process.exitCode = 1;
      return;
    }

    finishBatch('get', targets, notes.length, failures, () => {
      printEnvelope('get', notes, {
        requested: targets,
        count: notes.length,
        failures,
        raw: flags.raw,
      });
    });
  }),
);

/* -------------------------------------------------------------- search */

interface SearchOptions extends CommonFlags {
  tag?: string;
}

addDebugOptions(
  addContentOptions(
    program
      .command('search <keywords...>')
      .description('关键词搜索：内部读取全部笔记后匹配，无命中时 result 为 null')
      .addHelpText(
        'after',
        [
          '',
          '结果结构：',
          '  result[]  命中的笔记数组；无命中时为 null（不是错误，退出码仍为 0）',
          '  meta      { queries[], scanned, count, tag, raw }',
          '',
          '说明：',
          '  flomo 服务端没有搜索接口（网页端用前端索引），本命令会按页拉取全部笔记后',
          '  在本地匹配，因此笔记越多越慢；多个关键词之间是 OR 关系，匹配在去壳后的正文上做。',
          '  默认完全黑箱，只有 --visible 才会打印读取与匹配进度（写 stderr）。',
          '',
          '示例：',
          '  flomo search 你好',
          '  flomo search 摩托车 旅行           # 多关键词 OR',
          '  flomo search 关键词 --tag 读书      # 限定标签范围',
          '  flomo search 关键词 --content-only  # 只输出命中正文',
          '  flomo search 关键词 --visible       # 显示内部进度',
        ].join('\n'),
      )
      .option('--tag <tag>', '只在该标签的笔记里检索'),
  ),
).action(async (keywords: string[], options: SearchOptions, cmd: Command) =>
  run('search', cmd, options, async ({ client, flags, log }) => {
    const queries = requireIds(keywords, 'search');

    if (flags.dryRun) {
      const plan = client.plan('GET', '/memo/updated/', {
        params: { limit: 200, latest_updated_at: 0, tz: client.timezone },
      });
      printEnvelope('search', null, {
        dryRun: true,
        queries,
        tag: options.tag ?? null,
        plan: [{ method: plan.method, url: plan.url }],
      });
      return;
    }

    log(`关键词：${queries.join('、')}`);
    const memos = await listMemos(client, {
      tag: options.tag,
      onProgress: (info) => log(`第 ${info.page} 页：累计 ${info.fetched} 条`),
    });
    log(`已读取 ${memos.length} 条笔记，开始匹配`);

    const lowered = queries.map((query) => query.toLowerCase());
    const matched = memos.filter((memo) => {
      const text = contentToPlainText(memoContent(memo)).toLowerCase();
      return lowered.some((query) => text.includes(query));
    });
    const notes = matched.map((memo) => toNoteOutput(memo, { raw: flags.raw }));
    log(`命中 ${notes.length} 条`);

    if (flags.contentOnly) {
      printContentEnvelope('search', notes, {
        queries,
        scanned: memos.length,
        tag: options.tag ?? null,
        raw: flags.raw,
      });
      return;
    }
    printEnvelope('search', notes.length > 0 ? notes : null, {
      queries,
      scanned: memos.length,
      count: notes.length,
      tag: options.tag ?? null,
      raw: flags.raw,
    });
  }),
);

/* --------------------------------------------------------------- write */

interface WriteOptions extends CommonFlags {
  id?: string[];
  context?: string;
  replace?: boolean;
}

type WriteAction = 'create' | 'append' | 'replace';

addDebugOptions(
  addContentOptions(
    program
      .command('write [positionals...]')
      .description('写入笔记：不带 ID 时新建，带 ID 时追加（--replace 整体替换）')
      .addHelpText(
        'after',
        [
          '',
          '输入规则：',
          '  --id      可重复传入或用逗号分隔（--id a,b）；**不传 ID 就是新建笔记**',
          '  --context 写入内容，传 - 表示从标准输入读（交互式终端粘贴后回车即可）',
          '  位置参数写法同样兼容：write <id> "内容"、write "内容"（新建）、write a b "内容"',
          '  只给 ID 不给内容 → 用法错误（退出码 2），不会静默什么都不做',
          '',
          '写入后一律回读校验（重新 GET 并比对去壳后的正文）：',
          '  result[]  每项：{ id, created_at, updated_at, tags[], content, action, verified }',
          '            action ∈ create | append | replace；新建时 meta.createdIds 给出新笔记 ID',
          '  回读不一致会记入 meta.failures 并让退出码为 1（注意：此时内容通常已经写入）',
          '',
          '示例：',
          '  flomo write --context "今天读完了《禅与摩托车维修艺术》 #读书"   # 新建',
          '  flomo write --id <id> --context "追加一行"',
          '  flomo write --id a,b --context "批量追加"',
          '  flomo write --id <id> --context "整体替换" --replace',
          '  flomo write --id <id> --context - < note.md                     # 从 stdin 读内容',
          '  flomo write --dry-run --context "先看看会写成什么"',
        ].join('\n'),
      )
      .option('--id <id>', '笔记 ID，可重复传入或用逗号分隔', collectIds)
      .option('--context <text>', '要写入的内容；传 - 表示从 stdin 读取')
      .option('--replace', '用输入内容整体替换笔记（需配合 --id）'),
  ),
).action(async (positionals: string[], options: WriteOptions, cmd: Command) =>
  run('write', cmd, options, async ({ client, flags, log }) => {
    const { ids, context } = resolveWriteInput(positionals, options);
    const payload =
      context === '-'
        ? await readStdinUntilEnd({ hint: `等待输入：粘贴内容后按 ${stdinEndHint()} 结束` })
        : context;
    if (payload.length === 0) throw new FlomoError('USAGE', '写入内容不能为空');
    if (options.replace === true && ids.length === 0) {
      throw new FlomoError('USAGE', '--replace 需要配合 --id 使用（新建笔记没有可替换的内容）');
    }

    const action: WriteAction =
      ids.length === 0 ? 'create' : options.replace === true ? 'replace' : 'append';

    if (flags.dryRun) {
      const preview: { id: string | null; action: WriteAction; result: string | null; error?: string }[] = [];
      const dryRunFailures: Failure[] = [];

      const recordFailure = (id: string | null, error: unknown): void => {
        const flomoError = toFlomoError(error);
        dryRunFailures.push({ id, message: flomoError.message, kind: flomoError.kind });
        preview.push({ id, action, result: null, error: flomoError.message });
      };

      if (ids.length === 0) {
        preview.push({ id: null, action, result: contentToPlainText(payload) });
      } else {
        for (const id of ids) {
          try {
            // replace 也要读一次，用来确认 ID 真实存在
            const current = await getMemo(client, id);
            const next =
              action === 'replace'
                ? payload
                : appendToContent(memoContent(current), payload);
            preview.push({ id, action, result: contentToPlainText(next) });
          } catch (error) {
            recordFailure(id, error);
          }
        }
      }

      const dryRunMeta = { dryRun: true, action, ids, preview, failures: dryRunFailures };
      if (dryRunFailures.length > 0) {
        printErrorEnvelope(
          'write',
          new FlomoError(
            dryRunFailures[0]!.kind ?? 'API',
            `dry-run 发现 ${dryRunFailures.length} 项无法执行：${dryRunFailures[0]!.message}`,
            { details: { failures: dryRunFailures } },
          ),
          dryRunMeta,
        );
        process.exitCode = 1;
        return;
      }

      printEnvelope('write', null, dryRunMeta);
      return;
    }

    const results: (NoteOutput & { action: WriteAction; verified: boolean })[] = [];
    const failures: Failure[] = [];

    if (ids.length === 0) {
      log('未传入 ID，按新建笔记处理');
      try {
        const created = await createMemo(client, payload);
        const newId = memoSlug(created) || null;
        log(`新建成功：${newId ?? '(服务端未返回 ID)'}，开始回读校验`);
        const reread = newId ? await getMemo(client, newId) : created;
        const verified = isSameContent(payload, memoContent(reread));
        if (verified) {
          log('✓ 回读内容与写入内容一致');
        } else {
          failures.push({ id: newId, message: '回读内容与写入内容不一致' });
          log('✗ 回读内容与写入内容不一致');
        }
        results.push({ ...toNoteOutput(reread, { raw: flags.raw }), action, verified });
      } catch (error) {
        failures.push({ id: null, message: errorMessageOf(error) });
      }
    } else {
      for (const id of ids) {
        log(`写入 ${id}（${action}）`);
        try {
          const next =
            action === 'replace'
              ? payload
              : appendToContent(memoContent(await getMemo(client, id)), payload);
          await updateMemo(client, id, next);
          const reread = await getMemo(client, id);
          const verified = isSameContent(next, memoContent(reread));
          if (verified) {
            log(`✓ ${id} 回读内容一致`);
          } else {
            failures.push({ id, message: '回读内容与写入内容不一致' });
            log(`✗ ${id} 回读内容不一致`);
          }
          results.push({ ...toNoteOutput(reread, { raw: flags.raw }), action, verified });
        } catch (error) {
          const message = errorMessageOf(error);
          failures.push({ id, message });
          log(`✗ ${id}：${message}`);
        }
      }
    }

    const meta: Record<string, unknown> = {
      action,
      requested: ids,
      count: results.length,
      failures,
      raw: flags.raw,
      ...(action === 'create' ? { createdIds: results.map((item) => item.id) } : {}),
    };

    if (flags.contentOnly) {
      printContentEnvelope('write', results, {
        action,
        requested: ids,
        raw: flags.raw,
        failures,
      });
      if (failures.length > 0) process.exitCode = 1;
      return;
    }

    finishBatch(
      'write',
      ids.length === 0 ? ['(new)'] : ids,
      results.length,
      failures,
      () => {
        printEnvelope('write', results, meta);
      },
      { action },
    );
  }),
);

/* -------------------------------------------------------------- delete */

addDebugOptions(
  program
    .command('delete <ids...>')
    .description('删除指定笔记（支持多个 ID）')
    .addHelpText(
      'after',
      [
        '',
        '结果结构：',
        '  result[]  [{ id, deleted: true }]；全部失败时 result 为 null 且 ok=false',
        '  meta      { requested[], count, failures[] }',
        '',
        '说明：',
        '  flomo 是软删除：删除后记录仍以"墓碑"形式留在同步流里，CLI 读取时会过滤，',
        '  所以列表里看不到它。多个 ID 走批量删除接口，任一失败记入 meta.failures 并返回退出码 1。',
        '  --dry-run 只预览将被删除的内容，不会真的删除。',
        '',
        '示例：',
        '  flomo delete MjU4MTA0MjM0',
        '  flomo delete <id1> <id2>          # 批量',
        '  flomo delete <id> --dry-run       # 只预览',
      ].join('\n'),
    ),
).action(async (ids: string[], options: CommonFlags, cmd: Command) =>
  run('delete', cmd, options, async ({ client, flags, log }) => {
    const targets = requireIds(ids, 'delete');

    if (flags.dryRun) {
      const preview: { id: string; content: string | null; error?: string }[] = [];
      const dryRunFailures: Failure[] = [];
      for (const id of targets) {
        try {
          const memo = await getMemo(client, id);
          preview.push({ id, content: contentToPlainText(memoContent(memo)).slice(0, 120) });
        } catch (error) {
          const flomoError = toFlomoError(error);
          dryRunFailures.push({ id, message: flomoError.message, kind: flomoError.kind });
          preview.push({ id, content: null, error: flomoError.message });
        }
      }

      const dryRunMeta = { dryRun: true, ids: targets, preview, failures: dryRunFailures };
      if (dryRunFailures.length > 0) {
        printErrorEnvelope(
          'delete',
          new FlomoError(
            dryRunFailures[0]!.kind ?? 'API',
            `dry-run 发现 ${dryRunFailures.length} 项无法执行：${dryRunFailures[0]!.message}`,
            { details: { failures: dryRunFailures } },
          ),
          dryRunMeta,
        );
        process.exitCode = 1;
        return;
      }

      printEnvelope('delete', null, dryRunMeta);
      return;
    }

    const results: { id: string; deleted: boolean }[] = [];
    const failures: Failure[] = [];

    if (targets.length === 1) {
      const id = targets[0]!;
      log(`删除 ${id}`);
      try {
        await deleteMemo(client, id);
        results.push({ id, deleted: true });
      } catch (error) {
        failures.push({ id, message: errorMessageOf(error) });
      }
    } else {
      log(`批量删除 ${targets.length} 条`);
      try {
        await batchDeleteMemos(client, targets);
        for (const id of targets) results.push({ id, deleted: true });
      } catch (error) {
        const message = errorMessageOf(error);
        for (const id of targets) failures.push({ id, message });
      }
    }

    finishBatch('delete', targets, results.length, failures, () => {
      printEnvelope('delete', results, {
        requested: targets,
        count: results.length,
        failures,
      });
    });
  }),
);

/** 把这五个笔记命令挂到目标程序（合并后的 flomo 根命令）。 */
export function registerMemoCommands(target: Command): void {
  for (const command of program.commands) target.addCommand(command);
}
