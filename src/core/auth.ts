import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { FlomoError } from './errors.js';
import { ensureDir, restrictAccess } from './paths.js';

export const authSchema = z.object({
  accessToken: z.string().min(1),
  deviceId: z.string().min(1),
  platform: z.string().min(1),
  deviceModel: z.string().min(1),
  userId: z.union([z.string(), z.number()]).optional(),
  nickname: z.string().optional(),
  savedAt: z.string().min(1),
  /** 上次验证可用性的时间；首次启动与过期后会自动校验 */
  verifiedAt: z.string().optional(),
});

export type AuthData = z.infer<typeof authSchema>;

export function authFile(dataDir: string): string {
  return path.join(dataDir, 'auth.json');
}

export function storageStateFile(dataDir: string): string {
  return path.join(dataDir, 'state.json');
}

export function profileDir(dataDir: string): string {
  return path.join(dataDir, 'profile');
}

export function logsDir(dataDir: string): string {
  return path.join(dataDir, 'logs');
}

export function readAuth(dataDir: string): AuthData | null {
  let raw: string;
  try {
    raw = fs.readFileSync(authFile(dataDir), 'utf8');
  } catch {
    return null;
  }
  try {
    const parsed = authSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function requireAuth(dataDir: string): AuthData {
  const auth = readAuth(dataDir);
  if (!auth) {
    throw new FlomoError(
      'AUTH',
      `未找到登录凭据（${authFile(dataDir)}）。请先执行 flomo auth login，或设置 FLOMO_HOME 指向已有凭据目录`,
    );
  }
  return auth;
}

export function saveAuth(dataDir: string, auth: AuthData): string[] {
  ensureDir(dataDir);
  const file = authFile(dataDir);
  fs.writeFileSync(file, `${JSON.stringify(auth, null, 2)}\n`, 'utf8');
  const warnings = restrictAccess(file);
  ensureDir(logsDir(dataDir));
  return warnings;
}

export function saveStorageState(dataDir: string, state: unknown): string[] {
  ensureDir(dataDir);
  const file = storageStateFile(dataDir);
  fs.writeFileSync(file, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  return restrictAccess(file);
}

export function clearAuth(dataDir: string): string[] {
  const removed: string[] = [];
  for (const file of [authFile(dataDir), storageStateFile(dataDir)]) {
    try {
      if (!fs.existsSync(file)) continue;
      fs.rmSync(file, { force: true });
      removed.push(file);
    } catch {
      /* 忽略：删除失败不应该阻塞 logout */
    }
  }
  return removed;
}

export function newDeviceId(): string {
  return randomUUID();
}

/** 未捕获到浏览器真实请求头时的兜底 device-model。 */
export function defaultDeviceModel(): string {
  const platform = process.platform;
  if (platform === 'win32') return 'Windows';
  if (platform === 'darwin') return 'Macintosh';
  return 'Linux';
}

export interface AuthPatch {
  accessToken: string;
  deviceId?: string;
  platform?: string;
  deviceModel?: string;
  userId?: string | number;
  nickname?: string;
}

export function buildAuth(patch: AuthPatch): AuthData {
  const auth: AuthData = {
    accessToken: patch.accessToken,
    deviceId: patch.deviceId?.trim() || newDeviceId(),
    platform: patch.platform?.trim() || 'web',
    deviceModel: patch.deviceModel?.trim() || defaultDeviceModel(),
    savedAt: new Date().toISOString(),
  };
  if (patch.userId !== undefined) auth.userId = patch.userId;
  if (patch.nickname !== undefined) auth.nickname = patch.nickname;
  return auth;
}
