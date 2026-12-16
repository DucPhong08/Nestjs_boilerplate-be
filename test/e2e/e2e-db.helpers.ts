import type {
  PgClient,
  PgPool,
} from '@/infra/repositories/postgres/postgres.module';

export async function resetMainSchema(pool: PgPool): Promise<void> {
  await pool.query(`
    DROP TABLE IF EXISTS "sessions" CASCADE;
    DROP TABLE IF EXISTS "settings" CASCADE;
    DROP TABLE IF EXISTS "users" CASCADE;
    CREATE TABLE "users" (
      "id" varchar(255) NOT NULL PRIMARY KEY,
      "created_at" timestamptz NOT NULL,
      "updated_at" timestamptz NOT NULL,
      "deleted_at" timestamptz NULL DEFAULT NULL,
      "email" varchar(150) NOT NULL UNIQUE,
      "first_name" varchar(150) NOT NULL,
      "last_name" varchar(150) NOT NULL,
      "password" varchar(255) NULL,
      "avatar" varchar(500) NULL,
      "role" varchar(255) NOT NULL DEFAULT 'user',
      "provider" varchar(255) NOT NULL DEFAULT 'local',
      "is_active" boolean NOT NULL DEFAULT true,
      "failed_login_attempts" int NOT NULL DEFAULT 0,
      "locked_until" timestamptz NULL DEFAULT NULL
    );
    CREATE INDEX "users_created_at_index" ON "users" ("created_at");
    CREATE INDEX "users_deleted_at_created_at_index" ON "users" ("deleted_at", "created_at");

    CREATE TABLE "sessions" (
      "id" varchar(255) NOT NULL PRIMARY KEY,
      "created_at" timestamptz NOT NULL,
      "updated_at" timestamptz NOT NULL,
      "deleted_at" timestamptz NULL DEFAULT NULL,
      "user_id" varchar(255) NOT NULL REFERENCES "users" ("id") ON UPDATE CASCADE ON DELETE CASCADE,
      "refresh_token_hash" varchar(128) NOT NULL,
      "is_revoked" boolean NOT NULL DEFAULT false,
      "revoked_at" timestamptz NULL,
      "expires_at" timestamptz NOT NULL,
      "ip_address" varchar(255) NULL,
      "user_agent" varchar(255) NULL
    );
    CREATE INDEX "sessions_refresh_token_hash_index" ON "sessions" ("refresh_token_hash");
    CREATE INDEX "sessions_user_id_is_revoked_index" ON "sessions" ("user_id", "is_revoked");

    CREATE TABLE "settings" (
      "id" varchar(255) NOT NULL PRIMARY KEY,
      "created_at" timestamptz NOT NULL,
      "updated_at" timestamptz NOT NULL,
      "deleted_at" timestamptz NULL DEFAULT NULL,
      "key" varchar(255) NOT NULL UNIQUE,
      "value" jsonb NOT NULL
    );
  `);
}

export async function resetLogsSchema(pool: PgPool): Promise<void> {
  await pool.query(`
    DROP TABLE IF EXISTS "audit_logs" CASCADE;
    CREATE TABLE "audit_logs" (
      "id" varchar(255) NOT NULL PRIMARY KEY,
      "created_at" timestamptz NOT NULL,
      "updated_at" timestamptz NOT NULL,
      "deleted_at" timestamptz NULL DEFAULT NULL,
      "action" varchar(255) NOT NULL,
      "entity_type" varchar(255) NULL,
      "entity_id" varchar(255) NULL,
      "source_id" varchar(255) NULL,
      "changes" jsonb NULL,
      "u_id" varchar(255) NULL,
      "u_code" varchar(255) NULL,
      "u_name" varchar(255) NULL,
      "u_email" varchar(255) NULL,
      "ip_address" varchar(255) NULL,
      "user_agent" varchar(255) NULL,
      "endpoint" varchar(255) NULL,
      "method" varchar(255) NULL,
      "request_type" varchar(255) NULL,
      "description" text NULL,
      "metadata" jsonb NULL,
      "data" jsonb NULL,
      "query" jsonb NULL,
      "param" jsonb NULL,
      "response" jsonb NULL,
      "error" jsonb NULL
    );
    CREATE INDEX "audit_logs_created_at_index" ON "audit_logs" ("created_at");
    CREATE INDEX "audit_logs_action_created_at_index" ON "audit_logs" ("action", "created_at");
    CREATE INDEX "audit_logs_u_id_created_at_index" ON "audit_logs" ("u_id", "created_at");
  `);
}

export function attachQuerySpy(
  pool: PgPool,
  onQuery: (sql: string) => void,
): void {
  const origQuery = pool.query.bind(pool);
  const origConnect = pool.connect.bind(pool);

  pool.query = (<R = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ) => {
    onQuery(sql);
    return origQuery<R>(sql, params);
  }) as PgPool['query'];

  pool.connect = async () => {
    const client = await origConnect();
    const clientOrigQuery = client.query.bind(client);
    client.query = (<R = Record<string, unknown>>(
      sql: string,
      params?: readonly unknown[],
    ) => {
      onQuery(sql);
      return clientOrigQuery<R>(sql, params);
    }) as PgClient['query'];
    return client;
  };
}
