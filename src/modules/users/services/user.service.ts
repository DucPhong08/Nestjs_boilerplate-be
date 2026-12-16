import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as bcrypt from 'bcrypt';
import { Role } from '@/common/constants';
import { AppError } from '@/common/errors/app.error';
import { cleanEmail } from '@/common/utils';
import type { AuthConfig } from '@/config/configuration';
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
import type { UserRepo } from '../repositories/user.repository';

@Injectable()
export class UserService extends BaseService<
  User,
  CreateUserDto,
  UpdateUserDto,
  UserRepo
> {
  constructor(
    @InjectRepository(User) userRepo: UserRepo,
    private readonly config: ConfigService,
  ) {
    super(userRepo);
  }

  private hash(raw: string): Promise<string> {
    const rounds = this.config.get<AuthConfig>('auth')?.bcryptRounds ?? 10;
    return bcrypt.hash(raw, rounds);
  }

  async create(dto: CreateUserDto, ctx?: ActionContext<User>): Promise<User> {
    const email = cleanEmail(dto.email);
    const password = await this.hash(dto.password);
    return super.create({ ...dto, email, password }, ctx);
  }

  summary() {
    return this.repo.summary();
  }

  private statusScope(dto: UpdateUserDto, ctx?: ActionContext<User>) {
    if (dto.isActive === undefined) return ctx;
    if (ctx?.user?.role !== Role.ADMIN) throw AppError.forbidden();
    const scope = withScope<User>(
      { role: Role.USER, id: { $ne: ctx.user.id } },
      ctx.scope,
    );
    return { ...ctx, scope };
  }

  private async toUpdateDto(dto: UpdateUserDto): Promise<UpdateUserDto> {
    const next: UpdateUserDto = { ...dto };
    if (next.email) next.email = cleanEmail(next.email);
    if (next.password) next.password = await this.hash(next.password);
    return next;
  }

  async updateById(
    id: string,
    dto: UpdateUserDto,
    ctx?: ActionContext<User>,
  ): Promise<User> {
    return super.updateById(
      id,
      await this.toUpdateDto(dto),
      this.statusScope(dto, ctx),
    );
  }

  async updateOne(
    where: WhereFilter<User>,
    dto: UpdateUserDto,
    ctx?: ActionContext<User>,
  ): Promise<User> {
    return super.updateOne(
      where,
      await this.toUpdateDto(dto),
      this.statusScope(dto, ctx),
    );
  }

  async updateMany(
    where: WhereFilter<User>,
    dto: UpdateUserDto,
    ctx?: ActionContext<User>,
  ): Promise<BulkResult> {
    return super.updateMany(
      where,
      await this.toUpdateDto(dto),
      this.statusScope(dto, ctx),
    );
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
    const rounds = num('BCRYPT_ROUNDS') ?? 10;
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
