import fs from 'node:fs';
import { Command } from 'commander';
import { authFile, buildAuth, saveAuth } from '../../core/auth.js';
import { ensureAuthReady } from '../../core/client.js';
import { loadContract } from '../../core/contract.js';
import { CONSOLE_SNIPPET, parseImportedAuth } from '../../core/onboarding.js';
import { resolveDataDir } from '../../core/paths.js';
import { stdinEndHint } from '../../core/platform.js';
import { printOk } from '../output.js';
import { commandLabel, readStdin, runAction } from '../runtime.js';

interface SetupOptions {
  printCode?: boolean;
  import?: string;
  token?: string;
  deviceId?: string;
  deviceModel?: string;
  verify?: boolean;
}

function printGuide(dataDir: string, target: string): void {
  console.log(`配置目录：${dataDir}`);
  console.log(`鉴权文件：${target}\n`);
  console.log('1) 浏览器打开并登录 https://v.flomoapp.com/mine');
  console.log('2) 按 F12 打开 DevTools，切到 Console，粘贴执行下面这段代码：\n');
  console.log(CONSOLE_SNIPPET);
  console.log('\n3) 回到终端导入上一步的输出（它会自动复制到剪贴板，直接粘贴即可）：');
  console.log(`   flomo setup --import -      # 粘贴内容后按 ${stdinEndHint()}，结束输入`);
  console.log('   flomo setup --token <access_token>   # 也可以只给 token');
}

export function registerSetupCommand(program: Command): void {
  program
    .command('setup')
    .description('首次设置：打印取 token 的浏览器控制台代码，或导入 token 并校验可用性')
    .option('--print-code', '只打印 Chromium 控制台代码')
    .option('--import <file>', '导入控制台输出的 JSON，- 表示从标准输入读取')
    .option('--token <token>', '直接提供 access_token')
    .option('--device-id <id>', '覆盖 device-id')
    .option('--device-model <model>', '覆盖 device-model')
    .option('--no-verify', '只写入文件，不立即联网校验')
    .action(async (options: SetupOptions, cmd: Command) =>
      runAction(cmd, async (globals) => {
        const dataDir = resolveDataDir(globals.dataDir);
        const target = authFile(dataDir);

        if (options.printCode) {
          printOk(
            commandLabel(cmd),
            { dataDir, authFile: target, consoleCode: CONSOLE_SNIPPET },
            Boolean(globals.json),
            () => {
              console.log('在已登录的 https://v.flomoapp.com/mine 页面执行：\n');
              console.log(CONSOLE_SNIPPET);
            },
          );
          return;
        }

        let rawInput: string | undefined;
        if (options.import !== undefined) {
          rawInput =
            options.import === '-' ? await readStdin() : fs.readFileSync(options.import, 'utf8');
        } else if (options.token !== undefined) {
          rawInput = options.token;
        } else if (!process.stdin.isTTY) {
          rawInput = await readStdin();
        }

        if (rawInput === undefined || rawInput.trim().length === 0) {
          printOk(
            commandLabel(cmd),
            { dataDir, authFile: target, consoleCode: CONSOLE_SNIPPET, configured: false },
            Boolean(globals.json),
            () => printGuide(dataDir, target),
          );
          process.exitCode = 2;
          return;
        }

        const imported = parseImportedAuth(rawInput);
        const deviceId = options.deviceId ?? imported.deviceId;
        const deviceModel = options.deviceModel ?? imported.deviceModel;

        const auth = buildAuth({
          accessToken: imported.accessToken,
          ...(deviceId !== undefined ? { deviceId } : {}),
          ...(imported.platform !== undefined ? { platform: imported.platform } : {}),
          ...(deviceModel !== undefined ? { deviceModel } : {}),
          ...(imported.userId !== undefined ? { userId: imported.userId } : {}),
          ...(imported.nickname !== undefined ? { nickname: imported.nickname } : {}),
        });

        const warnings = saveAuth(dataDir, auth);
        for (const warning of warnings) console.error(`! ${warning}`);

        if (options.verify === false) {
          printOk(
            commandLabel(cmd),
            { dataDir, authFile: target, deviceId: auth.deviceId, verified: false },
            Boolean(globals.json),
            () => console.log(`✔ 已写入 ${target}（按你的要求跳过校验）`),
          );
          return;
        }

        const contractState = await loadContract(dataDir);
        const result = await ensureAuthReady({
          dataDir,
          contract: contractState.contract,
          verify: true,
          onWarn: (message) => {
            if (!globals.json) console.error(`! ${message}`);
          },
        });

        printOk(
          commandLabel(cmd),
          {
            dataDir,
            authFile: target,
            verified: result.verified,
            account: {
              userId: result.auth.userId ?? null,
              nickname: result.auth.nickname ?? null,
            },
            deviceId: result.auth.deviceId,
          },
          Boolean(globals.json),
          () => {
            console.log(`✔ 鉴权文件已写入并校验通过：${target}`);
            console.log(
              `  账号：${result.auth.nickname ?? '(未获取昵称)'}  userId=${result.auth.userId ?? '?'}`,
            );
            console.log('  接下来可以执行：flomo list');
          },
        );
      }),
    );
}
