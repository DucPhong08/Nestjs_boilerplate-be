import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

export type AppMode = 'development' | 'production' | 'test';

let envBootstrapped = false;

/**
 * Nạp sớm tệp .env một lần duy nhất trước khi các decorator @Module đọc process.env,
 * bỏ qua trên môi trường test để không làm bẩn biến môi trường cô lập của Jest.
 */
export function ensureEnvLoaded(
  envPath = resolve(process.cwd(), '.env'),
): void {
  if (envBootstrapped) return;
  envBootstrapped = true;
  if (process.env.NODE_ENV === 'test' || process.env.JEST_WORKER_ID) return;
  if (typeof process.loadEnvFile === 'function' && existsSync(envPath)) {
    process.loadEnvFile(envPath);
  }
}

ensureEnvLoaded();

const WEAK_SECRETS = new Set([
  'dev-access-secret',
  'default-secret',
  'your-secret-key',
  'changeme',
]);

export const str = (key: string): string | undefined =>
  process.env[key]?.trim() || undefined;

export const hasRedisConfigured = (): boolean => Boolean(str('REDIS_HOST'));

export const num = (key: string): number | undefined => {
  const value = str(key);
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    throw new Error(`Biến môi trường ${key} không phải số hợp lệ: "${value}"`);
  }
  return parsed;
};

export const requestTimeoutMs = (): number =>
  num('REQUEST_TIMEOUT_MS') ?? 15_000;

export const bool = (key: string): boolean | undefined => {
  const value = str(key)?.toLowerCase();
  if (value === 'true') return true;
  if (value === 'false') return false;
  return undefined;
};

export const required = (key: string): string => {
  const value = str(key);
  if (!value) throw new Error(`Thiếu biến môi trường bắt buộc: ${key}`);
  return value;
};

export const mode = (): AppMode => {
  const value = str('MODE') ?? str('NODE_ENV');
  return value === 'production' || value === 'test' ? value : 'development';
};

export const isProd = (): boolean => mode() === 'production';

export const secret = (key: string, devFallback: string): string => {
  if (!isProd()) return str(key) ?? devFallback;
  const value = required(key);
  if (value.length < 16 || WEAK_SECRETS.has(value)) {
    throw new Error(
      `Biến bảo mật ${key} trên môi trường production phải dài >= 16 ký tự và không dùng giá trị mặc định.`,
    );
  }
  return value;
};
