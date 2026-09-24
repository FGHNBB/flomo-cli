import fs from 'node:fs';
import { Command } from 'commander';
import { loginAndSave } from '../../auth/login.js';
import { authFile, buildAuth, clearAuth, resolveAuth, saveAuth } from '../../core/auth.js';
import { FlomoError } from '../../core/errors.js';
import { parseImportedAuth } from '../../core/onboarding.js';
import { resolveDataDir } from '../../core/paths.js';
import { printResult } from '../output.js';
import { commandLabel, humanMode, readStdin, runAction, warnTo, withClient } from '../runtime.js';

export function registerAuthCommands(program: Command): void {
  const auth = program
    .command('auth')
    .description('登录态管理（凭据来自 flomo 网页端，不使用官方 API）')
    .addHelpText(
      'after',
      [
        '',
        '凭据解析顺序（前四个来自环境变量，最后一个是文件）：',
        '  FLOMO_AUTH_JSON → FLOMO_AUTH_FILE → FLOMO_TOKEN → 配置目录 auth.json',
        '环境变量优先于文件；环境变量提供的凭据一律只读，不会写回磁盘。',
        '',
        '该命令组是给"人"用的补充手段；MCP / CI 场景建议直接注入环境变量，',
        '不需要任何 auth 子命令。',
      ].join('\n'),
    );

  auth
    .command('login')
    .description('打开浏览器手动登录 flomo 并保存凭据（需要图形界面）')
    .option('--browser <name>', 'msedge | chrome | chromium（默认按操作系统选择）')
    .option('--timeout <seconds>', '等待登录的超时时间（秒）', '300')
    .addHelpText(
      'after',
      [
        '',
        '说明：',
        '  启动有头浏览器，用持久化 profile 打开 https://v.flomoapp.com/mine，',
        '  等你手动完成登录后抓取 token 与真实请求头，写入配置目录的 auth.json。',
        '  无法使用图形界面时，改用 flomo setup（控制台取 token）。',
        '',
        '示例：  flomo auth login --browser chrome --timeout 600',
      ].join('\n'),
    )
    .action(async (options: { browser?: string; timeout?: string }, cmd: Command) =>
      runAction(cmd, async (globals) => {
        const dataDir = resolveDataDir(globals.dataDir);
        const seconds = Number(options.timeout ?? '300');
        const result = await loginAndSave({
          dataDir,
          browser: options.browser,
          timeoutMs: Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 300_000,
          onStatus: warnTo(globals),
        });

        for (const warning of result.warnings) warnTo(globals)(warning);

        printResult(
          commandLabel(cmd),
          {
            dataDir,
            authFile: authFile(dataDir),
            browser: result.browser,
            deviceId: result.auth.deviceId,
            userId: result.auth.userId ?? null,
            nickname: result.auth.nickname ?? null,
          },
          [
            `✔ 登录成功：${result.auth.nickname ?? '(未获取昵称)'}（凭据已保存到 ${dataDir}）`,
          ],
          humanMode(globals),
        );
      }),
    );

  auth
    .command('status')
    .description('检查本地凭据与服务端登录态（result: { source, readOnly, account, ... }）')
    .addHelpText(
      'after',
      [
        '',
        '会真实调用一次 /user/me，因此凭据失效时该命令会以退出码 3 失败：',
        '  { "ok": false, "error": { "kind": "AUTH", ... } }',
        '',
        '示例：  flomo auth status',
        '        flomo --human auth status      # 额外在 stderr 打印人类可读结果',
      ].join('\n'),
    )
    .action(async (_options: unknown, cmd: Command) =>
      runAction(cmd, async (globals) => {
        const dataDir = resolveDataDir(globals.dataDir);
        const resolved = resolveAuth(dataDir);
        if (!resolved) {
          throw new FlomoError(
            'AUTH',
            `未找到凭据（${authFile(dataDir)}）：请执行 flomo setup，或注入 FLOMO_AUTH_JSON / FLOMO_AUTH_FILE / FLOMO_TOKEN`,
          );
        }
        const local = resolved.auth;

        const { client } = await withClient(globals);
        const me = await client.call<Record<string, unknown>>('GET', '/user/me');

        printResult(
          commandLabel(cmd),
          {
            dataDir,
            source: resolved.source,
            readOnly: resolved.readOnly,
            accessToken: `${local.accessToken.slice(0, 8)}…${local.accessToken.slice(-4)}`,
            savedAt: local.savedAt,
            deviceId: local.deviceId,
            account: me,
          },
          [
            '✔ 登录态有效',
            `  凭据来源：${resolved.source}${resolved.readOnly ? '（只读）' : ''}`,
            `  凭据保存时间：${local.savedAt}`,
            `  账号信息：${JSON.stringify(me)}`,
          ],
          humanMode(globals),
        );
      }),
    );

  auth
    .command('import')
    .description('非交互导入凭据到配置目录（替代 flomo setup 的脚本化写法）')
    .option('--token <token>', 'access_token 或整份控制台 JSON')
    .option('--device-id <id>', 'device-id，缺省时自动生成')
    .option('--device-model <model>', 'device-model，缺省时按平台推断')
    .addHelpText(
      'after',
      [
        '',
        '取值来源：--token → 环境变量 FLOMO_TOKEN → 标准输入（管道或粘贴）。',
        '与 setup 不同，本命令只写入文件、不联网校验；校验请用 flomo doctor。',
        '',
        '示例：',
        "  flomo auth import --token '{\"accessToken\":\"...\",\"deviceId\":\"...\"}'",
        '  Get-Content auth.json | flomo auth import',
      ].join('\n'),
    )
    .action(
      async (options: { token?: string; deviceId?: string; deviceModel?: string }, cmd: Command) =>
        runAction(cmd, async (globals) => {
          const rawInput = options.token ?? process.env.FLOMO_TOKEN ?? (await readStdin());
          const imported = parseImportedAuth(rawInput);

          const dataDir = resolveDataDir(globals.dataDir);
          fs.mkdirSync(dataDir, { recursive: true });
          const auth = buildAuth({
            accessToken: imported.accessToken,
            ...(options.deviceId ?? imported.deviceId
              ? { deviceId: (options.deviceId ?? imported.deviceId)! }
              : {}),
            ...(imported.platform !== undefined ? { platform: imported.platform } : {}),
            ...(options.deviceModel ?? imported.deviceModel
              ? { deviceModel: (options.deviceModel ?? imported.deviceModel)! }
              : {}),
            ...(imported.userId !== undefined ? { userId: imported.userId } : {}),
            ...(imported.nickname !== undefined ? { nickname: imported.nickname } : {}),
          });
          for (const warning of saveAuth(dataDir, auth)) warnTo(globals)(warning);

          printResult(
            commandLabel(cmd),
            { dataDir, authFile: authFile(dataDir), deviceId: auth.deviceId },
            [`✔ token 已导入到 ${authFile(dataDir)}`],
            humanMode(globals),
          );
        }),
    );

  auth
    .command('logout')
    .description('删除配置目录下的凭据文件（不影响环境变量注入的凭据）')
    .action(async (_options: unknown, cmd: Command) =>
      runAction(cmd, async (globals) => {
        const dataDir = resolveDataDir(globals.dataDir);
        const removed = clearAuth(dataDir);
        printResult(
          commandLabel(cmd),
          { dataDir, removed },
          [removed.length === 0 ? '（没有需要删除的凭据文件）' : `✔ 已删除：${removed.join(', ')}`],
          humanMode(globals),
        );
      }),
    );
}
