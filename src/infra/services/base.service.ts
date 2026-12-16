import type { BaseRecord } from '@/common/entity/base.entity';
import {
  assertFound,
  type ActionContext,
  type BaseRepository,
  type BulkResult,
  type PageResult,
  type QueryOptions,
  type TxHandle,
  type WhereFilter,
} from '@/infra/repositories/common/repository';

export interface BaseServiceOptions {
  notFoundCode?: string;
}

export abstract class BaseService<
  E extends BaseRecord,
  C extends object = Partial<E>,
  U extends object = Partial<E>,
  R extends BaseRepository<E> = BaseRepository<E>,
> {
  constructor(
    public readonly repo: R,
    protected readonly options?: BaseServiceOptions,
  ) {}

  getPage(
    where?: WhereFilter<E>,
    opts?: QueryOptions<E>,
  ): Promise<PageResult<E>> {
    return this.repo.getPage(where, opts);
  }

  getMany(where?: WhereFilter<E>, opts?: QueryOptions<E>): Promise<E[]> {
    return this.repo.getMany(where, opts);
  }

  private async readOne(
    fetch: (opts?: QueryOptions<E>) => Promise<E | null>,
    opts?: QueryOptions<E>,
  ): Promise<E | null> {
    const code = this.options?.notFoundCode;
    if (code && !opts?.nullable) {
      return assertFound(await fetch({ ...opts, nullable: true }), false, code);
    }
    return fetch(opts);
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
  getOne(where: WhereFilter<E>, opts?: QueryOptions<E>): Promise<E | null> {
    return this.readOne((o) => this.repo.getOne(where, o), opts);
  }

  getById(
    id: string,
    opts: QueryOptions<E> & { nullable: true },
  ): Promise<E | null>;
  getById(
    id: string,
    opts?: QueryOptions<E> & { nullable?: false },
  ): Promise<E>;
  getById(id: string, opts?: QueryOptions<E>): Promise<E | null>;
  getById(id: string, opts?: QueryOptions<E>): Promise<E | null> {
    return this.readOne((o) => this.repo.getById(id, o), opts);
  }

  getMap(
    keyField: keyof E & string,
    where?: WhereFilter<E>,
    opts?: QueryOptions<E>,
  ): Promise<Map<string, E>> {
    return this.repo.getMap(keyField, where, opts);
  }

  count(where?: WhereFilter<E>, opts?: QueryOptions<E>): Promise<number> {
    return this.repo.count(where, opts);
  }

  exists(where: WhereFilter<E>, opts?: QueryOptions<E>): Promise<boolean> {
    return this.repo.exists(where, opts);
  }

  transactional<T>(
    fn: (tx: TxHandle) => Promise<T>,
    existingTx?: TxHandle,
  ): Promise<T> {
    return this.repo.transactional(fn, existingTx);
  }

  create(dto: C, opts?: ActionContext<E>): Promise<E> {
    return this.repo.create(dto, opts);
  }

  updateById(id: string, dto: U, opts?: ActionContext<E>): Promise<E> {
    return this.repo.updateById(id, dto, opts);
  }

  updateOne(
    where: WhereFilter<E>,
    dto: U,
    opts?: ActionContext<E>,
  ): Promise<E> {
    return this.repo.updateOne(where, dto, opts);
  }

  updateMany(
    where: WhereFilter<E>,
    dto: U,
    opts?: ActionContext<E>,
  ): Promise<BulkResult> {
    return this.repo.updateMany(where, dto, opts);
  }

  deleteById(id: string, opts?: ActionContext<E>): Promise<void> {
    return this.repo.deleteById(id, opts);
  }

  deleteOne(where: WhereFilter<E>, opts?: ActionContext<E>): Promise<void> {
    return this.repo.deleteOne(where, opts);
  }

  deleteMany(
    where: WhereFilter<E>,
    opts?: ActionContext<E>,
  ): Promise<BulkResult> {
    return this.repo.deleteMany(where, opts);
  }

  restore(id: string, opts?: ActionContext<E>): Promise<E> {
    return this.repo.restore(id, opts);
  }
}
