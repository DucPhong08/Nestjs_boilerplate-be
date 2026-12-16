import { AsyncLocalStorage } from 'node:async_hooks';
import {
  Global,
  Inject,
  Logger,
  Module,
  type InjectionToken,
  type OnModuleDestroy,
  type Provider,
  type Type,
} from '@nestjs/common';
import { Pool } from 'pg';
import type { BaseRecord } from '@/common/entity/base.entity';
import { AppError } from '@/common/errors/app.error';
import { bool, isProd, num, required, str } from '@/config/env';
import { getEntityMeta } from '@/infra/dto/field.decorator';
import { hideFields, snakeToCamel } from '@/infra/repositories/common/helpers';
import {
  DB_CONTEXTS,
  isMongoContext,
  RAW_REPO_FACTORY,
  type DbContext,
  type RepoFactory,
  type RepositoryConfig,
} from '@/infra/repositories/common/repository';
import {
  parseBool,
  parseDate,
  parseNum,
  parseString,
} from '@/infra/repositories/common/to-entity';
import { RawRepository } from './raw.repository';

export interface PgQueryResult<R = Record<string, unknown>> {
  rows: R[];
  rowCount: number | null;
}

export interface PgClient {
  query<R = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<PgQueryResult<R>>;
  release?(err?: Error | boolean): void;
}

export interface PgPool extends PgClient {
  connect(): Promise<PgClient>;
  end(): Promise<void>;
  on?(event: 'error', listener: (err: Error) => void): unknown;
}

export type TxHandle = PgClient;

export interface PgPoolConfig {
  connectionString?: string;
  host?: string;
  port?: number;
  user?: string;
  password?: string;
  database?: string;
  min?: number;
  max?: number;
  idleTimeoutMillis?: number;
  connectionTimeoutMillis?: number;
  ssl?: boolean | Record<string, unknown>;
  options?: string;
}

export const PG_COLUMN_TYPES = [
  'string',
  'number',
  'boolean',
  'date',
  'json',
] as const;
export type PgColumnType = (typeof PG_COLUMN_TYPES)[number];

export interface PgColumnDef {
  column: string;
  type?: PgColumnType;
  hidden?: boolean;
  select?: boolean;
}

export interface PgTimestampConfig {
  createdAt?: boolean;
  updatedAt?: boolean;
}

export type PgRowMapper<T, R = Record<string, unknown>> = (row: R) => T;
export type RowMapper<T, R = Record<string, unknown>> = PgRowMapper<T, R>;

export interface PgTableConfig<E extends BaseRecord = BaseRecord> {
  table: string;
  context?: DbContext;
  columns: Partial<Record<keyof E & string, string | PgColumnDef>> &
    Record<string, string | PgColumnDef>;
  idField?: keyof E & string;
  idColumn?: string;
  softDelete?: boolean;
  softDeleteColumn?: string;
  autoGenerateId?: boolean;
  timestamps?: boolean | PgTimestampConfig;
  accentInsensitive?: readonly (keyof E & string)[];
  mapper?: PgRowMapper<E>;
}

export interface CompiledSql {
  sql: string;
  params: unknown[];
}

export const PG_POOL_MAIN = 'PG_POOL_MAIN';
export const PG_POOL_LOGS = 'PG_POOL_LOGS';
export const DEFAULT_PG_POOL_TOKEN = PG_POOL_MAIN;
export const PG_POOLS = Symbol('PG_POOLS');

const DEFAULT_TIMEZONE = '+07:00';
const SAFE_OPTION_RE = /^[a-zA-Z0-9_+\-:/.,]+$/;
const trackedPools = new WeakSet<PgPool>();

export function onPoolError(pool: PgPool, contextLabel = 'default'): void {
  if (trackedPools.has(pool) || typeof pool.on !== 'function') return;
  const logger = new Logger(`PgPool:${contextLabel}`);
  pool.on('error', (err: Error) => {
    logger.error(
      `Lỗi kết nối PostgreSQL nhàn rỗi (${contextLabel}): ${err.message}`,
      err.stack,
    );
  });
  trackedPools.add(pool);
}

export function openPgPool(
  config: PgPoolConfig,
  contextLabel = 'default',
): PgPool {
  const pool = new Pool(config);
  onPoolError(pool, contextLabel);
  return pool;
}

export class ManagedPgPool implements PgPool, OnModuleDestroy {
  constructor(
    private readonly pool: PgPool,
    contextLabel = 'default',
  ) {
    onPoolError(pool, contextLabel);
  }

  query<R = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<PgQueryResult<R>> {
    return this.pool.query<R>(sql, params);
  }

  connect(): Promise<PgClient> {
    return this.pool.connect();
  }

  end(): Promise<void> {
    return this.pool.end();
  }

  on(event: 'error', listener: (err: Error) => void): unknown {
    return this.pool.on?.(event, listener);
  }

  async onModuleDestroy(): Promise<void> {
    await this.end();
  }
}

export function getPgPoolToken(
  context: DbContext | (string & {}) = DB_CONTEXTS.MAIN,
): string {
  return `PG_POOL_${context.toUpperCase()}`;
}

export const InjectPgPool = (
  context: DbContext | (string & {}) = DB_CONTEXTS.MAIN,
): ParameterDecorator => Inject(getPgPoolToken(context));

export function pgPoolConfig(
  context: DbContext | (string & {}) = DB_CONTEXTS.MAIN,
): PgPoolConfig {
  const prefix = `DB_${context.toUpperCase()}_`;
  const uri = str(`${prefix}URI`);

  if (isMongoContext(context)) {
    throw new Error(
      `Context "${context}": không còn hỗ trợ driver MongoDB; vui lòng cấu hình PostgreSQL cho ${prefix}*.`,
    );
  }

  const min = num(`${prefix}POOL_MIN`) ?? 1;
  const max = num(`${prefix}POOL_MAX`) ?? 10;
  if (!Number.isInteger(min) || min < 0) {
    throw new Error(
      `Context "${context}": POOL_MIN (${min}) phải là số nguyên >= 0.`,
    );
  }
  if (!Number.isInteger(max) || max < 1) {
    throw new Error(
      `Context "${context}": POOL_MAX (${max}) phải là số nguyên >= 1.`,
    );
  }
  if (min > max) {
    throw new Error(
      `Context "${context}": POOL_MIN (${min}) > POOL_MAX (${max}).`,
    );
  }

  const timezone = str(`${prefix}TIMEZONE`) ?? DEFAULT_TIMEZONE;
  if (!SAFE_OPTION_RE.test(timezone)) {
    throw new Error(`Giá trị ${prefix}TIMEZONE không hợp lệ: "${timezone}"`);
  }
  const optParts = [`-c timezone=${timezone}`];
  const schema = str(`${prefix}SCHEMA`);
  if (schema) {
    if (!SAFE_OPTION_RE.test(schema)) {
      throw new Error(`Giá trị ${prefix}SCHEMA không hợp lệ: "${schema}"`);
    }
    optParts.push(`-c search_path=${schema}`);
  }

  const sslEnabled = bool(`${prefix}SSL`);
  const ssl =
    sslEnabled === undefined
      ? undefined
      : !sslEnabled
        ? false
        : bool(`${prefix}SSL_REJECT_UNAUTHORIZED`) === false
          ? { rejectUnauthorized: false }
          : true;

  const base: PgPoolConfig = {
    min,
    max,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    options: optParts.join(' '),
    ...(ssl !== undefined && { ssl }),
  };

  if (uri) return { ...base, connectionString: uri };

  return {
    ...base,
    host: str(`${prefix}HOST`) ?? 'localhost',
    port: num(`${prefix}PORT`) ?? 5432,
    user: str(`${prefix}USERNAME`),
    password: str(`${prefix}PASSWORD`),
    database: isProd()
      ? required(`${prefix}DATABASE`)
      : (str(`${prefix}DATABASE`) ?? 'app'),
  };
}

export function PgPoolProvider(
  token: string | symbol,
  configFactory: (...args: never[]) => PgPoolConfig | Promise<PgPoolConfig>,
  inject: InjectionToken[] = [],
): Provider {
  const label = typeof token === 'string' ? token : String(token.description);
  return {
    provide: token,
    useFactory: async (...args: never[]) => {
      const cfg = await configFactory(...args);
      return new ManagedPgPool(openPgPool(cfg, label), label);
    },
    inject,
  };
}

const txStorage = new AsyncLocalStorage<ReadonlyMap<symbol, PgClient>>();
const poolTxScopes = new WeakMap<PgPool, symbol>();
const poolSavepointSeq = new WeakMap<PgPool, number>();

export function poolScopeKey(pool: PgPool): symbol {
  let key = poolTxScopes.get(pool);
  if (!key) {
    key = Symbol('pg_tx_scope');
    poolTxScopes.set(pool, key);
  }
  return key;
}

export function currentTx(scopeKey: symbol): PgClient | undefined {
  return txStorage.getStore()?.get(scopeKey);
}

function narrowPgClient(tx?: unknown): PgClient | undefined {
  if (tx === undefined || tx === null) return undefined;
  if (
    typeof tx !== 'object' ||
    typeof (tx as { query?: unknown }).query !== 'function'
  ) {
    throw AppError.badRequest('INVALID_TX_HANDLE');
  }
  return tx as PgClient;
}

export function getExecutor(pool: PgPool, tx?: unknown): PgClient {
  return narrowPgClient(tx) ?? currentTx(poolScopeKey(pool)) ?? pool;
}

export async function runInTx<T>(
  pool: PgPool,
  fn: (tx: PgClient) => Promise<T>,
  existingTx?: unknown,
): Promise<T> {
  const scopeKey = poolScopeKey(pool);
  const explicit = narrowPgClient(existingTx);
  const activeTx = explicit
    ? explicit === pool
      ? undefined
      : explicit
    : currentTx(scopeKey);
  const runScoped = (tx: PgClient) => {
    const next = new Map(txStorage.getStore());
    next.set(scopeKey, tx);
    return txStorage.run(next, () => fn(tx));
  };

  if (activeTx) {
    const seq = (poolSavepointSeq.get(pool) ?? 0) + 1;
    poolSavepointSeq.set(pool, seq);
    const sp = `sp_${seq}`;
    await activeTx.query(`SAVEPOINT ${sp}`);
    try {
      const res = await runScoped(activeTx);
      await activeTx.query(`RELEASE SAVEPOINT ${sp}`);
      return res;
    } catch (err) {
      await activeTx
        .query(`ROLLBACK TO SAVEPOINT ${sp}`)
        .then(() => activeTx.query(`RELEASE SAVEPOINT ${sp}`))
        .catch(() => undefined);
      throw err;
    }
  }

  const client = await pool.connect();
  let rollbackFailed = false;
  try {
    await client.query('BEGIN');
    const res = await runScoped(client);
    await client.query('COMMIT');
    return res;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {
      rollbackFailed = true;
    });
    throw err;
  } finally {
    if (rollbackFailed) client.release?.(true);
    else client.release?.();
  }
}

export const withTx = runInTx;

export interface MapRowOptions {
  hidden?: readonly string[] | ReadonlySet<string>;
  strings?: readonly string[] | ReadonlySet<string>;
  dates?: readonly string[] | ReadonlySet<string>;
  numbers?: readonly string[] | ReadonlySet<string>;
  booleans?: readonly string[] | ReadonlySet<string>;
  camelCaseKeys?: boolean;
}

export function mapRow<T extends object = Record<string, unknown>>(
  row: Record<string, unknown>,
  opts?: MapRowOptions,
): T {
  const strings =
    opts?.strings &&
    (opts.strings instanceof Set ? opts.strings : new Set(opts.strings));
  const dates =
    opts?.dates &&
    (opts.dates instanceof Set ? opts.dates : new Set(opts.dates));
  const numbers =
    opts?.numbers &&
    (opts.numbers instanceof Set ? opts.numbers : new Set(opts.numbers));
  const booleans =
    opts?.booleans &&
    (opts.booleans instanceof Set ? opts.booleans : new Set(opts.booleans));
  const convertKeys = opts?.camelCaseKeys ?? false;
  const out: Record<string, unknown> = {};

  for (const [rawKey, rawVal] of Object.entries(row)) {
    const key = convertKeys ? snakeToCamel(rawKey) : rawKey;
    if (rawVal === null || rawVal === undefined) out[key] = rawVal;
    else if (strings?.has(key)) out[key] = parseString(rawVal);
    else if (dates?.has(key)) out[key] = parseDate(rawVal);
    else if (numbers?.has(key)) out[key] = parseNum(rawVal);
    else if (booleans?.has(key)) out[key] = parseBool(rawVal);
    else out[key] = rawVal;
  }

  if (opts?.hidden) hideFields(out, opts.hidden);
  return out as T;
}

export function mapRows<T extends object = Record<string, unknown>>(
  rows: readonly Record<string, unknown>[],
  opts?: MapRowOptions,
): T[] {
  return rows.map((r) => mapRow<T>(r, opts));
}

export async function query<T = Record<string, unknown>>(
  executor: PgClient,
  sql: string,
  params: readonly unknown[] = [],
  mapper?: RowMapper<T>,
): Promise<T[]> {
  const res = await executor.query(sql, params);
  return mapper ? res.rows.map((r) => mapper(r)) : (res.rows as T[]);
}

export async function queryOne<T = Record<string, unknown>>(
  executor: PgClient,
  sql: string,
  params: readonly unknown[] = [],
  mapper?: RowMapper<T>,
): Promise<T | null> {
  const res = await executor.query(sql, params);
  const first = res.rows[0];
  return !first ? null : mapper ? mapper(first) : (first as T);
}

export type QueryOrThrowOpts<T> =
  | RowMapper<T>
  | { mapRow?: RowMapper<T>; errorCode?: string };

export async function queryOneOrThrow<T = Record<string, unknown>>(
  executor: PgClient,
  sql: string,
  params: readonly unknown[] = [],
  opts?: QueryOrThrowOpts<T>,
): Promise<T> {
  const mapper = typeof opts === 'function' ? opts : opts?.mapRow;
  const errorCode =
    typeof opts === 'function'
      ? 'RECORD_NOT_FOUND'
      : (opts?.errorCode ?? 'RECORD_NOT_FOUND');
  const row = await queryOne<T>(executor, sql, params, mapper);
  if (!row) throw AppError.notFound(errorCode);
  return row;
}

export async function exec(
  executor: PgClient,
  sql: string,
  params: readonly unknown[] = [],
): Promise<{ count: number }> {
  const res = await executor.query(sql, params);
  return { count: res.rowCount ?? 0 };
}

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
