import { Injectable } from '@nestjs/common';
import { MikroORM } from '@mikro-orm/core';
import { InjectOrm } from '@/infra/repositories/common/repository';
import { MikroOrmRepository } from '@/infra/repositories/mikro-orm/mikro-orm.repository';
import { User } from '../entities/user.entity';
import type { UserRepository } from './user-repository.interface';

@Injectable()
export class UserMikroRepository
  extends MikroOrmRepository<User>
  implements UserRepository
{
  constructor(@InjectOrm(User) orm: MikroORM) {
    super(orm.em, User, { softDelete: true });
  }

  async recordFailedLogin(
    userId: string,
    maxAttempts: number,
    lockUntil: Date,
  ): Promise<void> {
    await this.raw(
      'UPDATE "users" SET "failed_login_attempts" = "failed_login_attempts" + 1, "locked_until" = CASE WHEN "failed_login_attempts" + 1 >= ? THEN ? ELSE "locked_until" END, "updated_at" = NOW() WHERE "id" = ?',
      [maxAttempts, lockUntil, userId],
    );
  }

  resetLoginAttempts(userId: string): Promise<User> {
    return this.updateById(userId, {
      failedLoginAttempts: 0,
      lockedUntil: null,
    });
  }
}
