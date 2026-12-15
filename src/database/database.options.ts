import type { AnyEntity, EntityClass, Options } from '@mikro-orm/core';
import { MongoDriver } from '@mikro-orm/mongodb';
import { PostgreSqlDriver } from '@mikro-orm/postgresql';
import { AppError } from '@/common/errors/app.error';
import { bool, isProd, num, required, str } from '@/config/env';
import { DB_CONTEXTS, type DbContext } from './database.constants';
import { entitiesOf } from './entity-registry';

export interface DatabaseContext {
  name: DbContext;
  entities: EntityClass<AnyEntity>[];
  migrationPath: string;
  poolMin: number;
  poolMax: number;
  timezone: string;
}

export const DATABASE_CONTEXTS: Record<DbContext, DatabaseContext> = {
  [DB_CONTEXTS.MAIN]: {
    name: DB_CONTEXTS.MAIN,
    entities: entitiesOf(DB_CONTEXTS.MAIN),
    migrationPath: 'mikro/migrations/main',
    poolMin: 1,
    poolMax: 10,
    timezone: '+07:00',
  },
  [DB_CONTEXTS.LOGS]: {
    name: DB_CONTEXTS.LOGS,
    entities: entitiesOf(DB_CONTEXTS.LOGS),
    migrationPath: 'mikro/migrations/logs',
    poolMin: 1,
    poolMax: 10,
    timezone: '+07:00',
  },
};

export const DB_CONTEXT_NAMES = Object.keys(DATABASE_CONTEXTS) as DbContext[];

export function databaseOptions(name: DbContext): Options {
  const ctx = DATABASE_CONTEXTS[name];
  if (!ctx) {
    throw new Error(`Database context "${name}" chưa được đăng ký.`);
  }

  const prefix = `DB_${ctx.name.toUpperCase()}_`;
  const uri = str(`${prefix}URI`);
  const driver = str(`${prefix}DRIVER`)?.toLowerCase();
  const isMongo =
    driver === 'mongo' ||
    driver === 'mongodb' ||
    Boolean(uri?.startsWith('mongodb'));

  const poolMin = num(`${prefix}POOL_MIN`) ?? ctx.poolMin;
  const poolMax = num(`${prefix}POOL_MAX`) ?? ctx.poolMax;
  if (poolMin > poolMax) {
    throw new Error(
      `Context "${ctx.name}": POOL_MIN (${poolMin}) > POOL_MAX (${poolMax}).`,
    );
  }

  const shared: Partial<Options> = {
    entities: ctx.entities,
    debug: bool(`${prefix}DEBUG`) ?? !isProd(),
    findOneOrFailHandler: () => AppError.notFound('RECORD_NOT_FOUND'),
    discovery: {
      disableDynamicFileAccess: true,
      onMetadata(meta) {
        if (isMongo && meta.properties.id?.primary) {
          meta.properties.id.fieldNames = ['_id'];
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

  return {
    ...shared,
    driver: PostgreSqlDriver,
    dbName: isProd()
      ? required(`${prefix}DATABASE`)
      : (str(`${prefix}DATABASE`) ?? 'app'),
    host: str(`${prefix}HOST`) ?? 'localhost',
    port: num(`${prefix}PORT`) ?? 5432,
    user: str(`${prefix}USERNAME`),
    password: str(`${prefix}PASSWORD`),
    schema: str(`${prefix}SCHEMA`),
    useBatchInserts: true,
    useBatchUpdates: true,
    batchSize: 500,
    driverOptions: {
      connection: { timezone: str(`${prefix}TIMEZONE`) ?? ctx.timezone },
    },
    pool: {
      min: poolMin,
      max: poolMax,
      idleTimeoutMillis: 30_000,
      reapIntervalMillis: 1_000,
      acquireTimeoutMillis: 30_000,
    },
    migrations: { path: ctx.migrationPath, emit: 'js' },
  };
}
