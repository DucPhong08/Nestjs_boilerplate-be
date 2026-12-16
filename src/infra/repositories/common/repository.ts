import { Inject, type Provider, type Type } from '@nestjs/common';
import type { BaseRecord } from '@/common/entity/base.entity';
import { AppError } from '@/common/errors/app.error';
import type { AuthUser } from '@/common/interfaces/auth-user';
import { bool, ensureEnvLoaded, str } from '@/config/env';

export const DB_CONTEXTS = {
  MAIN: 'main',
  LOGS: 'logs',
} as const;

export type DbContext = (typeof DB_CONTEXTS)[keyof typeof DB_CONTEXTS];
export const DB_CONTEXT_NAMES = Object.values(DB_CONTEXTS) as DbContext[];

export const REPO_DRIVERS = {
  RAW: 'raw',
  ORM: 'orm',
} as const;

export type RepoDriver = (typeof REPO_DRIVERS)[keyof typeof REPO_DRIVERS];

export const RAW_REPO_FACTORY = 'RAW_REPO_FACTORY';
export const ORM_REPO_FACTORY = 'ORM_REPO_FACTORY';
export const REPO_MODULE_CONFIG = Symbol('REPO_MODULE_CONFIG');

export const ORM_CONTEXT_NAMES = [DB_CONTEXTS.MAIN, DB_CONTEXTS.LOGS] as const;
export type OrmContext = (typeof ORM_CONTEXT_NAMES)[number];
export const DB_ORMS = Symbol('DB_ORMS');

export function assertFound<E>(
  row: E | null,
  nullable?: false,
  code?: string,
): E;
export function assertFound<E>(
  row: E | null,
  nullable?: boolean,
  code?: string,
): E | null;
export function assertFound<E>(
  row: E | null,
  nullable?: boolean,
  code = 'RECORD_NOT_FOUND',
): E | null {
  if (!row && !nullable) throw AppError.notFound(code);
  return row;
}

export interface RepoModuleConfig {
  driver: RepoDriver;
  rawEnabled: boolean;
  ormEnabled: boolean;
}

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

export const SORT_ORDERS = ['asc', 'desc'] as const;
export type SortOrder = (typeof SORT_ORDERS)[number];

export const READ_METHODS = [
  'getById',
  'getOne',
  'getMany',
  'getPage',
] as const;
export type ReadMethod = (typeof READ_METHODS)[number];

export type TxHandle = unknown;

export interface RepositoryConfig<E extends BaseRecord = BaseRecord> {
  table?: string;
  context?: DbContext;
  idField?: keyof E & string;
  idColumn?: string;
  softDelete?: boolean;
  softDeleteColumn?: string;
  autoGenerateId?: boolean;
  timestamps?: boolean | { createdAt?: boolean; updatedAt?: boolean };
  populate?: Partial<Record<ReadMethod, readonly string[]>>;
}

export interface RepoFactory {
  create<E extends BaseRecord>(
    entityClass: Type<E>,
    config?: Partial<RepositoryConfig<E>>,
  ): BaseRepository<E>;
}

export interface FilterOperators<V = unknown> {
  $eq?: V;
  $ne?: V | null;
  $gt?: V;
  $gte?: V;
  $lt?: V;
  $lte?: V;
  $in?: readonly V[];
  $nin?: readonly V[];
  $like?: string;
  $ilike?: string;
}

export type FieldFilter<V = unknown> = V | FilterOperators<V>;

export type WhereFilter<E extends object = Record<string, unknown>> = {
  [K in keyof E]?: FieldFilter<E[K] | string>;
} & {
  $and?: readonly WhereFilter<E>[];
  $or?: readonly WhereFilter<E>[];
  [key: string]: unknown;
};

export interface ActionContext<E extends object = Record<string, unknown>> {
  user?: AuthUser;
  tx?: TxHandle;
  detached?: boolean;
  hard?: boolean;
  chunkSize?: number;
  scope?: WhereFilter<E>;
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
  nullable?: boolean;
  lean?: boolean;
  refresh?: boolean;
  tx?: TxHandle;
  scope?: WhereFilter<E>;
}

export interface PageResult<T> {
  data: T[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
}

export interface BulkResult {
  count: number;
}

export interface BaseRepository<E extends BaseRecord = BaseRecord> {
  readonly entityClass: Type<E>;
  readonly idField: keyof E & string;
  readonly supportsSoftDelete: boolean;

  transactional<T>(
    fn: (tx: TxHandle) => Promise<T>,
    existingTx?: TxHandle,
  ): Promise<T>;

  raw<R = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
    tx?: TxHandle,
  ): Promise<R[]>;

  getById(
    id: string,
    opts: QueryOptions<E> & { nullable: true },
  ): Promise<E | null>;
  getById(
    id: string,
    opts?: QueryOptions<E> & { nullable?: false },
  ): Promise<E>;
  getById(id: string, opts?: QueryOptions<E>): Promise<E | null>;
  getOne(
    where: WhereFilter<E>,
    opts: QueryOptions<E> & { nullable: true },
  ): Promise<E | null>;
  getOne(
    where: WhereFilter<E>,
    opts?: QueryOptions<E> & { nullable?: false },
  ): Promise<E>;
  getOne(where: WhereFilter<E>, opts?: QueryOptions<E>): Promise<E | null>;
  getMany(where?: WhereFilter<E>, opts?: QueryOptions<E>): Promise<E[]>;
  getPage(
    where?: WhereFilter<E>,
    opts?: QueryOptions<E>,
  ): Promise<PageResult<E>>;
  getMap(
    keyField: keyof E & string,
    where?: WhereFilter<E>,
    opts?: QueryOptions<E>,
  ): Promise<Map<string, E>>;
  count(where?: WhereFilter<E>, opts?: QueryOptions<E>): Promise<number>;
  exists(where: WhereFilter<E>, opts?: QueryOptions<E>): Promise<boolean>;

  create(data: object, opts?: ActionContext<E>): Promise<E>;
  insertMany(rows: object[], opts?: ActionContext<E>): Promise<BulkResult>;
  upsertMany(
    rows: object[],
    conflictFields: (keyof E & string)[],
    opts?: ActionContext<E>,
  ): Promise<BulkResult>;
  updateOne(
    where: WhereFilter<E>,
    data: object,
    opts?: ActionContext<E>,
  ): Promise<E>;
  updateById(id: string, data: object, opts?: ActionContext<E>): Promise<E>;
  updateMany(
    where: WhereFilter<E>,
    data: object,
    opts?: ActionContext<E>,
  ): Promise<BulkResult>;
  deleteOne(where: WhereFilter<E>, opts?: ActionContext<E>): Promise<void>;
  deleteById(id: string, opts?: ActionContext<E>): Promise<void>;
  deleteMany(
    where: WhereFilter<E>,
    opts?: ActionContext<E>,
  ): Promise<BulkResult>;
  restore(id: string, opts?: ActionContext<E>): Promise<E>;

  streamKeyset(
    where?: WhereFilter<E>,
    opts?: Omit<QueryOptions<E>, 'sort' | 'limit'> & { batchSize?: number },
  ): AsyncGenerator<E[], void, unknown>;
}

export abstract class AbstractRepository<
  E extends BaseRecord = BaseRecord,
> implements BaseRepository<E> {
  abstract readonly entityClass: Type<E>;
  abstract readonly idField: keyof E & string;
  abstract readonly supportsSoftDelete: boolean;

  abstract transactional<T>(
    fn: (tx: TxHandle) => Promise<T>,
    existingTx?: TxHandle,
  ): Promise<T>;

  abstract raw<R = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
    tx?: TxHandle,
  ): Promise<R[]>;

  protected abstract fetchOne(
    where: WhereFilter<E>,
    opts?: QueryOptions<E>,
    method?: 'getOne' | 'getById',
  ): Promise<E | null>;

  getById(
    id: string,
    opts: QueryOptions<E> & { nullable: true },
  ): Promise<E | null>;
  getById(
    id: string,
    opts?: QueryOptions<E> & { nullable?: false },
  ): Promise<E>;
  getById(id: string, opts?: QueryOptions<E>): Promise<E | null>;
  async getById(id: string, opts?: QueryOptions<E>): Promise<E | null> {
    const row = await this.fetchOne(
      { [this.idField]: id } as WhereFilter<E>,
      opts,
      'getById',
    );
    return assertFound(row, opts?.nullable);
  }

  getOne(
    where: WhereFilter<E>,
    opts: QueryOptions<E> & { nullable: true },
  ): Promise<E | null>;
  getOne(
    where: WhereFilter<E>,
    opts?: QueryOptions<E> & { nullable?: false },
  ): Promise<E>;
  getOne(where: WhereFilter<E>, opts?: QueryOptions<E>): Promise<E | null>;
  async getOne(
    where: WhereFilter<E>,
    opts?: QueryOptions<E>,
  ): Promise<E | null> {
    const row = await this.fetchOne(where, opts, 'getOne');
    return assertFound(row, opts?.nullable);
  }

  abstract getMany(
    where?: WhereFilter<E>,
    opts?: QueryOptions<E>,
  ): Promise<E[]>;

  abstract getPage(
    where?: WhereFilter<E>,
    opts?: QueryOptions<E>,
  ): Promise<PageResult<E>>;

  abstract getMap(
    keyField: keyof E & string,
    where?: WhereFilter<E>,
    opts?: QueryOptions<E>,
  ): Promise<Map<string, E>>;

  abstract count(
    where?: WhereFilter<E>,
    opts?: QueryOptions<E>,
  ): Promise<number>;

  abstract exists(
    where: WhereFilter<E>,
    opts?: QueryOptions<E>,
  ): Promise<boolean>;

  abstract create(data: object, opts?: ActionContext<E>): Promise<E>;

  abstract insertMany(
    rows: object[],
    opts?: ActionContext<E>,
  ): Promise<BulkResult>;

  abstract upsertMany(
    rows: object[],
    conflictFields: (keyof E & string)[],
    opts?: ActionContext<E>,
  ): Promise<BulkResult>;

  abstract updateOne(
    where: WhereFilter<E>,
    data: object,
    opts?: ActionContext<E>,
  ): Promise<E>;

  updateById(id: string, data: object, opts?: ActionContext<E>): Promise<E> {
    return this.updateOne({ [this.idField]: id } as WhereFilter<E>, data, opts);
  }

  abstract updateMany(
    where: WhereFilter<E>,
    data: object,
    opts?: ActionContext<E>,
  ): Promise<BulkResult>;

  abstract deleteOne(
    where: WhereFilter<E>,
    opts?: ActionContext<E>,
  ): Promise<void>;

  deleteById(id: string, opts?: ActionContext<E>): Promise<void> {
    return this.deleteOne({ [this.idField]: id } as WhereFilter<E>, opts);
  }

  abstract deleteMany(
    where: WhereFilter<E>,
    opts?: ActionContext<E>,
  ): Promise<BulkResult>;

  abstract restore(id: string, opts?: ActionContext<E>): Promise<E>;

  abstract streamKeyset(
    where?: WhereFilter<E>,
    opts?: Omit<QueryOptions<E>, 'sort' | 'limit'> & { batchSize?: number },
  ): AsyncGenerator<E[], void, unknown>;
}

const entityRegistry = new Map<Type<unknown>, DbContext>();

export function setEntityMeta(
  entityClass: Type<unknown>,
  context: DbContext = DB_CONTEXTS.MAIN,
): void {
  entityRegistry.set(entityClass, context);
}

export function entitiesOf(
  context: DbContext = DB_CONTEXTS.MAIN,
): Type<unknown>[] {
  const out: Type<unknown>[] = [];
  for (const [entityClass, ctx] of entityRegistry.entries()) {
    if (ctx === context) out.push(entityClass);
  }
  return out;
}

export function isMongoContext(context: string = DB_CONTEXTS.MAIN): boolean {
  ensureEnvLoaded();
  const prefix = `DB_${context.toUpperCase()}_`;
  const driver = str(`${prefix}DRIVER`)?.toLowerCase();
  const uri = str(`${prefix}URI`)?.trim().toLowerCase();
  return (
    driver === 'mongo' ||
    driver === 'mongodb' ||
    Boolean(uri?.startsWith('mongodb'))
  );
}

export function hasMongoContext(): boolean {
  return DB_CONTEXT_NAMES.some((ctx) => isMongoContext(ctx));
}

const VALID_DRIVERS = new Set<string>(Object.values(REPO_DRIVERS));

const FACTORY_BY_DRIVER: Record<RepoDriver, string> = {
  [REPO_DRIVERS.RAW]: RAW_REPO_FACTORY,
  [REPO_DRIVERS.ORM]: ORM_REPO_FACTORY,
};

export const repoToken = (entity: Type<unknown> | string): string =>
  `${typeof entity === 'string' ? entity : entity.name}BaseRepository`;

export const InjectRepo = (
  entity: Type<unknown> | string,
): ParameterDecorator => Inject(repoToken(entity));

export const InjectRepository = InjectRepo;

export interface RepoProviderOpts<E extends BaseRecord> {
  driver?: RepoDriver;
  config?: Partial<RepositoryConfig<E>>;
}

export function RepositoryProvider<
  E extends BaseRecord,
  R extends BaseRepository<E> = BaseRepository<E>,
>(
  entity: Type<E>,
  RepoClass: Type<R>,
  token?: abstract new (...args: never[]) => R,
): Provider[];
export function RepositoryProvider<E extends BaseRecord>(
  entity: Type<E>,
  options?: RepoProviderOpts<E>,
): Provider[];
export function RepositoryProvider<
  E extends BaseRecord,
  R extends BaseRepository<E> = BaseRepository<E>,
>(
  entity: Type<E>,
  repoOrOpts?: Type<R> | RepoProviderOpts<E>,
  token?: abstract new (...args: never[]) => R,
): Provider[] {
  const tokenName = repoToken(entity);

  if (typeof repoOrOpts === 'function') {
    const RepoClass = repoOrOpts;
    const primaryToken = token ?? tokenName;
    const providers: Provider[] = [
      { provide: primaryToken, useClass: RepoClass },
    ];
    if (token) {
      providers.push({ provide: tokenName, useExisting: token });
    }
    if ((RepoClass as unknown) !== (primaryToken as unknown)) {
      providers.push({ provide: RepoClass, useExisting: primaryToken });
    }
    return providers;
  }

  if (
    repoOrOpts?.driver !== undefined &&
    !VALID_DRIVERS.has(repoOrOpts.driver)
  ) {
    throw new Error(
      `RepoDriver không hợp lệ: "${String(repoOrOpts.driver)}". Chỉ chấp nhận "raw" hoặc "orm".`,
    );
  }

  return [
    {
      provide: tokenName,
      useFactory: (
        rawFactory?: RepoFactory,
        ormFactory?: RepoFactory,
      ): BaseRepository<E> => {
        const targetCtx =
          repoOrOpts?.config?.context ??
          entityRegistry.get(entity) ??
          DB_CONTEXTS.MAIN;
        const driver =
          repoOrOpts?.driver ??
          (isMongoContext(targetCtx) ? REPO_DRIVERS.ORM : REPO_DRIVERS.RAW);
        const factory = driver === REPO_DRIVERS.ORM ? ormFactory : rawFactory;
        const factoryToken = FACTORY_BY_DRIVER[driver];
        if (!factory) {
          throw new Error(
            `Repository "${entity.name}" chọn driver "${driver}" nhưng thiếu provider ${factoryToken}.`,
          );
        }
        return factory.create(entity, repoOrOpts?.config);
      },
      inject: [
        { token: RAW_REPO_FACTORY, optional: true },
        { token: ORM_REPO_FACTORY, optional: true },
      ],
    },
  ];
}

export function getRepoDriver(override?: RepoDriver): RepoDriver {
  ensureEnvLoaded();
  const rawEnv = str('DB_REPO_DRIVER')?.toLowerCase();
  if (rawEnv !== undefined && !VALID_DRIVERS.has(rawEnv)) {
    throw new Error(
      `Biến môi trường DB_REPO_DRIVER không hợp lệ: "${rawEnv}". Chỉ chấp nhận "raw" hoặc "orm".`,
    );
  }
  if (override !== undefined && !VALID_DRIVERS.has(override)) {
    throw new Error(
      `RepoDriver không hợp lệ: "${String(override)}". Chỉ chấp nhận "raw" hoặc "orm".`,
    );
  }
  return override ?? (rawEnv as RepoDriver | undefined) ?? REPO_DRIVERS.RAW;
}

export function isOrmEnabled(): boolean {
  return bool('DB_ORM_ENABLED') ?? getRepoDriver() === REPO_DRIVERS.ORM;
}

export function isRawEnabled(): boolean {
  return bool('DB_RAW_ENABLED') ?? getRepoDriver() === REPO_DRIVERS.RAW;
}
