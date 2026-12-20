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

  async updateById(
    id: string,
    dto: UpdateUserDto,
    ctx?: ActionContext<User>,
  ): Promise<User> {
    const next = await this.updateArgs(dto, ctx);
    return super.updateById(id, next.dto, next.ctx);
  }

  async updateOne(
    where: WhereFilter<User>,
    dto: UpdateUserDto,
    ctx?: ActionContext<User>,
  ): Promise<User> {
    const next = await this.updateArgs(dto, ctx);
    return super.updateOne(where, next.dto, next.ctx);
  }

  async updateMany(
    where: WhereFilter<User>,
    dto: UpdateUserDto,
    ctx?: ActionContext<User>,
  ): Promise<BulkResult> {
    const next = await this.updateArgs(dto, ctx);
    return super.updateMany(where, next.dto, next.ctx);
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

  static hashImportRows(
    this: void,
    rows: ImportUserDto[],
    ctx: ImportContext<User>,
  ): Promise<Partial<User>[]> {
    if (!(ctx.service instanceof UserService)) {
      throw new Error(
        'UserService instance is required in ImportContext.service',
      );
    }
    const userService = ctx.service;
    return mapLimit(rows, 8, async (row) => ({
      ...row,
      password: await userService.hash(row.password),
    }));
  }
}
