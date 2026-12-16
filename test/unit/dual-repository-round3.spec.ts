import 'reflect-metadata';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  Injectable,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { LockMode, MikroORM } from '@mikro-orm/core';
import { MongoDriver } from '@mikro-orm/mongodb';
import { PostgreSqlDriver } from '@mikro-orm/postgresql';
import { instanceToPlain, plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { ConfigService } from '@nestjs/config';
import { Role } from '@/common/constants';
import { BaseEntity, type BaseRecord } from '@/common/entity/base.entity';
import { normalizeEmail } from '@/common/utils';
import {
  BaseController,
  type BaseControllerConfig,
} from '@/infra/controllers/base.controller';
import { RawRepository } from '@/infra/repositories/postgres/raw.repository';
import {
  type PgPool,
  type PgQueryResult,
  runInTx,
} from '@/infra/repositories/postgres/postgres.module';
import { PickDto } from '@/infra/dto/mapper';
import { EntityMeta, Field } from '@/infra/dto/field.decorator';
import { MonitoringController } from '@/infra/monitoring/monitoring.controller';
import {
  type ParsedQueryInput,
  type ParsedSelectInput,
  parseQuery,
  RequestQueryPipe,
  SelectQueryPipe,
} from '@/infra/query/query.pipe';
import {
  AbstractRepository,
  type BaseRepository,
  InjectRepository,
  RepositoryProvider,
  repoToken,
  ORM_REPO_FACTORY,
  RAW_REPO_FACTORY,
  type RepoFactory,
} from '@/infra/repositories/common/repository';
import { toEntities, toEntity } from '@/infra/repositories/common/to-entity';
import { databaseOptions } from '@/infra/repositories/mikro-orm/orm.module';
import { toEntitySchema } from '@/infra/repositories/mikro-orm/entity-schema';
import { OrmRepository } from '@/infra/repositories/mikro-orm/orm.repository';
import { BaseService } from '@/infra/services/base.service';
import { AuditLog } from '@/modules/audit-logs/entities/audit-log.entity';
import type { AuditLogQueueService } from '@/modules/audit-logs/services/audit-log-queue.service';
import { AuthProvider } from '@/modules/auth/auth.types';
import { SessionEntity } from '@/modules/auth/entities/session.entity';
import { toSession } from '@/modules/auth/repositories/session.repository';
import { AuthService } from '@/modules/auth/services/auth.service';
import type { SessionService } from '@/modules/auth/services/session.service';
import { Setting } from '@/modules/settings/entities/setting.entity';
import { SettingsModule } from '@/modules/settings/settings.module';
import { SettingService } from '@/modules/settings/services/setting.service';
import { User } from '@/modules/users/entities/user.entity';
import { UserRepository } from '@/modules/users/repositories/user.repository';
import { UserService } from '@/modules/users/services/user.service';

@EntityMeta({ table: 'r3_catalog_items', softDelete: true })
class CatalogItem extends BaseEntity {
  @Field({ length: 64, unique: true })
  sku!: string;

  @Field({ length: 160, index: true })
  title!: string;

  @Field({ nullable: true, length: 255 })
  subtitle?: string | null;

  @Field({ type: 'integer', default: 0 })
  stock = 0;

  @Field({ type: 'float', default: 1.5 })
  rating = 1.5;

  @Field({ type: 'numeric', precision: 12, scale: 2 })
  price!: number;

  @Field({ hidden: true, nullable: true })
  costSecret?: string | null;
}

@EntityMeta({
  table: 'r3_plain_keys',
  softDelete: false,
  timestamps: false,
  autoGenerateId: false,
})
class PlainKeyRecord implements BaseRecord {
  @Field({ primary: true, length: 64 })
  id!: string;
}

function makeRecordingPool(
  handler?: (sql: string, params: readonly unknown[]) => PgQueryResult,
) {
  const calls: Array<{
    target: string;
    sql: string;
    params: readonly unknown[];
  }> = [];
  let seq = 0;
  const pool: PgPool = {
    query: (<R = Record<string, unknown>>(
      sql: string,
      params: readonly unknown[] = [],
    ) => {
      calls.push({ target: 'pool', sql, params: [...params] });
      const res = handler ? handler(sql, params) : { rows: [], rowCount: 0 };
      return Promise.resolve(res as PgQueryResult<R>);
    }) as PgPool['query'],
    connect: () => {
      seq += 1;
      const target = `tx_${seq}`;
      return Promise.resolve({
        query: (<R = Record<string, unknown>>(
          sql: string,
          params: readonly unknown[] = [],
        ) => {
          calls.push({ target, sql, params: [...params] });
          const res = handler
            ? handler(sql, params)
            : { rows: [], rowCount: 0 };
          return Promise.resolve(res as PgQueryResult<R>);
        }) as PgPool['query'],
        release: jest.fn(),
      });
    },
    end: jest.fn().mockResolvedValue(undefined),
  };
  return { pool, calls };
}

describe('Round 3 Polish — BaseRepository *ById, toEntity Cache, MikroORM SQL Parity, DI Lifecycle & Module Base-ification', () => {
  const savedEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...savedEnv };
  });

  it('xóa sạch 6 tệp custom repository dư thừa ở settings và audit-logs, SettingsModule hoạt động với RepositoryProvider(Setting)', async () => {
    const root = process.cwd();
    const removed = [
      'src/modules/settings/repositories/setting.repository.ts',
      'src/modules/settings/repositories/setting-raw.repository.ts',
      'src/modules/settings/repositories/setting-orm.repository.ts',
      'src/modules/audit-logs/repositories/audit-log.repository.ts',
      'src/modules/audit-logs/repositories/audit-log-raw.repository.ts',
      'src/modules/audit-logs/repositories/audit-log-orm.repository.ts',
    ];
    for (const rel of removed) {
      expect(existsSync(join(root, rel))).toBe(false);
    }

    const { pool } = makeRecordingPool(() => ({
      rows: [
        {
          id: 's-1',
          key: 'MAINTENANCE_SETTINGS',
          value: { enabled: false },
          created_at: new Date(),
          updated_at: new Date(),
          deleted_at: null,
        },
      ],
      rowCount: 1,
    }));
    const rawFactory: RepoFactory = {
      create: (cls, cfg) => new RawRepository(pool, cls, cfg),
    };

    const mod = await Test.createTestingModule({
      imports: [SettingsModule],
    })
      .useMocker((token) =>
        token === RAW_REPO_FACTORY ? rawFactory : undefined,
      )
      .compile();

    const svc = mod.get(SettingService);
    expect(svc.repo).toBeInstanceOf(RawRepository);
    const res = await svc.get('MAINTENANCE_SETTINGS');
    expect(res.value).toEqual({ enabled: false });
    await mod.close();
  });

  it('toEntity & toEntities dùng WeakMap plan cache, ánh xạ prefix JOIN, ép kiểu scalar, không gọi constructor và ẩn @Field({ hidden: true })', () => {
    let ctorCalled = 0;
    @EntityMeta({ table: 'r3_ctor_probe' })
    class CtorProbe extends BaseEntity {
      constructor() {
        super();
        ctorCalled += 1;
      }

      @Field({ type: 'boolean' })
      isActive!: boolean;

      @Field({ type: 'integer' })
      attempts!: number;

      @Field({ hidden: true })
      secretToken!: string;
    }

    const rawRow = {
      id: 42,
      created_at: '2026-12-16T00:00:00.000Z',
      updated_at: '2026-12-16T01:00:00.000Z',
      deleted_at: null,
      is_active: 't',
      attempts: '7',
      secret_token: 'top-secret',
      u_extra: 'ignored',
    };

    const hydrated = toEntity(rawRow, CtorProbe);
    expect(ctorCalled).toBe(0);
    expect(hydrated).toBeInstanceOf(CtorProbe);
    expect(hydrated.id).toBe('42');
    expect(hydrated.isActive).toBe(true);
    expect(hydrated.attempts).toBe(7);
    expect(hydrated.createdAt).toBeInstanceOf(Date);
    expect(hydrated.secretToken).toBe('top-secret');
    expect(JSON.parse(JSON.stringify(hydrated))).not.toHaveProperty(
      'secretToken',
    );
    expect(instanceToPlain(hydrated)).not.toHaveProperty('secretToken');
    expect(hydrated).not.toHaveProperty('uExtra');

    const batch = toEntities([rawRow], CtorProbe);
    expect(batch).toHaveLength(1);
    expect(batch[0]?.attempts).toBe(7);

    // Join hydration SessionEntity + User prefix 'u_'
    const joinRow = {
      id: 'sess-1',
      created_at: '2026-12-16T00:00:00.000Z',
      updated_at: '2026-12-16T00:00:00.000Z',
      deleted_at: null,
      user_id: 'usr-9',
      refresh_token_hash: 'hash-hidden',
      is_revoked: 'f',
      revoked_at: null,
      expires_at: '2026-12-23T00:00:00.000Z',
      ip_address: null,
      user_agent: 'Mozilla',
      u_id: 'usr-9',
      u_email: 'Admin@Example.com',
      u_role: Role.ADMIN,
      u_is_active: 1,
      u_deleted_at: null,
    };
    const sess = toSession(joinRow);
    expect(sess).toBeInstanceOf(SessionEntity);
    expect(sess.isRevoked).toBe(false);
    expect(sess.ipAddress).toBeNull();
    expect(sess.user).toMatchObject({
      id: 'usr-9',
      email: 'Admin@Example.com',
      role: Role.ADMIN,
      isActive: true,
      deletedAt: null,
    });
    expect(sess.refreshTokenHash).toBe('hash-hidden');
    expect(JSON.parse(JSON.stringify(sess))).not.toHaveProperty(
      'refreshTokenHash',
    );
    expect(normalizeEmail('  Admin@Example.COM ')).toBe('admin@example.com');
  });

  it('RawRepository.*ById + queryMany / queryOne / queryOneOrThrow / exec tự bám ALS tx và hỗ trợ { detached: true }', async () => {
    const now = new Date('2026-12-16T00:00:00.000Z');
    const itemRow = {
      id: 'cat-1',
      sku: 'SKU-01',
      title: 'Sách thuật toán',
      subtitle: null,
      stock: '12',
      rating: '4.5',
      price: '150000.50',
      cost_secret: 'cost-90k',
      created_at: now,
      updated_at: now,
      deleted_at: null,
    };
    let emptyMode = false;
    const { pool, calls } = makeRecordingPool((sql, params) => {
      if (emptyMode) return { rows: [], rowCount: 0 };
      if (sql.includes('AS "is_active"')) {
        return {
          rows: [
            {
              id: params[0],
              email: params[1],
              is_active: params[2],
            },
          ],
          rowCount: 1,
        };
      }
      return { rows: [itemRow], rowCount: 1 };
    });

    const repo = new RawRepository(pool, CatalogItem);

    const byId = await repo.getById('cat-1', { nullable: true });
    expect(byId?.stock).toBe(12);
    expect(byId?.price).toBe(150000.5);
    expect(JSON.parse(JSON.stringify(byId))).not.toHaveProperty('costSecret');

    await expect(repo.getById('cat-1')).resolves.toMatchObject({
      sku: 'SKU-01',
    });
    await expect(
      repo.updateById('cat-1', { title: 'Bản mới' }),
    ).resolves.toMatchObject({ id: 'cat-1' });
    await expect(repo.deleteById('cat-1')).resolves.toBeUndefined();

    // queryMany / queryOne / queryOneOrThrow / exec trong ALS tx vs detached
    calls.length = 0;
    await runInTx(pool, async () => {
      const list = await repo.queryMany(
        'SELECT * FROM "r3_catalog_items" WHERE "sku" = $1',
        ['SKU-01'],
      );
      expect(list[0]).toBeInstanceOf(CatalogItem);

      const asUser = await repo.queryOne(
        'SELECT $1 AS "id", $2 AS "email", $3 AS "is_active"',
        ['u-1', 'u@x.com', 't'],
        User,
      );
      expect(asUser).toBeInstanceOf(User);
      expect(asUser?.isActive).toBe(true);

      await repo.exec(
        'UPDATE "r3_catalog_items" SET "stock" = "stock" + 1 WHERE "id" = $1',
        ['cat-1'],
        { detached: true },
      );
    });

    expect(
      calls.some(
        (c) =>
          c.target === 'tx_1' &&
          c.sql.includes('SELECT * FROM "r3_catalog_items"'),
      ),
    ).toBe(true);
    expect(
      calls.some(
        (c) =>
          c.target === 'pool' &&
          c.sql.includes('UPDATE "r3_catalog_items" SET "stock"'),
      ),
    ).toBe(true);

    emptyMode = true;
    await expect(
      repo.getById('missing', { nullable: true }),
    ).resolves.toBeNull();
    await expect(repo.getById('missing')).rejects.toMatchObject({
      status: 404,
      code: 'RECORD_NOT_FOUND',
    });
    await expect(
      repo.queryOneOrThrow(
        'SELECT * FROM "r3_catalog_items" WHERE "id" = $1',
        ['missing'],
        { errorCode: 'ITEM_MISSING' },
      ),
    ).rejects.toMatchObject({ status: 404, code: 'ITEM_MISSING' });
  });

  it('toEntitySchema sinh đúng DDL (unique, index, integer vs float vs numeric, FK cascade mapToPk) và databaseOptions truyền clientUrl cho PostgreSQL', async () => {
    const orm = await MikroORM.init({
      driver: PostgreSqlDriver,
      entities: [
        toEntitySchema(User),
        toEntitySchema(SessionEntity),
        toEntitySchema(Setting),
        toEntitySchema(AuditLog),
        toEntitySchema(CatalogItem),
      ],
      dbName: 'r3_ddl_probe',
      connect: false,
    });

    try {
      const ddl = await orm.schema.getCreateSchemaSQL();
      expect(ddl).toContain('unique ("email")');
      expect(ddl).toContain('unique ("key")');
      expect(ddl).toContain('unique ("sku")');
      expect(ddl).toContain('on "sessions" ("refresh_token_hash")');
      expect(ddl).toContain(
        'foreign key ("user_id") references "users" ("id") on update cascade on delete cascade',
      );
      expect(ddl).toMatch(/"stock"\s+int\b/);
      expect(ddl).toMatch(/"rating"\s+real\b/);
      expect(ddl).toContain('"price" numeric(12,2)');

      // databaseOptions('main') truyền clientUrl khi cấu hình DB_MAIN_URI
      process.env.MODE = 'production';
      process.env.DB_MAIN_URI =
        'postgresql://app_user:secret@db.internal:5432/prod_db';
      delete process.env.DB_MAIN_DATABASE;
      const pgOpts = databaseOptions('main');
      expect(pgOpts.clientUrl).toBe(
        'postgresql://app_user:secret@db.internal:5432/prod_db',
      );
    } finally {
      await orm.close(true);
    }
  });

  it('OrmRepository SQL probe thực tế: upsertMany nhóm chữ ký cột không ghi đè NULL, allowlist ném 400 nhất quán, và updateOne/deleteOne non-PK khóa FOR UPDATE trong transaction', async () => {
    const orm = await MikroORM.init({
      driver: PostgreSqlDriver,
      entities: [toEntitySchema(CatalogItem), toEntitySchema(PlainKeyRecord)],
      dbName: 'r3_sql_probe',
      connect: false,
    });

    try {
      const executedSql: string[] = [];
      const conn = orm.em.getConnection();
      jest.spyOn(conn, 'transactional').mockImplementation(async (cb) => {
        return cb({ __knexTxId: 'tx-probe-1' } as never);
      });
      jest.spyOn(conn, 'execute').mockImplementation((sql: unknown) => {
        const text = typeof sql === 'string' ? sql : String(sql);
        executedSql.push(text);
        if (text.trim().toLowerCase().startsWith('select')) {
          return Promise.resolve([
            {
              id: 'cat-locked-1',
              sku: 'SKU-1',
              title: 'Locked',
              stock: 5,
              rating: 4.5,
              price: '99.00',
              created_at: new Date(),
              updated_at: new Date(),
              deleted_at: null,
            },
          ] as never);
        }
        return Promise.resolve({
          affectedRows: 1,
          rowCount: 1,
          rows: [{ id: 'cat-locked-1' }],
        } as never);
      });

      const repo = new OrmRepository(orm.em, CatalogItem);
      const plainKeyRepo = new OrmRepository(orm.em, PlainKeyRecord);

      // 1. upsertMany với chữ ký cột khác nhau không ghi đè subtitle bằng NULL
      await repo.upsertMany(
        [
          {
            sku: 'SKU-A',
            title: 'Sản phẩm A',
            subtitle: 'Có phụ đề',
            price: 100,
          },
          {
            sku: 'SKU-B',
            title: 'Sản phẩm B',
            price: 200,
          },
        ],
        ['sku'],
      );

      const upsertQueries = executedSql.filter((s) =>
        s.toLowerCase().includes('on conflict'),
      );
      expect(upsertQueries).toHaveLength(2);
      expect(upsertQueries[0]).toContain('"subtitle" = excluded."subtitle"');
      expect(upsertQueries[1]?.split(' returning ')[0]).not.toContain(
        '"subtitle"',
      );

      // 1b. upsertMany chỉ có conflict key -> DO NOTHING
      executedSql.length = 0;
      await plainKeyRepo.upsertMany([{ id: 'K-ONLY' }], ['id']);
      expect(executedSql[0]?.toLowerCase()).toContain('do nothing');

      // 2. Allowlist validation ném 400 AppError đồng nhất với RawRepository
      await expect(
        repo.getMany({ unknownField: 'x' } as never),
      ).rejects.toMatchObject({ status: 400, code: 'QUERY_FIELD_NOT_ALLOWED' });

      await expect(
        repo.getMany({ title: { $regex: 'abc' } } as never),
      ).rejects.toMatchObject({
        status: 400,
        code: 'QUERY_OPERATOR_NOT_ALLOWED',
      });

      await expect(
        repo.getMany({ stock: { $gt: null } } as never),
      ).rejects.toMatchObject({ status: 400, code: 'VALIDATION_ERROR' });

      await expect(
        repo.getMany({ title: (() => 'fn') as unknown as string }),
      ).rejects.toMatchObject({ status: 400, code: 'VALIDATION_ERROR' });

      await expect(
        repo.getMany({ title: ['a', 'b'] as unknown as string }),
      ).rejects.toMatchObject({ status: 400, code: 'VALIDATION_ERROR' });

      await expect(
        repo.getMany({}, { sort: { badSort: 'asc' } }),
      ).rejects.toMatchObject({ status: 400, code: 'QUERY_FIELD_NOT_ALLOWED' });

      await expect(
        repo.getMany({}, { sort: { title: 'INVALID' as 'asc' } }),
      ).rejects.toMatchObject({ status: 400, code: 'QUERY_SORT_NOT_ALLOWED' });

      await expect(
        repo.getMany({}, { select: ['notAllowed' as never] }),
      ).rejects.toMatchObject({ status: 400, code: 'QUERY_FIELD_NOT_ALLOWED' });

      await expect(
        repo.upsertMany([{ sku: 'S', title: 'T', price: 1 }], ['bad' as never]),
      ).rejects.toMatchObject({ status: 400, code: 'QUERY_FIELD_NOT_ALLOWED' });

      // 3. Non-PK updateOne & deleteOne chạy trong transaction kèm FOR UPDATE (LockMode.PESSIMISTIC_WRITE)
      executedSql.length = 0;
      const findOneSpy = jest.spyOn(
        Object.getPrototypeOf(orm.em) as {
          findOne: (...a: unknown[]) => unknown;
        },
        'findOne',
      );
      await repo.updateOne({ title: 'Locked' }, { stock: 9 });
      expect(findOneSpy).toHaveBeenCalledWith(
        CatalogItem,
        expect.anything(),
        expect.objectContaining({ lockMode: LockMode.PESSIMISTIC_WRITE }),
      );
      expect(
        executedSql.some((s) => s.toLowerCase().includes('for update')),
      ).toBe(true);

      executedSql.length = 0;
      await repo.deleteOne({ title: 'Locked' }, { hard: true });
      expect(
        executedSql.some((s) => s.toLowerCase().includes('for update')),
      ).toBe(true);
      findOneSpy.mockRestore();
    } finally {
      await orm.close(true);
    }
  });

  it('RepositoryProvider (Mode A lifecycle hooks & Mode B mặc định raw / driver tường minh) và MonitoringController ORM readiness', async () => {
    let initCalls = 0;
    let destroyCalls = 0;

    abstract class CustomItemRepo extends AbstractRepository<CatalogItem> {}

    const { pool } = makeRecordingPool();

    @Injectable()
    class LifecycleRawRepo
      extends RawRepository<CatalogItem>
      implements CustomItemRepo, OnModuleInit, OnModuleDestroy
    {
      constructor() {
        super(pool, CatalogItem);
      }

      onModuleInit(): void {
        initCalls += 1;
      }

      onModuleDestroy(): void {
        destroyCalls += 1;
      }
    }

    // 1. RepositoryProvider chuẩn useClass / useExisting
    @Injectable()
    class DirectConsumer {
      constructor(
        public readonly byAbstract: CustomItemRepo,
        public readonly byConcrete: LifecycleRawRepo,
        @InjectRepository(CatalogItem)
        public readonly byEntityToken: BaseRepository<CatalogItem>,
      ) {}
    }

    const directMod = await Test.createTestingModule({
      providers: [
        ...RepositoryProvider(CatalogItem, LifecycleRawRepo, CustomItemRepo),
        DirectConsumer,
      ],
    }).compile();
    await directMod.init();
    const consumer = directMod.get(DirectConsumer);
    expect(consumer.byAbstract).toBe(consumer.byConcrete);
    expect(consumer.byEntityToken).toBe(consumer.byAbstract);
    expect(initCalls).toBe(1);
    await directMod.close();
    expect(destroyCalls).toBe(1);

    // 2. RepositoryProvider Mode B: mặc định dùng RAW_REPO_FACTORY (kể cả khi DB_REPO_DRIVER=orm), hoặc nhận driver tường minh
    const orm = await MikroORM.init({
      driver: PostgreSqlDriver,
      entities: [toEntitySchema(CatalogItem)],
      dbName: 'r3_fallback_probe',
      connect: false,
    });

    try {
      const rawFactory: RepoFactory = {
        create: (cls, cfg) => new RawRepository(pool, cls, cfg),
      };
      const ormFactory: RepoFactory = {
        create: (cls, cfg) => new OrmRepository(orm.em, cls, cfg),
      };

      process.env.DB_REPO_DRIVER = 'orm';
      const modDefaultRaw = await Test.createTestingModule({
        providers: [
          { provide: RAW_REPO_FACTORY, useValue: rawFactory },
          { provide: ORM_REPO_FACTORY, useValue: ormFactory },
          ...RepositoryProvider(CatalogItem),
        ],
      }).compile();
      expect(modDefaultRaw.get(repoToken(CatalogItem))).toBeInstanceOf(
        RawRepository,
      );
      await modDefaultRaw.close();

      const modExplicitOrm = await Test.createTestingModule({
        providers: [
          { provide: ORM_REPO_FACTORY, useValue: ormFactory },
          ...RepositoryProvider(CatalogItem, { driver: 'orm' }),
        ],
      }).compile();
      expect(modExplicitOrm.get(repoToken(CatalogItem))).toBeInstanceOf(
        OrmRepository,
      );
      await modExplicitOrm.close();

      await expect(
        Test.createTestingModule({
          providers: [...RepositoryProvider(CatalogItem, { driver: 'orm' })],
        }).compile(),
      ).rejects.toThrow(/ORM_REPO_FACTORY/);

      // 3. MonitoringController.ready kiểm tra DB_ORMS cho cả PostgreSQL và MongoDriver
      jest
        .spyOn(orm.em.getConnection(), 'execute')
        .mockResolvedValueOnce([{ '?column?': 1 }] as never)
        .mockRejectedValueOnce(new Error('orm down'));
      const monitor = new MonitoringController(undefined, undefined, [orm]);
      await expect(monitor.ready()).resolves.toMatchObject({
        status: 'ready',
        databases: { main: 'up' },
      });
      await expect(monitor.ready()).rejects.toMatchObject({
        status: 503,
        code: 'SERVICE_UNAVAILABLE',
      });

      const mongoOrm = await MikroORM.init({
        driver: MongoDriver,
        entities: [toEntitySchema(CatalogItem, { isMongo: true })],
        clientUrl: 'mongodb://localhost:27017/r3_monitor_mongo',
        connect: false,
      });
      try {
        const isConnectedSpy = jest
          .spyOn(mongoOrm.em.getConnection(), 'isConnected')
          .mockResolvedValueOnce(true)
          .mockResolvedValueOnce(false);
        const mongoMonitor = new MonitoringController(undefined, undefined, [
          mongoOrm,
        ]);
        await expect(mongoMonitor.ready()).resolves.toMatchObject({
          status: 'ready',
          databases: { main: 'up' },
        });
        await expect(mongoMonitor.ready()).rejects.toMatchObject({
          status: 503,
          code: 'SERVICE_UNAVAILABLE',
        });
        expect(isConnectedSpy).toHaveBeenCalledTimes(2);
      } finally {
        await mongoOrm.close(true);
      }
    } finally {
      await orm.close(true);
    }
  });

  it('QueryParser hỗ trợ ?fields=a,b -> opts.select, chặn trường hidden/lạ với 400 QUERY_FIELD_NOT_ALLOWED và chuyển tiếp qua BaseController', async () => {
    const parsed = parseQuery(
      { fields: 'id, sku, title, sku' },
      { entity: CatalogItem },
    );
    expect(parsed.select).toEqual(['id', 'sku', 'title']);

    const expectBadField = (fn: () => unknown) => {
      try {
        fn();
        throw new Error('Expected AppError');
      } catch (err) {
        expect(err).toMatchObject({ status: 400 });
      }
    };

    // Chặn trường @Field({ hidden: true }), trường không tồn tại & unsafe token
    expectBadField(() =>
      parseQuery({ fields: 'id,costSecret' }, { entity: CatalogItem }),
    );
    expectBadField(() =>
      parseQuery({ fields: 'id,nonExistent' }, { entity: CatalogItem }),
    );
    expectBadField(() =>
      parseQuery({ fields: '__proto__' }, { entity: CatalogItem }),
    );

    class CatalogService extends BaseService<CatalogItem> {}
    const svc = {
      repo: { idField: 'id', supportsSoftDelete: true },
      getPage: jest.fn().mockResolvedValue({
        data: [],
        total: 0,
        page: 1,
        limit: 10,
        totalPages: 0,
      }),
      getById: jest.fn().mockResolvedValue({ id: 'cat-1' }),
    } as unknown as CatalogService;

    const ctrlCfg: BaseControllerConfig<CatalogItem> = {
      entity: CatalogItem,
      softDelete: true,
    };
    const Ctrl = BaseController(ctrlCfg);
    const queryPipe = new RequestQueryPipe(ctrlCfg);
    const selectPipe = new SelectQueryPipe(ctrlCfg);
    const ctrl = new Ctrl(svc) as unknown as {
      getPage: (
        u: undefined,
        parsed: ParsedQueryInput<CatalogItem>,
      ) => Promise<unknown>;
      getById: (
        u: undefined,
        id: string,
        parsed: ParsedSelectInput<CatalogItem>,
      ) => Promise<unknown>;
    };

    await ctrl.getPage(undefined, queryPipe.transform({ fields: 'id,title' }));
    expect(svc.getPage).toHaveBeenCalledWith(
      {},
      expect.objectContaining({ select: ['id', 'title'] }),
    );

    await ctrl.getById(
      undefined,
      'cat-1',
      selectPipe.transform({ fields: 'id,sku' }),
    );
    expect(svc.getById).toHaveBeenCalledWith('cat-1', {
      withDeleted: false,
      select: ['id', 'sku'],
    });
  });

  it('xử lý đúng union nullable numeric/real, giữ trường JOIN trên JSON.stringify sau MikroORM.init, updateById deletedAt không ném 404 và loginOAuth không có avatar không ném EMPTY_UPDATE_FORBIDDEN', async () => {
    @EntityMeta({ table: 'r3_nullable_numbers', softDelete: true })
    class NullableMetric extends BaseEntity {
      @Field({ type: 'numeric', precision: 10, scale: 2, nullable: true })
      amount?: number | null;

      @Field({ type: 'real', nullable: true })
      score?: number | null;
    }

    const MetricDto = PickDto(NullableMetric, ['amount', 'score'] as const);
    const validDto = plainToInstance(MetricDto, { amount: 125.75, score: 4.5 });
    expect(await validate(validDto)).toHaveLength(0);
    const invalidDto = plainToInstance(MetricDto, {
      amount: 'not-a-number',
      score: 'bad',
    });
    expect((await validate(invalidDto)).length).toBeGreaterThan(0);

    const hydratedMetric = toEntity(
      { id: 'm-1', amount: '125.75', score: '4.5' },
      NullableMetric,
    );
    expect(hydratedMetric.amount).toBe(125.75);
    expect(hydratedMetric.score).toBe(4.5);

    const parsedMetricQuery = parseQuery(
      { 'filter[amount]': '99.5' },
      { entity: NullableMetric, query: { filterable: ['amount'] } },
    );
    expect(parsedMetricQuery.where).toEqual({ amount: 99.5 });

    const orm = await MikroORM.init({
      driver: PostgreSqlDriver,
      entities: [
        toEntitySchema(User),
        toEntitySchema(SessionEntity),
        toEntitySchema(CatalogItem),
        toEntitySchema(NullableMetric),
      ],
      dbName: 'r3_hardening_probe',
      connect: false,
    });

    try {
      const ddl = await orm.schema.getCreateSchemaSQL();
      expect(ddl).toContain('"amount" numeric(10,2) null');
      expect(ddl).toMatch(/"score"\s+real\s+null/);

      // Sau MikroORM.init, hydrateSessionWithUser không cấp phát __helper và JSON.stringify giữ nguyên sess.user
      const sess = toSession({
        id: 'sess-orm-1',
        created_at: '2026-12-16T00:00:00.000Z',
        updated_at: '2026-12-16T00:00:00.000Z',
        deleted_at: null,
        user_id: 'usr-1',
        refresh_token_hash: 'secret-refresh-hash',
        is_revoked: false,
        revoked_at: null,
        expires_at: '2026-12-23T00:00:00.000Z',
        ip_address: '127.0.0.1',
        user_agent: 'Jest',
        u_id: 'usr-1',
        u_email: 'u@example.com',
        u_role: Role.ADMIN,
        u_is_active: true,
        u_deleted_at: null,
        u_password: 'secret-password-hash',
      });
      expect(Object.prototype.hasOwnProperty.call(sess, '__helper')).toBe(
        false,
      );
      const serialized = JSON.parse(JSON.stringify(sess)) as Record<
        string,
        unknown
      >;
      expect(serialized).not.toHaveProperty('refreshTokenHash');
      expect(serialized.user).toMatchObject({
        id: 'usr-1',
        email: 'u@example.com',
        role: Role.ADMIN,
        isActive: true,
      });
      expect(serialized.user).not.toHaveProperty('password');

      // OrmRepository.updateById cập nhật deletedAt không bị 404 ở bước đọc lại sau nativeUpdate
      const executedSql: string[] = [];
      const deletedTimestamp = new Date('2026-12-16T05:00:00.000Z');
      const conn = orm.em.getConnection();
      jest.spyOn(conn, 'execute').mockImplementation((sql: unknown) => {
        const text = typeof sql === 'string' ? sql : String(sql);
        executedSql.push(text);
        if (text.trim().toLowerCase().startsWith('select')) {
          if (text.toLowerCase().includes('"deleted_at" is null')) {
            return Promise.resolve([] as never);
          }
          return Promise.resolve([
            {
              id: 'cat-del-1',
              sku: 'SKU-DEL',
              title: 'Đã xóa mềm qua updateById',
              stock: 1,
              rating: 5,
              price: '10.00',
              created_at: deletedTimestamp,
              updated_at: deletedTimestamp,
              deleted_at: deletedTimestamp,
            },
          ] as never);
        }
        return Promise.resolve({
          affectedRows: 1,
          rowCount: 1,
          rows: [{ id: 'cat-del-1' }],
        } as never);
      });

      const catalogOrmRepo = new OrmRepository(orm.em, CatalogItem);
      const softUpdated = await catalogOrmRepo.updateById('cat-del-1', {
        deletedAt: deletedTimestamp,
      });
      expect(softUpdated.id).toBe('cat-del-1');
      expect(softUpdated.deletedAt).toEqual(deletedTimestamp);
    } finally {
      await orm.close(true);
    }

    // loginOAuth & syncAvatar khi profile.avatar === undefined không ném 400 EMPTY_UPDATE_FORBIDDEN
    const existingOAuthUserRow = {
      id: 'oauth-u1',
      email: 'oauth@example.com',
      first_name: 'OAuth',
      last_name: 'User',
      password: null,
      avatar: 'https://cdn.example.com/old.png',
      role: Role.USER,
      provider: AuthProvider.GOOGLE,
      is_active: true,
      failed_login_attempts: 0,
      locked_until: null,
      created_at: new Date(),
      updated_at: new Date(),
      deleted_at: null,
    };
    const { pool, calls } = makeRecordingPool(() => ({
      rows: [existingOAuthUserRow],
      rowCount: 1,
    }));
    const userRepo = new UserRepository(pool);
    const userSvc = new UserService(userRepo, new ConfigService());

    const synced = await userSvc.syncAvatar('oauth-u1', undefined);
    expect(synced.id).toBe('oauth-u1');
    expect(calls.some((c) => c.sql.startsWith('UPDATE'))).toBe(false);

    const sessionSvc = {
      create: jest.fn().mockResolvedValue({
        session: { id: 'sess-oauth' },
        tokens: {
          accessToken: 'acc',
          refreshToken: 'ref',
          expiresIn: 900,
          tokenType: 'Bearer',
        },
      }),
    } as unknown as SessionService;
    const auditQueue = {
      dispatch: jest.fn(),
    } as unknown as AuditLogQueueService;
    const authSvc = new AuthService(userSvc, sessionSvc, auditQueue);

    const authRes = await authSvc.loginOAuth({
      providerId: 'google-123',
      email: 'OAuth@Example.com',
      firstName: 'OAuth',
      lastName: 'User',
      provider: AuthProvider.GOOGLE,
      avatar: undefined,
    });
    expect(authRes.accessToken).toBe('acc');
    expect(authRes.user.email).toBe('oauth@example.com');
  });
});
