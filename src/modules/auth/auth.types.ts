import type { Role } from '@/common/constants/role.constant';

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

export interface AuthUserProfile {
  id: string;
  email: string;
  firstName: string;
  lastName: string;
  role: Role;
  provider: AuthProvider;
  avatar?: string;
  isActive: boolean;
}

export interface AuthResult extends TokenPair {
  user: AuthUserProfile;
}
