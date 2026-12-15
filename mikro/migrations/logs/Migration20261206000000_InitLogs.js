'use strict';
const { Migration } = require('@mikro-orm/migrations');

class Migration20261206000000_InitLogs extends Migration {
  async up() {
    this.addSql(`
      create table if not exists "audit_logs" (
        "id" varchar(255) not null,
        "created_at" timestamptz not null,
        "updated_at" timestamptz not null,
        "deleted_at" timestamptz null default null,
        "action" varchar(255) not null,
        "entity_type" varchar(255) null,
        "entity_id" varchar(255) null,
        "source_id" varchar(255) null,
        "changes" jsonb null,
        "u_id" varchar(255) null,
        "u_code" varchar(255) null,
        "u_name" varchar(255) null,
        "u_email" varchar(255) null,
        "ip_address" varchar(255) null,
        "user_agent" varchar(255) null,
        "endpoint" varchar(255) null,
        "method" varchar(255) null,
        "request_type" varchar(255) null,
        "description" text null,
        "metadata" jsonb null,
        "data" jsonb null,
        "query" jsonb null,
        "param" jsonb null,
        "response" jsonb null,
        "error" jsonb null,
        constraint "audit_logs_pkey" primary key ("id")
      );
    `);
    this.addSql(
      `create index if not exists "audit_logs_created_at_index" on "audit_logs" ("created_at");`,
    );
    this.addSql(
      `create index if not exists "audit_logs_deleted_at_created_at_index" on "audit_logs" ("deleted_at", "created_at");`,
    );
    this.addSql(
      `create index if not exists "audit_logs_action_created_at_index" on "audit_logs" ("action", "created_at");`,
    );
    this.addSql(
      `create index if not exists "audit_logs_u_id_created_at_index" on "audit_logs" ("u_id", "created_at");`,
    );
  }

  async down() {
    this.addSql(`drop table if exists "audit_logs" cascade;`);
  }
}

exports.Migration20261206000000_InitLogs = Migration20261206000000_InitLogs;
