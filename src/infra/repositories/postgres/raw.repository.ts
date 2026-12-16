import type { Type } from '@nestjs/common';
import type { BaseRecord } from '@/common/entity/base.entity';
import { AppError } from '@/common/errors/app.error';
import { readProp } from '@/common/utils';
import {
  pageResult,
  paginate,
  posInt,
  requireFilter,
  rowsToMap,
  withScope,
} from '@/infra/repositories/common/helpers';
import {
  AbstractRepository,
  DEFAULT_MANY_LIMIT,
  EXPORT_STREAM_BATCH_SIZE,
  IMPORT_CHUNK_SIZE,
  type ActionContext,
  type BulkResult,
  type PageResult,
  type QueryOptions,
  type TxHandle,
  type WhereFilter,
} from '@/infra/repositories/common/repository';
import { isEntityClass, toEntity } from '@/infra/repositories/common/to-entity';
import {
  exec,
  getExecutor,
  query,
  queryOne,
  runInTx,
  type CompiledSql,
  type PgClient,
  type PgPool,
  type PgRowMapper,
  type PgTableConfig,
} from './postgres.module';
import {
  compileDeleteSql,
  compileInsert,
  compilePageSql,
  compileRestoreSql,
  compileScopedWhere,
  compileSelect,
  compileSelectSql,
  compileUpdateSql,
  compileWhere,
  deriveTable,
  execChunked,
  execUpsertGroups,
  hydratePgRow,
  normalizeRows,
  normalizeTable,
  quoteIdent,
  resolveColumn,
  type NormalizedPgTable,
} from './sql';

export interface RawQueryContext {
  tx?: TxHandle;
  detached?: boolean;
}

export interface RawQueryOrThrowContext extends RawQueryContext {
  errorCode?: string;
}

export type RawRowTarget<T extends object> = Type<T> | PgRowMapper<T>;

function resolveRawCall<T extends object, Ctx extends RawQueryContext>(
  targetOrCtx: RawRowTarget<T> | Ctx | undefined,
  maybeCtx: Ctx | undefined,
  fallback: PgRowMapper<T>,
): { ctx: Ctx | undefined; mapper: PgRowMapper<T> } {
  if (typeof targetOrCtx === 'function') {
    const mapper: PgRowMapper<T> = isEntityClass<T>(targetOrCtx)
      ? (row) => toEntity(row, targetOrCtx)
      : targetOrCtx;
    return { ctx: maybeCtx, mapper };
  }
  return { ctx: targetOrCtx, mapper: fallback };
}

export class RawRepository<E extends BaseRecord> extends AbstractRepository<E> {
  protected readonly table: NormalizedPgTable<E>;
  public readonly idField: keyof E & string;
  public readonly supportsSoftDelete: boolean;

  constructor(
    protected readonly pool: PgPool,
    public readonly entityClass: Type<E>,
    config?: Partial<PgTableConfig<E>>,
  ) {
    super();
    if (!pool) {
      throw new Error(
        `RawRepository("${entityClass.name}") yêu cầu PgPool (PostgreSQL), không hỗ trợ context đang dùng MongoDB.`,
      );
    }
    this.table = normalizeTable(deriveTable(entityClass, config), entityClass);
    this.idField = this.table.idField;
    this.supportsSoftDelete = this.table.softDelete;
  }

  protected get tableSql(): string {
    return this.table.tableSql;
  }

  protected returningSql(select?: readonly (keyof E & string)[]): string {
    return compileSelect(select ? { select } : undefined, this.table);
  }

  protected normalizeWrite(
    data: Record<string, unknown>,
    mode: 'create' | 'update',
  ): Record<string, unknown> {
    void mode;
    return data;
  }

  protected executor(tx?: TxHandle, detached?: boolean): PgClient {
    if (tx !== undefined && tx !== null) return getExecutor(this.pool, tx);
    return detached ? this.pool : getExecutor(this.pool);
  }

  protected hydrate(
    row: Record<string, unknown>,
    opts?: { lean?: boolean; customSelect?: boolean },
  ): E {
    return hydratePgRow(row, this.table, {
      entityClass: this.entityClass,
      lean: opts?.lean,
      customSelect: opts?.customSelect,
    });
  }

  private async selectRows(
    where: WhereFilter<E>,
    opts: QueryOptions<E> | undefined,
    limit: number,
  ): Promise<E[]> {
    const { sql, params } = compileSelectSql({
      table: this.table,
      where,
      opts,
      limit,
    });
    const res = await this.executor(opts?.tx).query(sql, params);
    const customSelect = Boolean(opts?.select?.length);
    return res.rows.map((r) =>
      this.hydrate(r, { lean: opts?.lean, customSelect }),
    );
  }

  private async execReturning(
    client: PgClient,
    compiled: CompiledSql,
  ): Promise<E> {
    const res = await client.query(compiled.sql, compiled.params);
    const row = res.rows[0];
    if (!row) throw AppError.notFound('RECORD_NOT_FOUND');
    return this.hydrate(row);
  }

  private async execRowCount(
    client: PgClient,
    compiled: CompiledSql,
    requireAffected = false,
  ): Promise<BulkResult> {
    const res = await client.query(compiled.sql, compiled.params);
    const count = res.rowCount ?? 0;
    if (requireAffected && count === 0) {
      throw AppError.notFound('RECORD_NOT_FOUND');
    }
    return { count };
  }

  queryMany(
    sql: string,
    params?: readonly unknown[],
    ctx?: RawQueryContext,
  ): Promise<E[]>;
  queryMany<T extends object>(
    sql: string,
    params: readonly unknown[] | undefined,
    target: RawRowTarget<T>,
    ctx?: RawQueryContext,
  ): Promise<T[]>;
  queryMany<T extends object = E>(
    sql: string,
    params: readonly unknown[] = [],
    targetOrCtx?: RawRowTarget<T> | RawQueryContext,
    maybeCtx?: RawQueryContext,
  ): Promise<T[]> {
    const { ctx, mapper } = resolveRawCall(
      targetOrCtx,
      maybeCtx,
      (row) => this.hydrate(row) as unknown as T,
    );
    return query<T>(this.executor(ctx?.tx, ctx?.detached), sql, params, mapper);
  }

  queryOne(
    sql: string,
    params?: readonly unknown[],
    ctx?: RawQueryContext,
  ): Promise<E | null>;
  queryOne<T extends object>(
    sql: string,
    params: readonly unknown[] | undefined,
    target: RawRowTarget<T>,
    ctx?: RawQueryContext,
  ): Promise<T | null>;
  queryOne<T extends object = E>(
    sql: string,
    params: readonly unknown[] = [],
    targetOrCtx?: RawRowTarget<T> | RawQueryContext,
    maybeCtx?: RawQueryContext,
  ): Promise<T | null> {
    const { ctx, mapper } = resolveRawCall(
      targetOrCtx,
      maybeCtx,
      (row) => this.hydrate(row) as unknown as T,
    );
    return queryOne<T>(
      this.executor(ctx?.tx, ctx?.detached),
      sql,
      params,
      mapper,
    );
  }

  queryOneOrThrow(
    sql: string,
    params?: readonly unknown[],
    ctx?: RawQueryOrThrowContext,
  ): Promise<E>;
  queryOneOrThrow<T extends object>(
    sql: string,
    params: readonly unknown[] | undefined,
    target: RawRowTarget<T>,
    ctx?: RawQueryOrThrowContext,
  ): Promise<T>;
  async queryOneOrThrow<T extends object = E>(
    sql: string,
    params: readonly unknown[] = [],
    targetOrCtx?: RawRowTarget<T> | RawQueryOrThrowContext,
    maybeCtx?: RawQueryOrThrowContext,
  ): Promise<T> {
    const { ctx, mapper } = resolveRawCall(
      targetOrCtx,
      maybeCtx,
      (row) => this.hydrate(row) as unknown as T,
    );
    const row = await queryOne<T>(
      this.executor(ctx?.tx, ctx?.detached),
      sql,
      params,
      mapper,
    );
    if (!row) throw AppError.notFound(ctx?.errorCode ?? 'RECORD_NOT_FOUND');
    return row;
  }

  exec(
    sql: string,
    params: readonly unknown[] = [],
    ctx?: RawQueryContext,
  ): Promise<BulkResult> {
    return exec(this.executor(ctx?.tx, ctx?.detached), sql, params);
  }

  transactional<T>(
    fn: (tx: PgClient) => Promise<T>,
    existingTx?: TxHandle,
  ): Promise<T> {
    return runInTx(this.pool, fn, existingTx);
  }

  async raw<R = Record<string, unknown>>(
    sql: string,
    params: readonly unknown[] = [],
    tx?: TxHandle,
  ): Promise<R[]> {
    const res = await this.executor(tx).query<R>(sql, params);
    return res.rows;
  }

  protected async fetchOne(
    where: WhereFilter<E>,
    opts?: QueryOptions<E>,
    _method?: 'getOne' | 'getById',
  ): Promise<E | null> {
    void _method;
    const rows = await this.selectRows(where, opts, 1);
    return rows[0] ?? null;
  }

  async getMany(
    where: WhereFilter<E> = {},
    opts?: QueryOptions<E>,
  ): Promise<E[]> {
    return await this.selectRows(
      where,
      opts,
      posInt(opts?.limit, DEFAULT_MANY_LIMIT),
    );
  }

  async getMap(
    keyField: keyof E & string,
    where: WhereFilter<E> = {},
    opts?: QueryOptions<E>,
  ): Promise<Map<string, E>> {
    const key = String(keyField);
    resolveColumn(key, this.table);
    const limit = posInt(opts?.limit, DEFAULT_MANY_LIMIT);
    const { sql, params } = compileSelectSql({
      table: this.table,
      where,
      opts,
      limit,
      extra: [key],
    });
    const res = await this.executor(opts?.tx).query(sql, params);
    const customSelect = Boolean(opts?.select?.length);
    return rowsToMap(
      res.rows.map((r) => this.hydrate(r, { lean: opts?.lean, customSelect })),
      keyField,
    );
  }

  async getPage(
    where: WhereFilter<E> = {},
    opts?: QueryOptions<E>,
  ): Promise<PageResult<E>> {
    const { page, limit, offset } = paginate(opts);
    const { sql, params } = compilePageSql({
      table: this.table,
      where,
      opts,
      fetchLimit: limit,
      offset,
    });
    const total =
      opts?.withTotal === false ? -1 : await this.count(where, opts);
    const res = await this.executor(opts?.tx).query(sql, params);
    const customSelect = Boolean(opts?.select?.length);
    const rows = res.rows.map((r) =>
      this.hydrate(r, { lean: opts?.lean, customSelect }),
    );
    return pageResult(rows, total, page, limit);
  }

  async count(
    where: WhereFilter<E> = {},
    opts?: QueryOptions<E>,
  ): Promise<number> {
    const compiled = compileScopedWhere(this.table, where, opts);
    const whereSql = compiled.sql ? ` WHERE ${compiled.sql}` : '';
    const sql = `SELECT COUNT(*) AS total FROM ${this.table.tableSql}${whereSql}`;
    const res = await this.executor(opts?.tx).query<{ total: number | string }>(
      sql,
      compiled.params,
    );
    return Number(res.rows[0]?.total ?? 0);
  }

  async exists(
    where: WhereFilter<E>,
    opts?: QueryOptions<E>,
  ): Promise<boolean> {
    const compiled = compileScopedWhere(this.table, where, opts);
    const whereSql = compiled.sql ? ` WHERE ${compiled.sql}` : '';
    const sql = `SELECT 1 AS ok FROM ${this.table.tableSql}${whereSql} LIMIT 1`;
    const res = await this.executor(opts?.tx).query(sql, compiled.params);
    return res.rows.length > 0;
  }

  async create(data: object, opts?: ActionContext<E>): Promise<E> {
    const input = this.normalizeWrite(
      data as Record<string, unknown>,
      'create',
    );
    const [row] = normalizeRows([input], this.table);
    if (!row) throw AppError.badRequest('EMPTY_INSERT_FORBIDDEN');
    return await this.execReturning(
      this.executor(opts?.tx, opts?.detached),
      compileInsert([row], this.table, this.returningSql()),
    );
  }

  async insertMany(
    rows: object[],
    opts?: ActionContext<E>,
  ): Promise<BulkResult> {
    if (!rows.length) return { count: 0 };
    const normalized = normalizeRows(
      rows.map((r) =>
        this.normalizeWrite(r as Record<string, unknown>, 'create'),
      ),
      this.table,
    );
    const requestedChunk = posInt(opts?.chunkSize, IMPORT_CHUNK_SIZE);
    return await this.transactional(
      async (tx) => ({
        count: await execChunked({
          tx,
          group: normalized,
          requestedChunk,
          compile: (batch) => compileInsert(batch, this.table),
        }),
      }),
      opts?.tx ?? (opts?.detached ? this.pool : undefined),
    );
  }

  async upsertMany(
    rows: object[],
    conflictFields: (keyof E & string)[],
    opts?: ActionContext<E>,
  ): Promise<BulkResult> {
    if (!conflictFields.length) {
      throw AppError.badRequest('UPSERT_CONFLICT_FIELDS_REQUIRED');
    }
    if (!rows.length) return { count: 0 };
    const prepared = rows.map((r) =>
      this.normalizeWrite(r as Record<string, unknown>, 'create'),
    );
    const requestedChunk = posInt(opts?.chunkSize, IMPORT_CHUNK_SIZE);
    return await this.transactional(
      async (tx) => ({
        count: await execUpsertGroups({
          tx,
          rows: prepared,
          conflictFields,
          requestedChunk,
          table: this.table,
        }),
      }),
      opts?.tx ?? (opts?.detached ? this.pool : undefined),
    );
  }

  async updateOne(
    where: WhereFilter<E>,
    data: object,
    opts?: ActionContext<E>,
  ): Promise<E> {
    requireFilter(where, this.table.jsonFields);
    const compiled = compileUpdateSql(
      this.table,
      withScope(where, opts?.scope, this.table.jsonFields),
      this.normalizeWrite(data as Record<string, unknown>, 'update'),
      true,
    );
    return await this.execReturning(
      this.executor(opts?.tx, opts?.detached),
      compiled,
    );
  }

  async updateMany(
    where: WhereFilter<E>,
    data: object,
    opts?: ActionContext<E>,
  ): Promise<BulkResult> {
    requireFilter(where, this.table.jsonFields);
    const compiled = compileUpdateSql(
      this.table,
      withScope(where, opts?.scope, this.table.jsonFields),
      this.normalizeWrite(data as Record<string, unknown>, 'update'),
      false,
    );
    return await this.execRowCount(
      this.executor(opts?.tx, opts?.detached),
      compiled,
    );
  }

  async deleteMany(
    where: WhereFilter<E>,
    opts?: ActionContext<E>,
  ): Promise<BulkResult> {
    requireFilter(where, this.table.jsonFields);
    const compiled = compileDeleteSql(
      this.table,
      withScope(where, opts?.scope, this.table.jsonFields),
      false,
      opts?.hard,
    );
    return await this.execRowCount(
      this.executor(opts?.tx, opts?.detached),
      compiled,
    );
  }

  async deleteOne(
    where: WhereFilter<E>,
    opts?: ActionContext<E>,
  ): Promise<void> {
    requireFilter(where, this.table.jsonFields);
    const compiled = compileDeleteSql(
      this.table,
      withScope(where, opts?.scope, this.table.jsonFields),
      true,
      opts?.hard,
    );
    await this.execRowCount(
      this.executor(opts?.tx, opts?.detached),
      compiled,
      true,
    );
  }

  async restore(id: string, opts?: ActionContext<E>): Promise<E> {
    if (!this.table.softDelete) throw AppError.notFound('RECORD_NOT_FOUND');
    return await this.execReturning(
      this.executor(opts?.tx, opts?.detached),
      compileRestoreSql(this.table, id, opts),
    );
  }

  async *streamKeyset(
    where: WhereFilter<E> = {},
    opts?: Omit<QueryOptions<E>, 'sort' | 'limit'> & { batchSize?: number },
  ): AsyncGenerator<E[], void, unknown> {
    const batchSize = posInt(opts?.batchSize, EXPORT_STREAM_BATCH_SIZE);
    const selectSql = compileSelect(opts, this.table, [this.table.idField]);
    const idCol = quoteIdent(this.table.idColumn);
    const scopedBase = withScope(where, opts?.scope, this.table.jsonFields);
    const lean = opts?.lean ?? true;
    const customSelect = Boolean(opts?.select?.length);
    let cursorVal: unknown;

    while (true) {
      const batchWhere =
        cursorVal !== undefined
          ? withScope(
              scopedBase,
              { [this.table.idField]: { $gt: cursorVal } } as WhereFilter<E>,
              this.table.jsonFields,
            )
          : scopedBase;
      const cw = compileWhere(batchWhere, this.table, {
        withDeleted: opts?.withDeleted,
      });
      const sqlParams = [...cw.params, batchSize];
      const whereSql = cw.sql ? `WHERE ${cw.sql} ` : '';
      const sql = `SELECT ${selectSql} FROM ${this.table.tableSql} ${whereSql}ORDER BY ${idCol} ASC LIMIT $${sqlParams.length}`;
      const res = await this.executor(opts?.tx).query(sql, sqlParams);
      const batch = res.rows.map((r) =>
        this.hydrate(r, { lean, customSelect }),
      );
      if (!batch.length) break;
      yield batch;
      const last = batch[batch.length - 1];
      if (!last || batch.length < batchSize) break;
      cursorVal = readProp(last, this.table.idField);
      if (cursorVal === undefined || cursorVal === null) break;
    }
  }
}
