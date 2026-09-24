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
  .option('--json', '以 JSON 输出（笔记类命令恒为 JSON）')
  .showHelpAfterError();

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

function handleCommanderError(error: CommanderError): void {
  // 帮助：无论 --help / help <cmd> / <cmd> --help / 裸执行，都只输出一份 JSON 信封
  if (error.code === 'commander.helpDisplayed' || error.code === 'commander.help') {
    const target = helpTarget();
    const bareInvocation = process.argv.slice(2).length === 0;
    // 裸执行时 commander 把帮助写到 stderr，子命令 help 走 stdout，这里合并成一份
    printEnvelope('help', { target, help: `${capturedOut}${capturedErr}`.trimEnd() }, {
      ...(bareInvocation ? { reason: '未指定命令，显示帮助' } : {}),
    });
    process.exitCode = 0;
    return;
  }

  // 版本号保持纯文本输出（脚本惯例）
  if (error.code === 'commander.version') {
    const version = capturedOut.trim() || error.message;
    process.stdout.write(`${version}\n`);
    process.exitCode = 0;
    return;
  }

  // 参数校验失败（缺参数、未知命令等）：人类可读的 usage 仍然回吐到 stderr，
  // stdout 保持纯 JSON 信封
  const humanReadable = `${capturedOut}${capturedErr}`;
  if (humanReadable.length > 0) process.stderr.write(humanReadable);
  const command = String(program.args[0] ?? 'flomo');
  printErrorEnvelope(
    command,
    new FlomoError('USAGE', error.message.replace(/^error:\s*/i, '')),
    { hint: `${command} --help` },
  );
  process.exitCode = 2;
}

try {
  await program.parseAsync(process.argv);
} catch (error) {
  if (error instanceof CommanderError) handleCommanderError(error);
  else throw error;
}
