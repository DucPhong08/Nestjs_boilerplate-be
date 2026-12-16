import { type DynamicModule, Global, Module } from '@nestjs/common';
import { bool } from '@/config/env';
import {
  hasMongoContext,
  REPO_DRIVERS,
  REPO_MODULE_CONFIG,
  resolveRepoDriver,
  type RepoDriver,
  type RepoModuleConfig,
} from './common/repository';
import { OrmModule } from './mikro-orm/orm.module';
import { PostgresModule } from './postgres/postgres.module';

@Global()
@Module({})
export class DatabaseModule {
  static forRoot(opts?: {
    driver?: RepoDriver;
    enableRaw?: boolean;
    enableOrm?: boolean;
  }): DynamicModule {
    const driver = resolveRepoDriver(opts?.driver);
    const loadRaw = opts?.enableRaw ?? bool('DB_RAW_ENABLED') ?? true;
    const loadOrm =
      opts?.enableOrm ??
      bool('DB_ORM_ENABLED') ??
      (driver === REPO_DRIVERS.ORM || hasMongoContext());

    const configProvider = {
      provide: REPO_MODULE_CONFIG,
      useValue: {
        driver,
        rawEnabled: loadRaw,
        ormEnabled: loadOrm,
      } satisfies RepoModuleConfig,
    };

    const dbModules = [
      ...(loadRaw ? [PostgresModule] : []),
      ...(loadOrm ? [OrmModule] : []),
    ];

    return {
      module: DatabaseModule,
      providers: [configProvider],
      imports: dbModules,
      exports: [configProvider, ...dbModules],
    };
  }
}
