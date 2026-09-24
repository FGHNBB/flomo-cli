#!/usr/bin/env node
import { Command, CommanderError } from 'commander';
import { createClient, type FlomoClient } from '../core/client.js';
import { FlomoError, toFlomoError, type FlomoErrorKind } from '../core/errors.js';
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
} from '../core/memos.js';
import { resolveDataDir } from '../core/paths.js';
import {
  makeLogger,
  printContents,
  printEnvelope,
  printErrorEnvelope,
  toNoteOutput,
  type NoteOutput,
} from './envelope.js';
import {
  DEFAULT_LIST_COUNT,
  collectIds,
  parseListCount,
  requireIds,
  resolveWriteInput,
} from './memo-args.js';
import { readStdin } from './runtime.js';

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

const VERSION = '0.2.0';

function addContentOptions(command: Command): Command {
  return command
    .option('--raw', '输出服务端原始 HTML 内容，不做任何修改')
    .option('--content-only', '只输出正文，不做 JSON 结构化');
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

const program = new Command();

program
  .name('flomo-memo')
  .description('flomo 笔记读写 CLI：默认对 HTML 去壳，输出 JSON，支持批量')
  .version(VERSION)
  .option('--data-dir <path>', '数据目录（默认与 flomo CLI 共用）')
  .showHelpAfterError();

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
      printContents(notes);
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
    program.command('get <ids...>').description('按笔记 ID 精确获取内容（支持多个 ID）'),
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
      printContents(notes);
      if (failures.length > 0) process.exitCode = 1;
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
      printContents(notes);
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
      .option('--id <id>', '笔记 ID，可重复传入或用逗号分隔', collectIds)
      .option('--context <text>', '要写入的内容；传 - 表示从 stdin 读取')
      .option('--replace', '用输入内容整体替换笔记（需配合 --id）'),
  ),
).action(async (positionals: string[], options: WriteOptions, cmd: Command) =>
  run('write', cmd, options, async ({ client, flags, log }) => {
    const { ids, context } = resolveWriteInput(positionals, options);
    const payload = context === '-' ? await readStdin() : context;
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
      printContents(results);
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
  program.command('delete <ids...>').description('删除指定笔记（支持多个 ID）'),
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

/** exitOverride 是按 Command 生效的，子命令也要逐个设置，才能统一走 JSON 信封。 */
function applyExitOverride(command: Command): void {
  command.exitOverride();
  for (const sub of command.commands) applyExitOverride(sub);
}

applyExitOverride(program);

try {
  await program.parseAsync(process.argv);
} catch (error) {
  if (error instanceof CommanderError) {
    if (error.exitCode === 0) {
      // --help / --version 已经输出到 stdout
      process.exitCode = 0;
    } else {
      // 参数校验失败（缺参数、未知命令等）也要走 JSON 信封，保持 stdout 恒为 JSON
      const command = program.args[0] ?? 'flomo-memo';
      printErrorEnvelope(
        String(command),
        new FlomoError('USAGE', error.message.replace(/^error:\s*/i, '')),
        { hint: `${command} --help` },
      );
      process.exitCode = 2;
    }
  } else {
    throw error;
  }
}
