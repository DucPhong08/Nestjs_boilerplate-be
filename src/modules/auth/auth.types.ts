import type { ConfigService } from '@nestjs/config';
import type { StringValue } from 'ms';
import type { Role } from '@/common/constants';
import {
  DEFAULT_JWT_AUDIENCE,
  DEFAULT_JWT_ISSUER,
  type AuthConfig,
} from '@/config/configuration';
import { isProd } from '@/config/env';

export const AuthProvider = {
  LOCAL: 'local',
  GOOGLE: 'google',
  FACEBOOK: 'facebook',
  GITHUB: 'github',
} as const;

export type AuthProvider = (typeof AuthProvider)[keyof typeof AuthProvider];

export interface JwtPayload {
  sub: string;
  sessionId: string;
  type: 'access';
  iat?: number;
  exp?: number;
}

export interface TokenPair {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
  tokenType: 'Bearer';
}

export interface RequestMeta {
  ipAddress?: string;
  userAgent?: string;
}

export interface OAuthProfile {
  provider: AuthProvider;
  providerId: string;
  email: string;
  firstName: string;
  lastName: string;
  avatar?: string;
}

export interface UserProfile {
  id: string;
  email: string;
  firstName: string;
  lastName: string;
  role: Role;
  provider: AuthProvider;
  avatar?: string | null;
  isActive: boolean;
}

export interface AuthResult extends TokenPair {
  user: UserProfile;
}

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
  const auth = config.get<AuthConfig>('auth');
  const jwtSecret = auth?.jwtSecret;
  if (isProd() && !jwtSecret) {
    throw new Error(
      'Thiếu cấu hình auth.jwtSecret trên môi trường production.',
    );
  }
  const issuer = auth?.jwtIssuer ?? DEFAULT_JWT_ISSUER;
  const audience = auth?.jwtAudience ?? DEFAULT_JWT_AUDIENCE;
  return {
    secret: jwtSecret || 'dev-access-secret',
    signOptions: {
      expiresIn: (auth?.jwtExpiresIn ?? '15m') as StringValue,
      issuer,
      audience,
    },
    verifyOptions: { issuer, audience },
  };
}
