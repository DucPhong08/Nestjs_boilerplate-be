import { createHash, randomBytes } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import ms, { type StringValue } from 'ms';
import { AppError } from '@/common/errors/app.error';
import type { IAuthUser } from '@/common/interfaces/auth-user.interface';
import type { AuthConfig } from '@/config/configuration';
import { InjectRepository } from '@/infra/repositories/common/repository';
import type { User } from '@/modules/users/entities/user.entity';
import type { JwtPayload, RequestMeta, TokenPair } from '../auth.types';
import { SessionEntity } from '../entities/session.entity';
import type { SessionRepository } from '../repositories/session-repository.interface';

@Injectable()
export class SessionService {
  private readonly accessTtlSec: number;
  private readonly refreshTtlMs: number;

  constructor(
    @InjectRepository(SessionEntity)
    private readonly repo: SessionRepository,
    private readonly jwtService: JwtService,
    configService: ConfigService,
  ) {
    const auth = configService.get<AuthConfig>('auth');
    this.accessTtlSec = Math.floor(
      ms((auth?.jwtExpiresIn ?? '15m') as StringValue) / 1000,
    );
    this.refreshTtlMs = ms((auth?.jwtRefreshExpiresIn ?? '7d') as StringValue);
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

  verifyAccess(token: string): JwtPayload {
    try {
      const payload = this.jwtService.verify<JwtPayload>(token);
      if (
        !payload ||
        payload.type !== 'access' ||
        !payload.sub ||
        !payload.sessionId
      ) {
        throw AppError.unauthorized('error-invalid-token');
      }
      return payload;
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
      user,
      refreshTokenHash: tokenHash,
      expiresAt: new Date(Date.now() + this.refreshTtlMs),
      isRevoked: false,
      ipAddress: meta?.ipAddress,
      userAgent: meta?.userAgent,
    });

    return {
      session,
      tokens: {
        accessToken: this.signAccess(user.id, session.id),
        refreshToken: rawToken,
        expiresIn: this.accessTtlSec,
        tokenType: 'Bearer',
      },
    };
  }

  async validate(sessionId: string): Promise<SessionEntity | null> {
    const session = await this.repo.findById(sessionId);
    if (
      !session ||
      session.isRevoked ||
      session.expiresAt <= new Date() ||
      !session.user?.isActive ||
      session.user.deletedAt
    ) {
      return null;
    }
    return session;
  }

  async authenticate(
    token: string,
  ): Promise<{ user: IAuthUser; exp?: number }> {
    const payload = this.verifyAccess(token);
    const session = await this.validate(payload.sessionId);
    if (!session || session.user.id !== payload.sub) {
      throw AppError.unauthorized('error-session-revoked');
    }

    return {
      user: {
        id: session.user.id,
        email: session.user.email,
        role: session.user.role,
        sessionId: session.id,
      },
      exp: payload.exp,
    };
  }

  async rotate(
    rawRefreshToken: string,
    meta?: RequestMeta,
  ): Promise<TokenPair> {
    if (!rawRefreshToken) {
      throw AppError.unauthorized('error-invalid-refresh-token');
    }

    const tokenHash = this.hashToken(rawRefreshToken);
    const session = await this.repo.findOne({ refreshTokenHash: tokenHash });

    if (!session || session.isRevoked) {
      throw AppError.unauthorized('error-invalid-refresh-token');
    }
    if (session.expiresAt <= new Date()) {
      throw AppError.unauthorized('error-token-expired');
    }
    if (!session.user?.isActive || session.user.deletedAt) {
      throw AppError.unauthorized('error-user-disabled');
    }

    const nextRefresh = this.generateRefresh();
    const rotated = await this.repo.rotateToken({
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

    return {
      accessToken: this.signAccess(session.user.id, session.id),
      refreshToken: nextRefresh.rawToken,
      expiresIn: this.accessTtlSec,
      tokenType: 'Bearer',
    };
  }

  revoke(sessionId: string): Promise<boolean> {
    return this.repo.revokeById(sessionId);
  }

  revokeAll(userId: string, exceptSessionId?: string): Promise<number> {
    return this.repo.revokeAllByUser(userId, exceptSessionId);
  }
}
