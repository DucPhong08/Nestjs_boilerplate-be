import { Injectable } from '@nestjs/common';
import type { Role } from '@/common/constants';
import {
  DB_CONTEXTS,
  type BaseRepository,
} from '@/infra/repositories/common/repository';
import { toEntity } from '@/infra/repositories/common/to-entity';
import {
  InjectPgPool,
  type PgPool,
} from '@/infra/repositories/postgres/postgres.module';
import { RawRepository } from '@/infra/repositories/postgres/raw.repository';
import { User } from '@/modules/users/entities/user.entity';
import type { RequestMeta } from '../auth.types';
import { SessionEntity } from '../entities/session.entity';

export interface SessionUser {
  id: string;
  email: string;
  role: Role;
  isActive: boolean;
  deletedAt: Date | null;
}

export type SessionWithUser = SessionEntity & {
  user: SessionUser;
};

export interface RotateTokenInput {
  sessionId: string;
  currentHash: string;
  nextHash: string;
  expiresAt: Date;
  meta?: RequestMeta;
  fallbackIp?: string;
  fallbackUa?: string;
}

export interface SessionRepo extends BaseRepository<SessionEntity> {
  getWithUser(sessionId: string): Promise<SessionWithUser | null>;
  getByHash(tokenHash: string): Promise<SessionWithUser | null>;
  rotate(params: RotateTokenInput): Promise<boolean>;
}

export const SESSION_JOIN_SQL = `
  SELECT
    s."id", s."created_at", s."updated_at", s."deleted_at",
    s."user_id", s."refresh_token_hash", s."is_revoked", s."revoked_at",
    s."expires_at", s."ip_address", s."user_agent",
    u."id" AS "u_id", u."email" AS "u_email", u."role" AS "u_role",
    u."is_active" AS "u_is_active", u."deleted_at" AS "u_deleted_at"
  FROM "sessions" s
  INNER JOIN "users" u ON u."id" = s."user_id"
`;

export function toSession(row: Record<string, unknown>): SessionWithUser {
  return Object.assign(toEntity(row, SessionEntity), {
    user: toEntity(row, User, 'u_'),
  });
}

@Injectable()
export class SessionRepository
  extends RawRepository<SessionEntity>
  implements SessionRepo
{
  constructor(@InjectPgPool(DB_CONTEXTS.MAIN) pool: PgPool) {
    super(pool, SessionEntity);
  }

  getWithUser(sessionId: string): Promise<SessionWithUser | null> {
    return this.queryOne(
      `${SESSION_JOIN_SQL} WHERE s."id" = $1 AND s."deleted_at" IS NULL LIMIT 1`,
      [sessionId],
      toSession,
    );
  }

  getByHash(tokenHash: string): Promise<SessionWithUser | null> {
    return this.queryOne(
      `${SESSION_JOIN_SQL} WHERE s."refresh_token_hash" = $1 AND s."deleted_at" IS NULL LIMIT 1`,
      [tokenHash],
      toSession,
    );
  }

  async rotate(params: RotateTokenInput): Promise<boolean> {
    const now = new Date();
    const { count } = await this.exec(
      `UPDATE ${this.tableSql}
       SET "refresh_token_hash" = $1, "expires_at" = $2, "ip_address" = $3, "user_agent" = $4, "updated_at" = $5
       WHERE "id" = $6 AND "refresh_token_hash" = $7 AND "is_revoked" = false AND "expires_at" > $8 AND "deleted_at" IS NULL`,
      [
        params.nextHash,
        params.expiresAt,
        params.meta?.ipAddress ?? params.fallbackIp ?? null,
        params.meta?.userAgent ?? params.fallbackUa ?? null,
        now,
        params.sessionId,
        params.currentHash,
        now,
      ],
    );
    return count === 1;
  }
}
