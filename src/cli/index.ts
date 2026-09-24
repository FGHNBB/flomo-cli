#!/usr/bin/env node
import { Command, CommanderError } from 'commander';
import { FlomoError } from '../core/errors.js';
import { registerAuthCommands } from './commands/auth.js';
import { registerDoctorCommand } from './commands/doctor.js';
import { registerMemoCommands } from './commands/memo.js';
import { registerSetupCommand } from './commands/setup.js';
import { registerTagCommands } from './commands/tag.js';
import { printEnvelope, printErrorEnvelope } from './envelope.js';

const program = new Command();

program
  .name('flomo')
  .description(
    '非官方 flomo CLI：笔记读写（list / get / search / write / delete）与首次设置、诊断（setup / auth / doctor / tag）',
  )
  .version('0.3.0')
  .option('--data-dir <path>', '数据目录（默认 <包目录>/.flomo，可用 FLOMO_HOME 覆盖）')
  .option('--json', '兼容开关：所有命令的 stdout 恒为 JSON；加在 --version 上可让版本号也走信封')
  .option('--human', '参数错误时额外把人类可读的 usage 写到 stderr（默认只输出 JSON）')
  .showHelpAfterError()
  .addHelpText(
    'after',
    [
      '',
      '输出契约（MCP / agent 可直接依赖）：',
      '  stdout 恒为一份 JSON：成功 { ok, command, result, meta }，失败 { ok:false, command, result:null, error }',
      '  例外：--version 输出纯文本（加 --json 则走信封）；笔记命令的 --content-only 输出纯正文',
      '  stderr 只承载：交互式提示、--visible 进度、告警；加 --human 时额外输出人类可读文本',
      '',
      '退出码：',
      '  0 成功   1 业务错误或部分失败   2 用法错误   3 鉴权失效   4 网络错误   5 契约漂移(sign 校验失败)',
      '',
      '凭据来源（按顺序取第一个命中）：',
      '  FLOMO_AUTH_JSON → FLOMO_AUTH_FILE → FLOMO_TOKEN → <配置目录>/auth.json',
      '  环境变量优先于文件，且一律只读（不写磁盘），适合 MCP / CI；配置目录可用 FLOMO_HOME 或 --data-dir 指定',
      '',
      '常用示例：',
      '  flomo setup                       # 首次配置（浏览器控制台取 token）',
      '  flomo doctor                      # 启动前健康检查',
      '  flomo list 20                     # 最近 20 条（正文已去壳）',
      '  flomo get <id> --raw              # 取原始 HTML',
      '  flomo search 关键词 --visible      # 关键词搜索并显示内部过程',
      '  flomo write --context "内容"       # 新建笔记（写入后回读校验）',
      '  flomo write --id <id> --context "追加"',
      '  flomo delete <id>                 # 删除（支持多个 ID）',
      '',
      '每个子命令都有独立帮助：flomo <command> --help',
    ].join('\n'),
  );

registerMemoCommands(program);
registerSetupCommand(program);
registerAuthCommands(program);
registerTagCommands(program);
registerDoctorCommand(program);

/**
 * commander 输出 help/version/错误时会直接写 stdout/stderr；
 * 这里全部拦截下来，由统一出口决定怎么输出，避免"帮助文本 + JSON 信封"两份输出。
 *
 * 注意 exitOverride / showHelpAfterError / configureOutput 都是「按 Command 生效」的，
 * 子命令必须逐个设置，否则子命令的错误会绕过 JSON 信封，或丢掉 usage 提示。
 */
let capturedOut = '';
let capturedErr = '';

function configureCommandTree(command: Command): void {
  command.exitOverride();
  command.showHelpAfterError();
  command.configureOutput({
    writeOut: (text: string) => {
      capturedOut += text;
    },
    writeErr: (text: string) => {
      capturedErr += text;
    },
  });
  for (const sub of command.commands) configureCommandTree(sub);
}

configureCommandTree(program);

/** help 请求指向哪个命令：去掉选项，并忽略 help 关键字本身。 */
function helpTarget(): string {
  const words = process.argv.slice(2).filter((arg) => !arg.startsWith('-'));
  const cleaned = words[0] === 'help' ? words.slice(1) : words;
  return cleaned.join(' ').trim() || 'flomo';
}

/** `--human` 放在命令前后都应生效，因此直接看 argv，而不依赖 commander 的解析结果。 */
function humanModeRequested(): boolean {
  return process.argv.slice(2).includes('--human');
}

function jsonModeRequested(): boolean {
  return process.argv.slice(2).includes('--json');
}

function handleCommanderError(error: CommanderError): void {
  // 帮助：无论 --help / help <cmd> / <cmd> --help / 裸执行，都只输出一份 JSON 信封
  if (error.code === 'commander.helpDisplayed' || error.code === 'commander.help') {
    const target = helpTarget();
    const bareInvocation = process.argv.slice(2).length === 0;
    // 裸执行时 commander 把帮助写到 stderr，子命令 help 走 stdout，这里合并成一份
    const help = `${capturedOut}${capturedErr}`.trimEnd();
    printEnvelope('help', { target, help }, {
      ...(bareInvocation ? { reason: '未指定命令，显示帮助' } : {}),
    });
    if (humanModeRequested()) process.stderr.write(`${help}\n`);
    process.exitCode = 0;
    return;
  }

  // 版本号默认纯文本（脚本惯例）；显式加 --json 时走信封
  if (error.code === 'commander.version') {
    const version = capturedOut.trim() || error.message;
    if (jsonModeRequested()) {
      printEnvelope('version', { version }, {});
      process.exitCode = 0;
      return;
    }
    process.stdout.write(`${version}\n`);
    process.exitCode = 0;
    return;
  }

  // 参数校验失败（缺参数、未知命令等）：commander 自己的 usage 文本不再回吐，
  // 错误信息只出现在 stdout 的 JSON 信封里，避免终端里出现"usage + 信封"两份输出。
  // stderr 自此只承载 --visible 的进度与告警。
  // 例外：显式加了 --human 时，把人类可读的 usage 一并写到 stderr（供终端用户查看）。
  if (humanModeRequested()) {
    const humanReadable = `${capturedOut}${capturedErr}`;
    if (humanReadable.length > 0) process.stderr.write(humanReadable);
  }
  const command = String(program.args[0] ?? 'flomo');
  printErrorEnvelope(
    command,
    new FlomoError('USAGE', error.message.replace(/^error:\s*/i, '')),
    { hint: `${command} --help`, code: error.code },
  );
  process.exitCode = 2;
}

try {
  await program.parseAsync(process.argv);
} catch (error) {
  if (error instanceof CommanderError) handleCommanderError(error);
  else throw error;
}
