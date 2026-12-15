import { Inject, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { MikroORM } from '@mikro-orm/core';
import { PostgreSqlDriver } from '@mikro-orm/postgresql';
import { bool, isProd } from '@/config/env';
import { DB_ORMS, type DbContext } from './database.constants';
import { DB_CONTEXT_NAMES } from './database.options';

@Injectable()
export class MigrationService implements OnModuleInit {
  private readonly logger = new Logger(MigrationService.name);

  constructor(@Inject(DB_ORMS) private readonly orms: MikroORM[]) {}

  async onModuleInit(): Promise<void> {
    await Promise.all(
      this.orms.map((orm, idx) => {
        const name = DB_CONTEXT_NAMES[idx];
        return name ? this.migrate(name, orm) : Promise.resolve();
      }),
    );
  }

  private async migrate(name: DbContext, orm: MikroORM): Promise<void> {
    if (orm.config.get('driver') !== PostgreSqlDriver) return;

    const prefix = `DB_${name.toUpperCase()}_`;
    if (!isProd() && bool(`${prefix}SYNC_SCHEMA`)) {
      await orm.schema.updateSchema();
      this.logger.warn(`[${name}] đã sync schema (không qua migration)`);
      return;
    }

    if (!bool(`${prefix}AUTO_MIGRATE`)) return;
    const pending = await orm.migrator.getPendingMigrations();
    if (!pending.length) return;

    await orm.migrator.up();
    this.logger.log(`[${name}] đã chạy ${pending.length} migration`);
  }
}
