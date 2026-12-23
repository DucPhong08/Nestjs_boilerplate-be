import { Injectable } from '@nestjs/common';
import { Role } from '@/common/constants';
import { cleanEmail } from '@/common/utils';
import { DB_CONTEXTS } from '@/config/database';
import { requireFilter, withScope } from '@/infra/repositories/common/helpers';
import type {
  ActionContext,
  WhereFilter,
} from '@/infra/repositories/common/repository';
import { InjectPgPool, type PgPool } from '@/infra/repositories/postgres/pool';
import { RawRepository } from '@/infra/repositories/postgres/raw.repository';
import { compileUpdateSql } from '@/infra/repositories/postgres/sql';
import { User } from '../entities/user.entity';

export interface UserSummary {
  total: number;
  active: number;
  admins: number;
}

@Injectable()
export class UserRepository extends RawRepository<User> {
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
      {
        map: (row) => ({
          total: Number(row.total),
          active: Number(row.active),
          admins: Number(row.admins),
        }),
      },
    );
  }

  protected toWriteData(
    data: Record<string, unknown>,
  ): Record<string, unknown> {
    if (typeof data.email !== 'string') return data;
    return { ...data, email: cleanEmail(data.email) };
  }

  /** Như `updateMany` nhưng trả về id của các dòng thật sự được sửa. */
  async updateManyIds(
    where: WhereFilter<User>,
    data: object,
    opts?: ActionContext<User>,
  ): Promise<string[]> {
    requireFilter(where, this.table.jsonFields);
    const { sql, params } = compileUpdateSql(
      this.table,
      withScope(where, opts?.scope, this.table.jsonFields),
      this.toWriteData(data as Record<string, unknown>),
      false,
    );
    const rows = await this.queryMany<{ id: string }>(
      `${sql} RETURNING "id"`,
      params,
      { map: (row) => ({ id: String(row.id) }), tx: opts?.tx },
    );
    return rows.map((row) => row.id);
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
               THEN CASE WHEN 1 >= $1 THEN $2::timestamptz ELSE NULL END
             WHEN "failed_login_attempts" + 1 >= $1 THEN $2::timestamptz
             ELSE "locked_until"
           END,
           "updated_at" = NOW()
       WHERE "id" = $3`,
      [maxAttempts, lockUntil, userId],
    );
  }
}
