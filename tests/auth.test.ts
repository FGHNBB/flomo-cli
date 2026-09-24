import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { authFile, buildAuth, clearAuth, readAuth, requireAuth, saveAuth } from '../src/core/auth';

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'flomo-auth-'));
}

describe('凭据存取', () => {
  it('保存后可以读回', () => {
    const dir = tmpDir();
    const auth = buildAuth({ accessToken: 'tok', deviceId: 'dev-1', deviceModel: 'Windows' });
    saveAuth(dir, auth);
    expect(readAuth(dir)).toEqual(auth);
    expect(fs.existsSync(authFile(dir))).toBe(true);
  });

  it('缺少凭据时 readAuth 返回 null，requireAuth 抛鉴权错误', () => {
    const dir = tmpDir();
    expect(readAuth(dir)).toBeNull();
    expect(() => requireAuth(dir)).toThrowError(/flomo auth login/);
    try {
      requireAuth(dir);
    } catch (error) {
      expect((error as { kind: string }).kind).toBe('AUTH');
      expect((error as { exitCode: number }).exitCode).toBe(3);
    }
  });

  it('格式损坏时视为无凭据', () => {
    const dir = tmpDir();
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(authFile(dir), '{"accessToken":""}', 'utf8');
    expect(readAuth(dir)).toBeNull();
  });

  it('logout 会删除凭据文件', () => {
    const dir = tmpDir();
    saveAuth(dir, buildAuth({ accessToken: 'tok' }));
    expect(clearAuth(dir)).toHaveLength(1);
    expect(readAuth(dir)).toBeNull();
  });
});

describe('buildAuth', () => {
  it('缺省时自动生成 device-id 与 platform', () => {
    const auth = buildAuth({ accessToken: 'tok' });
    expect(auth.deviceId).toMatch(/^[0-9a-f-]{36}$/);
    expect(auth.platform).toBe('web');
    expect(auth.savedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('保留调用方传入的账号信息', () => {
    const auth = buildAuth({ accessToken: 'tok', userId: 42, nickname: '阿吉' });
    expect(auth.userId).toBe(42);
    expect(auth.nickname).toBe('阿吉');
  });
});
