import { Injectable } from '@nestjs/common';
import * as bcrypt from 'bcrypt';
import { AuthProvider } from '@/common/constants';
import { AppError } from '@/common/errors/app.error';
import { cleanEmail } from '@/common/utils';
import { AuditLogQueueService } from '@/modules/audit-logs/services/audit-log-queue.service';
import type { User } from '@/modules/users/entities/user.entity';
import { UserService } from '@/modules/users/services/user.service';
import { AuthAuditAction } from '../auth.config';
import type {
  AuthResult,
  OAuthProfile,
  RequestMeta,
  TokenPair,
  UserProfile,
} from '../auth.types';
import type { LoginDto, RegisterDto } from '../dto/auth.dto';
import { SessionService } from './session.service';

const MAX_LOGIN_ATTEMPTS = 5;
const LOCK_DURATION_MS = 15 * 60 * 1000;
const DUMMY_BCRYPT_HASH =
  '$2b$10$N9qo8uLOickgx2ZMRZoMyeIjZAgcfl7p92ldGxad68LJZdL17lhWy';

function assertNotLocked(user: User): void {
  if (user.lockedUntil && user.lockedUntil > new Date()) {
    const mins = Math.max(
      1,
      Math.ceil((user.lockedUntil.getTime() - Date.now()) / 60_000),
    );
    throw AppError.unauthorized('error-account-locked-minutes', {
      minutes: mins,
    });
  }
}

@Injectable()
export class AuthService {
  constructor(
    private readonly userService: UserService,
    private readonly sessionService: SessionService,
    private readonly auditQueue: AuditLogQueueService,
  ) {}

  async register(dto: RegisterDto, meta?: RequestMeta): Promise<AuthResult> {
    const user = await this.userService.create(dto);
    return this.openSession(
      user,
      AuthAuditAction.USER_REGISTERED,
      'Đăng ký tài khoản mới thành công',
      meta,
    );
  }

  async login(dto: LoginDto, meta?: RequestMeta): Promise<AuthResult> {
    const email = cleanEmail(dto.email);
    const user = await this.userService.getOne({ email }, { nullable: true });

    if (!user?.password || user.provider !== AuthProvider.LOCAL) {
      await bcrypt.compare(dto.password, DUMMY_BCRYPT_HASH).catch(() => false);
      this.failLogin(email, null, meta);
    }

    assertNotLocked(user);

    const matched = await bcrypt
      .compare(dto.password, user.password)
      .catch(() => false);

    if (!matched) {
      const lockAt = new Date(Date.now() + LOCK_DURATION_MS);
      await this.userService.failLogin(user.id, MAX_LOGIN_ATTEMPTS, lockAt);
      this.failLogin(email, user, meta);
    }

    if (!user.isActive) {
      throw AppError.unauthorized('error-user-disabled');
    }

    if (user.failedLoginAttempts > 0 || user.lockedUntil) {
      await this.userService.resetLogin(user.id);
    }

    return this.openSession(
      user,
      AuthAuditAction.LOGIN_SUCCESS,
      'Đăng nhập thành công',
      meta,
    );
  }

  refresh(refreshToken: string, meta?: RequestMeta): Promise<TokenPair> {
    return this.sessionService.rotate(refreshToken, meta);
  }

  async logout(
    sessionId: string,
    userId: string,
    meta?: RequestMeta,
  ): Promise<{ success: boolean }> {
    await this.sessionService.revoke(sessionId);
    this.audit({
      action: AuthAuditAction.LOGOUT,
      userId,
      entityType: 'Session',
      entityId: sessionId,
      description: 'Đăng xuất và hủy phiên làm việc',
      meta,
    });
    return { success: true };
  }

  async logoutAll(
    userId: string,
    exceptSessionId?: string,
    meta?: RequestMeta,
  ): Promise<{ success: boolean; revokedCount: number }> {
    const revokedCount = await this.sessionService.revokeAll(
      [userId],
      exceptSessionId,
    );
    this.audit({
      action: AuthAuditAction.ALL_SESSIONS_REVOKED,
      userId,
      description: `Đã hủy toàn bộ phiên làm việc (số lượng: ${revokedCount})`,
      meta,
    });
    return { success: true, revokedCount };
  }

  async me(userId: string): Promise<UserProfile> {
    const user = await this.userService.getById(userId, { nullable: true });
    if (!user) throw AppError.unauthorized('error-user-not-found');
    if (!user.isActive) throw AppError.unauthorized('error-user-disabled');
    return this.toProfile(user);
  }

  async loginOAuth(
    profile: OAuthProfile,
    meta?: RequestMeta,
  ): Promise<AuthResult> {
    if (!profile.email) {
      throw AppError.unauthorized('error-invalid-credentials');
    }
    if (profile.emailVerified === false) {
      throw AppError.unauthorized('error-oauth-email-unverified');
    }
    const email = cleanEmail(profile.email);

    let user = await this.userService.getOne(
      { email },
      { withDeleted: true, nullable: true },
    );
    if (user) {
      if (user.deletedAt || !user.isActive) {
        throw AppError.unauthorized('error-user-disabled');
      }
      // Email trùng chưa chứng minh cùng một người: register không xác minh email.
      if (user.provider !== profile.provider) {
        throw AppError.unauthorized('error-oauth-provider-mismatch');
      }
      assertNotLocked(user);
      if (profile.avatar !== undefined && profile.avatar !== user.avatar) {
        user = await this.userService.syncAvatar(user.id, profile.avatar);
      }
    } else {
      user = await this.userService.createOAuth(email, profile);
    }

    return this.openSession(
      user,
      AuthAuditAction.OAUTH_LOGIN_SUCCESS,
      `Đăng nhập OAuth (${profile.provider}) thành công`,
      meta,
    );
  }

  private audit(input: {
    action: AuthAuditAction;
    userId: string;
    email?: string;
    entityType?: string;
    entityId?: string;
    description: string;
    meta?: RequestMeta;
  }): void {
    this.auditQueue.dispatch({
      action: input.action,
      entityType: input.entityType ?? 'User',
      entityId: input.entityId ?? input.userId,
      uId: input.userId,
      ...(input.email !== undefined && { uEmail: input.email }),
      ...input.meta,
      description: input.description,
    });
  }

  private failLogin(
    email: string,
    user: User | null,
    meta?: RequestMeta,
  ): never {
    this.audit({
      action: AuthAuditAction.LOGIN_FAILED,
      userId: user?.id ?? 'unknown',
      email,
      description: 'Đăng nhập thất bại: thông tin xác thực không đúng',
      meta,
    });
    throw AppError.unauthorized('error-invalid-credentials');
  }

  private async openSession(
    user: User,
    action: AuthAuditAction,
    description: string,
    meta?: RequestMeta,
  ): Promise<AuthResult> {
    const { tokens } = await this.sessionService.create(user, meta);
    this.audit({
      action,
      userId: user.id,
      email: user.email,
      description,
      meta,
    });
    return { ...tokens, user: this.toProfile(user) };
  }

  private toProfile(user: User): UserProfile {
    return {
      id: user.id,
      email: user.email,
      firstName: user.firstName,
      lastName: user.lastName,
      role: user.role,
      provider: user.provider,
      avatar: user.avatar,
      isActive: user.isActive,
    };
  }
}
