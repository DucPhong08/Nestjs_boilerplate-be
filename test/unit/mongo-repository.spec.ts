import 'reflect-metadata';
import { Test } from '@nestjs/testing';
import { instanceToPlain } from 'class-transformer';
import {
  LockMode,
  MikroORM,
  type EntityManager,
  type Options,
} from '@mikro-orm/core';
import { MongoConnection, MongoDriver } from '@mikro-orm/mongodb';
import type {
  AnyBulkWriteOperation,
  ClientSession,
  Collection,
  Db,
  Filter,
  FindOptions,
  MongoClient,
  Sort,
  UpdateFilter,
} from 'mongodb';
import { BaseEntity, type BaseRecord } from '@/common/entity/base.entity';
import { AppError } from '@/common/errors/app.error';
import { EntityMeta, Field } from '@/infra/dto/field.decorator';
import {
  type BaseRepository,
  ORM_REPO_FACTORY,
  type RepoFactory,
  type WhereFilter,
} from '@/infra/repositories/common/repository';
import {
  databaseOptions,
  OrmModule,
  getMikroORMToken,
  narrowMikroEm,
  resolveMikroEm,
  runMikroTx,
} from '@/infra/repositories/mikro-orm/orm.module';
import {
  compileMikroFilter,
  likePatternToRegex,
  toEntitySchema,
} from '@/infra/repositories/mikro-orm/entity-schema';
import {
  mikroWhere,
  ormMeta,
  OrmRepository,
  validateMikroSort,
} from '@/infra/repositories/mikro-orm/orm.repository';

type MongoDoc = { _id: string } & Record<string, unknown>;

interface MongoUserShape extends BaseRecord {
  email: string;
  name: string;
  age?: number | null;
  role: string;
  passwordHash?: string;
  secretNote?: string;
  meta?: Record<string, unknown> | null;
}

@EntityMeta({ table: 'mongo_users', softDelete: true })
class MongoUser implements MongoUserShape {
  @Field({ primary: true, type: 'uuid' })
  id!: string;

  @Field({ type: 'email' })
  email!: string;

  @Field({ type: 'string' })
  name!: string;

  @Field({ type: 'integer', nullable: true })
  age?: number | null;

  @Field({ type: 'string' })
  role!: string;

  @Field({ type: 'string', hidden: true, optional: true })
  passwordHash?: string;

  @Field({ type: 'string', select: false, optional: true })
  secretNote?: string;

  @Field({ type: 'json', nullable: true })
  meta?: Record<string, unknown> | null;

  @Field({ type: 'timestamptz', optional: true })
  createdAt?: Date;

  @Field({ type: 'timestamptz', optional: true })
  updatedAt?: Date;

  @Field({ type: 'timestamptz', nullable: true, optional: true })
  deletedAt?: Date | null;
}

@EntityMeta({
  table: 'custom_docs',
  context: 'logs',
  softDelete: false,
  timestamps: false,
  autoGenerateId: false,
})
class CustomDoc implements BaseRecord {
  id!: string;

  @Field({ primary: true, type: 'string' })
  code!: string;

  @Field({ type: 'string' })
  title!: string;
}

class NoMetaEntity implements BaseRecord {
  id!: string;
}

@EntityMeta({ table: 'custom_base_pk_docs', softDelete: true })
class CustomBasePkEntity extends BaseEntity {
  @Field({ primary: true, type: 'string' })
  code!: string;

  @Field({ type: 'string' })
  title!: string;
}

class NormalizedUserOrmMongoRepository extends OrmRepository<MongoUser> {
  constructor(em: EntityManager) {
    super(em, MongoUser);
  }

  protected normalizeWrite(
    data: Record<string, unknown>,
    mode: 'create' | 'update',
  ): Record<string, unknown> {
    const next = { ...data };
    if (typeof next.email === 'string') {
      next.email = next.email.trim().toLowerCase();
    }
    if (mode === 'create' && next.role === undefined) {
      next.role = 'user';
    }
    return next;
  }
}

interface RecordedOp {
  op: string;
  filter?: unknown;
  update?: unknown;
  options?: unknown;
  limit?: number;
  batchCount?: number;
  bulkOps?: readonly AnyBulkWriteOperation<MongoDoc>[];
  session?: ClientSession;
}

function cloneValue<T>(val: T): T {
  if (val instanceof Date) return new Date(val.getTime()) as unknown as T;
  if (val instanceof RegExp) {
    return new RegExp(val.source, val.flags) as unknown as T;
  }
  if (Array.isArray(val)) {
    return val.map((item: unknown) => cloneValue(item)) as unknown as T;
  }
  if (typeof val === 'object' && val !== null) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val)) {
      out[k] = cloneValue(v);
    }
    return out as T;
  }
  return val;
}

function compareValues(a: unknown, b: unknown): number {
  if (a === b) return 0;
  if (a === undefined || a === null) return -1;
  if (b === undefined || b === null) return 1;
  if (a instanceof Date && b instanceof Date) {
    return a.getTime() - b.getTime();
  }
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  if (typeof a === 'string' && typeof b === 'string') return a.localeCompare(b);
  return JSON.stringify(a).localeCompare(JSON.stringify(b));
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a instanceof Date && b instanceof Date) {
    return a.getTime() === b.getTime();
  }
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    return (
      a.length === b.length && a.every((item, idx) => deepEqual(item, b[idx]))
    );
  }
  if (typeof a === 'object' && typeof b === 'object') {
    const aEntries = Object.entries(a as Record<string, unknown>);
    const bRec = b as Record<string, unknown>;
    if (aEntries.length !== Object.keys(bRec).length) return false;
    return aEntries.every(
      ([k, v]) =>
        Object.prototype.hasOwnProperty.call(bRec, k) && deepEqual(v, bRec[k]),
    );
  }
  return false;
}

function matchFieldCondition(docVal: unknown, cond: unknown): boolean {
  if (
    typeof cond !== 'object' ||
    cond === null ||
    cond instanceof Date ||
    cond instanceof RegExp ||
    Array.isArray(cond) ||
    !Object.keys(cond).some((k) => k.startsWith('$'))
  ) {
    if (cond === null) return docVal === null || docVal === undefined;
    return deepEqual(docVal, cond);
  }

  for (const [op, opVal] of Object.entries(cond as Record<string, unknown>)) {
    if (op === '$eq') {
      if (
        opVal === null
          ? docVal !== null && docVal !== undefined
          : !deepEqual(docVal, opVal)
      ) {
        return false;
      }
    } else if (op === '$ne') {
      if (
        opVal === null
          ? docVal === null || docVal === undefined
          : deepEqual(docVal, opVal)
      ) {
        return false;
      }
    } else if (op === '$gt') {
      if (
        docVal === null ||
        docVal === undefined ||
        compareValues(docVal, opVal) <= 0
      ) {
        return false;
      }
    } else if (op === '$gte') {
      if (
        docVal === null ||
        docVal === undefined ||
        compareValues(docVal, opVal) < 0
      ) {
        return false;
      }
    } else if (op === '$lt') {
      if (
        docVal === null ||
        docVal === undefined ||
        compareValues(docVal, opVal) >= 0
      ) {
        return false;
      }
    } else if (op === '$lte') {
      if (
        docVal === null ||
        docVal === undefined ||
        compareValues(docVal, opVal) > 0
      ) {
        return false;
      }
    } else if (op === '$in') {
      const arr = opVal as unknown[];
      if (
        !arr.some((item) =>
          item === null ? docVal === null : deepEqual(docVal, item),
        )
      ) {
        return false;
      }
    } else if (op === '$nin') {
      const arr = opVal as unknown[];
      if (
        arr.some((item) =>
          item === null ? docVal === null : deepEqual(docVal, item),
        )
      ) {
        return false;
      }
    } else if (op === '$regex') {
      if (typeof docVal !== 'string') return false;
      const re = opVal instanceof RegExp ? opVal : new RegExp(String(opVal));
      if (!re.test(docVal)) return false;
    }
  }
  return true;
}

function readDotPath(doc: Record<string, unknown>, key: string): unknown {
  if (!key.includes('.')) return doc[key];
  let cur: unknown = doc;
  for (const part of key.split('.')) {
    if (typeof cur !== 'object' || cur === null) return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

function matchesFilter(doc: MongoDoc, filter: Filter<MongoDoc>): boolean {
  for (const [key, val] of Object.entries(filter as Record<string, unknown>)) {
    if (key === '$and') {
      const list = val as Filter<MongoDoc>[];
      if (!list.every((sub) => matchesFilter(doc, sub))) return false;
      continue;
    }
    if (key === '$or') {
      const list = val as Filter<MongoDoc>[];
      if (!list.some((sub) => matchesFilter(doc, sub))) return false;
      continue;
    }
    if (!matchFieldCondition(readDotPath(doc, key), val)) return false;
  }
  return true;
}

function applyProjection(
  doc: MongoDoc,
  projection?: Record<string, 0 | 1>,
): MongoDoc {
  const copy = cloneValue(doc);
  if (!projection) return copy;
  const entries = Object.entries(projection);
  const hasInclude = entries.some(([, v]) => v === 1);
  if (hasInclude) {
    const out: Record<string, unknown> = {};
    if (projection._id !== 0 && '_id' in copy) out._id = copy._id;
    for (const [k, v] of entries) {
      if (v === 1 && k in copy) out[k] = copy[k];
    }
    return out as MongoDoc;
  }
  for (const [k, v] of entries) {
    if (v === 0) delete copy[k];
  }
  return copy;
}

function sortDocs(
  docs: MongoDoc[],
  sort?: Sort | [string, 1 | -1][],
): MongoDoc[] {
  if (!sort) return docs;
  const entries: [string, 1 | -1][] = Array.isArray(sort)
    ? sort
    : Object.entries(sort as Record<string, 1 | -1>);
  return [...docs].sort((a, b) => {
    for (const [field, dir] of entries) {
      const cmp = compareValues(a[field], b[field]);
      if (cmp !== 0) return cmp * dir;
    }
    return 0;
  });
}

function makeFakeSession(id = 'sess-1'): ClientSession {
  let active = false;
  let ended = false;
  const session: {
    id: string;
    readonly ended: boolean;
    inTransaction: () => boolean;
    startTransaction: () => void;
    commitTransaction: () => Promise<void>;
    abortTransaction: () => Promise<void>;
    endSession: () => Promise<void>;
  } = {
    id,
    get ended(): boolean {
      return ended;
    },
    inTransaction: jest.fn((): boolean => active),
    startTransaction: jest.fn(() => {
      if (active) throw new Error('Transaction already in progress');
      active = true;
    }),
    commitTransaction: jest.fn(() => {
      active = false;
      return Promise.resolve();
    }),
    abortTransaction: jest.fn(() => {
      active = false;
      return Promise.resolve();
    }),
    endSession: jest.fn((): Promise<void> => {
      active = false;
      ended = true;
      return Promise.resolve();
    }),
  };
  return session as unknown as ClientSession;
}

function makeInMemoryMongo() {
  const store = new Map<string, MongoDoc[]>();
  const ops: RecordedOp[] = [];
  const sessions: ClientSession[] = [];
  const pingCalls: Record<string, unknown>[] = [];
  let seq = 0;

  const client = {
    startSession: jest.fn(() => {
      const session = makeFakeSession(`sess-${++seq}`);
      sessions.push(session);
      return session;
    }),
    close: jest.fn(() => Promise.resolve()),
    db: jest.fn((name?: string) => createDb(name)),
  } as unknown as MongoClient;

  function getRows(name: string): MongoDoc[] {
    let rows = store.get(name);
    if (!rows) {
      rows = [];
      store.set(name, rows);
    }
    return rows;
  }

  function makeCollection(name: string): Collection<MongoDoc> {
    const rows = getRows(name);
    return {
      collectionName: name,
      find: jest.fn((filter: Filter<MongoDoc> = {}, opts?: FindOptions) => {
        let localSort: Sort | [string, 1 | -1][] | undefined = opts?.sort;
        let localSkip = 0;
        let localLimit: number | undefined;
        const cursor = {
          sort: (s: Sort | [string, 1 | -1][]) => {
            localSort = s;
            return cursor;
          },
          skip: (n: number) => {
            localSkip = n;
            return cursor;
          },
          limit: (n: number) => {
            localLimit = n;
            return cursor;
          },
          toArray: () => {
            ops.push({
              op: 'find',
              filter,
              options: { ...opts, sort: localSort },
              limit: localLimit,
              session: opts?.session,
            });
            let matched = rows.filter((d) => matchesFilter(d, filter));
            matched = sortDocs(matched, localSort);
            if (localSkip > 0) matched = matched.slice(localSkip);
            if (localLimit !== undefined)
              matched = matched.slice(0, localLimit);
            const proj = opts?.projection as Record<string, 0 | 1> | undefined;
            return Promise.resolve(
              matched.map((d) => applyProjection(d, proj)),
            );
          },
        };
        return cursor;
      }),
      countDocuments: jest.fn(
        (filter: Filter<MongoDoc> = {}, opts?: { session?: ClientSession }) => {
          ops.push({
            op: 'countDocuments',
            filter,
            session: opts?.session,
          });
          return Promise.resolve(
            rows.filter((d) => matchesFilter(d, filter)).length,
          );
        },
      ),
      insertOne: jest.fn(
        (doc: MongoDoc, opts?: { session?: ClientSession }) => {
          ops.push({ op: 'insertOne', update: doc, session: opts?.session });
          if (rows.some((d) => d._id === doc._id)) {
            return Promise.reject(
              Object.assign(new Error('E11000 duplicate key'), { code: 11000 }),
            );
          }
          rows.push(cloneValue(doc));
          return Promise.resolve({ insertedId: doc._id, acknowledged: true });
        },
      ),
      insertMany: jest.fn(
        (docs: MongoDoc[], opts?: { session?: ClientSession }) => {
          ops.push({
            op: 'insertMany',
            batchCount: docs.length,
            session: opts?.session,
          });
          const insertedIds: Record<number, string> = {};
          for (let i = 0; i < docs.length; i += 1) {
            const doc = docs[i]!;
            if (rows.some((d) => d._id === doc._id)) {
              return Promise.reject(
                Object.assign(new Error('E11000 duplicate key'), {
                  code: 11000,
                }),
              );
            }
            rows.push(cloneValue(doc));
            insertedIds[i] = doc._id;
          }
          return Promise.resolve({
            insertedCount: docs.length,
            insertedIds,
            acknowledged: true,
          });
        },
      ),
      initializeUnorderedBulkOp: jest.fn(
        (opts?: { session?: ClientSession }) => {
          const bulkOps: AnyBulkWriteOperation<MongoDoc>[] = [];
          return {
            insert: (doc: MongoDoc) => {
              bulkOps.push({ insertOne: { document: doc } });
            },
            find: (filter: Filter<MongoDoc>) => ({
              upsert: () => ({
                update: (update: UpdateFilter<MongoDoc>) => {
                  bulkOps.push({ updateOne: { filter, update, upsert: true } });
                },
              }),
              update: (update: UpdateFilter<MongoDoc>) => {
                bulkOps.push({ updateOne: { filter, update, upsert: false } });
              },
            }),
            execute: () => {
              ops.push({
                op: 'bulkWrite',
                batchCount: bulkOps.length,
                bulkOps: cloneValue(bulkOps),
                session: opts?.session,
              });
              let upsertedCount = 0;
              let matchedCount = 0;
              let modifiedCount = 0;
              const insertedIds: Record<number, unknown> = {};
              let idx = 0;
              for (const item of bulkOps) {
                if ('insertOne' in item) {
                  rows.push(cloneValue(item.insertOne.document));
                  insertedIds[idx++] = item.insertOne.document._id;
                  continue;
                }
                if (!('updateOne' in item)) continue;
                const { filter, update, upsert } = item.updateOne;
                const upd = update as {
                  $set?: Record<string, unknown>;
                  $setOnInsert?: Record<string, unknown>;
                };
                if (upd.$set && '_id' in upd.$set) {
                  return Promise.reject(
                    Object.assign(
                      new Error(
                        "Performing an update on the path '_id' would modify the immutable field '_id'",
                      ),
                      { code: 66 },
                    ),
                  );
                }
                const existing = rows.find((d) => matchesFilter(d, filter));
                if (existing) {
                  matchedCount += 1;
                  if (upd.$set) {
                    Object.assign(existing, cloneValue(upd.$set));
                    modifiedCount += 1;
                  }
                } else if (upsert) {
                  const inserted: Record<string, unknown> = {
                    ...cloneValue(upd.$setOnInsert ?? {}),
                    ...cloneValue(upd.$set ?? {}),
                  };
                  rows.push(inserted as MongoDoc);
                  upsertedCount += 1;
                  insertedIds[idx] = inserted._id;
                }
                idx += 1;
              }
              return Promise.resolve({
                ok: 1,
                upsertedCount,
                matchedCount,
                modifiedCount,
                insertedIds,
              });
            },
          };
        },
      ),
      updateMany: jest.fn(
        (
          filter: Filter<MongoDoc>,
          update: UpdateFilter<MongoDoc>,
          opts?: { session?: ClientSession },
        ) => {
          ops.push({
            op: 'updateMany',
            filter,
            update,
            session: opts?.session,
          });
          const setDoc = (update as { $set?: Record<string, unknown> }).$set;
          if (setDoc && '_id' in setDoc) {
            return Promise.reject(
              Object.assign(
                new Error(
                  "Performing an update on the path '_id' would modify the immutable field '_id'",
                ),
                { code: 66 },
              ),
            );
          }
          let matchedCount = 0;
          for (const doc of rows) {
            if (!matchesFilter(doc, filter)) continue;
            matchedCount += 1;
            if (setDoc) Object.assign(doc, cloneValue(setDoc));
          }
          return Promise.resolve({
            matchedCount,
            modifiedCount: matchedCount,
            acknowledged: true,
          });
        },
      ),
      deleteMany: jest.fn(
        (filter: Filter<MongoDoc>, opts?: { session?: ClientSession }) => {
          ops.push({
            op: 'deleteMany',
            filter,
            session: opts?.session,
          });
          let deletedCount = 0;
          for (let i = rows.length - 1; i >= 0; i -= 1) {
            if (matchesFilter(rows[i]!, filter)) {
              rows.splice(i, 1);
              deletedCount += 1;
            }
          }
          return Promise.resolve({ deletedCount, acknowledged: true });
        },
      ),
    } as unknown as Collection<MongoDoc>;
  }

  function createDb(databaseName = 'app_test'): Db {
    return {
      databaseName,
      client,
      collection: jest.fn((name: string) => makeCollection(name)),
      command: jest.fn((cmd: Record<string, unknown>) => {
        pingCalls.push(cmd);
        return Promise.resolve({ ok: 1 });
      }),
    } as unknown as Db;
  }

  const db = createDb();
  return {
    db,
    client,
    store,
    ops,
    sessions,
    pingCalls,
    rawRows: (collectionName: string) => getRows(collectionName),
    attachToOrm: (orm: MikroORM) => {
      const conn = orm.em.getConnection() as MongoConnection & {
        connected: boolean;
      };
      (conn as unknown as { client: MongoClient }).client = client;
      (conn as unknown as { db: Db }).db = db;
      conn.connected = true;
    },
    reset: () => {
      store.clear();
      ops.length = 0;
      sessions.length = 0;
      pingCalls.length = 0;
    },
  };
}

function mongoDiscoveryOpts(): NonNullable<Options['discovery']> {
  return {
    disableDynamicFileAccess: true,
    afterDiscovered(storage) {
      for (const meta of storage) {
        const pk = meta.primaryKeys[0];
        if (!pk || meta.serializedPrimaryKey === pk) continue;
        meta.serializedPrimaryKey = pk;
        if (meta.properties.id && pk !== 'id') {
          meta.properties.id.persist = true;
        }
        meta.sync(true);
      }
    },
  };
}

describe('OrmRepository (MongoDriver), mikro-orm filter, tx & OrmModule', () => {
  let mem: ReturnType<typeof makeInMemoryMongo>;
  let orm: MikroORM;
  let repo: OrmRepository<MongoUser>;
  let customRepo: OrmRepository<CustomDoc>;

  beforeEach(async () => {
    mem = makeInMemoryMongo();
    orm = await MikroORM.init({
      driver: MongoDriver,
      entities: [
        toEntitySchema(MongoUser, { isMongo: true }),
        toEntitySchema(CustomDoc, { isMongo: true }),
      ],
      clientUrl: 'mongodb://localhost:27017/mongo_orm_test',
      connect: false,
      discovery: mongoDiscoveryOpts(),
    });
    mem.attachToOrm(orm);
    repo = new OrmRepository(orm.em, MongoUser);
    customRepo = new OrmRepository(orm.em, CustomDoc);
  });

  afterEach(async () => {
    await orm.close(true);
  });

  describe('Metadata & BaseRepository contract', () => {
    it('suy diễn collection, idField, softDelete và báo lỗi khi thiếu @EntityMeta({ table })', () => {
      const userRepo: BaseRepository<MongoUser> = repo;
      expect(userRepo.idField).toBe('id');
      expect(userRepo.supportsSoftDelete).toBe(true);

      expect(customRepo.idField).toBe('code');
      expect(customRepo.supportsSoftDelete).toBe(false);

      expect(() => toEntitySchema(NoMetaEntity, { isMongo: true })).toThrow(
        AppError,
      );
      try {
        toEntitySchema(NoMetaEntity, { isMongo: true });
      } catch (err) {
        expect(err).toBeInstanceOf(AppError);
        expect((err as AppError).code).toBe('ORM_SCHEMA_TABLE_REQUIRED');
        expect((err as AppError).status).toBe(400);
      }
    });

    it('raw() từ chối với 400 QUERY_BUILDER_REQUIRES_SQL_DRIVER', async () => {
      await expect(repo.raw('SELECT 1')).rejects.toMatchObject({
        code: 'QUERY_BUILDER_REQUIRES_SQL_DRIVER',
        status: 400,
      });
    });
  });

  describe('getOne / getById (nullable vs 404 RECORD_NOT_FOUND)', () => {
    it('trả null khi nullable: true và ném 404 RECORD_NOT_FOUND khi mặc định', async () => {
      await expect(repo.getById('missing-id')).rejects.toMatchObject({
        code: 'RECORD_NOT_FOUND',
        status: 404,
      });
      await expect(
        repo.getOne({ email: 'nobody@example.com' }),
      ).rejects.toMatchObject({
        code: 'RECORD_NOT_FOUND',
        status: 404,
      });

      expect(await repo.getById('missing-id', { nullable: true })).toBeNull();
      expect(
        await repo.getOne({ email: 'nobody@example.com' }, { nullable: true }),
      ).toBeNull();
    });

    it('ánh xạ idField <-> _id, hỗ trợ hydrate entity vs lean, scope và custom PK trên BaseRecord', async () => {
      const created = await repo.create({
        id: 'u-1',
        email: 'a@example.com',
        name: 'Alice',
        role: 'admin',
      });
      expect(created).toBeInstanceOf(MongoUser);
      expect(created.id).toBe('u-1');
      expect(mem.rawRows('mongo_users')[0]?._id).toBe('u-1');
      expect(mem.rawRows('mongo_users')[0]?.deletedAt).toBeNull();

      const found = await repo.getById('u-1');
      expect(found).toBeInstanceOf(MongoUser);
      expect(found.email).toBe('a@example.com');

      const leanDoc = await repo.getOne(
        { id: 'u-1' },
        { lean: true, nullable: true },
      );
      expect(leanDoc?.id).toBe('u-1');

      const scopedMiss = await repo.getById('u-1', {
        nullable: true,
        scope: { role: 'user' },
      });
      expect(scopedMiss).toBeNull();

      await customRepo.create({ code: 'DOC-01', title: 'Hello' });
      const customFound = await customRepo.getById('DOC-01');
      expect(customFound.code).toBe('DOC-01');
      expect(mem.rawRows('custom_docs')[0]?._id).toBe('DOC-01');
    });
  });

  describe('getMany, getPage, getMap, count, exists', () => {
    beforeEach(async () => {
      await repo.insertMany([
        {
          id: 'u-1',
          email: 'a@example.com',
          name: 'Alice',
          age: 20,
          role: 'user',
        },
        {
          id: 'u-2',
          email: 'b@example.com',
          name: 'Bob',
          age: 30,
          role: 'admin',
        },
        {
          id: 'u-3',
          email: 'c@example.com',
          name: 'Charlie',
          age: 25,
          role: 'user',
        },
      ]);
    });

    it('getMany áp dụng filter, sort, limit và trả count/exists chính xác', async () => {
      const list = await repo.getMany(
        { role: 'user' },
        { sort: { age: 'desc' }, limit: 1 },
      );
      expect(list.map((u) => u.id)).toEqual(['u-3']);
      expect(await repo.count({ role: 'user' })).toBe(2);
      expect(await repo.exists({ email: 'b@example.com' })).toBe(true);
      expect(await repo.exists({ email: 'z@example.com' })).toBe(false);
    });

    it('getPage hỗ trợ withTotal: true và withTotal: false (lấy đúng limit, bỏ countDocuments)', async () => {
      const page1 = await repo.getPage(
        {},
        { page: 1, limit: 2, sort: { id: 'asc' }, withTotal: true },
      );
      expect(page1.data.map((u) => u.id)).toEqual(['u-1', 'u-2']);
      expect(page1.total).toBe(3);
      expect(page1.totalPages).toBe(2);

      mem.ops.length = 0;
      const noTotal1 = await repo.getPage(
        {},
        { page: 1, limit: 2, sort: { id: 'asc' }, withTotal: false },
      );
      expect(noTotal1.data.map((u) => u.id)).toEqual(['u-1', 'u-2']);
      expect(noTotal1.total).toBe(-1);
      expect(noTotal1.totalPages).toBe(-1);
      expect(mem.ops.find((o) => o.op === 'find')?.limit).toBe(2);
      expect(mem.ops.some((o) => o.op === 'countDocuments')).toBe(false);

      const noTotal2 = await repo.getPage(
        {},
        { page: 2, limit: 2, sort: { id: 'asc' }, withTotal: false },
      );
      expect(noTotal2.data.map((u) => u.id)).toEqual(['u-3']);
      expect(noTotal2.total).toBe(-1);
      expect(noTotal2.totalPages).toBe(-1);
    });

    it('getMap trả Map theo keyField ngay cả khi select không gồm keyField và chặn field lạ', async () => {
      const map = await repo.getMap(
        'email',
        { role: 'user' },
        { select: ['name'] },
      );
      expect(map.size).toBe(2);
      expect(map.get('a@example.com')?.name).toBe('Alice');
      expect(map.get('c@example.com')?.name).toBe('Charlie');

      await expect(
        repo.getMap('nonExistent' as keyof MongoUser),
      ).rejects.toMatchObject({
        code: 'QUERY_FIELD_NOT_ALLOWED',
        status: 400,
      });
    });
  });

  describe('create, insertMany, upsertMany, updateOne, updateMany', () => {
    it('insertMany bỏ qua mảng rỗng, chia chunk theo chunkSize và không ép transactional khi không có tx', async () => {
      expect(await repo.insertMany([])).toEqual({ count: 0 });
      const res = await repo.insertMany(
        [
          { id: 'u-1', email: '1@a.com', name: '1', role: 'user' },
          { id: 'u-2', email: '2@a.com', name: '2', role: 'user' },
          { id: 'u-3', email: '3@a.com', name: '3', role: 'user' },
          { id: 'u-4', email: '4@a.com', name: '4', role: 'user' },
          { id: 'u-5', email: '5@a.com', name: '5', role: 'user' },
        ],
        { chunkSize: 2 },
      );
      expect(res).toEqual({ count: 5 });
      const insertBatches = mem.ops
        .filter((o) => o.op === 'insertMany')
        .map((o) => o.batchCount);
      expect(insertBatches).toEqual([2, 2, 1]);
      expect(mem.sessions).toHaveLength(0);
    });

    it('upsertMany tách chặt $setOnInsert (_id, createdAt, deletedAt, conflictFields) khỏi $set và không phục hồi bản ghi đã xóa mềm', async () => {
      await expect(repo.upsertMany([], [])).rejects.toMatchObject({
        code: 'UPSERT_CONFLICT_FIELDS_REQUIRED',
        status: 400,
      });
      await expect(
        repo.upsertMany([{ name: 'No Email' }], ['email']),
      ).rejects.toMatchObject({
        code: 'VALIDATION_ERROR',
        status: 400,
      });
      expect(await repo.upsertMany([], ['email'])).toEqual({ count: 0 });

      const t1 = new Date('2026-01-01T00:00:00.000Z');
      const firstRes = await repo.upsertMany(
        [
          {
            id: 'orig-1',
            email: 'u1@example.com',
            name: 'Initial',
            role: 'user',
            createdAt: t1,
          },
          {
            id: 'orig-2',
            email: 'u2@example.com',
            name: 'Second',
            role: 'user',
            createdAt: t1,
          },
        ],
        ['email'],
        { chunkSize: 1 },
      );
      expect(firstRes).toEqual({ count: 2 });
      expect(mem.sessions).toHaveLength(0);

      const bulkCalls = mem.ops.filter((o) => o.op === 'bulkWrite');
      expect(bulkCalls.map((b) => b.batchCount)).toEqual([1, 1]);
      const firstOp = bulkCalls[0]!.bulkOps![0]! as {
        updateOne: {
          filter: Record<string, unknown>;
          update: {
            $set?: Record<string, unknown>;
            $setOnInsert?: Record<string, unknown>;
          };
          upsert: boolean;
        };
      };
      expect(firstOp.updateOne.upsert).toBe(true);
      expect(firstOp.updateOne.filter).toEqual({ email: 'u1@example.com' });
      expect(firstOp.updateOne.update.$set).not.toHaveProperty('_id');
      expect(firstOp.updateOne.update.$set).not.toHaveProperty('createdAt');
      expect(firstOp.updateOne.update.$set).not.toHaveProperty('email');
      expect(firstOp.updateOne.update.$set).not.toHaveProperty('deletedAt');
      expect(firstOp.updateOne.update.$setOnInsert).toMatchObject({
        _id: 'orig-1',
        email: 'u1@example.com',
        createdAt: t1,
        deletedAt: null,
      });

      // Soft-delete u1, sau đó upsert lại không truyền deletedAt -> vẫn giữ trạng thái deletedAt
      await repo.deleteById('orig-1');
      const t2 = new Date('2026-06-01T00:00:00.000Z');
      await repo.upsertMany(
        [
          {
            id: 'new-should-not-overwrite-id',
            email: 'u1@example.com',
            name: 'Updated Name',
            role: 'admin',
            createdAt: t2,
          },
        ],
        ['email'],
      );
      const stillDeleted = await repo.getOne(
        { email: 'u1@example.com' },
        { withDeleted: true },
      );
      expect(stillDeleted.id).toBe('orig-1');
      expect(stillDeleted.name).toBe('Updated Name');
      expect(stillDeleted.role).toBe('admin');
      expect(stillDeleted.createdAt).toEqual(t1);
      expect(stillDeleted.deletedAt).toBeInstanceOf(Date);
    });

    it('updateOne, updateById và updateMany cập nhật dữ liệu, giữ immutable id, không dùng LockMode.PESSIMISTIC_WRITE và chặn EMPTY_UPDATE_FORBIDDEN', async () => {
      await repo.create({
        id: 'u-1',
        email: 'a@example.com',
        name: 'Alice',
        role: 'user',
      });
      await repo.create({
        id: 'u-2',
        email: 'b@example.com',
        name: 'Bob',
        role: 'user',
      });

      const updated = await repo.updateById('u-1', {
        id: 'ignored-new-id',
        name: 'Alice 2',
      });
      expect(updated.id).toBe('u-1');
      expect(updated.name).toBe('Alice 2');

      // Non-PK updateOne trên MongoDriver không truyền LockMode.PESSIMISTIC_WRITE và không mở transaction
      const findOneSpy = jest.spyOn(
        Object.getPrototypeOf(orm.em) as {
          findOne: (...a: unknown[]) => unknown;
        },
        'findOne',
      );
      const nonPkUpdated = await repo.updateOne(
        { email: 'b@example.com' },
        { name: 'Bob 2' },
      );
      expect(nonPkUpdated.name).toBe('Bob 2');
      expect(mem.sessions).toHaveLength(0);
      for (const call of findOneSpy.mock.calls) {
        const optsArg = call[2] as { lockMode?: unknown } | undefined;
        expect(optsArg?.lockMode).not.toBe(LockMode.PESSIMISTIC_WRITE);
      }
      findOneSpy.mockRestore();

      const bulk = await repo.updateMany({ role: 'user' }, { role: 'member' });
      expect(bulk).toEqual({ count: 2 });

      await expect(
        repo.updateOne({ id: 'missing' }, { name: 'X' }),
      ).rejects.toMatchObject({
        code: 'RECORD_NOT_FOUND',
        status: 404,
      });
      await expect(repo.updateOne({ id: 'u-1' }, {})).rejects.toMatchObject({
        code: 'EMPTY_UPDATE_FORBIDDEN',
        status: 400,
      });
      await expect(
        repo.updateOne({ id: 'u-1' }, { id: 'only-id' }),
      ).rejects.toMatchObject({
        code: 'EMPTY_UPDATE_FORBIDDEN',
        status: 400,
      });
      await expect(
        repo.updateById('u-1', { id: 'only-id' }),
      ).rejects.toMatchObject({
        code: 'EMPTY_UPDATE_FORBIDDEN',
        status: 400,
      });

      await customRepo.create({ code: 'C1', title: 'Initial' });
      await expect(
        customRepo.updateOne({ code: 'C1' }, { code: 'only-id' }),
      ).rejects.toMatchObject({
        code: 'EMPTY_UPDATE_FORBIDDEN',
        status: 400,
      });
    });
  });

  describe('softDelete, deleteOne, deleteMany, restore', () => {
    it('lọc deletedAt: null mặc định, withDeleted: true thấy bản ghi đã xóa, restore khôi phục được', async () => {
      await repo.insertMany([
        { id: 'u-1', email: 'a@example.com', name: 'Alice', role: 'user' },
        { id: 'u-2', email: 'b@example.com', name: 'Bob', role: 'user' },
      ]);

      await repo.deleteById('u-1');
      expect(await repo.getById('u-1', { nullable: true })).toBeNull();
      expect(await repo.count()).toBe(1);

      const deletedUser = await repo.getById('u-1', {
        withDeleted: true,
        nullable: true,
      });
      expect(deletedUser?.deletedAt).toBeInstanceOf(Date);
      expect(await repo.count({}, { withDeleted: true })).toBe(2);

      await expect(repo.deleteById('u-1')).rejects.toMatchObject({
        code: 'RECORD_NOT_FOUND',
        status: 404,
      });

      const restored = await repo.restore('u-1');
      expect(restored.deletedAt).toBeNull();
      expect(await repo.getById('u-1')).toMatchObject({ id: 'u-1' });

      await expect(repo.restore('u-1')).rejects.toMatchObject({
        code: 'RECORD_NOT_FOUND',
        status: 404,
      });
    });

    it('hỗ trợ deleteOne/deleteMany chế độ soft vs hard và restore báo 404 khi không hỗ trợ softDelete', async () => {
      await repo.insertMany([
        { id: 'u-1', email: 'a@example.com', name: 'A', role: 'temp' },
        { id: 'u-2', email: 'b@example.com', name: 'B', role: 'temp' },
      ]);

      expect(await repo.deleteMany({ role: 'temp' })).toEqual({ count: 2 });
      expect(mem.rawRows('mongo_users')).toHaveLength(2);

      expect(await repo.deleteMany({ role: 'temp' }, { hard: true })).toEqual({
        count: 2,
      });
      expect(mem.rawRows('mongo_users')).toHaveLength(0);

      await customRepo.create({ code: 'C1', title: 'One' });
      await expect(customRepo.restore('C1')).rejects.toMatchObject({
        code: 'RECORD_NOT_FOUND',
        status: 404,
      });
      await customRepo.deleteOne({ title: 'One' });
      expect(mem.rawRows('custom_docs')).toHaveLength(0);
    });
  });

  describe('hiddenFields, unselectedFields & normalizeWrite hook', () => {
    it('ẩn hiddenFields khỏi enumerable/JSON/instanceToPlain và ẩn select: false trừ khi select tường minh', async () => {
      const normRepo = new NormalizedUserOrmMongoRepository(orm.em);
      const created = await normRepo.create({
        id: 'u-1',
        email: '  ADMIN@Example.COM ',
        name: 'Alice',
        passwordHash: 'bcrypt-secret',
        secretNote: 'internal-only',
      });
      expect(created.email).toBe('admin@example.com');
      expect(created.role).toBe('user');
      expect(created.passwordHash).toBe('bcrypt-secret');

      expect(Object.keys(created)).not.toContain('passwordHash');
      expect(JSON.parse(JSON.stringify(created))).not.toHaveProperty(
        'passwordHash',
      );
      expect(instanceToPlain(created)).not.toHaveProperty('passwordHash');

      const defaultRead = await normRepo.getById('u-1');
      expect(defaultRead.secretNote).toBeUndefined();
      expect(defaultRead.passwordHash).toBe('bcrypt-secret');
      expect(JSON.parse(JSON.stringify(defaultRead))).not.toHaveProperty(
        'passwordHash',
      );

      const explicitSelect = await normRepo.getById('u-1', {
        select: ['id', 'secretNote'],
      });
      expect(explicitSelect.secretNote).toBe('internal-only');

      const updated = await normRepo.updateById('u-1', {
        email: ' NEW@Example.COM ',
      });
      expect(updated.email).toBe('new@example.com');
    });
  });

  describe('mikro-orm filter compilation (isMongo: true) & security guards', () => {
    it('biên dịch đầy đủ $eq/$ne/$gt/$gte/$lt/$lte/$in/$nin/$like/$ilike/$and/$or, JSON native và escape regex metacharacters', async () => {
      const meta = ormMeta(MongoUser);

      const re = likePatternToRegex('a.b+c*(d)?[1]\\_%\\%%', false);
      expect(re.test('a.b+c*(d)?[1]_%XYZ%')).toBe(true);
      expect(re.test('axb+c*(d)?[1]_%XYZ%')).toBe(false);

      await repo.insertMany([
        {
          id: 'u-1',
          email: 'user.1+tag@Example.com',
          name: 'Alpha_One',
          age: 18,
          role: 'user',
          meta: { tier: 'gold', tags: ['a'] },
        },
        {
          id: 'u-2',
          email: 'user_2@example.com',
          name: 'Beta',
          age: 25,
          role: 'admin',
          meta: { tier: 'silver' },
        },
        {
          id: 'u-3',
          email: 'other@test.org',
          name: 'Gamma',
          age: 40,
          role: 'guest',
        },
      ]);

      expect(
        (await repo.getMany({ age: { $gt: 18, $lte: 40 } })).map((u) => u.id),
      ).toEqual(['u-2', 'u-3']);
      expect(
        (await repo.getMany({ age: { $gte: 18, $lt: 40 } })).map((u) => u.id),
      ).toEqual(['u-1', 'u-2']);
      expect(
        (await repo.getMany({ role: { $eq: 'admin', $ne: 'guest' } })).map(
          (u) => u.id,
        ),
      ).toEqual(['u-2']);
      expect(
        (
          await repo.getMany({
            role: { $in: ['user', 'admin'], $nin: ['admin'] },
          })
        ).map((u) => u.id),
      ).toEqual(['u-1']);

      expect(await repo.getMany({ role: { $in: [] } })).toEqual([]);
      expect((await repo.getMany({ role: { $nin: [] } })).length).toBe(3);

      expect(
        (
          await repo.getMany({
            email: { $ilike: 'user.1+tag@EXAMPLE.%' },
          })
        ).map((u) => u.id),
      ).toEqual(['u-1']);
      expect(
        (await repo.getMany({ name: { $like: 'Alpha\\_O_e' } })).map(
          (u) => u.id,
        ),
      ).toEqual(['u-1']);

      const orRes = await repo.getMany({
        $or: [{ role: 'admin' }, { age: { $gte: 40 } }],
        $and: [{ id: { $ne: 'u-1' } }],
      });
      expect(orRes.map((u) => u.id)).toEqual(['u-2', 'u-3']);
      expect(await repo.getMany({ $or: [] })).toEqual([]);

      expect(
        (await repo.getMany({ meta: { tier: 'gold', tags: ['a'] } })).map(
          (u) => u.id,
        ),
      ).toEqual(['u-1']);

      // compileMikroFilter(..., { isMongo: true }) phát sinh native object thay vì raw('?::jsonb')
      const compiledJson = compileMikroFilter(
        { meta: { tier: 'gold' } },
        {
          idField: 'id',
          jsonFields: meta.jsonFields,
          allowedFields: meta.allowedFields,
          isMongo: true,
        },
      );
      expect(compiledJson).toEqual({ meta: { tier: 'gold' } });
    });

    it.each([
      ['field lạ trong where', () => repo.getMany({ hacked: '1' })],
      [
        'field lạ trong sort',
        () => repo.getMany({}, { sort: { hacked: 'asc' } }),
      ],
      [
        'field lạ trong select',
        () => repo.getMany({}, { select: ['hacked' as keyof MongoUser] }),
      ],
    ])('ném QUERY_FIELD_NOT_ALLOWED khi gặp %s', async (_label, fn) => {
      await expect(fn()).rejects.toMatchObject({
        code: 'QUERY_FIELD_NOT_ALLOWED',
        status: 400,
      });
    });

    it.each([
      [
        '$where injection',
        () =>
          repo.getMany({
            email: { $where: '1==1' },
          } as Record<string, unknown> as WhereFilter<MongoUser>),
      ],
      [
        '$regex thô không qua allowlist',
        () =>
          repo.getMany({
            email: { $regex: '.*' },
          } as Record<string, unknown> as WhereFilter<MongoUser>),
      ],
      [
        'toán tử so sánh trên json field',
        () => repo.getMany({ meta: { $gt: 'a' } }),
      ],
    ])('ném QUERY_OPERATOR_NOT_ALLOWED khi gặp %s', async (_label, fn) => {
      await expect(fn()).rejects.toMatchObject({
        code: 'QUERY_OPERATOR_NOT_ALLOWED',
        status: 400,
      });
    });

    it('chặn sort direction không hợp lệ và empty-filter trên mọi thao tác ghi', async () => {
      const meta = ormMeta(MongoUser);
      expect(() =>
        validateMikroSort({ email: 'invalid' as 'asc' }, meta.allowedFields),
      ).toThrow(AppError);

      for (const emptyWhere of [{}, { email: undefined }, { $and: [] }]) {
        await expect(
          repo.updateOne(emptyWhere, { name: 'X' }),
        ).rejects.toMatchObject({
          code: 'EMPTY_FILTER_FORBIDDEN',
          status: 400,
        });
        await expect(
          repo.updateMany(emptyWhere, { name: 'X' }),
        ).rejects.toMatchObject({
          code: 'EMPTY_FILTER_FORBIDDEN',
          status: 400,
        });
        await expect(repo.deleteOne(emptyWhere)).rejects.toMatchObject({
          code: 'EMPTY_FILTER_FORBIDDEN',
          status: 400,
        });
        await expect(repo.deleteMany(emptyWhere)).rejects.toMatchObject({
          code: 'EMPTY_FILTER_FORBIDDEN',
          status: 400,
        });
      }

      const compiled = mikroWhere({
        where: { $or: [{ role: 'admin' }] },
        idField: 'id',
        jsonFields: meta.jsonFields,
        allowedFields: meta.allowedFields,
        supportsSoftDelete: true,
        isMongo: true,
      });
      expect(compiled).toEqual({
        $and: [{ $or: [{ role: 'admin' }] }, { deletedAt: null }],
      });
    });
  });

  describe('streamKeyset cursor pagination', () => {
    it('duyệt tuần tự theo _id: { $gt: cursor } và sort: { _id: 1 } qua nhiều batch', async () => {
      await repo.insertMany([
        { id: 'id-04', email: '4@a.com', name: '4', role: 'user' },
        { id: 'id-01', email: '1@a.com', name: '1', role: 'user' },
        { id: 'id-03', email: '3@a.com', name: '3', role: 'user' },
        { id: 'id-02', email: '2@a.com', name: '2', role: 'user' },
        { id: 'id-05', email: '5@a.com', name: '5', role: 'admin' },
      ]);

      const batches: string[][] = [];
      for await (const batch of repo.streamKeyset(
        { role: 'user' },
        { batchSize: 2, select: ['name'] },
      )) {
        batches.push(batch.map((item) => item.id));
      }

      expect(batches).toEqual([
        ['id-01', 'id-02'],
        ['id-03', 'id-04'],
      ]);

      const findOps = mem.ops.filter((o) => o.op === 'find');
      expect(findOps).toHaveLength(3);
      expect((findOps[0]!.options as FindOptions).sort).toEqual([['_id', 1]]);
      expect(findOps[1]!.filter).toEqual({
        $and: [{ role: 'user' }, { _id: { $gt: 'id-02' } }],
        deletedAt: null,
      });
    });
  });

  describe('MikroORM ALS transaction propagation & validation on MongoDriver', () => {
    it('lan truyền ClientSession qua ALS vào repository, hỗ trợ detached & nested transactional, luôn endSession', async () => {
      const scopeKey = Symbol('mongo_tx_probe');
      const seenCtx: unknown[] = [];

      const res = await repo.transactional(async (tx) => {
        const txEm = tx as EntityManager;
        expect(txEm.getTransactionContext()).toBeTruthy();

        await repo.create({
          id: 'tx-1',
          email: 'tx@a.com',
          name: 'InTx',
          role: 'user',
        });
        await repo.getById('tx-1');
        await repo.create(
          {
            id: 'tx-det',
            email: 'det@a.com',
            name: 'Detached',
            role: 'user',
          },
          { detached: true },
        );

        await repo.transactional(async (nestedTx) => {
          expect(nestedTx).toBe(tx);
          seenCtx.push((nestedTx as EntityManager).getTransactionContext());
          await repo.count({ role: 'user' });
        });

        await runMikroTx(
          orm.em,
          scopeKey,
          (nestedTx) => {
            expect(nestedTx).toBe(tx);
            return Promise.resolve();
          },
          tx,
        );

        return 'ok';
      });

      expect(res).toBe('ok');
      expect(mem.sessions).toHaveLength(1);
      const session = mem.sessions[0]!;
      expect(seenCtx).toEqual([session]);
      expect(session.endSession).toHaveBeenCalledTimes(1);

      const insertOps = mem.ops.filter((o) => o.op === 'insertMany');
      expect(insertOps[0]!.session).toBe(session);
      expect(insertOps[1]!.session).toBeUndefined();
      expect(mem.ops.find((o) => o.op === 'find')?.session).toBe(session);
      expect(resolveMikroEm(orm.em, scopeKey)).not.toBe(orm.em);
    });

    it('ném 400 INVALID_TX_HANDLE khi truyền tx không hợp lệ và vẫn endSession khi lỗi', async () => {
      expect(() => narrowMikroEm({ bad: true })).toThrow(AppError);
      try {
        narrowMikroEm('not-a-em');
      } catch (err) {
        expect(err).toMatchObject({
          code: 'INVALID_TX_HANDLE',
          status: 400,
        });
      }

      await expect(
        repo.transactional(() => Promise.reject(new Error('boom'))),
      ).rejects.toThrow('boom');
      expect(mem.sessions[0]!.endSession).toHaveBeenCalledTimes(1);
    });
  });

  describe('OrmModule & databaseOptions (MongoDriver)', () => {
    const savedEnv = { ...process.env };

    afterEach(() => {
      process.env = { ...savedEnv };
      jest.restoreAllMocks();
    });

    it('databaseOptions cấu hình MongoDriver, camelCase fieldNames và afterDiscovered đồng bộ serializedPrimaryKey cho custom PK', async () => {
      process.env.MODE = 'production';
      process.env.DB_MAIN_DRIVER = 'mongodb';
      process.env.DB_MAIN_URI = 'mongodb://localhost:27017/prod_mongo';
      process.env.DB_LOGS_DRIVER = 'mongodb';
      process.env.DB_LOGS_URI = 'mongodb://localhost:27017/logs_mongo';
      const mongoOpts = databaseOptions('main');
      expect(mongoOpts.driver).toBe(MongoDriver);
      expect(mongoOpts.clientUrl).toBe('mongodb://localhost:27017/prod_mongo');

      const mainMem = makeInMemoryMongo();
      const logsMem = makeInMemoryMongo();
      const mainOrm = await MikroORM.init({
        driver: MongoDriver,
        entities: [toEntitySchema(MongoUser, { isMongo: true })],
        clientUrl: 'mongodb://localhost:27017/orm_mod_main',
        connect: false,
        discovery: mongoDiscoveryOpts(),
      });
      const logsOrm = await MikroORM.init({
        driver: MongoDriver,
        entities: [toEntitySchema(CustomDoc, { isMongo: true })],
        clientUrl: 'mongodb://localhost:27017/orm_mod_logs',
        connect: false,
        discovery: mongoDiscoveryOpts(),
      });
      mainMem.attachToOrm(mainOrm);
      logsMem.attachToOrm(logsOrm);

      const moduleRef = await Test.createTestingModule({
        imports: [OrmModule],
      })
        .overrideProvider(getMikroORMToken('main'))
        .useValue(mainOrm)
        .overrideProvider(getMikroORMToken('logs'))
        .useValue(logsOrm)
        .compile();

      try {
        const factory = moduleRef.get<RepoFactory>(ORM_REPO_FACTORY);
        const userRepo = factory.create(MongoUser);
        const logRepo = factory.create(CustomDoc);
        expect(userRepo).toBeInstanceOf(OrmRepository);
        expect(logRepo).toBeInstanceOf(OrmRepository);

        await userRepo.create({
          id: 'u-main',
          email: 'm@a.com',
          name: 'Main',
          role: 'user',
        });
        await logRepo.create({ code: 'L1', title: 'Log' });
        expect(mainMem.rawRows('mongo_users')).toHaveLength(1);
        expect(logsMem.rawRows('custom_docs')).toHaveLength(1);
        expect(logsMem.rawRows('custom_docs')[0]?._id).toBe('L1');
        expect(mainMem.rawRows('custom_docs')).toHaveLength(0);
      } finally {
        await moduleRef.close();
        await mainOrm.close(true);
        await logsOrm.close(true);
      }
    });

    it('custom PK kế thừa BaseEntity không bị ghi đè code bởi BaseEntity.id khi create, em.create và getById trên MongoDriver', async () => {
      process.env.DB_MAIN_DRIVER = 'postgres';
      process.env.DB_MAIN_URI = '  mongodb://localhost:27017/custom_pk_probe  ';
      const baseOpts = databaseOptions('main');
      expect(baseOpts.driver).toBe(MongoDriver);

      const customMem = makeInMemoryMongo();
      const customOrm = await MikroORM.init({
        driver: MongoDriver,
        entities: [toEntitySchema(CustomBasePkEntity, { isMongo: true })],
        clientUrl: 'mongodb://localhost:27017/custom_pk_probe',
        connect: false,
        discovery: baseOpts.discovery,
      });
      customMem.attachToOrm(customOrm);

      try {
        const customBaseRepo = new OrmRepository(
          customOrm.em,
          CustomBasePkEntity,
        );
        const created = await customBaseRepo.create({
          code: 'C001',
          title: 'Hello',
        });
        expect(created.code).toBe('C001');
        expect(typeof created.id).toBe('string');
        expect(created.id.length).toBeGreaterThan(0);

        const stored = customMem.rawRows('custom_base_pk_docs');
        expect(stored).toHaveLength(1);
        expect(stored[0]?._id).toBe('C001');
        expect(stored[0]?.id).toBe(created.id);

        const fetched = await customBaseRepo.getById('C001');
        expect(fetched.code).toBe('C001');
        expect(fetched.id).toBe(created.id);
        expect(fetched.title).toBe('Hello');

        const emEnt = customOrm.em.fork().create(
          CustomBasePkEntity,
          {
            code: 'C002',
            id: 'uuid-002',
            title: 'Direct',
          },
          { partial: true },
        );
        expect(emEnt.code).toBe('C002');
        expect(emEnt.id).toBe('uuid-002');
      } finally {
        await customOrm.close(true);
      }
    });
  });
});
