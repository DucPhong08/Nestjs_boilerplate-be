'use strict';
const { Migration } = require('@mikro-orm/migrations');

class Migration20261206000000_InitMain extends Migration {
  async up() {
    this.addSql(`
      create table if not exists "users" (
        "id" varchar(255) not null,
        "created_at" timestamptz not null,
        "updated_at" timestamptz not null,
        "deleted_at" timestamptz null default null,
        "email" varchar(150) not null,
        "first_name" varchar(150) not null,
        "last_name" varchar(150) not null,
        "password" varchar(255) null,
        "avatar" varchar(500) null,
        "role" varchar(255) not null default 'user',
        "provider" varchar(255) not null default 'local',
        "is_active" boolean not null default true,
        "failed_login_attempts" int not null default 0,
        "locked_until" timestamptz null default null,
        constraint "users_pkey" primary key ("id"),
        constraint "users_email_unique" unique ("email")
      );
    `);
    this.addSql(
      `create index if not exists "users_created_at_index" on "users" ("created_at");`,
    );
    this.addSql(
      `create index if not exists "users_deleted_at_created_at_index" on "users" ("deleted_at", "created_at");`,
    );

    this.addSql(`
      create table if not exists "sessions" (
        "id" varchar(255) not null,
        "created_at" timestamptz not null,
        "updated_at" timestamptz not null,
        "deleted_at" timestamptz null default null,
        "user_id" varchar(255) not null,
        "refresh_token_hash" varchar(128) not null,
        "is_revoked" boolean not null default false,
        "revoked_at" timestamptz null,
        "expires_at" timestamptz not null,
        "ip_address" varchar(255) null,
        "user_agent" varchar(255) null,
        constraint "sessions_pkey" primary key ("id"),
        constraint "sessions_user_id_foreign" foreign key ("user_id") references "users" ("id") on update cascade on delete cascade
      );
    `);
    this.addSql(
      `create index if not exists "sessions_created_at_index" on "sessions" ("created_at");`,
    );
    this.addSql(
      `create index if not exists "sessions_deleted_at_created_at_index" on "sessions" ("deleted_at", "created_at");`,
    );
    this.addSql(
      `create index if not exists "sessions_refresh_token_hash_index" on "sessions" ("refresh_token_hash");`,
    );
    this.addSql(
      `create index if not exists "sessions_user_id_is_revoked_index" on "sessions" ("user_id", "is_revoked");`,
    );

    this.addSql(`
      create table if not exists "settings" (
        "id" varchar(255) not null,
        "created_at" timestamptz not null,
        "updated_at" timestamptz not null,
        "deleted_at" timestamptz null default null,
        "key" varchar(255) not null,
        "value" jsonb not null,
        constraint "settings_pkey" primary key ("id"),
        constraint "settings_key_unique" unique ("key")
      );
    `);
    this.addSql(
      `create index if not exists "settings_created_at_index" on "settings" ("created_at");`,
    );
    this.addSql(
      `create index if not exists "settings_deleted_at_created_at_index" on "settings" ("deleted_at", "created_at");`,
    );
  }

  async down() {
    this.addSql(`drop table if exists "sessions" cascade;`);
    this.addSql(`drop table if exists "settings" cascade;`);
    this.addSql(`drop table if exists "users" cascade;`);
  }
}

exports.Migration20261206000000_InitMain = Migration20261206000000_InitMain;
