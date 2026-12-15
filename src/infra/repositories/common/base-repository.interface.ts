import type { Type } from '@nestjs/common';
import type { EntityManager, FilterQuery } from '@mikro-orm/core';
import type { QueryBuilder as SqlQueryBuilder } from '@mikro-orm/postgresql';
import type { BaseEntity } from '@/common/entity/base.entity';
import type {
  ActionContext,
  BulkResult,
  PageResult,
  QueryOptions,
} from './repository.types';

export interface BaseRepository<E extends BaseEntity = BaseEntity> {
  readonly entityClass: Type<E>;
  readonly supportsSoftDelete: boolean;

  enableSoftDelete(): void;
  fork(): EntityManager;
  transactional<T>(
    fn: (tx: EntityManager) => Promise<T>,
    existingTx?: EntityManager,
  ): Promise<T>;

  where(cond: Record<string, unknown>): FilterQuery<E>;
  byId(id: string): FilterQuery<E>;
  byIds(ids: string[]): FilterQuery<E>;
  qb<Alias extends string = string>(
    alias?: Alias,
    tx?: EntityManager,
  ): SqlQueryBuilder<E, Alias>;
  raw<R = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
    tx?: EntityManager,
  ): Promise<R[]>;

  findById(id: string, opts?: QueryOptions<E>): Promise<E | null>;
  getById(id: string, opts?: QueryOptions<E>): Promise<E>;
  findOne(where: FilterQuery<E>, opts?: QueryOptions<E>): Promise<E | null>;
  getOne(where: FilterQuery<E>, opts?: QueryOptions<E>): Promise<E>;
  getMany(where?: FilterQuery<E>, opts?: QueryOptions<E>): Promise<E[]>;
  getPage(
    where?: FilterQuery<E>,
    opts?: QueryOptions<E>,
  ): Promise<PageResult<E>>;
  getMap(
    keyField: keyof E & string,
    where?: FilterQuery<E>,
    opts?: QueryOptions<E>,
  ): Promise<Map<string, E>>;
  count(where?: FilterQuery<E>, opts?: QueryOptions<E>): Promise<number>;
  exists(where: FilterQuery<E>, opts?: QueryOptions<E>): Promise<boolean>;

  create(data: object, opts?: ActionContext): Promise<E>;
  insertMany(rows: object[], opts?: ActionContext): Promise<BulkResult>;
  upsertMany(
    rows: object[],
    conflictFields: (keyof E & string)[],
    opts?: ActionContext,
  ): Promise<BulkResult>;
  updateOne(
    where: FilterQuery<E>,
    data: object,
    opts?: ActionContext,
  ): Promise<E>;
  updateById(id: string, data: object, opts?: ActionContext): Promise<E>;
  updateMany(
    where: FilterQuery<E>,
    data: object,
    opts?: ActionContext,
  ): Promise<BulkResult>;
  deleteMany(where: FilterQuery<E>, opts?: ActionContext): Promise<BulkResult>;
  deleteOne(where: FilterQuery<E>, opts?: ActionContext): Promise<void>;
  deleteById(id: string, opts?: ActionContext): Promise<void>;
  restore(id: string, opts?: ActionContext): Promise<E>;

  streamKeyset(
    where?: FilterQuery<E>,
    opts?: Omit<QueryOptions<E>, 'sort' | 'limit'> & { batchSize?: number },
  ): AsyncGenerator<E[], void, unknown>;
}
