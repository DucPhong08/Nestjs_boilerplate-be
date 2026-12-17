import { createHash, randomBytes } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import ms, { type StringValue } from 'ms';
import { AppError } from '@/common/errors/app.error';
import type { AuthUser } from '@/common/interfaces/auth-user';
import type { AuthConfig } from '@/config/configuration';
import { InjectRepository } from '@/infra/repositories/common/repository';
import type { User } from '@/modules/users/entities/user.entity';
import type { JwtPayload, RequestMeta, TokenPair } from '../auth.types';
import { SessionEntity } from '../entities/session.entity';
import type {
  SessionRepository,
  SessionWithUser,
} from '../repositories/session.repository';

@Injectable()
export class SessionService {
  private readonly accessTtlSec: number;
  private readonly refreshTtlMs: number;

  constructor(
    @InjectRepository(SessionEntity) private readonly repo: SessionRepository,
    private readonly jwtService: JwtService,
    configService: ConfigService,
  ) {
    const auth = configService.get<AuthConfig>('auth');
    const toMs = (raw: string, label: string): number => {
      const value = ms(raw as StringValue);
      if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
        throw new Error(`Cấu hình ${label} không hợp lệ: "${raw}"`);
      }
      return value;
    };
    this.accessTtlSec = Math.floor(
      toMs(auth?.jwtExpiresIn ?? '15m', 'auth.jwtExpiresIn') / 1000,
    );
    if (this.accessTtlSec <= 0) {
      throw new Error(
        `Cấu hình auth.jwtExpiresIn phải >= 1s: "${auth?.jwtExpiresIn}"`,
      );
    }
    this.refreshTtlMs = toMs(
      auth?.jwtRefreshExpiresIn ?? '7d',
      'auth.jwtRefreshExpiresIn',
    );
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
    let payload: JwtPayload | undefined;
    try {
      payload = this.jwtService.verify<JwtPayload>(token);
    } catch {
      throw AppError.unauthorized('error-invalid-token');
    }
    if (!payload) throw AppError.unauthorized('error-invalid-token');
    return payload;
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
      tokens: {
        accessToken: this.signAccess(user.id, session.id),
        refreshToken: rawToken,
        expiresIn: this.accessTtlSec,
        tokenType: 'Bearer',
      },
    };
  }

  async validate(sessionId: string): Promise<SessionWithUser | null> {
    const session = await this.repo.getWithUser(sessionId);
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

    return {
      accessToken: this.signAccess(session.user.id, session.id),
      refreshToken: nextRefresh.rawToken,
      expiresIn: this.accessTtlSec,
      tokenType: 'Bearer',
    };
  }

  async revoke(sessionId: string): Promise<boolean> {
    const { count } = await this.repo.updateMany(
      { id: sessionId, isRevoked: false },
      { isRevoked: true, revokedAt: new Date() },
    );
    return count > 0;
  }

  async revokeAll(userId: string, exceptSessionId?: string): Promise<number> {
    const { count } = await this.repo.updateMany(
      {
        userId,
        isRevoked: false,
        ...(exceptSessionId && { id: { $ne: exceptSessionId } }),
      },
      { isRevoked: true, revokedAt: new Date() },
    );
    return count;
  }
}
