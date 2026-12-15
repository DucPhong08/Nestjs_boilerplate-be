import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { FilterQuery } from '@mikro-orm/core';
import * as bcrypt from 'bcrypt';
import { Role } from '@/common/constants/role.constant';
import { num } from '@/config/env';
import type { AuthConfig } from '@/config/configuration';
import { InjectRepository } from '@/infra/repositories/common/repository';
import type {
  ActionContext,
  BulkResult,
} from '@/infra/repositories/common/repository.types';
import { BaseService } from '@/infra/services/base.service';
import type { OAuthProfile } from '@/modules/auth/auth.types';
import type { CreateUserDto } from '../dto/create-user.dto';
import type { ImportUserDto } from '../dto/import-user.dto';
import type { UpdateProfileDto, UpdateUserDto } from '../dto/update-user.dto';
import { User } from '../entities/user.entity';
import type { UserRepository } from '../repositories/user-repository.interface';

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
    const rounds = this.config.get<AuthConfig>('auth')?.bcryptRounds ?? 10;
    return bcrypt.hash(raw, rounds);
  }

  override async create(
    dto: CreateUserDto,
    ctx?: ActionContext,
  ): Promise<User> {
    const password = await this.hash(dto.password);
    return super.create({ ...dto, password }, ctx);
  }

  private async prepareUpdate(dto: UpdateUserDto): Promise<UpdateUserDto> {
    const next: UpdateUserDto = { ...dto };
    if (next.email) next.email = next.email.trim().toLowerCase();
    if (next.password) next.password = await this.hash(next.password);
    return next;
  }

  override async updateById(
    id: string,
    dto: UpdateUserDto,
    ctx?: ActionContext,
  ): Promise<User> {
    return super.updateById(id, await this.prepareUpdate(dto), ctx);
  }

  override async updateOne(
    where: FilterQuery<User>,
    dto: UpdateUserDto,
    ctx?: ActionContext,
  ): Promise<User> {
    return super.updateOne(where, await this.prepareUpdate(dto), ctx);
  }

  override async updateMany(
    where: FilterQuery<User>,
    dto: UpdateUserDto,
    ctx?: ActionContext,
  ): Promise<BulkResult> {
    return super.updateMany(where, await this.prepareUpdate(dto), ctx);
  }

  updateProfile(userId: string, dto: UpdateProfileDto): Promise<User> {
    return this.updateById(userId, dto);
  }

  recordFailedLogin(
    userId: string,
    maxAttempts: number,
    lockUntil: Date,
  ): Promise<void> {
    return this.repo.recordFailedLogin(userId, maxAttempts, lockUntil);
  }

  resetLoginAttempts(userId: string): Promise<User> {
    return this.repo.resetLoginAttempts(userId);
  }

  createOAuthUser(email: string, profile: OAuthProfile): Promise<User> {
    return this.repo.create({
      email,
      firstName: profile.firstName,
      lastName: profile.lastName,
      provider: profile.provider,
      avatar: profile.avatar,
      isActive: true,
      role: Role.USER,
    });
  }

  syncOAuthAvatar(userId: string, avatar?: string): Promise<User> {
    return this.repo.updateById(userId, { avatar });
  }

  static async hashImportRows(rows: ImportUserDto[]): Promise<Partial<User>[]> {
    const rounds = num('BCRYPT_ROUNDS') ?? 10;
    const out: Partial<User>[] = [];
    const batchSize = 32;
    for (let i = 0; i < rows.length; i += batchSize) {
      const hashed = await Promise.all(
        rows.slice(i, i + batchSize).map(async (row) => ({
          ...row,
          password: await bcrypt.hash(row.password, rounds),
        })),
      );
      out.push(...hashed);
    }
    return out;
  }
}
