import { Inject, type Provider, type Type } from '@nestjs/common';
import { getMikroORMToken } from '@mikro-orm/nestjs';
import type { AnyEntity, EntityClass, MikroORM } from '@mikro-orm/core';
import type { BaseEntity } from '@/common/entity/base.entity';
import { contextOf } from '@/database/entity-registry';
import type { RepositoryConfig } from './repository.types';
import { MikroOrmRepository } from '../mikro-orm/mikro-orm.repository';
import type { BaseRepository } from './base-repository.interface';

export const RepositoryProviderName = (
  entity: EntityClass<AnyEntity>,
): string => `${entity.name}BaseRepository`;

export const InjectRepository = (
  entity: EntityClass<AnyEntity>,
): ParameterDecorator => Inject(RepositoryProviderName(entity));

export const InjectOrm = (entity: EntityClass<AnyEntity>): ParameterDecorator =>
  Inject(getMikroORMToken(contextOf(entity)));

export function RepositoryProvider<
  E extends BaseEntity,
  R extends BaseRepository<E>,
>(entity: Type<E>, repoClass: Type<R>): Provider;
export function RepositoryProvider<E extends BaseEntity>(
  entity: Type<E>,
  config?: RepositoryConfig,
): Provider;
export function RepositoryProvider<
  E extends BaseEntity,
  R extends BaseRepository<E>,
>(entity: Type<E>, repoOrConfig?: Type<R> | RepositoryConfig): Provider {
  const provide = RepositoryProviderName(entity);
  if (typeof repoOrConfig === 'function') {
    return { provide, useClass: repoOrConfig };
  }
  return {
    provide,
    useFactory: (orm: MikroORM) =>
      new MikroOrmRepository<E>(orm.em, entity, repoOrConfig),
    inject: [getMikroORMToken(contextOf(entity))],
  };
}

export const InjectRepo = InjectRepository;
export const provideRepo = RepositoryProvider;
