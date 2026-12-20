import type { ConfigService } from '@nestjs/config';
import type { StringValue } from 'ms';
import type { AuthConfig } from '@/config/configuration';

export const AuthAuditAction = {
  USER_REGISTERED: 'USER_REGISTERED',
  LOGIN_FAILED: 'LOGIN_FAILED',
  LOGIN_SUCCESS: 'LOGIN_SUCCESS',
  LOGOUT: 'LOGOUT',
  ALL_SESSIONS_REVOKED: 'ALL_SESSIONS_REVOKED',
  OAUTH_LOGIN_SUCCESS: 'OAUTH_LOGIN_SUCCESS',
} as const;

export type AuthAuditAction =
  (typeof AuthAuditAction)[keyof typeof AuthAuditAction];

export interface JwtSettings {
  secret: string;
  signOptions: {
    expiresIn: StringValue;
    issuer: string;
    audience: string;
  };
  verifyOptions: {
    issuer: string;
    audience: string;
  };
}

export function jwtOptions(config: ConfigService): JwtSettings {
  const auth = config.getOrThrow<AuthConfig>('auth');
  return {
    secret: auth.jwtSecret,
    signOptions: {
      expiresIn: auth.jwtExpiresIn as StringValue,
      issuer: auth.jwtIssuer,
      audience: auth.jwtAudience,
    },
    verifyOptions: {
      issuer: auth.jwtIssuer,
      audience: auth.jwtAudience,
    },
  };
}
