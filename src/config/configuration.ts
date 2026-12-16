import {
  isOrmEnabled,
  resolveRepoDriver,
  type RepoDriver,
} from '@/infra/repositories/common/repository';
import {
  type AppMode,
  bool,
  isProd,
  mode,
  num,
  required,
  secret,
  str,
} from './env';

export const DEFAULT_JWT_ISSUER = 'hoc-tap-auth';
export const DEFAULT_JWT_AUDIENCE = 'hoc-tap-client';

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
  jwtIssuer: string;
  jwtAudience: string;
  bcryptRounds: number;
}

export interface CacheConfig {
  ttl: number;
  prefix: string;
  failClosed?: boolean;
  redis?: {
    host: string;
    port: number;
    password?: string;
    db: number;
  };
}

export interface OAuthProviderConfig {
  clientId: string;
  clientSecret: string;
  callbackUrl: string;
}

export interface OAuthConfig {
  google: OAuthProviderConfig;
  facebook: OAuthProviderConfig;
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
  oauth: OAuthConfig;
}

const oauthProvider = (prefix: string): OAuthProviderConfig => ({
  clientId: str(`${prefix}_CLIENT_ID`) ?? '',
  clientSecret: str(`${prefix}_CLIENT_SECRET`) ?? '',
  callbackUrl: str(`${prefix}_CALLBACK_URL`) ?? '',
});

export const resolveCorsOrigins = (): boolean | string[] => {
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
  const repoDriver = resolveRepoDriver();
  return {
    app: {
      mode: mode(),
      host: str('HOST') ?? '0.0.0.0',
      port: num('PORT') ?? 3000,
      timeout: num('REQUEST_TIMEOUT_MS') ?? 15_000,
      corsOrigins: resolveCorsOrigins(),
    },
    database: {
      repoDriver,
      ormEnabled: isOrmEnabled(),
    },
    auth: {
      jwtSecret: secret('JWT_SECRET', 'dev-access-secret'),
      jwtExpiresIn: str('JWT_EXPIRES_IN') ?? '15m',
      jwtRefreshExpiresIn: str('JWT_REFRESH_EXPIRES_IN') ?? '7d',
      jwtIssuer: str('JWT_ISSUER') ?? DEFAULT_JWT_ISSUER,
      jwtAudience: str('JWT_AUDIENCE') ?? DEFAULT_JWT_AUDIENCE,
      bcryptRounds: num('BCRYPT_ROUNDS') ?? 10,
    },
    cache: {
      ttl: num('CACHE_TTL') ?? 300,
      prefix: str('CACHE_PREFIX') ?? 'app',
      failClosed: bool('CACHE_LOCK_FAIL_CLOSED') ?? false,
      redis: str('REDIS_HOST')
        ? {
            host: required('REDIS_HOST'),
            port: num('REDIS_PORT') ?? 6379,
            password: str('REDIS_PASSWORD'),
            db: num('REDIS_DB') ?? 0,
          }
        : undefined,
    },
    oauth: {
      google: oauthProvider('GOOGLE'),
      facebook: oauthProvider('FACEBOOK'),
    },
  };
};
