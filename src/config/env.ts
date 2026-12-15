export type AppMode = 'development' | 'production' | 'test';

const WEAK_SECRETS = new Set([
  'dev-access-secret',
  'default-secret',
  'your-secret-key',
  'changeme',
]);

export const str = (key: string): string | undefined =>
  process.env[key]?.trim() || undefined;

export const num = (key: string): number | undefined => {
  const value = str(key);
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    throw new Error(`Biến môi trường ${key} không phải số hợp lệ: "${value}"`);
  }
  return parsed;
};

export const bool = (key: string): boolean | undefined => {
  const value = str(key)?.toLowerCase();
  return value === 'true' ? true : value === 'false' ? false : undefined;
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
