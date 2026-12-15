import type { EntityManager, FilterQuery } from '@mikro-orm/core';
import type { IAuthUser } from '@/common/interfaces/auth-user.interface';

export const DEFAULT_PAGE = 1;
export const DEFAULT_LIMIT = 10;
export const DEFAULT_MAX_LIMIT = 100;
export const ABSOLUTE_MAX_LIMIT = 1000;
export const DEFAULT_MANY_LIMIT = 1000;

export const DEFAULT_SORT_FIELD = 'createdAt';
export const DEFAULT_SORT_ORDER = 'desc' as const;

export const IMPORT_CHUNK_SIZE = 500;
export const EXPORT_STREAM_BATCH_SIZE = 1000;
export const MAX_IMPORT_ROWS = 5000;

export type SortOrder = 'asc' | 'desc';

export type ReadMethod = 'getById' | 'getOne' | 'getMany' | 'getPage';

export interface RepositoryConfig {
  softDelete?: boolean;
  populate?: Partial<Record<ReadMethod, readonly string[]>>;
}

export interface ActionContext {
  user?: IAuthUser;
  tx?: EntityManager;
  hard?: boolean;
  chunkSize?: number;
  scope?: Record<string, unknown>;
}

export interface QueryOptions<E extends object = object> {
  select?: readonly (keyof E & string)[];
  populate?: readonly string[];
  sort?:
    | Partial<Record<keyof E & string, SortOrder>>
    | Record<string, SortOrder>;
  limit?: number;
  page?: number;
  withTotal?: boolean;
  withDeleted?: boolean;
  lean?: boolean;
  tx?: EntityManager;
}

export interface PageResult<T> {
  data: T[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
  hasNext: boolean;
}

export interface BulkResult {
  count: number;
}

export type WhereFilter<E> = FilterQuery<E>;
