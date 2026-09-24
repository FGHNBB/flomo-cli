#!/usr/bin/env node
import { Command, CommanderError } from 'commander';
import { FlomoError } from '../core/errors.js';
import { registerAuthCommands } from './commands/auth.js';
import { registerDoctorCommand } from './commands/doctor.js';
import { registerMemoCommands } from './commands/memo.js';
import { registerSetupCommand } from './commands/setup.js';
import { registerTagCommands } from './commands/tag.js';
import { printErrorEnvelope } from './envelope.js';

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

/** exitOverride 按 Command 生效，子命令须逐个设置，才能统一走 JSON 信封。 */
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
      const command = String(program.args[0] ?? 'flomo');
      printErrorEnvelope(
        command,
        new FlomoError('USAGE', error.message.replace(/^error:\s*/i, '')),
        { hint: `${command} --help` },
      );
      process.exitCode = 2;
    }
  } else {
    throw error;
  }
}
