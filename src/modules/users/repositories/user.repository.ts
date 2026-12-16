import { Injectable } from '@nestjs/common';
import { Role } from '@/common/constants';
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

export interface UserSummary {
  total: number;
  active: number;
  admins: number;
}

export interface UserRepo extends BaseRepository<User> {
  summary(): Promise<UserSummary>;
  failLogin(
    userId: string,
    maxAttempts: number,
    lockUntil: Date,
  ): Promise<void>;
}

@Injectable()
export class UserRepository extends RawRepository<User> implements UserRepo {
  constructor(@InjectPgPool(DB_CONTEXTS.MAIN) pool: PgPool) {
    super(pool, User, { accentInsensitive: ['firstName', 'lastName'] });
  }

  summary(): Promise<UserSummary> {
    return this.queryOneOrThrow<UserSummary>(
      `SELECT COUNT(*) AS total,
              COUNT(*) FILTER (WHERE "is_active") AS active,
              COUNT(*) FILTER (WHERE "role" = $1) AS admins
       FROM ${this.tableSql} WHERE "deleted_at" IS NULL`,
      [Role.ADMIN],
      (row) => ({
        total: Number(row.total),
        active: Number(row.active),
        admins: Number(row.admins),
      }),
    );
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
