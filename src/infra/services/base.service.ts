import type { FilterQuery } from '@mikro-orm/core';
import type { BaseEntity } from '@/common/entity/base.entity';
import type { BaseRepository } from '@/infra/repositories/common/base-repository.interface';
import type {
  ActionContext,
  BulkResult,
  PageResult,
  QueryOptions,
} from '@/infra/repositories/common/repository.types';

export abstract class BaseService<
  E extends BaseEntity,
  C extends object = Partial<E>,
  U extends object = Partial<E>,
  R extends BaseRepository<E> = BaseRepository<E>,
> {
  constructor(public readonly repo: R) {}

  getPage(
    where?: FilterQuery<E>,
    opts?: QueryOptions<E>,
  ): Promise<PageResult<E>> {
    return this.repo.getPage(where, opts);
  }

  getMany(where?: FilterQuery<E>, opts?: QueryOptions<E>): Promise<E[]> {
    return this.repo.getMany(where, opts);
  }

  getOne(where: FilterQuery<E>, opts?: QueryOptions<E>): Promise<E> {
    return this.repo.getOne(where, opts);
  }

  getById(id: string, opts?: QueryOptions<E>): Promise<E> {
    return this.repo.getById(id, opts);
  }

  findOne(where: FilterQuery<E>, opts?: QueryOptions<E>): Promise<E | null> {
    return this.repo.findOne(where, opts);
  }

  findById(id: string, opts?: QueryOptions<E>): Promise<E | null> {
    return this.repo.findById(id, opts);
  }

  create(dto: C, opts?: ActionContext): Promise<E> {
    return this.repo.create(dto, opts);
  }

  updateById(id: string, dto: U, opts?: ActionContext): Promise<E> {
    return this.repo.updateById(id, dto, opts);
  }

  updateOne(where: FilterQuery<E>, dto: U, opts?: ActionContext): Promise<E> {
    return this.repo.updateOne(where, dto, opts);
  }

  updateMany(
    where: FilterQuery<E>,
    dto: U,
    opts?: ActionContext,
  ): Promise<BulkResult> {
    return this.repo.updateMany(where, dto, opts);
  }

  deleteById(id: string, opts?: ActionContext): Promise<void> {
    return this.repo.deleteById(id, opts);
  }

  deleteOne(where: FilterQuery<E>, opts?: ActionContext): Promise<void> {
    return this.repo.deleteOne(where, opts);
  }

  deleteMany(where: FilterQuery<E>, opts?: ActionContext): Promise<BulkResult> {
    return this.repo.deleteMany(where, opts);
  }

  restore(id: string, opts?: ActionContext): Promise<E> {
    return this.repo.restore(id, opts);
  }
}
