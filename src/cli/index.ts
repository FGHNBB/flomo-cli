#!/usr/bin/env node
import { Command } from 'commander';
import { registerAuthCommands } from './commands/auth.js';
import { registerDoctorCommand } from './commands/doctor.js';
import { registerSetupCommand } from './commands/setup.js';
import { registerTagCommands } from './commands/tag.js';

const program = new Command();

program
  .name('flomo')
  .description(
    '非官方 flomo CLI（安装与诊断）：首次设置 / 登录态 / 自检；笔记读写请用 flomo-memo',
  )
  .version('0.2.0')
  .option('--data-dir <path>', '数据目录（默认 <包目录>/.flomo，可用 FLOMO_HOME 覆盖）')
  .option('--json', '以 JSON 输出结果')
  .showHelpAfterError();

registerAuthCommands(program);
registerSetupCommand(program);
registerTagCommands(program);
registerDoctorCommand(program);

await program.parseAsync(process.argv);
