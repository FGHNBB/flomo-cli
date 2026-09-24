import { chromium, type Request as PlaywrightRequest } from 'playwright';
import {
  buildAuth,
  defaultDeviceModel,
  profileDir,
  saveAuth,
  saveStorageState,
  type AuthData,
} from '../core/auth.js';
import { FlomoError, errorMessage } from '../core/errors.js';
import { ensureDir } from '../core/paths.js';

export const DEFAULT_LOGIN_URL = 'https://v.flomoapp.com/mine';

export type BrowserChoice = 'msedge' | 'chrome' | 'chromium';

export interface LoginOptions {
  dataDir: string;
  browser?: string | undefined;
  timeoutMs?: number;
  url?: string;
  onStatus?: (message: string) => void;
}

export interface LoginResult {
  auth: AuthData;
  browser: BrowserChoice;
  capturedHeaders: Record<string, string>;
  warnings: string[];
}

interface CapturedMe {
  accessToken: string;
  userId?: string | number;
  nickname?: string;
  deviceId?: string;
}

function resolveCandidates(browser?: string): BrowserChoice[] {
  const value = browser?.trim().toLowerCase();
  if (!value) return ['msedge', 'chrome', 'chromium'];
  if (value === 'msedge' || value === 'edge') return ['msedge'];
  if (value === 'chrome') return ['chrome'];
  if (value === 'chromium') return ['chromium'];
  throw new FlomoError('USAGE', `不支持的 --browser 取值：${browser}（可选 msedge / chrome / chromium）`);
}

export async function loginAndSave(options: LoginOptions): Promise<LoginResult> {
  const dataDir = options.dataDir;
  const profile = ensureDir(profileDir(dataDir));
  const timeoutMs = options.timeoutMs ?? 300_000;
  const url = options.url ?? DEFAULT_LOGIN_URL;
  const status = options.onStatus ?? (() => {});

  let lastError: unknown = null;
  for (const channel of resolveCandidates(options.browser)) {
    try {
      return await runLogin({ channel, profile, url, timeoutMs, status, dataDir });
    } catch (error) {
      lastError = error;
      if (error instanceof FlomoError && error.kind === 'AUTH') throw error;
      status(`使用 ${channel} 启动失败：${errorMessage(error)}，尝试下一个浏览器`);
    }
  }

  throw new FlomoError('INTERNAL', `无法启动浏览器：${errorMessage(lastError)}`, { cause: lastError });
}

interface RunLoginArgs {
  channel: BrowserChoice;
  profile: string;
  url: string;
  timeoutMs: number;
  status: (message: string) => void;
  dataDir: string;
}

async function runLogin(args: RunLoginArgs): Promise<LoginResult> {
  const { channel, profile, url, timeoutMs, status, dataDir } = args;

  const context = await chromium.launchPersistentContext(profile, {
    headless: false,
    viewport: null,
    args: ['--disable-blink-features=AutomationControlled', '--start-maximized'],
    ...(channel === 'chromium' ? {} : { channel }),
  });

  let closed = false;
  context.on('close', () => {
    closed = true;
  });

  const captured: Record<string, string> = {};
  context.on('request', (request: PlaywrightRequest) => {
    const requestUrl = request.url();
    if (!requestUrl.includes('flomoapp.com/api/')) return;
    let headers: Record<string, string>;
    try {
      headers = request.headers();
    } catch {
      return;
    }
    const authorization = headers.authorization;
    if (typeof authorization !== 'string' || !authorization.startsWith('Bearer ')) return;
    captured.authorization = authorization;
    if (headers.platform) captured.platform = headers.platform;
    if (headers['device-model']) captured['device-model'] = headers['device-model'];
    if (headers['device-id']) captured['device-id'] = headers['device-id'];
  });

  try {
    const page = context.pages()[0] ?? (await context.newPage());
    status(
      `已启动 ${channel}，请在打开的浏览器窗口中完成 flomo 登录（最长等待 ${Math.round(timeoutMs / 1000)} 秒）。` +
        '若窗口被遮挡或未出现，可用 flomo auth import 手动导入 token。',
    );
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60_000 });

    try {
      await page.waitForFunction(
        () => {
          try {
            const raw = window.localStorage.getItem('me') ?? '{}';
            const me = JSON.parse(raw) as { access_token?: unknown };
            return typeof me.access_token === 'string' && me.access_token.length > 0;
          } catch {
            return false;
          }
        },
        undefined,
        { timeout: timeoutMs, polling: 1000 },
      );
    } catch (error) {
      if (closed) throw new FlomoError('AUTH', '浏览器窗口已关闭，登录未完成');
      throw new FlomoError(
        'AUTH',
        `等待登录超时（${Math.round(timeoutMs / 1000)} 秒），请重新执行 flomo auth login`,
        { cause: error },
      );
    }

    const me = await page.evaluate<CapturedMe | null>(() => {
      try {
        const parsed = JSON.parse(window.localStorage.getItem('me') ?? '{}') as {
          access_token?: unknown;
          id?: unknown;
          user_id?: unknown;
          nickname?: unknown;
        };
        const result: CapturedMe = {
          accessToken: typeof parsed.access_token === 'string' ? parsed.access_token : '',
        };
        const userId = parsed.id ?? parsed.user_id;
        if (typeof userId === 'string' || typeof userId === 'number') result.userId = userId;
        if (typeof parsed.nickname === 'string') result.nickname = parsed.nickname;
        const deviceId = window.localStorage.getItem('device_id');
        if (deviceId) result.deviceId = deviceId;
        return result;
      } catch {
        return null;
      }
    });

    if (!me?.accessToken) {
      throw new FlomoError('AUTH', '登录成功但未能在页面中读取到 access_token，请重试');
    }

    const auth = buildAuth({
      accessToken: me.accessToken,
      deviceId: captured['device-id'] ?? me.deviceId,
      platform: captured.platform ?? 'web',
      deviceModel: captured['device-model'] ?? defaultDeviceModel(),
      ...(me.userId !== undefined ? { userId: me.userId } : {}),
      ...(me.nickname !== undefined ? { nickname: me.nickname } : {}),
    });

    const warnings = saveAuth(dataDir, auth);
    try {
      const state = await context.storageState();
      warnings.push(...saveStorageState(dataDir, state));
    } catch (error) {
      warnings.push(`保存 storageState 失败：${errorMessage(error)}`);
    }

    status('登录凭据已保存');
    return { auth, browser: channel, capturedHeaders: captured, warnings };
  } finally {
    await context.close().catch(() => {});
  }
}
