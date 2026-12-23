import { Global, Module, type Type } from '@nestjs/common';
import type { BaseRecord } from '@/common/entity/base.entity';
import { DB_CONTEXTS, isMongoContext } from '@/config/database';
import { getEntityMeta } from '@/infra/dto/field.decorator';
import {
  RAW_REPO_FACTORY,
  type RepoFactory,
  type RepositoryConfig,
} from '@/infra/repositories/common/repository';
import {
  getPgPoolToken,
  ManagedPgPool,
  openPgPool,
  PG_POOL_LOGS,
  PG_POOL_MAIN,
  PG_POOLS,
  pgPoolConfig,
  type PgPool,
} from './pool';
import { RawRepository } from './raw.repository';

@Global()
@Module({
  providers: [
    {
      provide: PG_POOL_MAIN,
      useFactory: (): PgPool | undefined =>
        isMongoContext(DB_CONTEXTS.MAIN)
          ? undefined
          : new ManagedPgPool(
              openPgPool(pgPoolConfig(DB_CONTEXTS.MAIN), DB_CONTEXTS.MAIN),
              DB_CONTEXTS.MAIN,
            ),
    },
    {
      provide: PG_POOL_LOGS,
      useFactory: (): PgPool | undefined =>
        isMongoContext(DB_CONTEXTS.LOGS)
          ? undefined
          : new ManagedPgPool(
              openPgPool(pgPoolConfig(DB_CONTEXTS.LOGS), DB_CONTEXTS.LOGS),
              DB_CONTEXTS.LOGS,
            ),
    },
    {
      provide: PG_POOLS,
      useFactory: (
        mainPool?: PgPool,
        logsPool?: PgPool,
      ): Record<string, PgPool | undefined> => ({
        [DB_CONTEXTS.MAIN]: mainPool,
        [DB_CONTEXTS.LOGS]: logsPool,
      }),
      inject: [PG_POOL_MAIN, PG_POOL_LOGS],
    },
    {
      provide: RAW_REPO_FACTORY,
      useFactory: (mainPool?: PgPool, logsPool?: PgPool): RepoFactory => {
        const pools: Record<string, PgPool | undefined> = {
          [getPgPoolToken(DB_CONTEXTS.MAIN)]: mainPool,
          [getPgPoolToken(DB_CONTEXTS.LOGS)]: logsPool,
        };
        return {
          create: <E extends BaseRecord>(
            entityClass: Type<E>,
            config?: Partial<RepositoryConfig<E>>,
          ) => {
            const context =
              config?.context ??
              getEntityMeta(entityClass)?.context ??
              DB_CONTEXTS.MAIN;
            const pool = pools[getPgPoolToken(context)];
            if (!pool) {
              throw new Error(
                `Không tìm thấy PgPool cho context "${context}".`,
              );
            }
            return new RawRepository<E>(pool, entityClass, config);
          },
        };
      },
      inject: [PG_POOL_MAIN, PG_POOL_LOGS],
    },
  ],
  exports: [PG_POOL_MAIN, PG_POOL_LOGS, PG_POOLS, RAW_REPO_FACTORY],
})
export class PostgresModule {}
