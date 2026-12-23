import { AsyncLocalStorage } from 'node:async_hooks';
import { Inject, Logger, type OnApplicationShutdown } from '@nestjs/common';
import { Pool } from 'pg';
import type { BaseRecord } from '@/common/entity/base.entity';
import { AppError } from '@/common/errors/app.error';
import {
  DB_CONTEXTS,
  dbConfig,
  isMongoContext,
  type DbContext,
} from '@/config/database';
import { requestTimeoutMs } from '@/config/env';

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
}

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
  statement_timeout?: number;
  lock_timeout?: number;
  idle_in_transaction_session_timeout?: number;
  ssl?: boolean | Record<string, unknown>;
  options?: string;
}

export type PgColumnType = 'string' | 'number' | 'boolean' | 'date' | 'json';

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

export interface PgTableConfig<E extends BaseRecord = BaseRecord> {
  table: string;
  context?: DbContext;
  columns: Record<string, string | PgColumnDef>;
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
export const PG_POOLS = Symbol('PG_POOLS');

export function openPgPool(
  config: PgPoolConfig,
  contextLabel = 'default',
): PgPool {
  const logger = new Logger(`PgPool:${contextLabel}`);
  const pool = new Pool(config);
  // pg-pool chỉ nghe lỗi của client rảnh. Client đang mượn mà bị ngắt thì Node thoát nếu thiếu listener này
  pool.on('connect', (client) => {
    client.on('error', (err) => {
      logger.error(`Mất kết nối PostgreSQL (${contextLabel}): ${err.message}`);
    });
  });
  // Client rảnh bị ngắt thì pool phát lại đúng lỗi đã ghi ở trên
  pool.on('error', () => undefined);
  return pool;
}

export class ManagedPgPool implements PgPool, OnApplicationShutdown {
  constructor(private readonly pool: PgPool) {}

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

  // onModuleDestroy chạy trước khi HTTP đóng, lúc đó request đang xử lý vẫn cần pool
  async onApplicationShutdown(): Promise<void> {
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

/** Câu SQL phải dừng trước khi HTTP trả 408, nếu không lệnh ghi vẫn commit sau khi client đã nhận lỗi. */
function statementTimeoutMs(): number {
  const requestMs = requestTimeoutMs();
  return requestMs > 0 ? Math.max(1_000, requestMs - 1_000) : 0;
}

export function pgPoolConfig(
  context: DbContext | (string & {}) = DB_CONTEXTS.MAIN,
): PgPoolConfig {
  const prefix = `DB_${context.toUpperCase()}_`;
  if (isMongoContext(context)) {
    throw new Error(
      `Context "${context}": không còn hỗ trợ driver MongoDB; vui lòng cấu hình PostgreSQL cho ${prefix}*.`,
    );
  }

  const cfg = dbConfig(context);
  const optParts = [`-c timezone=${cfg.timezone}`];
  if (cfg.schema) optParts.push(`-c search_path=${cfg.schema}`);

  const base: PgPoolConfig = {
    min: cfg.poolMin,
    max: cfg.poolMax,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    statement_timeout: statementTimeoutMs(),
    lock_timeout: 5_000,
    idle_in_transaction_session_timeout: 30_000,
    options: optParts.join(' '),
    ...(cfg.ssl !== undefined && { ssl: cfg.ssl }),
  };

  if (cfg.uri) return { ...base, connectionString: cfg.uri };

  return {
    ...base,
    host: cfg.host,
    port: cfg.port,
    user: cfg.user,
    password: cfg.password,
    database: cfg.database,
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

export async function query<T = Record<string, unknown>>(
  executor: PgClient,
  sql: string,
  params: readonly unknown[] = [],
  mapper?: PgRowMapper<T>,
): Promise<T[]> {
  const res = await executor.query(sql, params);
  return mapper ? res.rows.map((r) => mapper(r)) : (res.rows as T[]);
}

export async function queryOne<T = Record<string, unknown>>(
  executor: PgClient,
  sql: string,
  params: readonly unknown[] = [],
  mapper?: PgRowMapper<T>,
): Promise<T | null> {
  const res = await executor.query(sql, params);
  const first = res.rows[0];
  return !first ? null : mapper ? mapper(first) : (first as T);
}

export async function exec(
  executor: PgClient,
  sql: string,
  params: readonly unknown[] = [],
): Promise<{ count: number }> {
  const res = await executor.query(sql, params);
  return { count: res.rowCount ?? 0 };
}
