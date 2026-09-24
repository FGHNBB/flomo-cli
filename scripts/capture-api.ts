/**
 * 抓包辅助工具：用已保存的登录 profile 打开 flomo 网页端，
 * 打印页面实际发出的 API 请求（方法、URL、关键请求头、请求体）。
 * 用于 flomo 改版后重新校准接口契约。
 */
import { chromium } from 'playwright';
import { profileDir } from '../src/core/auth.js';
import { resolveDataDir } from '../src/core/paths.js';
import { browserCandidates, type BrowserChannel } from '../src/core/platform.js';

const dataDir = resolveDataDir();
const waitMs = Number(process.argv[2] ?? '15000');
const headless = process.env.FLOMO_CAPTURE_HEADFUL !== '1';
const channel =
  (process.env.FLOMO_CAPTURE_BROWSER as BrowserChannel | undefined) ?? browserCandidates()[0]!;

const context = await chromium.launchPersistentContext(profileDir(dataDir), {
  headless,
  viewport: { width: 1280, height: 900 },
  args: ['--disable-blink-features=AutomationControlled'],
  ...(channel === 'chromium' ? {} : { channel }),
});

const seen = new Map<string, number>();
const hosts = new Map<string, number>();

context.on('request', (request) => {
  const url = request.url();
  try {
    const host = new URL(url).host;
    hosts.set(host, (hosts.get(host) ?? 0) + 1);
  } catch {
    /* 忽略无法解析的 URL */
  }
  if (!url.includes('/api/') || url.includes('resource.flomoapp.com')) return;
  const key = `${request.method()} ${url}`;
  seen.set(key, (seen.get(key) ?? 0) + 1);

  const headers = request.headers();
  console.log(`\n${request.method()} ${url}`);
  console.log(
    `  auth=${headers.authorization ? 'yes' : 'no'} platform=${headers.platform ?? '-'} device-model=${
      headers['device-model'] ?? '-'
    }`,
  );
  const body = request.postData();
  if (body) console.log(`  body=${body.slice(0, 300)}`);
});

const page = context.pages()[0] ?? (await context.newPage());
page.on('requestfailed', (request) => {
  console.log(`  [failed] ${request.method()} ${request.url()} :: ${request.failure()?.errorText ?? '?'}`);
});
page.on('console', (message) => {
  if (message.type() === 'error') console.log(`  [console.error] ${message.text().slice(0, 200)}`);
});
console.log(`打开 https://v.flomoapp.com/mine（${headless ? 'headless' : 'headful'}），等待 ${waitMs} ms…`);
await page.goto('https://v.flomoapp.com/mine', { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(waitMs);

const state = await page.evaluate(() => {
  const me = window.localStorage.getItem('me');
  let hasToken = false;
  try {
    hasToken = Boolean(JSON.parse(me ?? '{}').access_token);
  } catch {
    hasToken = false;
  }
  return { url: window.location.href, hasToken, title: document.title };
});
console.log(`页面状态：url=${state.url} title=${state.title} 有 token=${state.hasToken}`);

console.log('\n=== 请求汇总 ===');
for (const [key, count] of [...seen.entries()].sort()) console.log(`${count}x ${key}`);
if (seen.size === 0) console.log('（没有捕获到 API 请求，可能未登录或页面未加载完成）');

console.log('\n=== 请求 host 统计 ===');
for (const [host, count] of [...hosts.entries()].sort((a, b) => b[1] - a[1])) {
  console.log(`${count}x ${host}`);
}

await context.close();
