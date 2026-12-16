import { randomUUID } from 'node:crypto';
import type { Type } from '@nestjs/common';
import {
  LockMode,
  type EntityData,
  type EntityManager,
  type FilterQuery,
  type FindOneOptions,
  type FindOptions,
  type RequiredEntityData,
} from '@mikro-orm/core';
import type { BaseRecord } from '@/common/entity/base.entity';
import { AppError } from '@/common/errors/app.error';
import { readProp } from '@/common/utils';
import { collectEntityProps, getEntityMeta } from '@/infra/dto/field.decorator';
import { fieldKinds } from '@/infra/dto/mapper';
import {
  attachHiddenFields,
  batchFields,
  hasSinglePk,
  pageResult,
  paginate,
  posInt,
  requireFilter,
  rowsToMap,
  singlePk,
  withScope,
} from '../common/helpers';
import {
  AbstractRepository,
  DEFAULT_MANY_LIMIT,
  EXPORT_STREAM_BATCH_SIZE,
  IMPORT_CHUNK_SIZE,
  type ActionContext,
  type BulkResult,
  type PageResult,
  type QueryOptions,
  type ReadMethod,
  type RepositoryConfig,
  type SortOrder,
  type TxHandle,
  type WhereFilter,
} from '../common/repository';
import {
  assertSafeFieldKey,
  compileMikroFilter,
  SOFT_DELETE_FILTER,
  toEntitySchema,
} from './entity-schema';
import {
  execMikroRaw,
  getRootEmScopeKey,
  hasMikroTx,
  isMongoEm,
  resolveMikroEm,
  runMikroTx,
} from './orm.module';

export interface MikroRepoMeta<E extends object> {
  idField: keyof E & string;
  supportsSoftDelete: boolean;
  hiddenFields: ReadonlySet<string>;
  jsonFields: ReadonlySet<string>;
  allowedFields: ReadonlySet<string>;
  autoGenerateId: boolean;
  autoCreatedAt: boolean;
  autoUpdatedAt: boolean;
}

export function ormMeta<E extends BaseRecord>(
  entityClass: Type<E>,
  config?: Partial<RepositoryConfig<E>>,
): MikroRepoMeta<E> {
  const meta = getEntityMeta(entityClass);
  const props = collectEntityProps(entityClass);
  const kinds = fieldKinds(entityClass);
  const hiddenFields = new Set<string>();
  const jsonFields = new Set<string>();
  const allowedFields = new Set<string>(Object.keys(props));
  let primaryField: (keyof E & string) | undefined;

  for (const [field, prop] of Object.entries(props)) {
    if (!prop) continue;
    if (prop.primary) primaryField = field as keyof E & string;
    if (prop.hidden) hiddenFields.add(field);
    if (kinds[field] === 'json') jsonFields.add(field);
  }

  const idField = config?.idField ?? primaryField ?? ('id' as keyof E & string);
  const supportsSoftDelete = Boolean(
    config?.softDelete ?? meta?.softDelete ?? false,
  );
  if (allowedFields.size > 0) {
    allowedFields.add(idField);
    if (supportsSoftDelete) allowedFields.add('deletedAt');
  }

  const ts = config?.timestamps ?? meta?.timestamps;
  return {
    idField,
    supportsSoftDelete,
    hiddenFields,
    jsonFields,
    allowedFields,
    autoGenerateId: config?.autoGenerateId ?? meta?.autoGenerateId ?? true,
    autoCreatedAt:
      ts !== false &&
      (typeof ts !== 'object' || ts.createdAt !== false) &&
      allowedFields.has('createdAt'),
    autoUpdatedAt:
      ts !== false &&
      (typeof ts !== 'object' || ts.updatedAt !== false) &&
      allowedFields.has('updatedAt'),
  };
}

export function assertFields(
  fields: Iterable<string>,
  allowedFields: ReadonlySet<string>,
): void {
  for (const field of fields) {
    assertSafeFieldKey(field);
    if (allowedFields.size > 0 && !allowedFields.has(field)) {
      throw AppError.badRequest('QUERY_FIELD_NOT_ALLOWED');
    }
  }
}

export function validateMikroSort(
  sort: QueryOptions['sort'] | undefined,
  allowedFields: ReadonlySet<string>,
): Record<string, SortOrder> | undefined {
  if (!sort) return undefined;
  const out: Record<string, SortOrder> = {};
  for (const [field, dir] of Object.entries(sort)) {
    if (dir === undefined) continue;
    assertSafeFieldKey(field);
    if (allowedFields.size && !allowedFields.has(field)) {
      throw AppError.badRequest('QUERY_FIELD_NOT_ALLOWED');
    }
    if (dir !== 'asc' && dir !== 'desc') {
      throw AppError.badRequest('QUERY_SORT_NOT_ALLOWED');
    }
    out[field] = dir;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function mikroWhere<E extends object>(params: {
  where?: WhereFilter<E>;
  opts?: { scope?: WhereFilter<E>; withDeleted?: boolean };
  idField: string;
  jsonFields: ReadonlySet<string>;
  allowedFields?: ReadonlySet<string>;
  supportsSoftDelete: boolean;
  softDeleteField?: string;
  isMongo?: boolean;
}): FilterQuery<E> {
  const softField = params.softDeleteField ?? 'deletedAt';
  const scoped = withScope(params.where, params.opts?.scope, params.jsonFields);
  const compiled = compileMikroFilter(scoped, {
    idField: params.idField,
    jsonFields: params.jsonFields,
    allowedFields: params.allowedFields,
    isMongo: params.isMongo,
  });
  if (!params.supportsSoftDelete || params.opts?.withDeleted) {
    return compiled as FilterQuery<E>;
  }
  const softCond = { [softField]: null };
  if (!Object.keys(compiled).length) return softCond as FilterQuery<E>;
  if (!(softField in compiled) && !('$or' in compiled)) {
    return { ...compiled, ...softCond } as FilterQuery<E>;
  }
  return { $and: [compiled, softCond] } as FilterQuery<E>;
}

function toCreateRow<E extends object>(
  rec: Record<string, unknown>,
  meta: Pick<
    MikroRepoMeta<E>,
    | 'idField'
    | 'supportsSoftDelete'
    | 'allowedFields'
    | 'autoGenerateId'
    | 'autoCreatedAt'
    | 'autoUpdatedAt'
  >,
  now: Date,
): RequiredEntityData<E> {
  const keys = Object.keys(rec).filter((k) => rec[k] !== undefined);
  assertFields(keys, meta.allowedFields);
  const out: Record<string, unknown> = {};
  for (const k of keys) out[k] = rec[k];
  if (meta.autoGenerateId && out[meta.idField] === undefined) {
    out[meta.idField] = randomUUID();
  }
  if (meta.autoCreatedAt && out.createdAt === undefined) out.createdAt = now;
  if (meta.autoUpdatedAt && out.updatedAt === undefined) out.updatedAt = now;
  if (meta.supportsSoftDelete && out.deletedAt === undefined) {
    out.deletedAt = null;
  }
  if (!Object.keys(out).length) {
    throw AppError.badRequest('EMPTY_INSERT_FORBIDDEN');
  }
  return out as RequiredEntityData<E>;
}

function toUpdateData<E extends object>(
  norm: Record<string, unknown>,
  meta: Pick<MikroRepoMeta<E>, 'idField' | 'allowedFields' | 'autoUpdatedAt'>,
): EntityData<E> {
  const keys = Object.keys(norm).filter((k) => norm[k] !== undefined);
  assertFields(keys, meta.allowedFields);
  const clean: Record<string, unknown> = {};
  for (const k of keys) {
    if (k !== meta.idField) clean[k] = norm[k];
  }
  if (!Object.keys(clean).length) {
    throw AppError.badRequest('EMPTY_UPDATE_FORBIDDEN');
  }
  if (meta.autoUpdatedAt && clean.updatedAt === undefined) {
    clean.updatedAt = new Date();
  }
  return clean as EntityData<E>;
}

const MIKRO_NO_FILTER = { filters: { [SOFT_DELETE_FILTER]: false } };

export class OrmRepository<E extends BaseRecord> extends AbstractRepository<E> {
  public readonly idField: keyof E & string;
  public readonly supportsSoftDelete: boolean;
  protected readonly hiddenFields: ReadonlySet<string>;
  private readonly meta: MikroRepoMeta<E>;
  private readonly txScopeKey: symbol;
  private readonly isMongo: boolean;

  constructor(
    protected readonly rootEm: EntityManager,
    public readonly entityClass: Type<E>,
    protected readonly config?: Partial<RepositoryConfig<E>>,
  ) {
    super();
    this.isMongo = isMongoEm(rootEm);
    toEntitySchema(entityClass, { isMongo: this.isMongo });
    this.meta = ormMeta(entityClass, config);
    this.idField = this.meta.idField;
    this.supportsSoftDelete = this.meta.supportsSoftDelete;
    this.hiddenFields = this.meta.hiddenFields;
    this.txScopeKey = getRootEmScopeKey(rootEm);
  }

  protected em(tx?: TxHandle, detached?: boolean): EntityManager {
    return resolveMikroEm(this.rootEm, this.txScopeKey, tx, detached);
  }

  protected normalizeWrite(
    data: Record<string, unknown>,
    mode: 'create' | 'update',
  ): Record<string, unknown> {
    void mode;
    return data;
  }

  protected applyHidden<T extends object>(target: T): T {
    return attachHiddenFields(target, this.hiddenFields);
  }

  protected compileWhere(
    where?: WhereFilter<E>,
    opts?: { scope?: WhereFilter<E>; withDeleted?: boolean },
  ): FilterQuery<E> {
    return mikroWhere({
      where,
      opts,
      idField: this.idField,
      jsonFields: this.meta.jsonFields,
      allowedFields: this.meta.allowedFields,
      supportsSoftDelete: this.supportsSoftDelete,
      isMongo: this.isMongo,
    });
  }

  private queryOpts<Opts = FindOptions<E, never, '*', never>>(
    method?: ReadMethod,
    opts?: QueryOptions<E>,
    offset?: number,
  ): Opts {
    if (opts?.select?.length)
      assertFields(opts.select, this.meta.allowedFields);
    const orderBy = validateMikroSort(opts?.sort, this.meta.allowedFields);
    const populate =
      opts?.populate ?? (method ? this.config?.populate?.[method] : undefined);
    return {
      ...(opts?.select?.length && { fields: [...opts.select] }),
      ...(populate?.length && { populate: [...populate] }),
      ...(orderBy && { orderBy }),
      ...(opts?.limit !== undefined && { limit: opts.limit }),
      ...(offset !== undefined && { offset }),
      ...(opts?.lean && { disableIdentityMap: true }),
      ...(opts?.refresh && { refresh: true }),
      filters: { [SOFT_DELETE_FILTER]: false },
    } as Opts;
  }

  private withWriteEm<T>(
    opts: ActionContext<E> | undefined,
    fn: (em: EntityManager) => Promise<T>,
  ): Promise<T> {
    if (
      !this.isMongo ||
      hasMikroTx(this.txScopeKey, opts?.tx, opts?.detached)
    ) {
      const txBase =
        opts?.tx ??
        (opts?.detached ? this.rootEm.fork({ clear: true }) : undefined);
      return this.transactional((tx) => fn(this.em(tx)), txBase);
    }
    return fn(this.em(opts?.tx, opts?.detached));
  }

  private async pickTargetPk(
    em: EntityManager,
    where: FilterQuery<E>,
  ): Promise<unknown> {
    const pkOpts = {
      fields: [this.idField],
      disableIdentityMap: true,
      filters: { [SOFT_DELETE_FILTER]: false },
      ...(!this.isMongo && { lockMode: LockMode.PESSIMISTIC_WRITE }),
    } as unknown as FindOneOptions<E, never, '*', never>;
    const target = await em.findOne<E, never, '*', never>(
      this.entityClass,
      where,
      pkOpts,
    );
    if (!target) throw AppError.notFound('RECORD_NOT_FOUND');
    return readProp(target, this.idField);
  }

  transactional<T>(
    fn: (tx: TxHandle) => Promise<T>,
    existingTx?: TxHandle,
  ): Promise<T> {
    return runMikroTx(this.rootEm, this.txScopeKey, fn, existingTx);
  }

  raw<R = Record<string, unknown>>(
    sql: string,
    params: readonly unknown[] = [],
    tx?: TxHandle,
  ): Promise<R[]> {
    return execMikroRaw<R>(this.em(tx), sql, params);
  }

  protected async fetchOne(
    where: WhereFilter<E>,
    opts?: QueryOptions<E>,
    method: 'getOne' | 'getById' = 'getOne',
  ): Promise<E | null> {
    const row = await this.em(opts?.tx).findOne<E, never, '*', never>(
      this.entityClass,
      this.compileWhere(where, opts),
      this.queryOpts<FindOneOptions<E, never, '*', never>>(method, opts),
    );
    return row ? this.applyHidden(row) : null;
  }

  async getMany(
    where: WhereFilter<E> = {},
    opts?: QueryOptions<E>,
  ): Promise<E[]> {
    const limit = posInt(opts?.limit, DEFAULT_MANY_LIMIT);
    const rows = await this.em(opts?.tx).find<E, never, '*', never>(
      this.entityClass,
      this.compileWhere(where, opts),
      this.queryOpts('getMany', { ...opts, limit }),
    );
    return rows.map((row) => this.applyHidden(row));
  }

  async getMap(
    keyField: keyof E & string,
    where: WhereFilter<E> = {},
    opts?: QueryOptions<E>,
  ): Promise<Map<string, E>> {
    assertFields([String(keyField)], this.meta.allowedFields);
    const select =
      opts?.select?.length && !opts.select.includes(keyField)
        ? [...opts.select, keyField]
        : opts?.select;
    const rows = await this.getMany(where, {
      ...opts,
      ...(select && { select }),
    });
    return rowsToMap(rows, keyField);
  }

  async getPage(
    where: WhereFilter<E> = {},
    opts?: QueryOptions<E>,
  ): Promise<PageResult<E>> {
    const { page, limit, offset } = paginate(opts);
    const defaultSort = this.meta.allowedFields.has('createdAt')
      ? { createdAt: 'desc' as const, [this.idField]: 'asc' as const }
      : { [this.idField]: 'asc' as const };
    const sort = opts?.sort ?? (defaultSort as QueryOptions<E>['sort']);
    const scoped = this.compileWhere(where, opts);
    const withoutTotal = opts?.withTotal === false;
    const pageOpts = this.queryOpts(
      'getPage',
      { ...opts, sort, limit },
      offset,
    );
    const em = this.em(opts?.tx);
    const [rows, total] = withoutTotal
      ? [
          await em.find<E, never, '*', never>(
            this.entityClass,
            scoped,
            pageOpts,
          ),
          -1,
        ]
      : await em.findAndCount<E, never, '*', never>(
          this.entityClass,
          scoped,
          pageOpts,
        );
    return pageResult(
      rows.map((row) => this.applyHidden(row)),
      total,
      page,
      limit,
    );
  }

  async count(
    where: WhereFilter<E> = {},
    opts?: QueryOptions<E>,
  ): Promise<number> {
    return await this.em(opts?.tx).count(
      this.entityClass,
      this.compileWhere(where, opts),
      MIKRO_NO_FILTER,
    );
  }

  async exists(
    where: WhereFilter<E>,
    opts?: QueryOptions<E>,
  ): Promise<boolean> {
    const found = await this.em(opts?.tx).findOne<E, never, '*', never>(
      this.entityClass,
      this.compileWhere(where, opts),
      this.queryOpts<FindOneOptions<E, never, '*', never>>(undefined, {
        select: [this.idField],
        lean: true,
      }),
    );
    return found !== null;
  }

  async create(data: object, opts?: ActionContext<E>): Promise<E> {
    const norm = this.normalizeWrite(data as Record<string, unknown>, 'create');
    const payload = toCreateRow(norm, this.meta, new Date());
    const em = this.em(opts?.tx, opts?.detached);
    const entity = em.create<E>(this.entityClass, payload, { partial: true });
    await em.persist(entity).flush();
    return this.applyHidden(entity);
  }

  private async writeBatch(
    rows: object[],
    mode: 'insert' | 'upsert',
    opts?: ActionContext<E>,
    conflictFields?: (keyof E & string)[],
  ): Promise<BulkResult> {
    if (mode === 'upsert') {
      if (!conflictFields?.length) {
        throw AppError.badRequest('UPSERT_CONFLICT_FIELDS_REQUIRED');
      }
      assertFields(conflictFields, this.meta.allowedFields);
    }
    if (!rows.length) return { count: 0 };

    const now = new Date();
    const deletedFlags: boolean[] = [];
    const prepared = rows.map((row) => {
      const norm = this.normalizeWrite(
        row as Record<string, unknown>,
        'create',
      );
      deletedFlags.push(norm.deletedAt !== undefined);
      const preparedRow = toCreateRow(norm, this.meta, now);
      if (mode === 'upsert' && conflictFields) {
        for (const field of conflictFields) {
          if ((preparedRow as Record<string, unknown>)[field] === undefined) {
            throw AppError.badRequest('VALIDATION_ERROR');
          }
        }
      }
      return preparedRow;
    });
    const chunkSize = posInt(opts?.chunkSize, IMPORT_CHUNK_SIZE);

    const execBatch = async (em: EntityManager): Promise<BulkResult> => {
      if (mode === 'insert') {
        for (let i = 0; i < prepared.length; i += chunkSize) {
          const batch = prepared.slice(i, i + chunkSize).map((item) =>
            em.create<E>(this.entityClass, item, {
              managed: false,
              partial: true,
            }),
          );
          await em.insertMany(this.entityClass, batch);
        }
        return { count: prepared.length };
      }

      const keys = conflictFields ?? [];
      const baseExcluded = new Set<string>([
        this.idField,
        'createdAt',
        ...keys,
      ]);
      const groupMap = new Map<
        string,
        { explicitDeleted: boolean; rows: Record<string, unknown>[] }
      >();
      for (let idx = 0; idx < prepared.length; idx++) {
        const rec = prepared[idx] as unknown as Record<string, unknown>;
        const explicitDeleted = deletedFlags[idx] ?? false;
        const sig =
          Object.keys(rec)
            .filter((k) => rec[k] !== undefined)
            .sort()
            .join('\0') + `\0__del:${explicitDeleted ? 1 : 0}`;
        let bucket = groupMap.get(sig);
        if (!bucket) {
          bucket = { explicitDeleted, rows: [] };
          groupMap.set(sig, bucket);
        }
        bucket.rows.push(rec);
      }

      for (const group of groupMap.values()) {
        const excluded = new Set(baseExcluded);
        // Tránh phục hồi bản ghi đã xóa mềm khi toCreateRow tự điền deletedAt: null lúc insert
        if (!group.explicitDeleted) excluded.add('deletedAt');
        const mergeFields = batchFields(group.rows).filter(
          (f) => !excluded.has(f),
        );
        for (let i = 0; i < group.rows.length; i += chunkSize) {
          const slice = group.rows.slice(i, i + chunkSize);
          await em.upsertMany(this.entityClass, slice as EntityData<E>[], {
            batchSize: chunkSize,
            onConflictFields: keys as never[],
            onConflictAction: mergeFields.length > 0 ? 'merge' : 'ignore',
            ...(mergeFields.length > 0 && {
              onConflictMergeFields: mergeFields as never[],
            }),
          });
        }
      }
      return { count: prepared.length };
    };

    return await this.withWriteEm(opts, execBatch);
  }

  async insertMany(
    rows: object[],
    opts?: ActionContext<E>,
  ): Promise<BulkResult> {
    return await this.writeBatch(rows, 'insert', opts);
  }

  async upsertMany(
    rows: object[],
    conflictFields: (keyof E & string)[],
    opts?: ActionContext<E>,
  ): Promise<BulkResult> {
    return await this.writeBatch(rows, 'upsert', opts, conflictFields);
  }

  async updateOne(
    where: WhereFilter<E>,
    data: object,
    opts?: ActionContext<E>,
  ): Promise<E> {
    requireFilter(where, this.meta.jsonFields);
    const norm = this.normalizeWrite(data as Record<string, unknown>, 'update');
    const payload = toUpdateData<E>(norm, this.meta);
    const pk = singlePk(where, this.idField);

    if (pk !== undefined) {
      const em = this.em(opts?.tx, opts?.detached);
      const count = await em.nativeUpdate(
        this.entityClass,
        this.compileWhere(where, opts),
        payload,
        MIKRO_NO_FILTER,
      );
      if (count === 0) throw AppError.notFound('RECORD_NOT_FOUND');
      return await this.getOne({ [this.idField]: pk } as WhereFilter<E>, {
        tx: em,
        refresh: true,
        withDeleted: true,
      });
    }

    const scopedCond = this.compileWhere(where, opts);
    const runNonPk = async (em: EntityManager): Promise<E> => {
      const targetPk = await this.pickTargetPk(em, scopedCond);
      const count = await em.nativeUpdate(
        this.entityClass,
        this.compileWhere({ [this.idField]: targetPk } as WhereFilter<E>),
        payload,
        MIKRO_NO_FILTER,
      );
      if (count === 0) throw AppError.notFound('RECORD_NOT_FOUND');
      return await this.getOne({ [this.idField]: targetPk } as WhereFilter<E>, {
        tx: em,
        refresh: true,
        withDeleted: true,
      });
    };

    return await this.withWriteEm(opts, runNonPk);
  }

  async updateMany(
    where: WhereFilter<E>,
    data: object,
    opts?: ActionContext<E>,
  ): Promise<BulkResult> {
    requireFilter(where, this.meta.jsonFields);
    const norm = this.normalizeWrite(data as Record<string, unknown>, 'update');
    const count = await this.em(opts?.tx, opts?.detached).nativeUpdate(
      this.entityClass,
      this.compileWhere(where, opts),
      toUpdateData<E>(norm, this.meta),
      MIKRO_NO_FILTER,
    );
    return { count };
  }

  async deleteMany(
    where: WhereFilter<E>,
    opts?: ActionContext<E>,
  ): Promise<BulkResult> {
    requireFilter(where, this.meta.jsonFields);
    const em = this.em(opts?.tx, opts?.detached);
    if (this.supportsSoftDelete && !opts?.hard) {
      const payload = {
        deletedAt: new Date(),
        ...(this.meta.autoUpdatedAt && { updatedAt: new Date() }),
      } as EntityData<E>;
      const count = await em.nativeUpdate(
        this.entityClass,
        this.compileWhere(where, { ...opts, withDeleted: false }),
        payload,
        MIKRO_NO_FILTER,
      );
      return { count };
    }
    const count = await em.nativeDelete(
      this.entityClass,
      this.compileWhere(where, { ...opts, withDeleted: Boolean(opts?.hard) }),
      MIKRO_NO_FILTER,
    );
    return { count };
  }

  async deleteOne(
    where: WhereFilter<E>,
    opts?: ActionContext<E>,
  ): Promise<void> {
    requireFilter(where, this.meta.jsonFields);
    if (hasSinglePk(where, this.idField)) {
      const { count } = await this.deleteMany(where, opts);
      if (count === 0) throw AppError.notFound('RECORD_NOT_FOUND');
      return;
    }

    const scopedCond = this.compileWhere(where, {
      ...opts,
      withDeleted: Boolean(opts?.hard),
    });
    const runNonPk = async (em: EntityManager): Promise<void> => {
      const targetPk = await this.pickTargetPk(em, scopedCond);
      const { count } = await this.deleteMany(
        { [this.idField]: targetPk } as WhereFilter<E>,
        { ...opts, tx: em, detached: false, scope: undefined },
      );
      if (count === 0) throw AppError.notFound('RECORD_NOT_FOUND');
    };

    await this.withWriteEm(opts, runNonPk);
  }

  async restore(id: string, opts?: ActionContext<E>): Promise<E> {
    if (!this.supportsSoftDelete) throw AppError.notFound('RECORD_NOT_FOUND');
    const em = this.em(opts?.tx, opts?.detached);
    const payload = {
      deletedAt: null,
      ...(this.meta.autoUpdatedAt && { updatedAt: new Date() }),
    } as EntityData<E>;
    const count = await em.nativeUpdate(
      this.entityClass,
      this.compileWhere(
        { [this.idField]: id, deletedAt: { $ne: null } } as WhereFilter<E>,
        { ...opts, withDeleted: true },
      ),
      payload,
      MIKRO_NO_FILTER,
    );
    if (count === 0) throw AppError.notFound('RECORD_NOT_FOUND');
    return await this.getOne({ [this.idField]: id } as WhereFilter<E>, {
      tx: em,
      scope: opts?.scope,
      refresh: true,
    });
  }

  async *streamKeyset(
    where: WhereFilter<E> = {},
    opts?: Omit<QueryOptions<E>, 'sort' | 'limit'> & { batchSize?: number },
  ): AsyncGenerator<E[], void, unknown> {
    const batchSize = posInt(opts?.batchSize, EXPORT_STREAM_BATCH_SIZE);
    const select =
      opts?.select?.length && !opts.select.includes(this.idField)
        ? [...opts.select, this.idField]
        : opts?.select;
    const em = this.em(opts?.tx);
    let cursorVal: unknown;

    while (true) {
      const batchWhere =
        cursorVal !== undefined
          ? withScope(
              where,
              { [this.idField]: { $gt: cursorVal } } as WhereFilter<E>,
              this.meta.jsonFields,
            )
          : where;
      const streamOpts = this.queryOpts(undefined, {
        ...opts,
        ...(select && { select }),
        sort: { [this.idField]: 'asc' } as QueryOptions<E>['sort'],
        limit: batchSize,
        lean: opts?.lean ?? true,
      });
      const rows = await em.find<E, never, '*', never>(
        this.entityClass,
        this.compileWhere(batchWhere, opts),
        streamOpts,
      );
      if (!rows.length) break;
      const batch = rows.map((row) => this.applyHidden(row));
      yield batch;
      const last = batch[batch.length - 1];
      if (!last || batch.length < batchSize) break;
      cursorVal = readProp(last, this.idField);
      if (cursorVal === undefined || cursorVal === null) break;
    }
  }
}
