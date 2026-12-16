import { AsyncLocalStorage } from 'node:async_hooks';
import {
  Global,
  Inject,
  Injectable,
  Logger,
  Module,
  type OnModuleInit,
  type Type,
} from '@nestjs/common';
import {
  MikroORM,
  RequestContext,
  type EntityManager,
  type Options,
} from '@mikro-orm/core';
import { MongoDriver } from '@mikro-orm/mongodb';
import {
  InjectMikroORM,
  MikroOrmModule,
  getMikroORMToken as getNestMikroORMToken,
} from '@mikro-orm/nestjs';
import { PostgreSqlDriver, SqlEntityManager } from '@mikro-orm/postgresql';
import type { BaseRecord } from '@/common/entity/base.entity';
import { AppError } from '@/common/errors/app.error';
import { bool, isProd, num, required, str } from '@/config/env';
import { getEntityProps, getEntityMeta } from '@/infra/dto/field.decorator';
import { toQmarkSql } from '../common/helpers';
import {
  DB_CONTEXTS,
  DB_ORMS,
  entitiesOf,
  isMongoContext,
  ORM_CONTEXT_NAMES,
  ORM_REPO_FACTORY,
  type OrmContext,
  type RepoFactory,
  type RepositoryConfig,
  type TxHandle,
} from '../common/repository';
import { toEntitySchema } from './entity-schema';
import { OrmRepository } from './orm.repository';

interface OrmContextDefaults {
  migrationPath: string;
  poolMin: number;
  poolMax: number;
  timezone: string;
}

const CONTEXT_DEFAULTS: Record<OrmContext, OrmContextDefaults> = {
  [DB_CONTEXTS.MAIN]: {
    migrationPath: 'mikro/migrations/main',
    poolMin: 1,
    poolMax: 10,
    timezone: '+07:00',
  },
  [DB_CONTEXTS.LOGS]: {
    migrationPath: 'mikro/migrations/logs',
    poolMin: 1,
    poolMax: 10,
    timezone: '+07:00',
  },
};

export function databaseOptions(name: OrmContext): Options {
  const defaults = CONTEXT_DEFAULTS[name];
  if (!defaults) {
    throw new Error(`Database context "${String(name)}" chưa được đăng ký.`);
  }

  const prefix = `DB_${name.toUpperCase()}_`;
  const uri = str(`${prefix}URI`);
  const isMongo = isMongoContext(name);

  const poolMin = num(`${prefix}POOL_MIN`) ?? defaults.poolMin;
  const poolMax = num(`${prefix}POOL_MAX`) ?? defaults.poolMax;
  if (poolMin > poolMax) {
    throw new Error(
      `Context "${name}": POOL_MIN (${poolMin}) > POOL_MAX (${poolMax}).`,
    );
  }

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
      clientUrl: isProd()
        ? required(`${prefix}URI`)
        : (uri ?? 'mongodb://localhost:27017/app'),
      dbName: str(`${prefix}DATABASE`),
      driverOptions: {
        minPoolSize: poolMin,
        maxPoolSize: poolMax,
        maxIdleTimeMS: 30_000,
        connectTimeoutMS: 10_000,
      },
    };
  }

  const explicitDbName = str(`${prefix}DATABASE`);
  const dbName = uri
    ? explicitDbName
    : isProd()
      ? required(`${prefix}DATABASE`)
      : (explicitDbName ?? 'app');

  return {
    ...shared,
    driver: PostgreSqlDriver,
    ...(uri && { clientUrl: uri }),
    ...(dbName && { dbName }),
    ...(!uri && {
      host: str(`${prefix}HOST`) ?? 'localhost',
      port: num(`${prefix}PORT`) ?? 5432,
      user: str(`${prefix}USERNAME`),
      password: str(`${prefix}PASSWORD`),
    }),
    schema: str(`${prefix}SCHEMA`),
    useBatchInserts: true,
    useBatchUpdates: true,
    batchSize: 500,
    driverOptions: {
      connection: { timezone: str(`${prefix}TIMEZONE`) ?? defaults.timezone },
    },
    pool: {
      min: poolMin,
      max: poolMax,
      idleTimeoutMillis: 30_000,
      reapIntervalMillis: 1_000,
      acquireTimeoutMillis: 30_000,
    },
    migrations: { path: defaults.migrationPath, emit: 'js' },
  };
}

const txStorage = new AsyncLocalStorage<ReadonlyMap<symbol, EntityManager>>();
const rootEmScopes = new WeakMap<EntityManager, symbol>();

export function isMongoEm(em: EntityManager): boolean {
  return em.getPlatform().usesDifferentSerializedPrimaryKey();
}

export function hasMikroTx(
  scopeKey: symbol,
  tx?: TxHandle,
  detached?: boolean,
): boolean {
  if (detached) return false;
  if (tx !== undefined && tx !== null) return true;
  return txStorage.getStore()?.has(scopeKey) ?? false;
}

export function getRootEmScopeKey(rootEm: EntityManager): symbol {
  let key = rootEmScopes.get(rootEm);
  if (!key) {
    key = Symbol('mikro_tx_scope');
    rootEmScopes.set(rootEm, key);
  }
  return key;
}

export function narrowMikroEm(tx?: TxHandle): EntityManager | undefined {
  if (tx === undefined || tx === null) return undefined;
  const cand = tx as Partial<EntityManager>;
  if (
    typeof tx !== 'object' ||
    typeof cand.findOne !== 'function' ||
    typeof cand.transactional !== 'function' ||
    typeof cand.getConnection !== 'function'
  ) {
    throw AppError.badRequest('INVALID_TX_HANDLE');
  }
  return tx as EntityManager;
}

export function activeEm(
  rootEm: EntityManager,
  scopeKey: symbol,
  tx?: TxHandle,
  detached?: boolean,
): EntityManager {
  const explicit = narrowMikroEm(tx);
  if (explicit) return explicit;
  if (!detached) {
    const current = txStorage.getStore()?.get(scopeKey);
    if (current) return current;
    const request = RequestContext.getEntityManager(rootEm.name);
    if (rootEm.global && request?.getDriver() === rootEm.getDriver()) {
      return request;
    }
  }
  return rootEm.fork({ clear: true });
}

export function runMikroTx<T>(
  rootEm: EntityManager,
  scopeKey: symbol,
  fn: (tx: TxHandle) => Promise<T>,
  existingTx?: TxHandle,
): Promise<T> {
  const base = activeEm(rootEm, scopeKey, existingTx);
  const run = (txEm: EntityManager) => {
    const next = new Map(txStorage.getStore());
    next.set(scopeKey, txEm);
    return txStorage.run(next, () => fn(txEm));
  };
  if (isMongoEm(rootEm) && base.getTransactionContext()) return run(base);
  return base.transactional(run);
}

export async function execMikroRaw<R>(
  em: EntityManager,
  sql: string,
  params: readonly unknown[],
): Promise<R[]> {
  if (!(em instanceof SqlEntityManager)) {
    throw AppError.badRequest('QUERY_BUILDER_REQUIRES_SQL_DRIVER');
  }
  const compiled = toQmarkSql(sql, params);
  const res: unknown = await em.execute(compiled.sql, compiled.params);
  if (Array.isArray(res)) return res as R[];
  if (
    typeof res === 'object' &&
    res !== null &&
    Array.isArray((res as { rows?: unknown }).rows)
  ) {
    return (res as { rows: R[] }).rows;
  }
  return [];
}

@Injectable()
export class MigrationService implements OnModuleInit {
  private readonly logger = new Logger(MigrationService.name);

  constructor(@Inject(DB_ORMS) private readonly orms: MikroORM[]) {}

  async onModuleInit(): Promise<void> {
    await Promise.all(
      this.orms.map((orm, idx) => {
        const name = ORM_CONTEXT_NAMES[idx];
        return name ? this.migrate(name, orm) : Promise.resolve();
      }),
    );
  }

  private async migrate(name: OrmContext, orm: MikroORM): Promise<void> {
    if (orm.config.get('driver') !== PostgreSqlDriver) return;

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
  }
}

function toContextName(target?: Type<unknown> | string): string {
  return typeof target === 'string'
    ? target
    : (getEntityMeta(target)?.context ?? DB_CONTEXTS.MAIN);
}

export function getMikroORMToken(target?: Type<unknown> | string): string {
  return getNestMikroORMToken(toContextName(target));
}

export function InjectOrm(
  target?: Type<unknown> | string,
): PropertyDecorator & ParameterDecorator {
  return InjectMikroORM(toContextName(target));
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
  inject: ORM_CONTEXT_NAMES.map((name) => getMikroORMToken(name)),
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
  inject: ORM_CONTEXT_NAMES.map((name) => getMikroORMToken(name)),
};

@Global()
@Module({
  imports: [...roots, MikroOrmModule.forMiddleware()],
  providers: [ormsProvider, ormFactoryProvider, MigrationService],
  exports: [ormsProvider, ormFactoryProvider, MigrationService],
})
export class OrmModule {}
