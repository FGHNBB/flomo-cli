/**
 * 端到端实测：对真实 flomo 账号跑一遍完整读写链路。
 * 会创建一条临时笔记，并在结束时删除（异常退出也会兜底清理）。
 */
import { createClient } from '../src/core/client.js';
import {
  createMemo,
  deleteMemo,
  getMemo,
  listMemos,
  memoContent,
  memoSlug,
  searchMemosLocal,
  updateMemo,
  type MemoWriteOptions,
} from '../src/core/memos.js';
import { listTags } from '../src/core/tags.js';

const steps: { step: string; ok: boolean; detail: string }[] = [];

function record(step: string, ok: boolean, detail: string): void {
  steps.push({ step, ok, detail });
  console.log(`${ok ? '✔' : '✖'} ${step}\n    ${detail}`);
}

function fail(step: string, error: unknown): never {
  const message = error instanceof Error ? error.message : String(error);
  record(step, false, message);
  throw error;
}

const { client, auth } = await createClient({});
console.log(`账号：${auth.nickname ?? '(无昵称)'} | userId=${auth.userId ?? '?'} | tz=${client.timezone}`);
console.log(`数据目录：${client.dataDir}\n`);

const marker = `flomo-cli e2e ${new Date().toISOString()}`;
const initialContent = `${marker}\nend-to-end 测试笔记 #flomo-cli-测试`;
const editedContent = `${initialContent}\n（已编辑）`;
const appendText = '（追加内容）';

let slug: string | undefined;
let apiVersion: 'v1' | 'v2' = 'v2';
let deleted = false;

try {
  // 1. 创建
  let created: Record<string, unknown>;
  try {
    created = await createMemo(client, initialContent, { apiVersion: 'v2' });
    record('create → POST /api/v2/memo', true, JSON.stringify(created).slice(0, 200));
  } catch (error) {
    record('create → POST /api/v2/memo', false, error instanceof Error ? error.message : String(error));
    apiVersion = 'v1';
    created = await createMemo(client, initialContent, { apiVersion: 'v1' }).catch((e) => fail('create → PUT /api/v1/memo', e));
    record('create → PUT /api/v1/memo（回退）', true, JSON.stringify(created).slice(0, 200));
  }

  slug = memoSlug(created) || undefined;

  // 2. 列表（按内容定位刚创建的笔记）
  const listed = await listMemos(client, { limit: 20 }).catch((e) => fail('list → GET /api/v1/memo/updated/', e));
  const found = listed.find((memo) => memoContent(memo).includes(marker));
  if (!found) {
    record('list → GET /api/v1/memo/updated/', false, `共 ${listed.length} 条，但没有找到刚创建的笔记`);
  } else {
    slug ??= memoSlug(found) || undefined;
    record('list → GET /api/v1/memo/updated/', true, `共 ${listed.length} 条，已找到测试笔记 slug=${slug}`);
  }

  if (!slug) fail('resolve slug', new Error('创建后拿不到 slug，后续步骤无法继续'));

  // 3. 详情
  const detail = await getMemo(client, slug).catch((e) => fail('get → GET /api/v1/memo/{slug}', e));
  const detailContent = memoContent(detail);
  record(
    'get → GET /api/v1/memo/{slug}',
    detailContent.includes(marker),
    `content 匹配=${detailContent.includes(marker)} | keys=${Object.keys(detail).slice(0, 12).join(',')}`,
  );

  // 4. 覆盖编辑
  await updateMemo(client, slug, editedContent, { apiVersion }).catch((e) => fail('edit → PUT memo/{slug}', e));
  const afterEdit = await getMemo(client, slug);
  const editOk = memoContent(afterEdit).includes('（已编辑）');
  record(`edit → PUT /api/${apiVersion}/memo/{slug}`, editOk, `服务端内容已更新=${editOk}`);

  // 5. 追加
  const appended = `${memoContent(afterEdit)}\n${appendText}`;
  await updateMemo(client, slug, appended, { apiVersion }).catch((e) => fail('append', e));
  const afterAppend = await getMemo(client, slug);
  const appendOk = memoContent(afterAppend).includes(appendText);
  record('append → 覆盖写回全文', appendOk, `追加内容已生效=${appendOk}`);

  // 6. 搜索
  const searched = await searchMemosLocal(client, 'flomo-cli', { limit: 50 }).catch((e) => fail('search', e));
  const searchOk = searched.some((memo) => memoSlug(memo) === slug);
  record('search（本地过滤）', searchOk, `扫描 50 条命中 ${searched.length} 条，包含测试笔记=${searchOk}`);

  // 7. 标签
  const tags = await listTags(client).catch((e) => fail('tag list', e));
  const tagNames = tags.map((tag) => tag.name);
  record(
    'tag list → GET /api/v1/tag/tree',
    true,
    `共 ${tags.length} 个标签${tagNames.length > 0 ? `：${tagNames.slice(0, 10).join(', ')}` : ''}`,
  );

  // 8. 删除
  await deleteMemo(client, slug, { apiVersion }).catch((e) => fail(`delete → DELETE /api/${apiVersion}/memo/{slug}`, e));
  deleted = true;
  record(`delete → DELETE /api/${apiVersion}/memo/{slug}`, true, `已删除 ${slug}`);

  // 9. 校验删除
  const afterDelete = await listMemos(client, { limit: 20 }).catch((e) => fail('verify delete', e));
  const stillThere = afterDelete.some((memo) => memoSlug(memo) === slug);
  const tombstones = await listMemos(client, { limit: 20, includeDeleted: true });
  const hasTombstone = tombstones.some((memo) => memoSlug(memo) === slug);
  record(
    'verify → 列表中已不存在（软删除墓碑已过滤）',
    !stillThere,
    `可见 ${afterDelete.length} 条 / 含墓碑共 ${tombstones.length} 条；测试笔记仍在可见列表=${stillThere}，服务端存在墓碑=${hasTombstone}`,
  );
} catch (error) {
  console.error(`\n链路中断：${error instanceof Error ? error.message : String(error)}`);
} finally {
  if (slug && !deleted) {
    console.log(`\n兜底清理：尝试删除 ${slug}`);
    try {
      await deleteMemo(client, slug, { apiVersion });
      deleted = true;
      console.log('✔ 兜底删除成功');
    } catch (error) {
      console.log(`✖ 兜底删除失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

const failed = steps.filter((step) => !step.ok);
console.log(`\n=== 结果：${steps.length - failed.length}/${steps.length} 步通过 ===`);
if (failed.length > 0) {
  for (const step of failed) console.log(`✖ ${step.step}: ${step.detail}`);
  process.exitCode = 1;
}
