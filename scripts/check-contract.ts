/**
 * 契约自检：从线上 flomo bundle 提取 api_key / 签名盐值 / 接口基址，
 * 与内置默认值比对并写入缓存。用于前端改版后快速定位失效点。
 */
import { DEFAULT_CONTRACT, loadContract } from '../src/core/contract.js';
import { resolveDataDir } from '../src/core/paths.js';
import { calculateSign } from '../src/core/sign.js';

const dataDir = resolveDataDir();
const state = await loadContract(dataDir, { refresh: true });
const contract = state.contract;

console.log(`数据目录      : ${dataDir}`);
console.log(`提取结果来源  : ${state.source}`);
console.log(`bundle 地址   : ${contract.sourceUrl}`);
console.log(`api_key       : ${contract.apiKey}`);
console.log(`sign_salt     : ${contract.signSalt}`);
console.log(`app_version   : ${contract.appVersion}`);
console.log(`baseV1        : ${contract.baseV1}`);
console.log(`baseV2        : ${contract.baseV2}`);

for (const warning of state.warnings) console.log(`告警          : ${warning}`);

const drift: string[] = [];
if (contract.signSalt !== DEFAULT_CONTRACT.signSalt) drift.push('签名盐值已变更');
if (contract.apiKey !== DEFAULT_CONTRACT.apiKey) drift.push('api_key 已变更');
if (contract.baseV1 !== DEFAULT_CONTRACT.baseV1) drift.push('v1 基址已变更');
if (contract.baseV2 !== DEFAULT_CONTRACT.baseV2) drift.push('v2 基址已变更');

console.log(drift.length === 0 ? '与内置默认值一致：无漂移' : `检测到漂移：${drift.join('、')}`);

const sampleParams = {
  timestamp: Math.floor(Date.now() / 1000),
  api_key: contract.apiKey,
  app_version: contract.appVersion,
  platform: contract.platform,
  webp: '1',
  limit: 3,
};
console.log(`sign 样例     : ${calculateSign(sampleParams, contract.signSalt)}`);
