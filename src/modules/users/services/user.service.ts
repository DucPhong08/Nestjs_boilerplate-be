import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as bcrypt from 'bcrypt';
import { Role } from '@/common/constants';
import { AppError } from '@/common/errors/app.error';
import { mapLimit } from '@/common/utils';
import type { AuthConfig } from '@/config/configuration';
import type { ImportContext } from '@/infra/exchange/service';
import { withScope } from '@/infra/repositories/common/helpers';
import {
  InjectRepository,
  type ActionContext,
  type BulkResult,
  type WhereFilter,
} from '@/infra/repositories/common/repository';
import { BaseService } from '@/infra/services/base.service';
import type { OAuthProfile } from '@/modules/auth/auth.types';
import { SessionService } from '@/modules/auth/services/session.service';
import type {
  CreateUserDto,
  ImportUserDto,
  UpdateProfileDto,
  UpdateUserDto,
} from '../dto/user.dto';
import { User } from '../entities/user.entity';
import type { UserRepository } from '../repositories/user.repository';

@Injectable()
export class UserService extends BaseService<
  User,
  CreateUserDto,
  UpdateUserDto,
  UserRepository
> {
  constructor(
    @InjectRepository(User) userRepo: UserRepository,
    private readonly config: ConfigService,
    private readonly sessionService: SessionService,
  ) {
    super(userRepo);
  }

  private hash(raw: string): Promise<string> {
    const { bcryptRounds } = this.config.getOrThrow<AuthConfig>('auth');
    return bcrypt.hash(raw, bcryptRounds);
  }

  async create(dto: CreateUserDto, ctx?: ActionContext<User>): Promise<User> {
    return super.create(
      {
        ...dto,
        password: await this.hash(dto.password),
      },
      ctx,
    );
  }

  summary() {
    return this.repo.summary();
  }

  private async updateArgs(
    dto: UpdateUserDto,
    ctx?: ActionContext<User>,
  ): Promise<{ dto: UpdateUserDto; ctx?: ActionContext<User> }> {
    let nextCtx = ctx;
    if (dto.isActive !== undefined) {
      if (ctx?.user?.role !== Role.ADMIN) throw AppError.forbidden();
      nextCtx = {
        ...ctx,
        scope: withScope<User>(
          { role: Role.USER, id: { $ne: ctx.user.id } },
          ctx.scope,
        ),
      };
    }

    const password = dto.password ? await this.hash(dto.password) : undefined;
    const nextDto: UpdateUserDto = {
      ...dto,
      ...(password !== undefined && { password }),
    };

    return { dto: nextDto, ctx: nextCtx };
  }

  /**
   * Đổi mật khẩu và hủy phiên cũ trong cùng transaction.
   * Phiên đang thao tác được giữ lại để người tự đổi mật khẩu không bị đăng xuất.
   */
  private changePassword<T>(
    ctx: ActionContext<User> | undefined,
    update: (
      ctx: ActionContext<User>,
    ) => Promise<{ result: T; userIds: string[] }>,
  ): Promise<T> {
    return this.transactional(async (tx) => {
      const { result, userIds } = await update({ ...ctx, tx });
      await this.sessionService.revokeAll(userIds, ctx?.user?.sessionId, tx);
      return result;
    }, ctx?.tx);
  }

  async updateById(
    id: string,
    dto: UpdateUserDto,
    ctx?: ActionContext<User>,
  ): Promise<User> {
    const next = await this.updateArgs(dto, ctx);
    if (!dto.password) return super.updateById(id, next.dto, next.ctx);
    return this.changePassword(next.ctx, async (txCtx) => {
      const result = await super.updateById(id, next.dto, txCtx);
      return { result, userIds: [result.id] };
    });
  }

  async updateOne(
    where: WhereFilter<User>,
    dto: UpdateUserDto,
    ctx?: ActionContext<User>,
  ): Promise<User> {
    const next = await this.updateArgs(dto, ctx);
    if (!dto.password) return super.updateOne(where, next.dto, next.ctx);
    return this.changePassword(next.ctx, async (txCtx) => {
      const result = await super.updateOne(where, next.dto, txCtx);
      return { result, userIds: [result.id] };
    });
  }

  async updateMany(
    where: WhereFilter<User>,
    dto: UpdateUserDto,
    ctx?: ActionContext<User>,
  ): Promise<BulkResult> {
    const next = await this.updateArgs(dto, ctx);
    if (!dto.password) return super.updateMany(where, next.dto, next.ctx);
    return this.changePassword(next.ctx, async (txCtx) => {
      const userIds = await this.repo.updateManyIds(where, next.dto, txCtx);
      return { result: { count: userIds.length }, userIds };
    });
  }

  updateProfile(
    userId: string,
    dto: UpdateProfileDto,
    ctx?: ActionContext<User>,
  ): Promise<User> {
    return this.updateById(userId, dto, ctx);
  }

  failLogin(
    userId: string,
    maxAttempts: number,
    lockUntil: Date,
  ): Promise<void> {
    return this.repo.failLogin(userId, maxAttempts, lockUntil);
  }

  resetLogin(userId: string, ctx?: ActionContext<User>): Promise<User> {
    return this.repo.updateById(
      userId,
      { failedLoginAttempts: 0, lockedUntil: null },
      ctx,
    );
  }

  createOAuth(
    email: string,
    profile: OAuthProfile,
    ctx?: ActionContext<User>,
  ): Promise<User> {
    return this.repo.create(
      {
        email,
        firstName: profile.firstName,
        lastName: profile.lastName,
        provider: profile.provider,
        avatar: profile.avatar,
        isActive: true,
        role: Role.USER,
      },
      ctx,
    );
  }

  syncAvatar(
    userId: string,
    avatar: string,
    ctx?: ActionContext<User>,
  ): Promise<User> {
    return this.repo.updateById(userId, { avatar }, ctx);
  }

  private static fromImport(this: void, ctx: ImportContext<User>): UserService {
    if (!(ctx.service instanceof UserService)) {
      throw new Error(
        'UserService instance is required in ImportContext.service',
      );
    }
    return ctx.service;
  }

  /** Mật khẩu trùng với hash đang lưu thì bỏ trống để không ghi lại và không hủy phiên. */
  static hashImportRows(
    this: void,
    rows: ImportUserDto[],
    ctx: ImportContext<User>,
  ): Promise<Partial<User>[]> {
    const userService = UserService.fromImport(ctx);
    return mapLimit(rows, 8, async (row) => {
      const current = ctx.existing.get(row.email)?.password;
      const unchanged =
        !!current &&
        (await bcrypt.compare(row.password, current).catch(() => false));
      return {
        ...row,
        password: unchanged ? undefined : await userService.hash(row.password),
      };
    });
  }

  static async revokeImportSessions(
    this: void,
    rows: Partial<User>[],
    ctx: ImportContext<User>,
  ): Promise<void> {
    const userIds = rows.flatMap((row) => {
      const user = row.password && ctx.existing.get(row.email ?? '');
      return user ? [user.id] : [];
    });
    await UserService.fromImport(ctx).sessionService.revokeAll(
      userIds,
      ctx.user.sessionId,
      ctx.tx,
    );
  }
}
