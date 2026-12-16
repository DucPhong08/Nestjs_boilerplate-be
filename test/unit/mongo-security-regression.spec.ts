import 'reflect-metadata';
import { MikroORM } from '@mikro-orm/core';
import { MongoDriver } from '@mikro-orm/mongodb';
import type { BaseRecord } from '@/common/entity/base.entity';
import { AppError } from '@/common/errors/app.error';
import { EntityMeta } from '@/infra/dto/field.decorator';
import type { WhereFilter } from '@/infra/repositories/common/repository';
import {
  compileMikroFilter,
  likePatternToRegex,
  toEntitySchema,
} from '@/infra/repositories/mikro-orm/entity-schema';
import {
  assertFields,
  mikroWhere,
  ormMeta,
  OrmRepository,
  validateMikroSort,
} from '@/infra/repositories/mikro-orm/orm.repository';

@EntityMeta({ table: 'schemaless_docs', softDelete: true })
class SchemalessMongoDoc implements BaseRecord {
  id!: string;
}

describe('OrmRepository (MongoDriver) & mikro-orm filter security regressions', () => {
  it('từ chối prototype keys (__proto__, constructor, prototype, toString) và operator $ trên entity không khai báo @Field', async () => {
    const orm = await MikroORM.init({
      driver: MongoDriver,
      entities: [toEntitySchema(SchemalessMongoDoc, { isMongo: true })],
      clientUrl: 'mongodb://localhost:27017/sec_probe',
      connect: false,
    });

    try {
      const repo = new OrmRepository(orm.em, SchemalessMongoDoc);
      const meta = ormMeta(SchemalessMongoDoc);

      for (const key of [
        '__proto__',
        'constructor',
        'prototype',
        'toString',
        '$where',
      ]) {
        const badWhere = JSON.parse(
          `{"${key}":{"$eq":"evil"}}`,
        ) as WhereFilter<SchemalessMongoDoc>;

        expect(() =>
          compileMikroFilter(badWhere, {
            idField: 'id',
            jsonFields: meta.jsonFields,
            allowedFields: meta.allowedFields,
            isMongo: true,
          }),
        ).toThrow(AppError);

        expect(() =>
          mikroWhere({
            where: badWhere,
            idField: 'id',
            jsonFields: meta.jsonFields,
            allowedFields: meta.allowedFields,
            supportsSoftDelete: true,
            isMongo: true,
          }),
        ).toThrow(AppError);

        const badSort = JSON.parse(`{"${key}":"asc"}`) as Record<
          string,
          'asc' | 'desc'
        >;
        expect(() => validateMikroSort(badSort, meta.allowedFields)).toThrow(
          AppError,
        );

        expect(() => assertFields([key], meta.allowedFields)).toThrow(AppError);
      }

      const pollutedPayload = JSON.parse(
        '{"__proto__":{"isAdmin":true},"name":"safe"}',
      ) as Record<string, unknown>;
      await expect(repo.create(pollutedPayload)).rejects.toThrow(AppError);
    } finally {
      await orm.close(true);
    }
  });

  it('likePatternToRegex không bị catastrophic backtracking (ReDoS) với nhiều ký tự %', () => {
    const pattern = `${'a%'.repeat(20)}b`;
    const regex = likePatternToRegex(pattern, false);
    const start = performance.now();
    const matched = regex.test('a'.repeat(30));
    const elapsedMs = performance.now() - start;

    expect(matched).toBe(false);
    expect(elapsedMs).toBeLessThan(100);
  });

  it('từ chối dot-path không an toàn (meta.__proto__, meta.$where, a.constructor, a..b) với QUERY_FIELD_NOT_ALLOWED trên SchemalessMongoDoc', () => {
    const meta = ormMeta(SchemalessMongoDoc);
    const expectFieldNotAllowed = (fn: () => unknown) => {
      try {
        fn();
        throw new Error('Expected QUERY_FIELD_NOT_ALLOWED');
      } catch (err) {
        expect(err).toBeInstanceOf(AppError);
        expect(err).toMatchObject({
          status: 400,
          code: 'QUERY_FIELD_NOT_ALLOWED',
        });
      }
    };

    for (const key of [
      'meta.__proto__',
      'meta.$where',
      'a.constructor',
      'a..b',
    ]) {
      const badWhere = JSON.parse(
        `{"${key}":{"$eq":"evil"}}`,
      ) as WhereFilter<SchemalessMongoDoc>;

      expectFieldNotAllowed(() =>
        compileMikroFilter(badWhere, {
          idField: 'id',
          jsonFields: meta.jsonFields,
          allowedFields: meta.allowedFields,
          isMongo: true,
        }),
      );

      expectFieldNotAllowed(() =>
        mikroWhere({
          where: badWhere,
          idField: 'id',
          jsonFields: meta.jsonFields,
          allowedFields: meta.allowedFields,
          supportsSoftDelete: true,
          isMongo: true,
        }),
      );

      const badSort = JSON.parse(`{"${key}":"asc"}`) as Record<
        string,
        'asc' | 'desc'
      >;
      expectFieldNotAllowed(() =>
        validateMikroSort(badSort, meta.allowedFields),
      );

      expectFieldNotAllowed(() => assertFields([key], meta.allowedFields));
    }
  });
});
