import { createHash, randomBytes } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { AppError } from '@/common/errors/app.error';
import type { AuthUser } from '@/common/interfaces/auth-user';
import type { AuthConfig } from '@/config/configuration';
import {
  InjectRepository,
  type TxHandle,
} from '@/infra/repositories/common/repository';
import type { User } from '@/modules/users/entities/user.entity';
import type { JwtPayload, RequestMeta, TokenPair } from '../auth.types';
import { SessionEntity } from '../entities/session.entity';
import type {
  SessionRepository,
  SessionWithUser,
} from '../repositories/session.repository';

type SessionIssue =
  | 'error-invalid-refresh-token'
  | 'error-token-expired'
  | 'error-user-disabled';

function sessionIssue(
  session: SessionWithUser | null,
  now = new Date(),
): SessionIssue | null {
  if (!session || session.isRevoked) return 'error-invalid-refresh-token';
  if (session.expiresAt <= now) return 'error-token-expired';
  if (!session.user?.isActive || session.user.deletedAt) {
    return 'error-user-disabled';
  }
  return null;
}

@Injectable()
export class SessionService {
  private readonly accessTtlSec: number;
  private readonly refreshTtlMs: number;

  constructor(
    @InjectRepository(SessionEntity) private readonly repo: SessionRepository,
    private readonly jwtService: JwtService,
    configService: ConfigService,
  ) {
    const auth = configService.getOrThrow<AuthConfig>('auth');
    this.accessTtlSec = auth.accessTtlSec;
    this.refreshTtlMs = auth.refreshTtlMs;
  }

  private hashToken(raw: string): string {
    return createHash('sha256').update(raw).digest('hex');
  }

  private generateRefresh(): { rawToken: string; tokenHash: string } {
    const rawToken = randomBytes(32).toString('hex');
    return { rawToken, tokenHash: this.hashToken(rawToken) };
  }

  private signAccess(userId: string, sessionId: string): string {
    const payload: JwtPayload = { sub: userId, sessionId, type: 'access' };
    return this.jwtService.sign(payload);
  }

  private tokens(
    userId: string,
    sessionId: string,
    rawRefresh: string,
  ): TokenPair {
    return {
      accessToken: this.signAccess(userId, sessionId),
      refreshToken: rawRefresh,
      expiresIn: this.accessTtlSec,
      tokenType: 'Bearer',
    };
  }

  verifyAccess(token: string): JwtPayload {
    try {
      return this.jwtService.verify<JwtPayload>(token);
    } catch {
      throw AppError.unauthorized('error-invalid-token');
    }
  }

  async create(
    user: User,
    meta?: RequestMeta,
  ): Promise<{ session: SessionEntity; tokens: TokenPair }> {
    const { rawToken, tokenHash } = this.generateRefresh();
    const session = await this.repo.create({
      userId: user.id,
      refreshTokenHash: tokenHash,
      expiresAt: new Date(Date.now() + this.refreshTtlMs),
      isRevoked: false,
      ipAddress: meta?.ipAddress,
      userAgent: meta?.userAgent,
    });

    return {
      session,
      tokens: this.tokens(user.id, session.id, rawToken),
    };
  }

  async validate(sessionId: string): Promise<SessionWithUser | null> {
    const session = await this.repo.getWithUser(sessionId);
    if (!session || sessionIssue(session)) return null;
    return session;
  }

  async toAuthUser(payload: JwtPayload): Promise<AuthUser> {
    if (payload?.type !== 'access') {
      throw AppError.unauthorized('error-invalid-token-type');
    }
    if (!payload.sub || !payload.sessionId) {
      throw AppError.unauthorized('error-invalid-token-payload');
    }

    const session = await this.validate(payload.sessionId);
    if (!session || session.user.id !== payload.sub) {
      throw AppError.unauthorized('error-session-revoked');
    }

    return {
      id: session.user.id,
      email: session.user.email,
      role: session.user.role,
      sessionId: session.id,
    };
  }

  async authenticate(token: string): Promise<{ user: AuthUser; exp?: number }> {
    const payload = this.verifyAccess(token);
    const user = await this.toAuthUser(payload);
    return { user, exp: payload.exp };
  }

  async rotate(token: string, meta?: RequestMeta): Promise<TokenPair> {
    if (!token?.trim()) {
      throw AppError.unauthorized('error-invalid-refresh-token');
    }
    const tokenHash = this.hashToken(token);
    const session = await this.repo.getByHash(tokenHash);

    const issue = sessionIssue(session);
    if (issue || !session) {
      throw AppError.unauthorized(issue ?? 'error-invalid-refresh-token');
    }

    const nextRefresh = this.generateRefresh();
    const rotated = await this.repo.rotate({
      sessionId: session.id,
      currentHash: tokenHash,
      nextHash: nextRefresh.tokenHash,
      expiresAt: new Date(Date.now() + this.refreshTtlMs),
      meta,
      fallbackIp: session.ipAddress,
      fallbackUa: session.userAgent,
    });

    if (!rotated) {
      throw AppError.unauthorized('error-invalid-refresh-token');
    }

    return this.tokens(session.user.id, session.id, nextRefresh.rawToken);
  }

  async revoke(sessionId: string): Promise<boolean> {
    const { count } = await this.repo.updateMany(
      { id: sessionId, isRevoked: false },
      { isRevoked: true, revokedAt: new Date() },
    );
    return count > 0;
  }

  async revokeAll(
    userIds: readonly string[],
    exceptSessionId?: string,
    tx?: TxHandle,
  ): Promise<number> {
    const { count } = await this.repo.updateMany(
      {
        userId: { $in: userIds },
        isRevoked: false,
        ...(exceptSessionId && { id: { $ne: exceptSessionId } }),
      },
      { isRevoked: true, revokedAt: new Date() },
      { tx },
    );
    return count;
  }
}
