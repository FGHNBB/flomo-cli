/**
 * 全量验收：跑遍 flomo CLI 的所有命令与调用形态，断言反馈是否符合预期，
 * 最后产出自包含的 HTML 报告（report/verify-report.html）与原始 JSON。
 *
 * 原则：
 * - 只读用例直接用真实账号；写用例一律用带标记的临时笔记，结束后清理
 * - 破坏性/异常场景（错误 token、契约漂移）只在临时配置目录里做，不碰真实配置
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { authFile } from '../src/core/auth.js';
import { createClient } from '../src/core/client.js';
import { loadContract } from '../src/core/contract.js';
import { contentToPlainText, memoContent, memoSlug } from '../src/core/memos.js';
import { resolveDataDir } from '../src/core/paths.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(here, '..');
const ENTRY = path.join(projectRoot, 'dist', 'cli', 'index.js');
const REPORT_DIR = path.join(projectRoot, 'report');
const MARKER = `flomo-verify-${Date.now().toString(36)}`;
const CASE_TIMEOUT_MS = 90_000;

interface CheckResult {
  label: string;
  ok: boolean;
  detail?: string;
}

interface CaseResult {
  id: string;
  group: string;
  title: string;
  args: string[];
  command: string;
  note?: string;
  exitCode: number;
  expectedExit: number;
  durationMs: number;
  stdout: string;
  stderr: string;
  checks: CheckResult[];
  ok: boolean;
}

interface Expect {
  exit?: number;
  json?: (data: any) => string | null;
  stdoutIncludes?: string[];
  stderrIncludes?: string[];
  /** 断言 stderr 为空（usage 不应重复输出） */
  stderrEmpty?: boolean;
  /** 断言 stdout 里只有一份输出（帮助不能再以裸文本重复出现） */
  singleJsonOutput?: boolean;
}

interface Case {
  id: string;
  group: string;
  title: string;
  args: string[];
  expect: Expect;
  note?: string;
  env?: Record<string, string>;
  stdin?: string;
}

interface RunResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  durationMs: number;
}

function runCli(
  args: string[],
  options: { env?: Record<string, string>; stdin?: string } = {},
): Promise<RunResult> {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(process.execPath, [ENTRY, ...args], {
      env: { ...process.env, ...(options.env ?? {}) },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => (stdout += String(chunk)));
    child.stderr.on('data', (chunk) => (stderr += String(chunk)));

    const timer = setTimeout(() => {
      stderr += `\n[verify] 超过 ${CASE_TIMEOUT_MS} ms 未结束，已终止`;
      child.kill();
    }, CASE_TIMEOUT_MS);

    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ stdout, stderr, exitCode: code ?? -1, durationMs: Date.now() - started });
    });

    child.stdin.end(options.stdin ?? '');
  });
}

function parseJson(text: string): { value?: any; error?: string } {
  const trimmed = text.trim();
  if (trimmed === '') return { error: 'stdout 为空' };
  try {
    return { value: JSON.parse(trimmed) };
  } catch (error) {
    return {
      error: `stdout 不是合法 JSON：${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

function expectJsonOk(
  command: string,
  extra?: (data: any) => string | null,
): (data: any) => string | null {
  return (data) => {
    if (data?.ok !== true) return `期望 ok=true，实际 ${JSON.stringify(data?.ok)}`;
    if (data?.command !== command) {
      return `期望 command="${command}"，实际 ${JSON.stringify(data?.command)}`;
    }
    if (data?.result === undefined) return '信封里缺少 result 字段';
    if (data?.meta === undefined) return '信封里缺少 meta 字段';
    return extra ? extra(data) : null;
  };
}

function expectJsonError(command: string, kind: string): (data: any) => string | null {
  return (data) => {
    if (data?.ok !== false) return `期望 ok=false，实际 ${JSON.stringify(data?.ok)}`;
    if (data?.command !== command) {
      return `期望 command="${command}"，实际 ${JSON.stringify(data?.command)}`;
    }
    if (data?.result !== null) return `期望 result=null，实际 ${JSON.stringify(data?.result)}`;
    if (data?.error?.kind !== kind) {
      return `期望 error.kind="${kind}"，实际 ${JSON.stringify(data?.error?.kind)}`;
    }
    if (typeof data?.error?.message !== 'string' || data.error.message.length === 0) {
      return 'error.message 为空';
    }
    return null;
  };
}

function evaluate(testCase: Case, result: RunResult): CheckResult[] {
  const checks: CheckResult[] = [];
  const expectedExit = testCase.expect.exit ?? 0;

  checks.push({
    label: `退出码 = ${expectedExit}`,
    ok: result.exitCode === expectedExit,
    detail: `实际 ${result.exitCode}`,
  });

  if (testCase.expect.json !== undefined) {
    const parsed = parseJson(result.stdout);
    if (parsed.error !== undefined) {
      checks.push({ label: 'stdout 是可解析的 JSON', ok: false, detail: parsed.error });
    } else {
      checks.push({ label: 'stdout 是可解析的 JSON', ok: true });
      const failure = testCase.expect.json(parsed.value);
      checks.push({ label: 'JSON 内容符合预期', ok: failure === null, detail: failure ?? undefined });
    }
  }

  for (const needle of testCase.expect.stdoutIncludes ?? []) {
    const hit = result.stdout.includes(needle);
    checks.push({
      label: `stdout 含 ${JSON.stringify(needle)}`,
      ok: hit,
      detail: hit ? undefined : `stdout 前 200 字：${result.stdout.slice(0, 200)}`,
    });
  }

  for (const needle of testCase.expect.stderrIncludes ?? []) {
    const hit = result.stderr.includes(needle);
    checks.push({
      label: `stderr 含 ${JSON.stringify(needle)}`,
      ok: hit,
      detail: hit ? undefined : `stderr 前 200 字：${result.stderr.slice(0, 200)}`,
    });
  }

  if (testCase.expect.singleJsonOutput === true) {
    const startsWithJson = result.stdout.trimStart().startsWith('{');
    const hasBareHelp = /^Usage:/m.test(result.stdout);
    checks.push({
      label: '只输出一份（stdout 以 { 开头、无裸帮助文本）',
      ok: startsWithJson && !hasBareHelp,
      detail: `开头：${JSON.stringify(result.stdout.slice(0, 40))}`,
    });
  }

  if (testCase.expect.stderrEmpty === true) {
    const trimmedErr = result.stderr.trim();
    checks.push({
      label: 'stderr 为空（不重复输出 usage）',
      ok: trimmedErr === '',
      detail: trimmedErr === '' ? undefined : `stderr：${trimmedErr.slice(0, 160)}`,
    });
  }

  return checks;
}

/** 用例矩阵：覆盖每个命令的每种调用形态与错误路径。 */
function buildCases(ctx: {
  auth: { accessToken: string };
  noteId: string;
  htmlNoteId: string;
  tag: string;
  tempWithAuth: string;
  emptyDir: string;
  envDir: string;
}): Case[] {
  const cases: Case[] = [];
  const add = (testCase: Case): void => {
    cases.push(testCase);
  };
  const missing = `不存在-${MARKER}`;

  /* ------------------------------------------------------------ 全局 */
  add({ id: 'G1', group: '全局', title: '--version 输出版本号', args: ['--version'],
    expect: { stdoutIncludes: ['0.3.0'] } });
  add({ id: 'G2', group: '全局', title: '--help 以 JSON 信封返回全部命令', args: ['--help'],
    expect: {
      json: expectJsonOk('help', (d) => {
        if (d.result.target !== 'flomo') return `target=${d.result.target}`;
        const missing = ['list', 'get', 'search', 'write', 'delete', 'setup', 'auth', 'tag', 'doctor']
          .filter((name) => !d.result.help.includes(name));
        return missing.length === 0 ? null : `帮助里缺少：${missing.join(', ')}`;
      }),
      singleJsonOutput: true,
    } });
  add({ id: 'G3', group: '全局', title: '子命令帮助 flomo help list', args: ['help', 'list'],
    expect: {
      json: expectJsonOk('help', (d) =>
        d.result.target === 'list' && d.result.help.includes('默认最近 50 条')
          ? null
          : `target=${d.result.target}`,
      ),
      singleJsonOutput: true,
    } });
  add({ id: 'G4', group: '全局', title: '未知命令 → 用法错误信封', args: ['nonsense'],
    expect: { exit: 2, json: expectJsonError('nonsense', 'USAGE') } });
  add({ id: 'G5', group: '全局', title: '缺少必需参数 flomo get', args: ['get'],
    expect: { exit: 2, json: expectJsonError('get', 'USAGE') } });
  add({ id: 'G6', group: '全局', title: '全局 --json 对笔记命令无副作用', args: ['list', '1', '--json'],
    expect: { json: expectJsonOk('list') } });
  add({ id: 'G7', group: '全局', title: 'FLOMO_HOME 指定配置目录生效', args: ['list', '1'],
    env: { FLOMO_HOME: ctx.tempWithAuth }, expect: { json: expectJsonOk('list') } });
  add({ id: 'G8', group: '全局', title: '配置目录无凭据 → AUTH 并指向 setup',
    args: ['list', '--data-dir', ctx.emptyDir],
    expect: { exit: 3, json: expectJsonError('list', 'AUTH'), stdoutIncludes: ['flomo setup'] } });
  add({ id: 'G9', group: '全局', title: '裸执行 flomo → 只输出一份帮助信封', args: [],
    expect: {
      json: expectJsonOk('help', (d) => (d.meta.reason ? null : '缺少 reason 说明')),
      singleJsonOutput: true,
    } });
  add({ id: 'G10', group: '全局', title: 'list --help 指向该子命令', args: ['list', '--help'],
    expect: {
      json: expectJsonOk('help', (d) => (d.result.target === 'list' ? null : `target=${d.result.target}`)),
      singleJsonOutput: true,
    } });
  add({ id: 'G11', group: '全局', title: '--version 也套信封', args: ['--version'],
    expect: { json: expectJsonOk('version', (d) => (d.result.version === '0.3.0' ? null : `version=${d.result.version}`)), stderrEmpty: true, singleJsonOutput: true } });
  add({ id: 'G15', group: '全局', title: '--json --version 输出相同（兼容开关）', args: ['--json', '--version'],
    expect: { json: expectJsonOk('version', (d) => (d.result.version === '0.3.0' ? null : `version=${d.result.version}`)), stderrEmpty: true } });
  add({ id: 'G12', group: '全局', title: 'delete 缺参数 → 只有一份 JSON 信封', args: ['delete'],
    expect: {
      exit: 2,
      json: expectJsonError('delete', 'USAGE'),
      stderrEmpty: true,
      singleJsonOutput: true,
    } });
  add({ id: 'G13', group: '全局', title: '选项缺取值 setup --import → 只有一份 JSON 信封',
    args: ['setup', '--import'],
    expect: {
      exit: 2,
      json: expectJsonError('setup', 'USAGE'),
      stdoutIncludes: ['argument missing'],
      stderrEmpty: true,
      singleJsonOutput: true,
    } });
  add({ id: 'G14', group: '全局', title: '--human 时额外把 usage 写到 stderr', args: ['--human', 'delete'],
    expect: {
      exit: 2,
      json: expectJsonError('delete', 'USAGE'),
      stderrIncludes: ['missing required argument'],
      singleJsonOutput: true,
    } });

  /* ------------------------------------------------------------ list */
  add({ id: 'L1', group: 'list', title: '默认列出最近 50 条', args: ['list'],
    expect: { json: expectJsonOk('list', (d) => (d.meta.requested === 50 ? null : `requested=${d.meta.requested}`)) } });
  add({ id: 'L2', group: 'list', title: '位置参数指定条数 list 1', args: ['list', '1'],
    expect: { json: expectJsonOk('list', (d) => (d.meta.count <= 1 ? null : `count=${d.meta.count}`)) } });
  add({ id: 'L3', group: 'list', title: '--list 等价写法', args: ['list', '--list', '1'],
    expect: { json: expectJsonOk('list', (d) => (d.meta.requested === 1 ? null : `requested=${d.meta.requested}`)) } });
  add({ id: 'L4', group: 'list', title: 'all 取全部', args: ['list', 'all'],
    expect: { json: expectJsonOk('list', (d) => (d.meta.requested === 'all' ? null : `requested=${d.meta.requested}`)) } });
  add({ id: 'L5', group: 'list', title: '非法条数 abc → 用法错误', args: ['list', 'abc'],
    expect: { exit: 2, json: expectJsonError('list', 'USAGE') } });
  add({ id: 'L6', group: 'list', title: '条数 0 → 用法错误', args: ['list', '0'],
    expect: { exit: 2, json: expectJsonError('list', 'USAGE') } });
  add({ id: 'L7', group: 'list', title: '--tag 过滤标签', args: ['list', 'all', '--tag', ctx.tag],
    expect: { json: expectJsonOk('list', (d) => {
      if (d.meta.tag !== ctx.tag) return `tag=${d.meta.tag}`;
      if (d.meta.count < 1) return '没有命中带该标签的笔记';
      const bad = d.result.filter((n: any) => !n.tags.includes(ctx.tag));
      return bad.length === 0 ? null : `${bad.length} 条不含该标签`;
    }) } });
  add({ id: 'L8', group: 'list', title: '默认输出已去壳（不以 <p> 开头）', args: ['list', 'all'],
    expect: { json: expectJsonOk('list', (d) => {
      const note = d.result.find((n: any) => n.id === ctx.htmlNoteId);
      if (!note) return '样本里没有 HTML 笔记';
      return note.content.startsWith('<p>') ? '内容仍是原始 HTML，未去壳' : null;
    }) } });
  add({ id: 'L9', group: 'list', title: '--raw 保留原始 HTML', args: ['list', 'all', '--raw'],
    expect: { json: expectJsonOk('list', (d) => {
      const note = d.result.find((n: any) => n.id === ctx.htmlNoteId);
      if (!note) return '样本里没有 HTML 笔记';
      return note.content.startsWith('<p>') ? null : '--raw 没有返回原始 HTML';
    }) } });
  add({ id: 'L10', group: 'list', title: '--content-only 把正文放在 result.text', args: ['list', '1', '--content-only'],
    expect: { json: expectJsonOk('list', (d) => (typeof d.result.text === 'string' && d.meta.count === 1 ? null : `text=${typeof d.result.text} count=${d.meta.count}`)), stderrEmpty: true } });
  add({ id: 'L11', group: 'list', title: '--dry-run 只给请求计划（含签名）', args: ['list', '--dry-run'],
    expect: { json: expectJsonOk('list', (d) => {
      if (d.meta.dryRun !== true || d.result !== null) return 'dry-run 元数据不正确';
      const url = d.meta.plan?.[0]?.url ?? '';
      if (!url.includes('/memo/updated/')) return `plan.url 路径不对：${url}`;
      return url.includes('sign=') && url.includes('timestamp=') ? null : 'plan.url 缺少签名参数';
    }) } });
  add({ id: 'L12', group: 'list', title: '--visible 过程写 stderr、stdout 仍是 JSON', args: ['list', '1', '--visible'],
    expect: { json: expectJsonOk('list'), stderrIncludes: ['数据目录'] } });

  /* ------------------------------------------------------------- get */
  add({ id: 'E1', group: 'get', title: '按 ID 精确获取', args: ['get', ctx.noteId],
    expect: { json: expectJsonOk('get', (d) => (d.result[0]?.id === ctx.noteId ? null : '返回的 ID 不匹配')) } });
  add({ id: 'E2', group: 'get', title: '--raw 输出原始 HTML', args: ['get', ctx.htmlNoteId, '--raw'],
    expect: { json: expectJsonOk('get', (d) => (d.result[0].content.startsWith('<p>') ? null : '不含原始 HTML')) } });
  add({ id: 'E3', group: 'get', title: '--content-only 正文进 result.text', args: ['get', ctx.noteId, '--content-only'],
    expect: { json: expectJsonOk('get', (d) => (d.result.text.includes(MARKER) ? null : 'result.text 不含笔记内容')) } });
  add({ id: 'E4', group: 'get', title: '--raw --content-only 原始内容进 result.text', args: ['get', ctx.htmlNoteId, '--raw', '--content-only'],
    expect: { json: expectJsonOk('get', (d) => (d.result.text.includes('<p') && d.meta.raw === true ? null : `raw=${d.meta.raw}`)) } });
  add({ id: 'E5', group: 'get', title: '批量获取两个 ID', args: ['get', ctx.noteId, ctx.htmlNoteId],
    expect: { json: expectJsonOk('get', (d) => (d.meta.count === 2 ? null : `count=${d.meta.count}`)) } });
  add({ id: 'E6', group: 'get', title: '批量部分失败 → ok=true + failures + 退出码 1',
    args: ['get', ctx.noteId, missing],
    expect: { exit: 1, json: expectJsonOk('get', (d) => (d.meta.failures.length === 1 ? null : `failures=${d.meta.failures.length}`)) } });
  add({ id: 'E7', group: 'get', title: '全部失败 → ok=false 且退出码 1', args: ['get', missing],
    expect: { exit: 1, json: expectJsonError('get', 'API') } });
  add({ id: 'E8', group: 'get', title: '--dry-run 给出请求计划', args: ['get', ctx.noteId, '--dry-run'],
    expect: { json: expectJsonOk('get', (d) => (d.meta.plan[0].url.includes(ctx.noteId) ? null : 'plan 未包含 ID')) } });
  add({ id: 'E9', group: 'get', title: '--visible 打印内部请求', args: ['get', ctx.noteId, '--visible'],
    expect: { json: expectJsonOk('get'), stderrIncludes: [`GET /memo/${ctx.noteId}`] } });

  /* ---------------------------------------------------------- search */
  add({ id: 'S1', group: 'search', title: '关键词命中', args: ['search', MARKER],
    expect: { json: expectJsonOk('search', (d) => (d.meta.count >= 1 ? null : `count=${d.meta.count}`)) } });
  add({ id: 'S2', group: 'search', title: '无命中 → result=null 且退出码 0', args: ['search', missing],
    expect: { json: expectJsonOk('search', (d) => (d.result === null && d.meta.count === 0 ? null : `result=${JSON.stringify(d.result)}`)) } });
  add({ id: 'S3', group: 'search', title: '多关键词为 OR 语义', args: ['search', missing, MARKER],
    expect: { json: expectJsonOk('search', (d) => (d.meta.queries.length === 2 && d.meta.count >= 1 ? null : `queries=${d.meta.queries.length} count=${d.meta.count}`)) } });
  add({ id: 'S4', group: 'search', title: '按标签限定检索范围', args: ['search', MARKER, '--tag', ctx.tag],
    expect: { json: expectJsonOk('search', (d) => (d.meta.tag === ctx.tag ? null : `tag=${d.meta.tag}`)) } });
  add({ id: 'S5', group: 'search', title: '搜索可命中 HTML 笔记的正文', args: ['search', '恭喜你'],
    expect: { json: expectJsonOk('search', (d) => (d.meta.count >= 1 ? null : '没有命中 HTML 笔记')) } });
  add({ id: 'S6', group: 'search', title: '--content-only 命中正文进 result.text', args: ['search', MARKER, '--content-only'],
    expect: { json: expectJsonOk('search', (d) => (d.result.text.length > 0 ? null : 'result.text 为空')) } });
  add({ id: 'S7b', group: 'search', title: '--content-only 无命中时 text 为空串', args: ['search', `${MARKER}-不存在`, '--content-only'],
    expect: { json: expectJsonOk('search', (d) => (d.result.text === '' && d.meta.count === 0 ? null : `text=${JSON.stringify(d.result.text)} count=${d.meta.count}`)) } });
  add({ id: 'S7', group: 'search', title: '--dry-run 给出请求计划', args: ['search', MARKER, '--dry-run'],
    expect: { json: expectJsonOk('search', (d) => (d.meta.dryRun === true && d.result === null ? null : 'dry-run 未生效')) } });
  add({ id: 'S8', group: 'search', title: '--visible 打印读取进度', args: ['search', MARKER, '--visible'],
    expect: { json: expectJsonOk('search'), stderrIncludes: ['已读取'] } });

  /* -------------------------------------------------- setup / auth */
  add({ id: 'P1', group: 'setup', title: '--print-code 打印控制台代码（JSON，stderr 为空）', args: ['setup', '--print-code'],
    expect: { json: expectJsonOk('setup', (d) => (d.result.consoleCode?.includes("localStorage.getItem('me')") ? null : 'result.consoleCode 缺少代码')), stderrEmpty: true } });
  add({ id: 'P2', group: 'setup', title: '无参数 → 打印引导且退出码 2', args: ['setup'],
    expect: { exit: 2, json: expectJsonOk('setup', (d) => (d.result.configured === false ? null : 'configured 应为 false')), stdoutIncludes: ['v.flomoapp.com/mine', 'flomo setup --import -'], stderrEmpty: true } });
  add({ id: 'P3', group: 'setup', title: '--token 导入并联网校验（临时目录）',
    args: ['setup', '--token', ctx.auth.accessToken, '--data-dir', path.join(ctx.emptyDir, 'setup-ok'), '--json'],
    expect: { json: expectJsonOk('setup', (d) => (d.result.verified === true ? null : 'verified 不为 true')) } });
  add({ id: 'P4', group: 'setup', title: '无效 token → AUTH 并提示重新获取',
    args: ['setup', '--token', 'not-a-real-token', '--data-dir', path.join(ctx.emptyDir, 'setup-bad')],
    expect: { exit: 3, json: expectJsonError('setup', 'AUTH'), stdoutIncludes: ['鉴权文件不可用'] } });
  add({ id: 'P5', group: 'setup', title: '--import - 从 stdin 导入控制台 JSON',
    args: ['setup', '--import', '-', '--data-dir', path.join(ctx.emptyDir, 'setup-stdin'), '--json'],
    stdin: JSON.stringify({
      accessToken: ctx.auth.accessToken,
      deviceId: 'verify-device',
      platform: 'Web',
      deviceModel: 'Chrome',
    }),
    expect: { json: expectJsonOk('setup', (d) => (d.result.verified === true ? null : 'verified 不为 true')) } });
  add({ id: 'P6', group: 'setup', title: '--no-verify 只写入不校验',
    args: ['setup', '--token', ctx.auth.accessToken, '--no-verify', '--data-dir', path.join(ctx.emptyDir, 'setup-noverify'), '--json'],
    expect: { json: expectJsonOk('setup', (d) => (d.result.verified === false ? null : 'verified 应为 false')) } });
  add({ id: 'P12', group: 'setup', title: '--import 内联 JSON 并校验',
    args: ['setup', '--import', JSON.stringify({ accessToken: ctx.auth.accessToken, deviceId: 'inline-device', platform: 'Web', deviceModel: 'Chrome' }), '--data-dir', path.join(ctx.emptyDir, 'setup-inline'), '--json'],
    expect: { json: expectJsonOk('setup', (d) => (d.result.verified === true ? null : 'verified 不为 true')) } });
  add({ id: 'P13', group: 'setup', title: '--import 指向不存在的文件 → 给出三种写法',
    args: ['setup', '--import', './no-such-auth.json', '--data-dir', path.join(ctx.emptyDir, 'setup-missing')],
    expect: { exit: 2, json: expectJsonError('setup', 'USAGE'), stdoutIncludes: ['三种写法'] } });
  add({ id: 'P14', group: 'setup', title: '--import 与 --clipboard 互斥',
    args: ['setup', '--import', '-', '--clipboard'],
    expect: { exit: 2, json: expectJsonError('setup', 'USAGE'), stdoutIncludes: ['只能选一个'] } });
  add({ id: 'P7', group: 'auth', title: 'auth status 默认输出 JSON，--human 才写 stderr',
    args: ['--human', 'auth', 'status'],
    expect: { json: expectJsonOk('auth status'), stderrIncludes: ['登录态有效'] } });
  add({ id: 'P8', group: 'auth', title: 'auth status --json 信封统一', args: ['--json', 'auth', 'status'],
    expect: { json: expectJsonOk('auth status', (d) => (d.result.account?.name ? null : '缺少账号信息')) } });
  add({ id: 'P9', group: 'auth', title: 'auth import 等价导入（JSON + --human 提示）',
    args: ['--human', 'auth', 'import', '--token', ctx.auth.accessToken, '--data-dir', path.join(ctx.emptyDir, 'auth-import')],
    expect: { json: expectJsonOk('auth import'), stderrIncludes: ['已导入'] } });
  add({ id: 'P10', group: 'auth', title: 'auth logout 删除凭据（JSON + --human 提示）',
    args: ['--human', 'auth', 'logout', '--data-dir', ctx.tempWithAuth],
    expect: { json: expectJsonOk('auth logout'), stderrIncludes: ['已删除'] } });
  add({ id: 'P11', group: 'auth', title: '注销后该目录不可用', args: ['list', '--data-dir', ctx.tempWithAuth],
    expect: { exit: 3, json: expectJsonError('list', 'AUTH') } });

  /* ------------------------------------------------------ tag / doctor */
  add({ id: 'T1', group: 'tag', title: 'tag list 默认 JSON，--human 才写 stderr',
    args: ['--human', 'tag', 'list'],
    expect: { json: expectJsonOk('tag list'), stderrIncludes: ['个标签'] } });
  add({ id: 'T2', group: 'tag', title: 'tag list --json 信封统一', args: ['--json', 'tag', 'list'],
    expect: { json: expectJsonOk('tag list', (d) => (typeof d.result.count === 'number' ? null : '缺少 count')) } });
  add({ id: 'T3', group: 'tag', title: 'tag get 命中标签', args: ['tag', 'get', ctx.tag],
    expect: { exit: 0 } });
  add({ id: 'T4', group: 'tag', title: 'tag get 未命中不报错（JSON + --human 提示）',
    args: ['--human', 'tag', 'get', `不存在标签-${MARKER}`],
    expect: { json: expectJsonOk('tag get', (d) => (d.result.found === null ? null : 'found 应为 null')), stderrIncludes: ['未找到标签'] } });
  add({ id: 'D1', group: 'doctor', title: 'doctor 全部检查通过（JSON + --human 详情）',
    args: ['--human', 'doctor'],
    expect: { json: expectJsonOk('doctor'), stderrIncludes: ['✔ auth', '✔ contract', '✔ user/me', '✔ memo/updated', '✔ tag/tree'] } });
  add({ id: 'D2', group: 'doctor', title: 'doctor --json 信封统一', args: ['--json', 'doctor'],
    expect: { json: expectJsonOk('doctor', (d) => (d.result.checks.length >= 5 ? null : `checks=${d.result.checks.length}`)) } });
  add({ id: 'D3', group: 'doctor', title: 'doctor --refresh-contract 重新提取契约',
    args: ['doctor', '--refresh-contract', '--json'],
    expect: { json: expectJsonOk('doctor', (d) => (d.result.contractSource === 'fetched' ? null : `contractSource=${d.result.contractSource}`)) } });

  /* --------------------------------------------- 机器自动化（环境变量） */
  const authJson = JSON.stringify({
    accessToken: ctx.auth.accessToken,
    deviceId: 'env-device',
    platform: 'Web',
    deviceModel: 'Edge',
  });
  add({ id: 'M1', group: '机器自动化', title: 'FLOMO_AUTH_JSON 注入即可用（配置目录为空）',
    args: ['list', '1', '--data-dir', ctx.envDir],
    env: { FLOMO_AUTH_JSON: authJson },
    expect: { json: expectJsonOk('list') } });
  add({ id: 'M2', group: '机器自动化', title: 'FLOMO_TOKEN 只给裸 token 也能用',
    args: ['list', '1', '--data-dir', ctx.envDir],
    env: { FLOMO_TOKEN: ctx.auth.accessToken },
    expect: { json: expectJsonOk('list') } });
  add({ id: 'M3', group: '机器自动化', title: 'auth status 报告来源为环境变量且只读',
    args: ['--json', 'auth', 'status', '--data-dir', ctx.envDir],
    env: { FLOMO_AUTH_JSON: authJson },
    expect: { json: expectJsonOk('auth status', (d) =>
      d.result.source === 'env:FLOMO_AUTH_JSON' && d.result.readOnly === true
        ? null
        : `source=${d.result.source} readOnly=${d.result.readOnly}`) } });
  add({ id: 'M4', group: '机器自动化', title: 'doctor 的 auth 检查项显示凭据来源',
    args: ['--json', 'doctor', '--data-dir', ctx.envDir],
    env: { FLOMO_AUTH_JSON: authJson },
    expect: { json: expectJsonOk('doctor', (d) => {
      const authCheck = d.result.checks.find((item: any) => item.name === 'auth');
      return authCheck?.detail?.includes('env:FLOMO_AUTH_JSON') ? null : `auth 检查项=${JSON.stringify(authCheck)}`;
    }) } });
  add({ id: 'M5', group: '机器自动化', title: '环境变量内容非法 → AUTH 点明变量名',
    args: ['list', '1', '--data-dir', ctx.envDir],
    env: { FLOMO_TOKEN: '{这不是 JSON' },
    expect: { exit: 3, json: expectJsonError('list', 'AUTH'), stdoutIncludes: ['FLOMO_TOKEN'] } });

  /* ------------------------------------------- 默认输出恒为 JSON 的回归 */
  add({ id: 'N1', group: '输出规范', title: 'doctor 默认输出 JSON 且 stderr 为空', args: ['doctor'],
    expect: { json: expectJsonOk('doctor'), stderrEmpty: true } });
  add({ id: 'N2', group: '输出规范', title: 'tag list 默认输出 JSON 且 stderr 为空', args: ['tag', 'list'],
    expect: { json: expectJsonOk('tag list'), stderrEmpty: true } });
  add({ id: 'N3', group: '输出规范', title: 'auth status 默认输出 JSON 且 stderr 为空', args: ['auth', 'status'],
    expect: { json: expectJsonOk('auth status'), stderrEmpty: true } });
  add({ id: 'N4', group: '输出规范', title: 'tag get 默认输出 JSON 且 stderr 为空', args: ['tag', 'get', ctx.tag],
    expect: { json: expectJsonOk('tag get'), stderrEmpty: true } });
  add({ id: 'N5', group: '输出规范', title: '不带 --json 的 list 也是 JSON', args: ['list', '1'],
    expect: { json: expectJsonOk('list'), stderrEmpty: true } });
  add({ id: 'N6', group: '输出规范', title: '不带 --json 的 search 也是 JSON', args: ['search', MARKER],
    expect: { json: expectJsonOk('search'), stderrEmpty: true } });
  add({ id: 'N7', group: '输出规范', title: '--human --help：stdout JSON + stderr 帮助文本',
    args: ['--human', '--help'],
    expect: { json: expectJsonOk('help'), stderrIncludes: ['Usage: flomo'], singleJsonOutput: true } });
  add({ id: 'N8', group: '输出规范', title: '每个子命令的 --help 都是 JSON 信封', args: ['write', '--help'],
    expect: { json: expectJsonOk('help', (d) => (d.result.target === 'write' ? null : `target=${d.result.target}`)), stderrEmpty: true } });

  return cases;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderHtml(report: any): string {
  const groups: string[] = [];
  for (const item of report.results) if (!groups.includes(item.group)) groups.push(item.group);

  const cards = `<div class="cards">
      <div class="card"><div class="k">用例总数</div><div class="v">${report.summary.total}</div></div>
      <div class="card ok"><div class="k">通过</div><div class="v">${report.summary.passed}</div></div>
      <div class="card ${report.summary.failed > 0 ? 'bad' : ''}"><div class="k">失败</div><div class="v">${report.summary.failed}</div></div>
      <div class="card"><div class="k">断言</div><div class="v">${report.summary.checks}</div></div>
      <div class="card"><div class="k">总耗时</div><div class="v">${(report.summary.durationMs / 1000).toFixed(1)}s</div></div>
    </div>`;

  const failures = report.results.filter((item: any) => !item.ok);
  const failSection =
    failures.length === 0
      ? ''
      : `<section class="failures"><h2>失败用例（${failures.length}）</h2>${failures
          .map(
            (item: any) =>
              `<div class="fail-item"><b>${escapeHtml(item.id)}　${escapeHtml(item.title)}</b>
          <div class="cmd">${escapeHtml(item.command)}</div>
          <ul>${item.checks
            .filter((check: any) => !check.ok)
            .map((check: any) => `<li>${escapeHtml(check.label)}${check.detail ? ` — ${escapeHtml(check.detail)}` : ''}</li>`)
            .join('')}</ul></div>`,
          )
          .join('')}</section>`;

  const caseHtml = (item: any): string => `
    <details class="case ${item.ok ? 'pass' : 'fail'}" data-status="${item.ok ? 'pass' : 'fail'}">
      <summary>
        <span class="badge">${item.ok ? 'PASS' : 'FAIL'}</span>
        <span class="cid">${escapeHtml(item.id)}</span>
        <span class="ctitle">${escapeHtml(item.title)}</span>
        <span class="meta">exit=${item.exitCode} · ${item.durationMs}ms</span>
      </summary>
      <div class="body">
        <div class="row"><span class="lbl">命令</span><code>${escapeHtml(item.command)}</code></div>
        ${item.note ? `<div class="row"><span class="lbl">说明</span><span>${escapeHtml(item.note)}</span></div>` : ''}
        <div class="row"><span class="lbl">断言</span><ul class="checks">${item.checks
          .map(
            (check: any) =>
              `<li class="${check.ok ? 'ok' : 'bad'}">${check.ok ? '✔' : '✖'} ${escapeHtml(check.label)}${
                check.detail ? ` — <span class="detail">${escapeHtml(check.detail)}</span>` : ''
              }</li>`,
          )
          .join('')}</ul></div>
        <div class="row"><span class="lbl">stdout</span><pre>${escapeHtml(item.stdout || '(空)')}</pre></div>
        <div class="row"><span class="lbl">stderr</span><pre class="dim">${escapeHtml(item.stderr || '(空)')}</pre></div>
      </div>
    </details>`;

  const sections = groups
    .map((group) => {
      const items = report.results.filter((item: any) => item.group === group);
      const passed = items.filter((item: any) => item.ok).length;
      return `<section class="group">
        <h2>${escapeHtml(group)} <span class="rate">${passed}/${items.length}</span></h2>
        ${items.map(caseHtml).join('')}
      </section>`;
    })
    .join('');

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>flomo CLI 验收报告</title>
<style>
  :root { --ok:#0f7b3f; --bad:#b3261e; --line:#e3e6ea; --ink:#1c1f23; --dim:#6b7280; --bg:#f6f7f9; --accent:#2f6feb; }
  * { box-sizing:border-box; }
  body { margin:0; padding:32px; background:var(--bg); color:var(--ink);
    font:14px/1.6 -apple-system,"Segoe UI","Microsoft YaHei",Roboto,sans-serif; }
  h1 { font-size:22px; margin:0 0 4px; }
  h2 { font-size:16px; margin:28px 0 10px; display:flex; gap:8px; align-items:baseline; }
  .sub { color:var(--dim); margin-bottom:20px; }
  .env { background:#fff; border:1px solid var(--line); border-radius:10px; padding:14px 16px; margin-bottom:18px; }
  .env div { display:flex; gap:10px; }
  .env b { min-width:110px; color:var(--dim); font-weight:500; }
  .cards { display:flex; gap:12px; flex-wrap:wrap; margin-bottom:8px; }
  .card { background:#fff; border:1px solid var(--line); border-radius:10px; padding:12px 16px; min-width:110px; }
  .card .k { color:var(--dim); font-size:12px; }
  .card .v { font-size:22px; font-weight:600; }
  .card.ok .v { color:var(--ok); }
  .card.bad { border-color:#f3c2c0; background:#fff6f5; }
  .card.bad .v { color:var(--bad); }
  .failures { background:#fff6f5; border:1px solid #f3c2c0; border-radius:10px; padding:14px 16px; margin:18px 0; }
  .failures h2 { margin-top:0; color:var(--bad); }
  .fail-item { margin-bottom:12px; }
  .cmd { color:var(--dim); font-family:ui-monospace,Consolas,monospace; font-size:12.5px; }
  .rate { color:var(--dim); font-size:13px; font-weight:400; }
  .case { background:#fff; border:1px solid var(--line); border-radius:8px; margin-bottom:8px; }
  .case.fail { border-color:#f3c2c0; }
  summary { display:flex; gap:10px; align-items:center; padding:10px 14px; cursor:pointer; list-style:none; }
  summary::-webkit-details-marker { display:none; }
  .badge { font-size:11px; font-weight:700; letter-spacing:.04em; padding:2px 7px; border-radius:5px; background:#e8f5ee; color:var(--ok); }
  .case.fail .badge { background:#fdecea; color:var(--bad); }
  .cid { font-family:ui-monospace,Consolas,monospace; color:var(--dim); font-size:12.5px; min-width:34px; }
  .ctitle { flex:1; }
  .meta { color:var(--dim); font-size:12.5px; font-family:ui-monospace,Consolas,monospace; }
  .body { border-top:1px solid var(--line); padding:12px 14px; }
  .row { display:flex; gap:12px; margin-bottom:10px; }
  .lbl { min-width:60px; color:var(--dim); }
  code, pre { font-family:ui-monospace,Consolas,"Courier New",monospace; font-size:12.5px; }
  code { background:#f2f4f7; padding:2px 6px; border-radius:4px; word-break:break-all; }
  pre { margin:0; background:#0f172a; color:#e2e8f0; padding:10px 12px; border-radius:6px;
    max-height:340px; overflow:auto; white-space:pre-wrap; word-break:break-word; flex:1; }
  pre.dim { background:#1e293b; color:#cbd5e1; }
  ul.checks { margin:0; padding-left:18px; flex:1; }
  ul.checks li.ok { color:var(--ok); }
  ul.checks li.bad { color:var(--bad); }
  .detail { color:var(--dim); }
  .toolbar { display:flex; gap:8px; align-items:center; margin:18px 0 6px; flex-wrap:wrap; }
  .toolbar input { padding:7px 10px; border:1px solid var(--line); border-radius:7px; min-width:240px; }
  .toolbar button { padding:7px 12px; border:1px solid var(--line); background:#fff; border-radius:7px; cursor:pointer; }
  .toolbar button.on { border-color:var(--accent); color:var(--accent); }
  .hidden { display:none; }
  footer { color:var(--dim); margin-top:28px; font-size:12.5px; }
</style>
</head>
<body>
  <h1>flomo CLI 全量验收报告</h1>
  <div class="sub">生成于 ${escapeHtml(report.generatedAt)}　·　覆盖所有命令与调用形态</div>

  <div class="env">
    <div><b>CLI 版本</b><span>${escapeHtml(report.env.cliVersion)}</span></div>
    <div><b>Node</b><span>${escapeHtml(report.env.node)}</span></div>
    <div><b>系统</b><span>${escapeHtml(report.env.platform)}</span></div>
    <div><b>配置目录</b><span>${escapeHtml(report.env.dataDir)}</span></div>
    <div><b>账号</b><span>${escapeHtml(report.env.account)}</span></div>
    <div><b>临时数据</b><span>${escapeHtml(report.env.cleanup)}</span></div>
  </div>

  ${cards}
  ${failSection}

  <div class="toolbar">
    <input id="q" placeholder="过滤：用例编号 / 标题 / 命令">
    <button id="onlyFail">只看失败</button>
    <button id="expandAll">全部展开</button>
    <button id="collapseAll">全部收起</button>
  </div>
  <div id="groups">${sections}</div>
  <footer>由 scripts/verify.ts 生成；report/verify-report.json 含同样的原始数据。</footer>
<script>
  var q = document.getElementById('q');
  var onlyFail = document.getElementById('onlyFail');
  var cases = Array.prototype.slice.call(document.querySelectorAll('.case'));
  var failOnly = false;
  function apply() {
    var needle = q.value.trim().toLowerCase();
    cases.forEach(function (el) {
      var matchText = needle === '' || el.textContent.toLowerCase().indexOf(needle) >= 0;
      var matchFail = !failOnly || el.dataset.status === 'fail';
      el.classList.toggle('hidden', !(matchText && matchFail));
    });
    Array.prototype.forEach.call(document.querySelectorAll('.group'), function (group) {
      var visible = Array.prototype.some.call(group.querySelectorAll('.case'), function (el) {
        return !el.classList.contains('hidden');
      });
      group.classList.toggle('hidden', !visible);
    });
  }
  q.addEventListener('input', apply);
  onlyFail.addEventListener('click', function () {
    failOnly = !failOnly;
    onlyFail.classList.toggle('on', failOnly);
    apply();
  });
  document.getElementById('expandAll').addEventListener('click', function () {
    cases.forEach(function (el) { el.open = true; });
  });
  document.getElementById('collapseAll').addEventListener('click', function () {
    cases.forEach(function (el) { el.open = false; });
  });
</script>
</body>
</html>`;
}

/* -------------------------------------------------------------- 准备 */

if (!fs.existsSync(ENTRY)) {
  console.error(`找不到 ${ENTRY}，请先执行 npm run build`);
  process.exit(1);
}

const { client, auth } = await createClient({});
const dataDir = resolveDataDir();
const baseContract = (await loadContract(dataDir)).contract;

async function listAll(): Promise<any[]> {
  return (
    (await client.call<any[]>('GET', '/memo/updated/', {
      params: { limit: 200, latest_updated_at: 0, tz: client.timezone },
    })) ?? []
  );
}

async function noteText(id: string): Promise<string | null> {
  try {
    const memo = await client.call<any>('GET', `/memo/${encodeURIComponent(id)}`);
    return contentToPlainText(memoContent(memo));
  } catch {
    return null;
  }
}

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'flomo-verify-'));
const emptyDir = path.join(tempRoot, 'empty');
const tempWithAuth = path.join(tempRoot, 'with-auth');
const driftDir = path.join(tempRoot, 'drift');
const unreachableDir = path.join(tempRoot, 'unreachable');
const expiredDir = path.join(tempRoot, 'expired');
const envDir = path.join(tempRoot, 'env-only');
for (const dir of [emptyDir, tempWithAuth, driftDir, unreachableDir, expiredDir, envDir]) {
  fs.mkdirSync(dir, { recursive: true });
}
fs.copyFileSync(authFile(dataDir), path.join(tempWithAuth, 'auth.json'));
for (const dir of [driftDir, unreachableDir]) {
  fs.copyFileSync(authFile(dataDir), path.join(dir, 'auth.json'));
}
const tamperedAt = new Date().toISOString();
fs.writeFileSync(
  path.join(driftDir, 'contract.json'),
  JSON.stringify({ ...baseContract, signSalt: '0'.repeat(32), fetchedAt: tamperedAt }, null, 2),
);
fs.writeFileSync(
  path.join(unreachableDir, 'contract.json'),
  JSON.stringify({ ...baseContract, baseV1: 'https://127.0.0.1:9/api/v1', fetchedAt: tamperedAt }, null, 2),
);
fs.writeFileSync(
  path.join(expiredDir, 'auth.json'),
  JSON.stringify(
    {
      accessToken: 'expired-token',
      deviceId: 'verify-device',
      platform: 'Web',
      deviceModel: 'Chrome',
      savedAt: tamperedAt,
    },
    null,
    2,
  ),
);

const beforeCount = (await listAll()).filter((memo) => !memo.deleted_at).length;

const scratchA = await client.call<any>('POST', '/memo', {
  baseUrl: client.baseV2,
  body: { content: `${MARKER} 验收笔记 A\n第二行内容` },
});
const scratchB = await client.call<any>('POST', '/memo', {
  baseUrl: client.baseV2,
  body: { content: `${MARKER} 验收笔记 B #${MARKER}` },
});
const noteAId = memoSlug(scratchA);
const noteBId = memoSlug(scratchB);
const htmlNote = (await listAll()).find(
  (memo) => typeof memo.content === 'string' && memo.content.startsWith('<p>'),
);

const cases = buildCases({
  auth,
  noteId: noteAId,
  htmlNoteId: htmlNote ? memoSlug(htmlNote) : noteBId,
  tag: MARKER,
  tempWithAuth,
  emptyDir,
  envDir,
});

console.log(`准备：临时笔记 ${noteAId} / ${noteBId}，用例 ${cases.length} 条，起始存活笔记 ${beforeCount} 条\n`);

/* ------------------------------------------------------------ 执行矩阵 */

const results: CaseResult[] = [];

for (const testCase of cases) {
  const run = await runCli(testCase.args, { env: testCase.env, stdin: testCase.stdin });
  const checks = evaluate(testCase, run);
  const ok = checks.every((check) => check.ok);
  results.push({
    id: testCase.id,
    group: testCase.group,
    title: testCase.title,
    args: testCase.args,
    command: `flomo ${testCase.args.join(' ')}`,
    ...(testCase.note ? { note: testCase.note } : {}),
    exitCode: run.exitCode,
    expectedExit: testCase.expect.exit ?? 0,
    durationMs: run.durationMs,
    stdout: run.stdout,
    stderr: run.stderr,
    checks,
    ok,
  });
  console.log(`${ok ? '✔' : '✖'} ${testCase.id.padEnd(4)} ${testCase.title}`);
  for (const check of checks.filter((item) => !item.ok)) {
    console.log(`      └ ${check.label}${check.detail ? ` — ${check.detail}` : ''}`);
  }
}

/* ------------------------------------------------- 顺序场景（会写数据） */

async function scenario(input: {
  id: string;
  group: string;
  title: string;
  args: string[];
  stdin?: string;
  env?: Record<string, string>;
  expectExit?: number;
  expectJson?: (data: any) => string | null;
  after?: (data: any, run: RunResult) => Promise<CheckResult[]> | CheckResult[];
  note?: string;
}): Promise<any> {
  const run = await runCli(input.args, {
    ...(input.stdin !== undefined ? { stdin: input.stdin } : {}),
    ...(input.env !== undefined ? { env: input.env } : {}),
  });
  const expectedExit = input.expectExit ?? 0;
  const checks: CheckResult[] = [
    { label: `退出码 = ${expectedExit}`, ok: run.exitCode === expectedExit, detail: `实际 ${run.exitCode}` },
  ];

  const parsed = parseJson(run.stdout);
  if (input.expectJson) {
    if (parsed.error !== undefined) {
      checks.push({ label: 'stdout 是可解析的 JSON', ok: false, detail: parsed.error });
    } else {
      checks.push({ label: 'stdout 是可解析的 JSON', ok: true });
      const failure = input.expectJson(parsed.value);
      checks.push({ label: 'JSON 内容符合预期', ok: failure === null, detail: failure ?? undefined });
    }
  }

  if (input.after) {
    checks.push(...(await input.after(parsed.error === undefined ? parsed.value : null, run)));
  }

  const ok = checks.every((check) => check.ok);
  results.push({
    id: input.id,
    group: input.group,
    title: input.title,
    args: input.args,
    command: `flomo ${input.args.join(' ')}`,
    ...(input.note ? { note: input.note } : {}),
    exitCode: run.exitCode,
    expectedExit,
    durationMs: run.durationMs,
    stdout: run.stdout,
    stderr: run.stderr,
    checks,
    ok,
  });
  console.log(`${ok ? '✔' : '✖'} ${input.id.padEnd(4)} ${input.title}`);
  for (const check of checks.filter((item) => !item.ok)) {
    console.log(`      └ ${check.label}${check.detail ? ` — ${check.detail}` : ''}`);
  }
  return parsed.value;
}

// dry-run 的副作用校验
await scenario({
  id: 'X1',
  group: '副作用校验',
  title: 'write --dry-run 不写入笔记',
  args: ['write', '--id', noteAId, '--context', '不应被写入的内容', '--dry-run'],
  expectJson: expectJsonOk('write', (data) =>
    data.meta.dryRun === true && data.result === null ? null : 'dry-run 元数据不正确',
  ),
  after: async (data) => {
    const text = await noteText(noteAId);
    return [
      {
        label: '笔记内容未被修改',
        ok: text !== null && !text.includes('不应被写入的内容'),
        detail: text === null ? '读不到笔记' : `实际：${text.slice(0, 60)}`,
      },
      {
        label: 'dry-run 预览里包含将要写入的内容',
        ok: JSON.stringify(data?.meta?.preview ?? '').includes('不应被写入的内容'),
        detail: 'preview 应展示写入后的结果',
      },
    ];
  },
});

await scenario({
  id: 'X2',
  group: '副作用校验',
  title: 'delete --dry-run 不删除笔记',
  args: ['delete', '--dry-run', noteBId],
  expectJson: expectJsonOk('delete', (data) =>
    data.meta.dryRun === true && data.result === null ? null : 'dry-run 元数据不正确',
  ),
  after: async () => {
    const text = await noteText(noteBId);
    return [
      {
        label: '笔记仍然存在',
        ok: text !== null,
        detail: text === null ? '笔记已被删除' : undefined,
      },
    ];
  },
});

/* ---- 写入链路 ---- */

let createdId = '';
await scenario({
  id: 'W1',
  group: '写入链路',
  title: '无 ID → 新建笔记并回读校验',
  args: ['write', '--context', `${MARKER} 场景新建`],
  expectJson: expectJsonOk('write', (data) => {
    if (data.meta.action !== 'create') return `action=${data.meta.action}`;
    if (data.result[0]?.verified !== true) return 'verified 不为 true';
    if (!data.meta.createdIds?.length) return '缺少 createdIds';
    return null;
  }),
  after: async (data) => {
    createdId = data?.result?.[0]?.id ?? '';
    const text = createdId ? await noteText(createdId) : null;
    return [
      {
        label: '服务端内容与写入一致',
        ok: text !== null && text.includes(`${MARKER} 场景新建`),
        detail: text === null ? '读不到新建的笔记' : undefined,
      },
    ];
  },
});

await scenario({
  id: 'W2',
  group: '写入链路',
  title: '--id + --context 追加到末尾',
  args: ['write', '--id', createdId, '--context', '追加行 W2'],
  expectJson: expectJsonOk('write', (data) =>
    data.meta.action === 'append' && data.result[0]?.verified === true ? null : 'action/verified 不正确',
  ),
  after: async () => {
    const text = await noteText(createdId);
    const lines = (text ?? '').split('\n');
    return [
      {
        label: '追加内容落在末尾',
        ok: lines.at(-1) === '追加行 W2',
        detail: `末行：${JSON.stringify(lines.at(-1))}`,
      },
    ];
  },
});

await scenario({
  id: 'W3',
  group: '写入链路',
  title: '--replace 整体替换',
  args: ['write', '--id', createdId, '--context', `${MARKER} 已整体替换`, '--replace'],
  expectJson: expectJsonOk('write', (data) =>
    data.meta.action === 'replace' && data.result[0]?.verified === true ? null : 'action/verified 不正确',
  ),
  after: async () => {
    const text = await noteText(createdId);
    return [
      {
        label: '原内容已被替换（不含追加行）',
        ok: text !== null && !text.includes('追加行 W2') && text.includes('已整体替换'),
        detail: text === null ? '读不到笔记' : `实际：${text.slice(0, 80)}`,
      },
    ];
  },
});

await scenario({
  id: 'W4',
  group: '写入链路',
  title: '位置参数写法 write <id> "<内容>"',
  args: ['write', noteAId, '位置参数追加 W4'],
  expectJson: expectJsonOk('write', (data) =>
    data.meta.action === 'append' && data.result[0]?.id === noteAId ? null : 'action/id 不正确',
  ),
  after: async () => {
    const text = await noteText(noteAId);
    return [{ label: '追加已生效', ok: (text ?? '').includes('位置参数追加 W4') }];
  },
});

await scenario({
  id: 'W5',
  group: '写入链路',
  title: '批量写入（--id a,b）',
  args: ['write', '--id', `${noteAId},${noteBId}`, '--context', '批量追加 W5'],
  expectJson: expectJsonOk('write', (data) =>
    data.meta.count === 2 && data.result.every((item: any) => item.verified) ? null : 'count/verified 不正确',
  ),
  after: async () => {
    const [a, b] = [await noteText(noteAId), await noteText(noteBId)];
    return [
      {
        label: '两条笔记都写入了内容',
        ok: (a ?? '').includes('批量追加 W5') && (b ?? '').includes('批量追加 W5'),
      },
    ];
  },
});

await scenario({
  id: 'W6',
  group: '写入链路',
  title: '--context - 从 stdin 读取内容',
  args: ['write', '--id', noteAId, '--context', '-'],
  stdin: '来自 stdin 的内容 W6',
  expectJson: expectJsonOk('write', (data) => (data.result[0]?.verified === true ? null : 'verified 不为 true')),
  after: async () => {
    const text = await noteText(noteAId);
    return [{ label: 'stdin 内容已写入', ok: (text ?? '').includes('来自 stdin 的内容 W6') }];
  },
});

await scenario({
  id: 'W7',
  group: '写入链路',
  title: '只给 ID 不给内容 → 用法错误且不写入',
  args: ['write', '--id', noteAId],
  expectExit: 2,
  expectJson: expectJsonError('write', 'USAGE'),
  after: async () => {
    const text = await noteText(noteAId);
    return [{ label: '笔记未被修改', ok: (text ?? '').includes('来自 stdin 的内容 W6') }];
  },
});

await scenario({
  id: 'W8',
  group: '写入链路',
  title: '--replace 但没有 ID → 用法错误',
  args: ['write', '--context', 'x', '--replace'],
  expectExit: 2,
  expectJson: expectJsonError('write', 'USAGE'),
});

await scenario({
  id: 'W9',
  group: '删除链路',
  title: '按 ID 删除单条笔记',
  args: ['delete', createdId],
  expectJson: expectJsonOk('delete', (data) => (data.meta.count === 1 ? null : `count=${data.meta.count}`)),
  after: async () => {
    const text = await noteText(createdId);
    return [{ label: '笔记已不可读（已删除）', ok: text === null, detail: text === null ? undefined : '仍能读到内容' }];
  },
});

const bulk = await Promise.all(
  [1, 2].map((index) =>
    client.call<any>('POST', '/memo', {
      baseUrl: client.baseV2,
      body: { content: `${MARKER} 批量删除样本 ${index}` },
    }),
  ),
);
const bulkIds = bulk.map((memo) => memoSlug(memo));
await scenario({
  id: 'W10',
  group: '删除链路',
  title: '批量删除两条笔记',
  args: ['delete', ...bulkIds],
  expectJson: expectJsonOk('delete', (data) => (data.meta.count === 2 ? null : `count=${data.meta.count}`)),
  after: async () => {
    const texts = await Promise.all(bulkIds.map((id) => noteText(id)));
    return [{ label: '两条都已删除', ok: texts.every((text) => text === null) }];
  },
});

await scenario({
  id: 'W11',
  group: '删除链路',
  title: '删除不存在的 ID → ok=false 且退出码 1',
  args: ['delete', `不存在-${MARKER}`],
  expectExit: 1,
  expectJson: expectJsonError('delete', 'API'),
});

/* ---- 契约与鉴权异常 ---- */

await scenario({
  id: 'M6',
  group: '机器自动化',
  title: '环境变量模式不落盘凭据（配置目录保持干净）',
  args: ['list', '1', '--data-dir', envDir],
  env: {
    FLOMO_AUTH_JSON: JSON.stringify({
      accessToken: auth.accessToken,
      deviceId: 'env-device',
      platform: 'Web',
      deviceModel: 'Edge',
    }),
  },
  expectJson: expectJsonOk('list'),
  after: () => [
    {
      label: '配置目录里没有 auth.json',
      ok: !fs.existsSync(path.join(envDir, 'auth.json')),
      detail: envDir,
    },
  ],
});

await scenario({
  id: 'A1',
  group: '异常与自愈',
  title: '签名盐值被改坏 → 自动重拉契约后成功',
  args: ['list', '1', '--data-dir', driftDir, '--visible'],
  expectJson: expectJsonOk('list'),
  after: async (_data, run) => {
    const healed = JSON.parse(fs.readFileSync(path.join(driftDir, 'contract.json'), 'utf8'));
    return [
      {
        label: '契约缓存已被修正为新盐值',
        ok: healed.signSalt === baseContract.signSalt,
        detail: `缓存盐值=${healed.signSalt}`,
      },
      {
        label: 'stderr 记录了自愈过程',
        ok: run.stderr.includes('重新提取'),
        detail: run.stderr.slice(0, 120),
      },
    ];
  },
});

await scenario({
  id: 'A2',
  group: '异常与自愈',
  title: '基址不可达 → NETWORK 错误（退出码 4）',
  args: ['list', '--data-dir', unreachableDir],
  expectExit: 4,
  expectJson: expectJsonError('list', 'NETWORK'),
});

await scenario({
  id: 'A3',
  group: '异常与自愈',
  title: '有凭据但 token 失效 → AUTH 且提示重新获取',
  args: ['list', '--data-dir', expiredDir],
  expectExit: 3,
  expectJson: expectJsonError('list', 'AUTH'),
  after: (_data, run) => [
    {
      label: 'stderr/stdout 提示重新获取 token',
      ok: `${run.stdout}${run.stderr}`.includes('flomo setup'),
      detail: '应指向 flomo setup',
    },
  ],
});

/* --------------------------------------------------------------- 清理 */

const remaining = await listAll();
const leftover = remaining
  .filter((memo) => !memo.deleted_at && contentToPlainText(memoContent(memo)).includes(MARKER))
  .map((memo) => memoSlug(memo));
for (const id of leftover) {
  await client.call('DELETE', `/memo/${encodeURIComponent(id)}`, { baseUrl: client.baseV2 });
}
const afterCleanup = (await listAll()).filter((memo) => !memo.deleted_at);
const leaked = afterCleanup.filter((memo) => contentToPlainText(memoContent(memo)).includes(MARKER));
const cleanupText =
  leaked.length === 0
    ? `已清理 ${leftover.length} 条临时笔记，存活笔记 ${beforeCount} → ${afterCleanup.length} 条`
    : `仍有 ${leaked.length} 条临时笔记未清理：${leaked.map((memo) => memoSlug(memo)).join(', ')}`;
fs.rmSync(tempRoot, { recursive: true, force: true });

/* --------------------------------------------------------- 生成报告 */

const summary = {
  total: results.length,
  passed: results.filter((item) => item.ok).length,
  failed: results.filter((item) => !item.ok).length,
  checks: results.reduce((sum, item) => sum + item.checks.length, 0),
  durationMs: results.reduce((sum, item) => sum + item.durationMs, 0),
};

const report = {
  generatedAt: new Date().toISOString(),
  env: {
    cliVersion: (await runCli(['--version'])).stdout.trim(),
    node: process.version,
    platform: `${process.platform} ${process.arch}`,
    dataDir,
    account: `${auth.nickname ?? '(无昵称)'} · userId=${auth.userId ?? '?'}`,
    cleanup: cleanupText,
  },
  summary,
  results,
};

fs.mkdirSync(REPORT_DIR, { recursive: true });
fs.writeFileSync(
  path.join(REPORT_DIR, 'verify-report.json'),
  `${JSON.stringify(report, null, 2)}\n`,
  'utf8',
);
fs.writeFileSync(path.join(REPORT_DIR, 'verify-report.html'), renderHtml(report), 'utf8');

console.log(`\n=== ${summary.passed}/${summary.total} 通过，${summary.failed} 失败，断言 ${summary.checks} 条 ===`);
console.log(`临时数据：${cleanupText}`);
console.log(`HTML 报告：${path.join(REPORT_DIR, 'verify-report.html')}`);
console.log(`JSON 报告：${path.join(REPORT_DIR, 'verify-report.json')}`);
process.exitCode = summary.failed === 0 && leaked.length === 0 ? 0 : 1;
