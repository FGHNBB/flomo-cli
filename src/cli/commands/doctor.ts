import { Command } from 'commander';
import { authFile, resolveAuth } from '../../core/auth.js';
import { FlomoClient } from '../../core/client.js';
import { loadContract } from '../../core/contract.js';
import { flattenTags } from '../../core/tags.js';
import { normalizeMemoList } from '../../core/memos.js';
import { resolveDataDir } from '../../core/paths.js';
import { FlomoError } from '../../core/errors.js';
import { printOk } from '../output.js';
import { commandLabel, runAction, warnTo } from '../runtime.js';

interface Check {
  name: string;
  ok: boolean;
  detail: string;
}

export function registerDoctorCommand(program: Command): void {
  program
    .command('doctor')
    .description('自检：凭据、契约参数与接口连通性')
    .option('--refresh-contract', '强制重新从线上 bundle 提取契约参数')
    .action(async (options: { refreshContract?: boolean }, cmd: Command) =>
      runAction(cmd, async (globals) => {
        const dataDir = resolveDataDir(globals.dataDir);
        const checks: Check[] = [];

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
          printOk(commandLabel(cmd), { dataDir, checks }, Boolean(globals.json), () => {
            for (const check of checks) console.log(`${check.ok ? '✔' : '✖'} ${check.name}: ${check.detail}`);
          });
          throw new FlomoError(
            'AUTH',
            `未找到凭据（${authFile(dataDir)}）：请执行 flomo setup，或注入 FLOMO_AUTH_JSON / FLOMO_AUTH_FILE / FLOMO_TOKEN`,
          );
        }

        const contractState = await loadContract(dataDir, { refresh: Boolean(options.refreshContract) });
        for (const warning of contractState.warnings) warnTo(globals)(warning);

        const contract = contractState.contract;
        checks.push({
          name: 'contract',
          ok: true,
          detail: `${contractState.source} | api_key=${contract.apiKey} | salt=${contract.signSalt} | app_version=${contract.appVersion} | v1=${contract.baseV1} | v2=${contract.baseV2}`,
        });

        const client = new FlomoClient({
          dataDir,
          auth,
          contract,
          onWarn: warnTo(globals),
        });

        const mePayload = await client.request<Record<string, unknown>>('GET', '/user/me');
        checks.push({
          name: 'user/me',
          ok: mePayload.code === 0 && mePayload.status < 400,
          detail: mePayload.code === 0 ? JSON.stringify(mePayload.data).slice(0, 200) : `code=${mePayload.code} message=${mePayload.message}`,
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
          detail: tagPayload.code === 0 ? `解析出 ${tags.length} 个标签` : `code=${tagPayload.code} message=${tagPayload.message}`,
        });

        checks.push({
          name: 'memo/search',
          ok: true,
          detail: `服务端无搜索接口（网页端为前端索引），关键词搜索在本地过滤；当前 tz=${client.timezone}`,
        });

        const data = {
          dataDir,
          contractSource: contractState.source,
          account: mePayload.data,
          sampleMemos: memos.slice(0, 3),
          tagCount: tags.length,
          timezone: client.timezone,
          checks,
        };

        printOk(commandLabel(cmd), data, Boolean(globals.json), () => {
          console.log(`数据目录：${dataDir}`);
          for (const check of checks) {
            console.log(`${check.ok ? '✔' : '✖'} ${check.name}: ${check.detail}`);
          }
        });
      }),
    );
}
