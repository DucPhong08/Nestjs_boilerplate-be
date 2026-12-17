import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as bcrypt from 'bcrypt';
import { Role } from '@/common/constants';
import { AppError } from '@/common/errors/app.error';
import { cleanEmail } from '@/common/utils';
import { DEFAULT_BCRYPT_ROUNDS, type AuthConfig } from '@/config/configuration';
import { num } from '@/config/env';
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
    const rounds =
      this.config.get<AuthConfig>('auth')?.bcryptRounds ??
      DEFAULT_BCRYPT_ROUNDS;
    return bcrypt.hash(raw, rounds);
  }

  async create(dto: CreateUserDto, ctx?: ActionContext<User>): Promise<User> {
    return super.create(
      {
        ...dto,
        email: cleanEmail(dto.email),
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
  ): Promise<[UpdateUserDto, ActionContext<User> | undefined]> {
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

    const nextDto: UpdateUserDto = {
      ...dto,
      ...(dto.email ? { email: cleanEmail(dto.email) } : undefined),
      ...(dto.password
        ? { password: await this.hash(dto.password) }
        : undefined),
    };

    return [nextDto, nextCtx];
  }

  async updateById(
    id: string,
    dto: UpdateUserDto,
    ctx?: ActionContext<User>,
  ): Promise<User> {
    return super.updateById(id, ...(await this.updateArgs(dto, ctx)));
  }

  async updateOne(
    where: WhereFilter<User>,
    dto: UpdateUserDto,
    ctx?: ActionContext<User>,
  ): Promise<User> {
    return super.updateOne(where, ...(await this.updateArgs(dto, ctx)));
  }

  async updateMany(
    where: WhereFilter<User>,
    dto: UpdateUserDto,
    ctx?: ActionContext<User>,
  ): Promise<BulkResult> {
    return super.updateMany(where, ...(await this.updateArgs(dto, ctx)));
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
        email: cleanEmail(email),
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
    avatar?: string,
    ctx?: ActionContext<User>,
  ): Promise<User> {
    if (avatar === undefined) {
      return this.getById(userId, { tx: ctx?.tx, scope: ctx?.scope });
    }
    return this.repo.updateById(userId, { avatar }, ctx);
  }

  static async hashImportRows(rows: ImportUserDto[]): Promise<Partial<User>[]> {
    const rounds = num('BCRYPT_ROUNDS') ?? DEFAULT_BCRYPT_ROUNDS;
    const out: Partial<User>[] = [];
    const batchSize = 32;
    for (let i = 0; i < rows.length; i += batchSize) {
      const hashed = await Promise.all(
        rows.slice(i, i + batchSize).map(async (row) => ({
          ...row,
          email: cleanEmail(row.email),
          password: await bcrypt.hash(row.password, rounds),
        })),
      );
      out.push(...hashed);
    }
    return out;
  }
}
