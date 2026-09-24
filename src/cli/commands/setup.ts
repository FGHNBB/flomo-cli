import fs from 'node:fs';
import { Command } from 'commander';
import { authFile, buildAuth, saveAuth } from '../../core/auth.js';
import { ensureAuthReady } from '../../core/client.js';
import { loadContract } from '../../core/contract.js';
import { CONSOLE_SNIPPET, classifyImportValue, parseImportedAuth } from '../../core/onboarding.js';
import { resolveDataDir } from '../../core/paths.js';
import { readClipboardText, stdinEndHint } from '../../core/platform.js';
import { FlomoError } from '../../core/errors.js';
import { printResult } from '../output.js';
import { commandLabel, humanMode, readStdin, readStdinUntilEnd, runAction } from '../runtime.js';

interface SetupOptions {
  printCode?: boolean;
  import?: string;
  token?: string;
  clipboard?: boolean;
  deviceId?: string;
  deviceModel?: string;
  verify?: boolean;
}

function guideLines(dataDir: string, target: string): string[] {
  return [
    `配置目录：${dataDir}`,
    `鉴权文件：${target}`,
    '',
    '1) 浏览器打开并登录 https://v.flomoapp.com/mine',
    '2) 按 F12 打开 DevTools，切到 Console，粘贴执行下面这段代码：',
    '',
    CONSOLE_SNIPPET,
    '',
    '3) 回到终端导入上一步的输出（它会自动复制到剪贴板，直接粘贴即可）：',
    '   flomo setup --clipboard      # 直接从剪贴板读取（最省事）',
    `   flomo setup --import -       # 粘贴后直接回车即可（也可按 ${stdinEndHint()} 结束输入）`,
    '   flomo setup --token <access_token>   # 也可以只给 token',
    '   flomo setup --import \'{"accessToken":"..."}\'   # 内联 JSON 必须带引号',
    '',
    '机器自动化（MCP / CI）不需要本命令：直接注入环境变量即可，',
    '  FLOMO_AUTH_JSON / FLOMO_AUTH_FILE / FLOMO_TOKEN，详见 README。',
  ];
}

export function registerSetupCommand(program: Command): void {
  program
    .command('setup')
    .description('首次设置：打印取 token 的浏览器控制台代码，或导入 token 并校验可用性')
    .option('--print-code', '只打印 Chromium 控制台代码')
    .option(
      '--import <file|json|->',
      '导入控制台输出的 JSON：- 表示标准输入，{ 开头视为 JSON 字面量，否则视为文件路径',
    )
    .option('--token <token>', '直接提供 access_token')
    .option('--clipboard', '直接从系统剪贴板读取控制台输出的 JSON')
    .option('--device-id <id>', '覆盖 device-id')
    .option('--device-model <model>', '覆盖 device-model')
    .option('--no-verify', '只写入文件，不立即联网校验')
    .addHelpText(
      'after',
      [
        '',
        '典型用法：',
        '  flomo setup                    # 打印三步引导（含浏览器控制台代码），退出码 2 表示尚未配置',
        '  flomo setup --print-code       # 只输出控制台代码（result.consoleCode）',
        '  flomo setup --clipboard        # 读取剪贴板里的控制台 JSON 并校验',
        '  flomo setup --token <token>    # 只给 token',
        '  flomo setup --import -         # 粘贴后回车（或 Ctrl+Z / Ctrl+D 结束）',
        '',
        '成功时 result 里含 verified / account / deviceId；校验失败为退出码 3。',
        '写权限不足只告警，不影响导入结果。',
      ].join('\n'),
    )
    .action(async (options: SetupOptions, cmd: Command) =>
      runAction(cmd, async (globals) => {
        const dataDir = resolveDataDir(globals.dataDir);
        const target = authFile(dataDir);

        if (options.printCode) {
          printResult(
            commandLabel(cmd),
            { dataDir, authFile: target, consoleCode: CONSOLE_SNIPPET },
            ['在已登录的 https://v.flomoapp.com/mine 页面执行：', '', CONSOLE_SNIPPET],
            humanMode(globals),
          );
          return;
        }

        const sources = [
          options.import !== undefined,
          options.token !== undefined,
          options.clipboard === true,
        ].filter(Boolean).length;
        if (sources > 1) {
          throw new FlomoError('USAGE', '--import / --token / --clipboard 三者只能选一个');
        }

        let rawInput: string | undefined;
        if (options.import !== undefined) {
          const input = classifyImportValue(options.import);
          if (input.kind === 'stdin') {
            rawInput = await readStdinUntilEnd({
              stopWhenJson: true,
              hint: `等待粘贴：贴入控制台 JSON 后直接回车即可（也可按 ${stdinEndHint()} 结束输入）`,
            });
          } else if (input.kind === 'json') {
            rawInput = input.text;
          } else {
            if (!fs.existsSync(input.path)) {
              throw new FlomoError(
                'USAGE',
                [
                  `找不到文件：${input.path}`,
                  '--import 支持三种写法：',
                  '  flomo setup --import -                         # 从标准输入粘贴',
                  '  flomo setup --import \'{"accessToken":"..."}\'    # 内联 JSON（引号不能省）',
                  '  flomo setup --import ./auth.json                # 文件路径',
                ].join('\n'),
              );
            }
            rawInput = fs.readFileSync(input.path, 'utf8');
          }
        } else if (options.token !== undefined) {
          rawInput =
            options.token === '-'
              ? await readStdinUntilEnd({
                  stopWhenJson: true,
                  hint: `等待粘贴 token（也可粘整份 JSON）：贴入后直接回车即可（或按 ${stdinEndHint()} 结束）`,
                })
              : options.token;
        } else if (options.clipboard === true) {
          const text = readClipboardText();
          if (text === null) {
            throw new FlomoError(
              'USAGE',
              '读取剪贴板失败：请确认剪贴板里是控制台输出的 JSON，或改用 flomo setup --import -',
            );
          }
          rawInput = text;
        } else if (!process.stdin.isTTY) {
          rawInput = await readStdin();
        }

        if (rawInput === undefined || rawInput.trim().length === 0) {
          printResult(
            commandLabel(cmd),
            {
              dataDir,
              authFile: target,
              consoleCode: CONSOLE_SNIPPET,
              configured: false,
              // 引导步骤也放进 JSON，MCP / agent 可以直接读取并据此决定下一步
              guide: guideLines(dataDir, target),
            },
            guideLines(dataDir, target),
            humanMode(globals),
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
          printResult(
            commandLabel(cmd),
            { dataDir, authFile: target, deviceId: auth.deviceId, verified: false },
            [`✔ 已写入 ${target}（按你的要求跳过校验）`],
            humanMode(globals),
          );
          return;
        }

        const contractState = await loadContract(dataDir);
        const result = await ensureAuthReady({
          dataDir,
          contract: contractState.contract,
          verify: true,
          onWarn: (message) => {
            process.stderr.write(`! ${message}\n`);
          },
        });

        printResult(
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
          [
            `✔ 鉴权文件已写入并校验通过：${target}`,
            `  账号：${result.auth.nickname ?? '(未获取昵称)'}  userId=${result.auth.userId ?? '?'}`,
            '  接下来可以执行：flomo list',
          ],
          humanMode(globals),
        );
      }),
    );
}
