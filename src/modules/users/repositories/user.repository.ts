import { Injectable } from '@nestjs/common';
import { cleanEmail } from '@/common/utils';
import {
  DB_CONTEXTS,
  type BaseRepository,
} from '@/infra/repositories/common/repository';
import {
  InjectPgPool,
  type PgPool,
} from '@/infra/repositories/postgres/postgres.module';
import { RawRepository } from '@/infra/repositories/postgres/raw.repository';
import { User } from '../entities/user.entity';

export interface UserRepo extends BaseRepository<User> {
  failLogin(
    userId: string,
    maxAttempts: number,
    lockUntil: Date,
  ): Promise<void>;
}

@Injectable()
export class UserRepository extends RawRepository<User> implements UserRepo {
  constructor(@InjectPgPool(DB_CONTEXTS.MAIN) pool: PgPool) {
    super(pool, User);
  }

  protected toWriteData(
    data: Record<string, unknown>,
    mode: 'create' | 'update',
  ): Record<string, unknown> {
    void mode;
    if (typeof data.email !== 'string') return data;
    return { ...data, email: cleanEmail(data.email) };
  }

  async failLogin(
    userId: string,
    maxAttempts: number,
    lockUntil: Date,
  ): Promise<void> {
    await this.exec(
      `UPDATE ${this.tableSql}
       SET "failed_login_attempts" = CASE
             WHEN "locked_until" IS NOT NULL AND "locked_until" <= NOW() THEN 1
             ELSE "failed_login_attempts" + 1
           END,
           "locked_until" = CASE
             WHEN "locked_until" IS NOT NULL AND "locked_until" <= NOW()
               THEN CASE WHEN 1 >= $1 THEN $2 ELSE NULL END
             WHEN "failed_login_attempts" + 1 >= $1 THEN $2
             ELSE "locked_until"
           END,
           "updated_at" = NOW()
       WHERE "id" = $3`,
      [maxAttempts, lockUntil, userId],
    );
  }
}
