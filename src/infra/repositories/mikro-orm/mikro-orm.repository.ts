import type { Type } from '@nestjs/common';
import type {
  QueryBuilder as SqlQueryBuilder,
  SqlEntityManager,
} from '@mikro-orm/postgresql';
import {
  RequestContext,
  wrap,
  type EntityData,
  type EntityManager,
  type FilterQuery,
  type FindOneOptions,
  type FindOneOrFailOptions,
  type FindOptions,
  type RequiredEntityData,
} from '@mikro-orm/core';
import {
  SOFT_DELETE_FILTER,
  type BaseEntity,
} from '@/common/entity/base.entity';
import { AppError } from '@/common/errors/app.error';
import {
  DEFAULT_LIMIT,
  DEFAULT_MANY_LIMIT,
  DEFAULT_PAGE,
  EXPORT_STREAM_BATCH_SIZE,
  IMPORT_CHUNK_SIZE,
  type ActionContext,
  type BulkResult,
  type PageResult,
  type QueryOptions,
  type ReadMethod,
  type RepositoryConfig,
} from '../common/repository.types';
import type { BaseRepository } from '../common/base-repository.interface';

function assertNonEmptyFilter(where: object): void {
  if (Object.keys(where).length === 0) {
    throw AppError.badRequest('EMPTY_FILTER_FORBIDDEN');
  }
}

export class MikroOrmRepository<
  E extends BaseEntity,
> implements BaseRepository<E> {
  private softDeleteEnabled: boolean;

  constructor(
    protected readonly rootEm: EntityManager,
    public readonly entityClass: Type<E>,
    protected readonly config?: RepositoryConfig,
  ) {
    this.softDeleteEnabled = Boolean(config?.softDelete);
  }

  get supportsSoftDelete(): boolean {
    return this.softDeleteEnabled;
  }

  enableSoftDelete(): void {
    this.softDeleteEnabled = true;
  }

  fork(): EntityManager {
    return this.rootEm.fork({ clear: true });
  }

  protected em(tx?: EntityManager): EntityManager {
    return (
      tx ??
      RequestContext.getEntityManager(this.rootEm.name) ??
      this.rootEm.fork()
    );
  }

  transactional<T>(
    fn: (tx: EntityManager) => Promise<T>,
    existingTx?: EntityManager,
  ): Promise<T> {
    return existingTx ? fn(existingTx) : this.em().transactional(fn);
  }

  /** Ranh giới chuyển đổi điều kiện trên trường cơ sở sang FilterQuery<E>. */
  where(cond: Record<string, unknown>): FilterQuery<E> {
    return cond as unknown as FilterQuery<E>;
  }

  /** Ranh giới chuyển đổi payload đã xác thực sang dữ liệu thực thể MikroORM. */
  protected toEntityData(data: object): RequiredEntityData<E> {
    return data as unknown as RequiredEntityData<E>;
  }

  byId(id: string): FilterQuery<E> {
    return this.where({ id });
  }

  byIds(ids: string[]): FilterQuery<E> {
    return this.where({ id: { $in: ids } });
  }

  qb<Alias extends string = string>(
    alias?: Alias,
    tx?: EntityManager,
  ): SqlQueryBuilder<E, Alias> {
    // Ranh giới driver: kiểm tra runtime trước khi thu hẹp sang SqlEntityManager của PostgreSQL
    const em = this.em(tx) as unknown as Partial<SqlEntityManager>;
    if (typeof em.createQueryBuilder !== 'function') {
      throw AppError.badRequest('QUERY_BUILDER_REQUIRES_SQL_DRIVER');
    }
    return em.createQueryBuilder(this.entityClass, alias);
  }

  raw<R = Record<string, unknown>>(
    sql: string,
    params: readonly unknown[] = [],
    tx?: EntityManager,
  ): Promise<R[]> {
    const em = this.em(tx);
    return em
      .getConnection()
      .execute<R[]>(sql, [...params], 'all', em.getTransactionContext());
  }

  private findOptions<Opts = FindOptions<E, never, '*', never>>(
    method?: ReadMethod,
    opts?: QueryOptions<E>,
    offset?: number,
  ): Opts {
    const populate =
      opts?.populate ?? (method ? this.config?.populate?.[method] : undefined);
    const raw: Record<string, unknown> = {
      ...(opts?.select?.length && { fields: [...opts.select] }),
      ...(populate?.length && { populate: [...populate] }),
      ...(opts?.sort && { orderBy: opts.sort }),
      ...(opts?.limit !== undefined && { limit: opts.limit }),
      ...(offset !== undefined && { offset }),
      ...(opts?.lean && { disableIdentityMap: true }),
      ...(this.softDeleteEnabled &&
        opts?.withDeleted && { filters: { [SOFT_DELETE_FILTER]: false } }),
    };
    // Ranh giới ORM: đóng gói tuỳ chọn đọc động sang FindOptions của MikroORM
    return raw as unknown as Opts;
  }

  findById(id: string, opts?: QueryOptions<E>): Promise<E | null> {
    return this.findOne(this.byId(id), opts, 'getById');
  }

  getById(id: string, opts?: QueryOptions<E>): Promise<E> {
    return this.getOne(this.byId(id), opts, 'getById');
  }

  findOne(
    where: FilterQuery<E>,
    opts?: QueryOptions<E>,
    method: ReadMethod = 'getOne',
  ): Promise<E | null> {
    return this.em(opts?.tx).findOne<E, never, '*', never>(
      this.entityClass,
      where,
      this.findOptions<FindOneOptions<E, never, '*', never>>(method, opts),
    );
  }

  getOne(
    where: FilterQuery<E>,
    opts?: QueryOptions<E>,
    method: ReadMethod = 'getOne',
  ): Promise<E> {
    return this.em(opts?.tx).findOneOrFail<E, never, '*', never>(
      this.entityClass,
      where,
      this.findOptions<FindOneOrFailOptions<E, never, '*', never>>(
        method,
        opts,
      ),
    );
  }

  getMany(where: FilterQuery<E> = {}, opts?: QueryOptions<E>): Promise<E[]> {
    const limit = opts?.limit ?? DEFAULT_MANY_LIMIT;
    return this.em(opts?.tx).find<E, never, '*', never>(
      this.entityClass,
      where,
      this.findOptions('getMany', { ...opts, limit }),
    );
  }

  async getMap(
    keyField: keyof E & string,
    where: FilterQuery<E> = {},
    opts?: QueryOptions<E>,
  ): Promise<Map<string, E>> {
    const rows = await this.getMany(where, opts);
    const map = new Map<string, E>();
    for (const row of rows) {
      const val = (row as Record<string, unknown>)[keyField];
      if (
        typeof val === 'string' ||
        typeof val === 'number' ||
        typeof val === 'boolean'
      ) {
        map.set(String(val), row);
      }
    }
    return map;
  }

  async getPage(
    where: FilterQuery<E> = {},
    opts?: QueryOptions<E>,
  ): Promise<PageResult<E>> {
    const page = opts?.page ?? DEFAULT_PAGE;
    const limit = opts?.limit ?? DEFAULT_LIMIT;
    const offset = (page - 1) * limit;
    const sort = opts?.sort ?? { createdAt: 'desc', id: 'asc' };
    const em = this.em(opts?.tx);

    if (opts?.withTotal === false) {
      const rows = await em.find<E, never, '*', never>(
        this.entityClass,
        where,
        this.findOptions(
          'getPage',
          { ...opts, sort, limit: limit + 1 },
          offset,
        ),
      );
      const hasNext = rows.length > limit;
      return {
        data: hasNext ? rows.slice(0, limit) : rows,
        total: -1,
        page,
        limit,
        totalPages: -1,
        hasNext,
      };
    }

    const [data, total] = await em.findAndCount<E, never, '*', never>(
      this.entityClass,
      where,
      this.findOptions('getPage', { ...opts, sort, limit }, offset),
    );
    return {
      data,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
      hasNext: page * limit < total,
    };
  }

  count(where: FilterQuery<E> = {}, opts?: QueryOptions<E>): Promise<number> {
    return this.em(opts?.tx).count(
      this.entityClass,
      where,
      this.softDeleteEnabled && opts?.withDeleted
        ? { filters: { [SOFT_DELETE_FILTER]: false } }
        : undefined,
    );
  }

  async exists(
    where: FilterQuery<E>,
    opts?: QueryOptions<E>,
  ): Promise<boolean> {
    return (await this.count(where, opts)) > 0;
  }

  async create(data: object, opts?: ActionContext): Promise<E> {
    const em = this.em(opts?.tx);
    const entity = em.create<E>(this.entityClass, this.toEntityData(data));
    await em.persist(entity).flush();
    return entity;
  }

  private runBatch(
    rows: object[],
    opts: ActionContext | undefined,
    exec: (
      tx: EntityManager,
      batch: E[],
      chunkSize: number,
    ) => Promise<unknown>,
  ): Promise<BulkResult> {
    if (!rows.length) return Promise.resolve({ count: 0 });
    const chunkSize = opts?.chunkSize ?? IMPORT_CHUNK_SIZE;
    return this.transactional(async (tx) => {
      for (let i = 0; i < rows.length; i += chunkSize) {
        const batch = rows.slice(i, i + chunkSize).map((row) =>
          tx.create<E>(this.entityClass, this.toEntityData(row), {
            managed: false,
            partial: true,
          }),
        );
        await exec(tx, batch, chunkSize);
      }
      return { count: rows.length };
    }, opts?.tx);
  }

  insertMany(rows: object[], opts?: ActionContext): Promise<BulkResult> {
    return this.runBatch(rows, opts, (tx, batch) =>
      tx.insertMany(this.entityClass, batch),
    );
  }

  upsertMany(
    rows: object[],
    conflictFields: (keyof E & string)[],
    opts?: ActionContext,
  ): Promise<BulkResult> {
    return this.runBatch(rows, opts, (tx, batch, chunkSize) =>
      tx.upsertMany(this.entityClass, batch, {
        batchSize: chunkSize,
        onConflictFields: conflictFields,
        onConflictAction: 'merge',
        onConflictExcludeFields: ['id', 'createdAt'] as never[],
      }),
    );
  }

  async updateOne(
    where: FilterQuery<E>,
    data: object,
    opts?: ActionContext,
  ): Promise<E> {
    assertNonEmptyFilter(where as object);
    const em = this.em(opts?.tx);
    const entity = await em.findOneOrFail<E, never, '*', never>(
      this.entityClass,
      where,
    );
    wrap(entity).assign(this.toEntityData(data) as never, {
      onlyProperties: true,
    });
    await em.flush();
    return entity;
  }

  updateById(id: string, data: object, opts?: ActionContext): Promise<E> {
    return this.updateOne(this.byId(id), data, opts);
  }

  async updateMany(
    where: FilterQuery<E>,
    data: object,
    opts?: ActionContext,
  ): Promise<BulkResult> {
    const count = await this.em(opts?.tx).nativeUpdate(
      this.entityClass,
      where,
      this.toEntityData({ ...data, updatedAt: new Date() }) as EntityData<E>,
    );
    return { count };
  }

  async deleteMany(
    where: FilterQuery<E>,
    opts?: ActionContext,
  ): Promise<BulkResult> {
    const em = this.em(opts?.tx);
    if (this.softDeleteEnabled && !opts?.hard) {
      const now = new Date();
      const count = await em.nativeUpdate(
        this.entityClass,
        where,
        this.toEntityData({ deletedAt: now, updatedAt: now }) as EntityData<E>,
      );
      return { count };
    }
    const count = await em.nativeDelete(this.entityClass, where);
    return { count };
  }

  async deleteOne(where: FilterQuery<E>, opts?: ActionContext): Promise<void> {
    assertNonEmptyFilter(where as object);
    const { count } = await this.deleteMany(where, opts);
    if (count === 0) throw AppError.notFound('RECORD_NOT_FOUND');
  }

  deleteById(id: string, opts?: ActionContext): Promise<void> {
    return this.deleteOne(this.byId(id), opts);
  }

  async restore(id: string, opts?: ActionContext): Promise<E> {
    if (!this.softDeleteEnabled) throw AppError.notFound('RECORD_NOT_FOUND');
    const em = this.em(opts?.tx);
    const baseCond = { id, deletedAt: { $ne: null } };
    const where = opts?.scope
      ? this.where({ $and: [baseCond, opts.scope] })
      : this.where(baseCond);
    const count = await em.nativeUpdate(
      this.entityClass,
      where,
      this.toEntityData({
        deletedAt: null,
        updatedAt: new Date(),
      }) as EntityData<E>,
      { filters: { [SOFT_DELETE_FILTER]: false } },
    );
    if (count === 0) throw AppError.notFound('RECORD_NOT_FOUND');
    return this.getById(id, opts);
  }

  async *streamKeyset(
    where: FilterQuery<E> = {},
    opts?: Omit<QueryOptions<E>, 'sort' | 'limit'> & { batchSize?: number },
  ): AsyncGenerator<E[], void, unknown> {
    const batchSize = opts?.batchSize ?? EXPORT_STREAM_BATCH_SIZE;
    const em = opts?.tx ?? this.fork();
    let cursorId: string | undefined;

    while (true) {
      const batchWhere = cursorId
        ? this.where({ $and: [where, { id: { $gt: cursorId } }] })
        : where;
      const batch = await em.find<E, never, '*', never>(
        this.entityClass,
        batchWhere,
        this.findOptions(undefined, {
          ...opts,
          sort: { id: 'asc' },
          limit: batchSize,
          lean: true,
        }),
      );
      if (!batch.length) break;
      yield batch;
      const last = batch[batch.length - 1];
      if (!last || batch.length < batchSize) break;
      cursorId = last.id;
    }
  }
}
