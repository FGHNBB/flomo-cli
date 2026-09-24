import { Command } from 'commander';
import { authFile, resolveAuth } from '../../core/auth.js';
import { FlomoClient } from '../../core/client.js';
import { loadContract } from '../../core/contract.js';
import { normalizeMemoList } from '../../core/memos.js';
import { resolveDataDir } from '../../core/paths.js';
import { flattenTags } from '../../core/tags.js';
import { FlomoError } from '../../core/errors.js';
import { printResult } from '../output.js';
import { commandLabel, humanMode, runAction, warnTo } from '../runtime.js';

interface Check {
  name: string;
  ok: boolean;
  detail: string;
}

function renderChecks(dataDir: string, checks: Check[]): string[] {
  return [`数据目录：${dataDir}`, ...checks.map((check) => `${check.ok ? '✔' : '✖'} ${check.name}: ${check.detail}`)];
}

export function registerDoctorCommand(program: Command): void {
  program
    .command('doctor')
    .description('自检：凭据来源、契约参数与接口连通性（MCP 启动前的健康检查）')
    .option('--refresh-contract', '强制重新从线上 bundle 提取契约参数')
    .addHelpText(
      'after',
      [
        '',
        '检查项（result.checks[]）：',
        '  auth           凭据来源（file / env:FLOMO_AUTH_JSON / env:FLOMO_AUTH_FILE / env:FLOMO_TOKEN）与是否只读',
        '  contract       api_key / 签名盐值 / v1·v2 基址，以及来自缓存还是刚刚抓取',
        '  user/me        调用 /user/me 验证凭据真实可用',
        '  memo/updated   列表与搜索所依赖的同步接口是否可用',
        '  tag/tree       标签接口是否可用',
        '  memo/search    说明服务端无搜索接口，关键词搜索在本地完成',
        '',
        '退出码：全部通过为 0；凭据缺失或失效为 3；网络/契约问题按对应错误码返回。',
        '',
        '示例：',
        '  flomo doctor',
        '  flomo --human doctor                  # 额外在 stderr 打印人类可读结果',
        '  flomo doctor --refresh-contract        # 强制重抓契约参数',
      ].join('\n'),
    )
    .action(async (options: { refreshContract?: boolean }, cmd: Command) =>
      runAction(cmd, async (globals) => {
        const dataDir = resolveDataDir(globals.dataDir);
        const checks: Check[] = [];
        const human = humanMode(globals);

        const resolved = resolveAuth(dataDir);
        const auth = resolved?.auth;
        checks.push({
          name: 'auth',
          ok: Boolean(resolved),
          detail: resolved
            ? `${resolved.source}${resolved.path ? `（${resolved.path}）` : ''}${
                resolved.readOnly ? ' · 只读，不写入配置目录' : ''
              } · device-id=${resolved.auth.deviceId}`
            : '缺少凭据：flomo setup，或注入 FLOMO_AUTH_JSON / FLOMO_AUTH_FILE / FLOMO_TOKEN',
        });

        if (!auth) {
          printResult(
            commandLabel(cmd),
            { dataDir, checks },
            renderChecks(dataDir, checks),
            human,
          );
          throw new FlomoError(
            'AUTH',
            `未找到凭据（${authFile(dataDir)}）：请执行 flomo setup，或注入 FLOMO_AUTH_JSON / FLOMO_AUTH_FILE / FLOMO_TOKEN`,
          );
        }

        const contractState = await loadContract(dataDir, {
          refresh: Boolean(options.refreshContract),
        });
        for (const warning of contractState.warnings) warnTo(globals)(warning);

        const contract = contractState.contract;
        checks.push({
          name: 'contract',
          ok: true,
          detail: `${contractState.source} | api_key=${contract.apiKey} | salt=${contract.signSalt} | app_version=${contract.appVersion} | v1=${contract.baseV1} | v2=${contract.baseV2}`,
        });

        const client = new FlomoClient({ dataDir, auth, contract, onWarn: warnTo(globals) });

        const mePayload = await client.request<Record<string, unknown>>('GET', '/user/me');
        checks.push({
          name: 'user/me',
          ok: mePayload.code === 0 && mePayload.status < 400,
          detail:
            mePayload.code === 0
              ? JSON.stringify(mePayload.data).slice(0, 200)
              : `code=${mePayload.code} message=${mePayload.message}`,
        });

        const listPayload = await client.request('GET', '/memo/updated/', {
          params: { limit: 3, latest_updated_at: 0 },
        });
        const memos = normalizeMemoList(listPayload.data);
        checks.push({
          name: 'memo/updated',
          ok: listPayload.code === 0,
          detail:
            listPayload.code === 0
              ? `返回 ${memos.length} 条样本（列表/搜索均基于此接口）`
              : `code=${listPayload.code} message=${listPayload.message}`,
        });

        const tagPayload = await client.request('GET', '/tag/tree', {});
        const tags = flattenTags(tagPayload.data);
        checks.push({
          name: 'tag/tree',
          ok: tagPayload.code === 0,
          detail:
            tagPayload.code === 0
              ? `解析出 ${tags.length} 个标签`
              : `code=${tagPayload.code} message=${tagPayload.message}`,
        });

        checks.push({
          name: 'memo/search',
          ok: true,
          detail: `服务端无搜索接口（网页端为前端索引），关键词搜索在本地过滤；当前 tz=${client.timezone}`,
        });

        const data = {
          dataDir,
          authSource: resolved?.source ?? null,
          contractSource: contractState.source,
          account: mePayload.data,
          sampleMemos: memos.slice(0, 3),
          tagCount: tags.length,
          timezone: client.timezone,
          checks,
        };

        printResult(commandLabel(cmd), data, renderChecks(dataDir, checks), human);
      }),
    );
}
