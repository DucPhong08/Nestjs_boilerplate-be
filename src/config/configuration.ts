import ms, { type StringValue } from 'ms';
import { getRepoDriver, isOrmEnabled, type RepoDriver } from './database';
import {
  type AppMode,
  bool,
  isProd,
  mode,
  num,
  requestTimeoutMs,
  secret,
  str,
} from './env';

const DEFAULT_JWT_ISSUER = 'hoc-tap-auth';
const DEFAULT_JWT_AUDIENCE = 'hoc-tap-client';
const DEFAULT_BCRYPT_ROUNDS = 10;

export interface AppConfig {
  mode: AppMode;
  host: string;
  port: number;
  timeout: number;
  corsOrigins: boolean | string[];
}

export interface AuthConfig {
  jwtSecret: string;
  jwtExpiresIn: string;
  jwtRefreshExpiresIn: string;
  accessTtlSec: number;
  refreshTtlMs: number;
  jwtIssuer: string;
  jwtAudience: string;
  bcryptRounds: number;
}

export interface RedisConfig {
  host: string;
  port: number;
  password?: string;
  db: number;
}

export interface CacheConfig {
  ttl: number;
  prefix: string;
  failClosed?: boolean;
  redis?: RedisConfig;
}

export interface QueueConfig {
  redis?: RedisConfig;
}

export interface OAuthClientConfig {
  clientId: string;
  clientSecret: string;
  callbackUrl: string;
}

export interface OAuthConfig {
  google: OAuthClientConfig;
  facebook: OAuthClientConfig;
}

export interface DatabaseConfig {
  repoDriver: RepoDriver;
  ormEnabled: boolean;
}

export interface AppConfiguration {
  app: AppConfig;
  database: DatabaseConfig;
  auth: AuthConfig;
  cache: CacheConfig;
  queue: QueueConfig;
  oauth: OAuthConfig;
}

function toMs(raw: string, label: string): number {
  const value = ms(raw as StringValue);
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new Error(`Cấu hình ${label} không hợp lệ: "${raw}"`);
  }
  return value;
}

const oauthProvider = (prefix: string): OAuthClientConfig => ({
  clientId: str(`${prefix}_CLIENT_ID`) ?? '',
  clientSecret: str(`${prefix}_CLIENT_SECRET`) ?? '',
  callbackUrl: str(`${prefix}_CALLBACK_URL`) ?? '',
});

function redisConfig(prefix: string): RedisConfig | undefined {
  const host = str(`${prefix}_HOST`);
  if (!host) return undefined;
  return {
    host,
    port: num(`${prefix}_PORT`) ?? 6379,
    password: str(`${prefix}_PASSWORD`),
    db: num(`${prefix}_DB`) ?? 0,
  };
}

export const corsOrigins = (): boolean | string[] => {
  const raw = str('CORS_ORIGINS');
  if (raw) {
    return raw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return !isProd();
};

export default (): AppConfiguration => {
  const repoDriver = getRepoDriver();
  const jwtExpiresIn = str('JWT_EXPIRES_IN') ?? '15m';
  const jwtRefreshExpiresIn = str('JWT_REFRESH_EXPIRES_IN') ?? '7d';
  const accessTtlSec = Math.floor(
    toMs(jwtExpiresIn, 'auth.jwtExpiresIn') / 1000,
  );
  if (accessTtlSec <= 0) {
    throw new Error(`Cấu hình auth.jwtExpiresIn phải >= 1s: "${jwtExpiresIn}"`);
  }
  const refreshTtlMs = toMs(jwtRefreshExpiresIn, 'auth.jwtRefreshExpiresIn');

  return {
    app: {
      mode: mode(),
      host: str('HOST') ?? '0.0.0.0',
      port: num('PORT') ?? 3000,
      timeout: requestTimeoutMs(),
      corsOrigins: corsOrigins(),
    },
    database: {
      repoDriver,
      ormEnabled: isOrmEnabled(),
    },
    auth: {
      jwtSecret: secret('JWT_SECRET', 'dev-access-secret'),
      jwtExpiresIn,
      jwtRefreshExpiresIn,
      accessTtlSec,
      refreshTtlMs,
      jwtIssuer: str('JWT_ISSUER') ?? DEFAULT_JWT_ISSUER,
      jwtAudience: str('JWT_AUDIENCE') ?? DEFAULT_JWT_AUDIENCE,
      bcryptRounds: num('BCRYPT_ROUNDS') ?? DEFAULT_BCRYPT_ROUNDS,
    },
    cache: {
      ttl: num('CACHE_TTL') ?? 300,
      prefix: str('CACHE_PREFIX') ?? 'app',
      failClosed: bool('CACHE_LOCK_FAIL_CLOSED') ?? false,
      redis: redisConfig('REDIS'),
    },
    // Cache được phép xóa khóa khi đầy, hàng đợi thì không, nên hàng đợi có thể trỏ sang Redis riêng
    queue: { redis: redisConfig('QUEUE_REDIS') ?? redisConfig('REDIS') },
    oauth: {
      google: oauthProvider('GOOGLE'),
      facebook: oauthProvider('FACEBOOK'),
    },
  };
};
