import fs from 'node:fs';
import { Command } from 'commander';
import { loginAndSave } from '../../auth/login.js';
import { authFile, buildAuth, clearAuth, readAuth, resolveAuth, saveAuth } from '../../core/auth.js';
import { FlomoError } from '../../core/errors.js';
import { parseImportedAuth } from '../../core/onboarding.js';
import { resolveDataDir } from '../../core/paths.js';
import { printOk } from '../output.js';
import { commandLabel, readStdin, runAction, warnTo, withClient } from '../runtime.js';

export function registerAuthCommands(program: Command): void {
  const auth = program.command('auth').description('登录态管理（凭据来自 flomo 网页端）');

  auth
    .command('login')
    .description('打开浏览器手动登录 flomo，并保存 token 与设备信息')
    .option('--browser <name>', 'msedge | chrome | chromium（默认按操作系统选择）')
    .option('--timeout <seconds>', '等待登录的超时时间（秒）', '300')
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

        printOk(
          commandLabel(cmd),
          {
            dataDir,
            authFile: authFile(dataDir),
            browser: result.browser,
            deviceId: result.auth.deviceId,
            userId: result.auth.userId ?? null,
            nickname: result.auth.nickname ?? null,
          },
          Boolean(globals.json),
          () => {
            console.log(`✔ 登录成功：${result.auth.nickname ?? '(未获取昵称)'}（凭据已保存到 ${dataDir}）`);
          },
        );
      }),
    );

  auth
    .command('status')
    .description('检查本地凭据与服务端登录态')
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

        printOk(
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
          Boolean(globals.json),
          () => {
            console.log('✔ 登录态有效');
            console.log(`  凭据来源：${resolved.source}${resolved.readOnly ? '（只读）' : ''}`);
            console.log(`  凭据保存时间：${local.savedAt}`);
            console.log(`  账号信息：${JSON.stringify(me)}`);
          },
        );
      }),
    );

  auth
    .command('import')
    .description('非交互导入 token（从 --token、FLOMO_TOKEN 或标准输入读取）')
    .option('--token <token>', 'access_token')
    .option('--device-id <id>', 'device-id，缺省时自动生成')
    .option('--device-model <model>', 'device-model，缺省时按平台推断')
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

          printOk(
            commandLabel(cmd),
            { dataDir, authFile: authFile(dataDir), deviceId: auth.deviceId },
            Boolean(globals.json),
            () => {
              console.log(`✔ token 已导入到 ${authFile(dataDir)}`);
            },
          );
        }),
    );

  auth
    .command('logout')
    .description('删除本地登录凭据')
    .action(async (_options: unknown, cmd: Command) =>
      runAction(cmd, async (globals) => {
        const dataDir = resolveDataDir(globals.dataDir);
        const removed = clearAuth(dataDir);
        printOk(commandLabel(cmd), { dataDir, removed }, Boolean(globals.json), () => {
          if (removed.length === 0) console.log('（没有需要删除的凭据文件）');
          else console.log(`✔ 已删除：${removed.join(', ')}`);
        });
      }),
    );
}
