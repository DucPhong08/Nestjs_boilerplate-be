import {
  Global,
  Inject,
  Injectable,
  Logger,
  Module,
  type OnModuleInit,
  type Type,
} from '@nestjs/common';
import { MikroORM, type Options } from '@mikro-orm/core';
import { MongoDriver } from '@mikro-orm/mongodb';
import {
  MikroOrmModule,
  getMikroORMToken as getNestMikroORMToken,
} from '@mikro-orm/nestjs';
import { PostgreSqlDriver } from '@mikro-orm/postgresql';
import type { BaseRecord } from '@/common/entity/base.entity';
import { AppError } from '@/common/errors/app.error';
import { DB_CONTEXTS, dbConfig } from '@/config/database';
import { bool, isProd } from '@/config/env';
import { getEntityProps, getEntityMeta } from '@/infra/dto/field.decorator';
import {
  DB_ORMS,
  entitiesOf,
  ORM_CONTEXT_NAMES,
  ORM_REPO_FACTORY,
  type OrmContext,
  type RepoFactory,
  type RepositoryConfig,
} from '../common/repository';
import { toEntitySchema } from './entity-schema';
import { OrmRepository } from './orm.repository';

const CONTEXT_MIGRATION_PATHS: Record<OrmContext, string> = {
  [DB_CONTEXTS.MAIN]: 'mikro/migrations/main',
  [DB_CONTEXTS.LOGS]: 'mikro/migrations/logs',
};

export function databaseOptions(name: OrmContext): Options {
  const migrationPath = CONTEXT_MIGRATION_PATHS[name];
  if (!migrationPath) {
    throw new Error(`Database context "${String(name)}" chưa được đăng ký.`);
  }

  const prefix = `DB_${name.toUpperCase()}_`;
  const cfg = dbConfig(name);
  const { isMongo } = cfg;

  const entities = entitiesOf(name).map((cls) =>
    toEntitySchema(cls, { isMongo }),
  );

  const shared: Partial<Options> = {
    entities,
    debug: bool(`${prefix}DEBUG`) ?? !isProd(),
    findOneOrFailHandler: () => AppError.notFound('RECORD_NOT_FOUND'),
    discovery: {
      disableDynamicFileAccess: true,
      onMetadata(meta, platform) {
        if (!isMongo) return;
        if (typeof platform.getSerializedPrimaryKeyField === 'function') {
          platform.getSerializedPrimaryKeyField = (field: string) =>
            field === '_id' ? 'id' : field;
        }
        const pk =
          meta.primaryKeys[0] ??
          Object.keys(meta.properties).find((k) => meta.properties[k]?.primary);
        const entityClass = meta.class as Type<unknown> | undefined;
        const entityProps = entityClass ? getEntityProps(entityClass) : {};
        const entityMeta = entityClass ? getEntityMeta(entityClass) : undefined;
        for (const prop of Object.values(meta.properties)) {
          if (!prop) continue;
          if (prop.name === pk) {
            prop.fieldNames = ['_id'];
            continue;
          }
          const declared = entityProps[prop.name];
          if (entityMeta?.softDelete && prop.name === 'deletedAt') {
            prop.fieldNames = [
              entityMeta.softDeleteColumn ?? declared?.column ?? prop.name,
            ];
          } else {
            const fallback = entityMeta
              ? prop.name
              : (prop.fieldNames?.[0] ?? prop.name);
            prop.fieldNames = [declared?.column ?? fallback];
          }
        }
      },
      afterDiscovered(storage) {
        if (!isMongo) return;
        for (const meta of storage) {
          const pk = meta.primaryKeys[0];
          if (
            !pk ||
            pk === '_id' ||
            meta.serializedPrimaryKey === pk ||
            meta.properties[meta.serializedPrimaryKey]?.serializedPrimaryKey
          ) {
            continue;
          }
          meta.serializedPrimaryKey = pk;
          if (meta.properties.id && pk !== 'id') {
            meta.properties.id.persist = true;
          }
          meta.sync(true);
        }
      },
    },
  };

  if (isMongo) {
    return {
      ...shared,
      driver: MongoDriver,
      clientUrl: cfg.uri,
      dbName: cfg.database,
      driverOptions: {
        minPoolSize: cfg.poolMin,
        maxPoolSize: cfg.poolMax,
        maxIdleTimeMS: 30_000,
        connectTimeoutMS: 10_000,
      },
    };
  }

  return {
    ...shared,
    driver: PostgreSqlDriver,
    ...(cfg.uri && { clientUrl: cfg.uri }),
    ...(cfg.database && { dbName: cfg.database }),
    ...(!cfg.uri && {
      host: cfg.host,
      port: cfg.port,
      user: cfg.user,
      password: cfg.password,
    }),
    schema: cfg.schema,
    useBatchInserts: true,
    useBatchUpdates: true,
    batchSize: 500,
    driverOptions: {
      connection: {
        options: `-c timezone=${cfg.timezone}`,
        ...(cfg.ssl !== undefined && { ssl: cfg.ssl }),
      },
    },
    pool: {
      min: cfg.poolMin,
      max: cfg.poolMax,
      idleTimeoutMillis: 30_000,
      reapIntervalMillis: 1_000,
      acquireTimeoutMillis: 30_000,
    },
    migrations: { path: migrationPath, emit: 'js' },
  };
}

@Injectable()
export class MigrationService implements OnModuleInit {
  private readonly logger = new Logger(MigrationService.name);

  constructor(@Inject(DB_ORMS) private readonly orms: MikroORM[]) {}

  async onModuleInit(): Promise<void> {
    await Promise.all(
      this.orms.map(async (orm, idx) => {
        const name = ORM_CONTEXT_NAMES[idx];
        if (!name || orm.config.get('driver') !== PostgreSqlDriver) return;

        const prefix = `DB_${name.toUpperCase()}_`;
        if (!isProd() && bool(`${prefix}SYNC_SCHEMA`)) {
          await orm.schema.updateSchema();
          this.logger.warn(`[${name}] đã sync schema (không qua migration)`);
          return;
        }

        const autoMigrate =
          bool(`${prefix}AUTO_MIGRATE`) ?? bool('DB_AUTO_MIGRATE') ?? false;
        if (!autoMigrate) return;

        const pending = await orm.migrator.getPendingMigrations();
        if (!pending.length) return;

        await orm.migrator.up();
        this.logger.log(`[${name}] đã chạy ${pending.length} migration`);
      }),
    );
  }
}

function getMikroORMToken(target?: Type<unknown> | string): string {
  const name =
    typeof target === 'string'
      ? target
      : (getEntityMeta(target)?.context ?? DB_CONTEXTS.MAIN);
  return getNestMikroORMToken(name);
}

const roots = ORM_CONTEXT_NAMES.map((name) =>
  MikroOrmModule.forRootAsync({
    contextName: name,
    useFactory: () => ({
      ...databaseOptions(name),
      contextName: name,
      autoLoadEntities: false,
      registerRequestContext: false,
    }),
  }),
);

const ormsProvider = {
  provide: DB_ORMS,
  useFactory: (...orms: MikroORM[]) => orms,
  inject: ORM_CONTEXT_NAMES.map(getMikroORMToken),
};

const ormFactoryProvider = {
  provide: ORM_REPO_FACTORY,
  useFactory: (...ormInstances: MikroORM[]): RepoFactory => {
    const orms = new Map<string, MikroORM>();
    for (let idx = 0; idx < ORM_CONTEXT_NAMES.length; idx++) {
      const name = ORM_CONTEXT_NAMES[idx];
      const orm = ormInstances[idx];
      if (name && orm) orms.set(name, orm);
    }
    return {
      create: <E extends BaseRecord>(
        entityClass: Type<E>,
        config?: Partial<RepositoryConfig<E>>,
      ) => {
        const context =
          config?.context ??
          getEntityMeta(entityClass)?.context ??
          DB_CONTEXTS.MAIN;
        const orm = orms.get(context);
        if (!orm) {
          throw new Error(`Không tìm thấy MikroORM cho context "${context}".`);
        }
        return new OrmRepository<E>(orm.em, entityClass, config);
      },
    };
  },
  inject: ORM_CONTEXT_NAMES.map(getMikroORMToken),
};

@Global()
@Module({
  imports: [...roots, MikroOrmModule.forMiddleware()],
  providers: [ormsProvider, ormFactoryProvider, MigrationService],
  exports: [ormsProvider, ormFactoryProvider, MigrationService],
})
export class OrmModule {}
