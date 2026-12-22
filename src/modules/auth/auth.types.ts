import type { AuthProvider, Role } from '@/common/constants';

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
  /** Để trống khi nhà cung cấp không cho biết (Facebook). */
  emailVerified?: boolean;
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
