import 'reflect-metadata';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { Injectable } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { EntitySchema, MikroORM, type EntityManager } from '@mikro-orm/core';
import { MongoDriver } from '@mikro-orm/mongodb';
import { PostgreSqlDriver } from '@mikro-orm/postgresql';
import configuration from '@/config/configuration';
import { Role } from '@/common/constants';
import { type BaseRecord, BaseEntity } from '@/common/entity/base.entity';
import { RawRepository } from '@/infra/repositories/postgres/raw.repository';
import {
  PG_POOL_LOGS,
  PG_POOL_MAIN,
  type PgPool,
  type PgQueryResult,
} from '@/infra/repositories/postgres/postgres.module';
import { deriveTable } from '@/infra/repositories/postgres/sql';
import { EntityMeta, Field } from '@/infra/dto/field.decorator';
import {
  AbstractRepository,
  type BaseRepository,
  entitiesOf,
  InjectRepo,
  isOrmEnabled,
  isRawEnabled,
  RepositoryProvider,
  repoToken,
  resolveRepoDriver,
  ORM_REPO_FACTORY,
  RAW_REPO_FACTORY,
  REPO_DRIVERS,
  type RepoFactory,
} from '@/infra/repositories/common/repository';
import { withScope } from '@/infra/repositories/common/helpers';
import { DatabaseModule } from '@/infra/repositories/database.module';
import {
  compileMikroFilter,
  toEntitySchema,
} from '@/infra/repositories/mikro-orm/entity-schema';
import { OrmRepository } from '@/infra/repositories/mikro-orm/orm.repository';
import { AuditLogsModule } from '@/modules/audit-logs/audit-logs.module';
import { AuditLog } from '@/modules/audit-logs/entities/audit-log.entity';
import { AuditLogService } from '@/modules/audit-logs/services/audit-log.service';
import { AuthModule } from '@/modules/auth/auth.module';
import { SessionEntity } from '@/modules/auth/entities/session.entity';
import { SessionRepository } from '@/modules/auth/repositories/session.repository';
import { SettingKey } from '@/modules/settings/dto/setting.dto';
import { Setting } from '@/modules/settings/entities/setting.entity';
import { SettingsModule } from '@/modules/settings/settings.module';
import { SettingService } from '@/modules/settings/services/setting.service';
import { User } from '@/modules/users/entities/user.entity';
import { UserRepository } from '@/modules/users/repositories/user.repository';
import { UserService } from '@/modules/users/services/user.service';
import { UsersModule } from '@/modules/users/users.module';

@EntityMeta({ table: 'dual_widgets', softDelete: true })
class DualWidget extends BaseEntity {
  @Field({ length: 120 })
  name!: string;

  @Field({ column: 'unit_price', type: 'number' })
  unitPrice!: number;

  @Field({ type: 'boolean', default: true })
  isActive = true;

  @Field({ type: 'jsonb', nullable: true })
  metadata?: Record<string, unknown> | null;

  @Field({ hidden: true, nullable: true })
  apiSecret?: string | null;

  @Field({ select: false, nullable: true })
  heavyNotes?: string | null;
}

@EntityMeta({ table: 'dual_audit_items', context: 'logs' })
class DualLogItem implements BaseRecord {
  id!: string;

  @Field({ primary: true, length: 64 })
  eventCode!: string;

  @Field({ length: 200 })
  message!: string;
}

abstract class DualWidgetRepository extends AbstractRepository<DualWidget> {
  abstract customTag(): string;
}

function makeMockPgPool(): PgPool {
  return {
    query: jest.fn(() =>
      Promise.resolve({ rows: [], rowCount: 0 } as PgQueryResult),
    ) as PgPool['query'],
    connect: jest.fn(),
    end: jest.fn().mockResolvedValue(undefined),
  };
}

function walkTsFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist') continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkTsFiles(full));
    else if (entry.isFile() && entry.name.endsWith('.ts')) out.push(full);
  }
  return out;
}

describe('Single-Choice Repository Architecture (raw | orm) & @EntityMeta Derivation', () => {
  const savedEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...savedEnv };
  });

  describe('1. resolveRepoDriver, RepositoryProvider (Mode A & Mode B) & fail-fast guards', () => {
    it('resolveRepoDriver hỗ trợ raw/orm và fail-fast khi không hợp lệ; RepositoryProvider fail-fast khi thiếu factory hoặc sai driver', async () => {
      delete process.env.DB_REPO_DRIVER;
      delete process.env.DB_RAW_ENABLED;
      delete process.env.DB_ORM_ENABLED;

      expect(resolveRepoDriver()).toBe(REPO_DRIVERS.RAW);
      expect(resolveRepoDriver(REPO_DRIVERS.ORM)).toBe(REPO_DRIVERS.ORM);
      expect(isRawEnabled()).toBe(true);
      expect(isOrmEnabled()).toBe(false);

      process.env.DB_REPO_DRIVER = 'orm';
      expect(resolveRepoDriver()).toBe(REPO_DRIVERS.ORM);
      expect(isOrmEnabled()).toBe(true);
      expect(isRawEnabled()).toBe(false);

      process.env.DB_REPO_DRIVER = 'prisma';
      expect(() => resolveRepoDriver()).toThrow(/DB_REPO_DRIVER|raw|orm/i);
      expect(() =>
        RepositoryProvider(DualWidget, { driver: 'prisma' as never }),
      ).toThrow(/RepoDriver|raw|orm/i);

      // Thiếu ORM_REPO_FACTORY khi chọn driver: 'orm' -> fail-fast nêu tên Entity lúc DI compile
      process.env.DB_REPO_DRIVER = 'raw';
      await expect(
        Test.createTestingModule({
          providers: [...RepositoryProvider(DualWidget, { driver: 'orm' })],
        }).compile(),
      ).rejects.toThrow(/DualWidget.*ORM_REPO_FACTORY/);
    });

    it('RepositoryProvider Mode A đăng ký một instance duy nhất cho AbstractToken, ConcreteClass và @InjectRepo(Entity)', async () => {
      let constructed = 0;

      @Injectable()
      class CustomWidgetRepo extends DualWidgetRepository {
        readonly entityClass = DualWidget;
        readonly idField = 'id' as const;
        readonly supportsSoftDelete = true;
        constructor() {
          super();
          constructed += 1;
        }
        customTag() {
          return 'single-choice-impl';
        }
        transactional<T>(fn: (tx: unknown) => Promise<T>): Promise<T> {
          return fn('tx');
        }
        raw<R = Record<string, unknown>>(): Promise<R[]> {
          return Promise.resolve([]);
        }
        protected fetchOne(): Promise<DualWidget | null> {
          return Promise.resolve(null);
        }
        getMany(): Promise<DualWidget[]> {
          return Promise.resolve([]);
        }
        getPage() {
          return Promise.resolve({
            data: [],
            total: 0,
            page: 1,
            limit: 10,
            totalPages: 0,
          });
        }
        getMap() {
          return Promise.resolve(new Map<string, DualWidget>());
        }
        count() {
          return Promise.resolve(0);
        }
        exists() {
          return Promise.resolve(false);
        }
        create() {
          return Promise.resolve(new DualWidget());
        }
        insertMany() {
          return Promise.resolve({ count: 0 });
        }
        upsertMany() {
          return Promise.resolve({ count: 0 });
        }
        updateOne() {
          return Promise.resolve(new DualWidget());
        }
        updateMany() {
          return Promise.resolve({ count: 0 });
        }
        deleteOne() {
          return Promise.resolve();
        }
        deleteMany() {
          return Promise.resolve({ count: 0 });
        }
        restore() {
          return Promise.resolve(new DualWidget());
        }
        async *streamKeyset(): AsyncGenerator<DualWidget[], void, unknown> {
          await Promise.resolve();
          yield [];
        }
      }

      @Injectable()
      class ConsumerService {
        constructor(
          public readonly byToken: DualWidgetRepository,
          public readonly byConcrete: CustomWidgetRepo,
          @InjectRepo(DualWidget)
          public readonly byInject: BaseRepository<DualWidget>,
        ) {}
      }

      const mod = await Test.createTestingModule({
        providers: [
          ...RepositoryProvider(
            DualWidget,
            CustomWidgetRepo,
            DualWidgetRepository,
          ),
          ConsumerService,
        ],
      }).compile();
      const consumer = mod.get(ConsumerService);
      expect(consumer.byToken.customTag()).toBe('single-choice-impl');
      expect(consumer.byConcrete).toBe(consumer.byToken);
      expect(consumer.byInject).toBe(consumer.byToken);
      expect(mod.get(repoToken(DualWidget))).toBe(consumer.byToken);
      expect(constructed).toBe(1);
      await mod.close();

      // Mode A không truyền AbstractToken: vẫn alias ConcreteClass và repoToken(Entity) về cùng 1 instance
      const modNoAbstract = await Test.createTestingModule({
        providers: [...RepositoryProvider(DualWidget, CustomWidgetRepo)],
      }).compile();
      expect(modNoAbstract.get(repoToken(DualWidget))).toBe(
        modNoAbstract.get(CustomWidgetRepo),
      );
      expect(constructed).toBe(2);
      await modNoAbstract.close();
    });
  });

  describe('2. Zero-custom-query module via RepositoryProvider(Entity) & Single-choice feature modules', () => {
    it('Mode B mặc định dùng RawRepository (kể cả khi DB_REPO_DRIVER=orm) và hỗ trợ chọn tường minh orm', async () => {
      const orm = await MikroORM.init({
        driver: PostgreSqlDriver,
        entities: [toEntitySchema(DualWidget)],
        dbName: 'dual_test',
        connect: false,
      });

      try {
        const mockPool = makeMockPgPool();
        const rawFactory: RepoFactory = {
          create: (entityClass, config) =>
            new RawRepository(mockPool, entityClass, config),
        };
        const ormFactory: RepoFactory = {
          create: (entityClass, config) =>
            new OrmRepository(orm.em, entityClass, config),
        };

        @Injectable()
        class ZeroCrudService {
          constructor(
            @InjectRepo(DualWidget)
            public readonly repo: BaseRepository<DualWidget>,
          ) {}
        }

        // Mặc định Mode B luôn chọn 'raw' dù DB_REPO_DRIVER='orm'
        process.env.DB_REPO_DRIVER = 'orm';
        const defaultRawMod = await Test.createTestingModule({
          providers: [
            { provide: RAW_REPO_FACTORY, useValue: rawFactory },
            { provide: ORM_REPO_FACTORY, useValue: ormFactory },
            ...RepositoryProvider(DualWidget),
            ZeroCrudService,
          ],
        }).compile();
        const rawSvc = defaultRawMod.get(ZeroCrudService);
        expect(rawSvc.repo).toBeInstanceOf(RawRepository);
        expect(rawSvc.repo.supportsSoftDelete).toBe(true);
        await defaultRawMod.close();

        // Chọn tường minh driver: 'orm' (hoạt động cả trên PG lẫn MongoDriver)
        const ormMod = await Test.createTestingModule({
          providers: [
            { provide: ORM_REPO_FACTORY, useValue: ormFactory },
            ...RepositoryProvider(DualWidget, { driver: 'orm' }),
            ZeroCrudService,
          ],
        }).compile();
        const ormSvc = ormMod.get(ZeroCrudService);
        expect(ormSvc.repo).toBeInstanceOf(OrmRepository);
        expect(ormSvc.repo.supportsSoftDelete).toBe(true);
        await ormMod.close();
      } finally {
        await orm.close(true);
      }
    });

    it('DatabaseModule.forRoot nạp đúng pool/module theo driver & enableRaw/enableOrm', () => {
      process.env.DB_REPO_DRIVER = 'raw';
      delete process.env.DB_ORM_ENABLED;
      const rawOnly = DatabaseModule.forRoot({
        driver: 'raw',
        enableOrm: false,
      });
      expect(rawOnly.imports).toHaveLength(1);

      const ormOnly = DatabaseModule.forRoot({
        driver: 'orm',
        enableRaw: false,
      });
      expect(ormOnly.imports).toHaveLength(1);

      const hybrid = DatabaseModule.forRoot({
        driver: 'orm',
        enableRaw: true,
        enableOrm: true,
      });
      expect(hybrid.imports).toHaveLength(2);
    });

    it('4 module (Users, Auth, Settings, AuditLogs) đăng ký single-choice repository bất chấp DB_REPO_DRIVER', async () => {
      process.env.DB_REPO_DRIVER = 'orm';
      delete process.env.REDIS_HOST;

      const mod = await Test.createTestingModule({
        imports: [
          ConfigModule.forRoot({
            isGlobal: true,
            ignoreEnvFile: true,
            load: [configuration],
          }),
          DatabaseModule.forRoot({ driver: 'raw' }),
          AuditLogsModule,
          UsersModule,
          AuthModule,
          SettingsModule,
        ],
      })
        .overrideProvider(PG_POOL_MAIN)
        .useValue(makeMockPgPool())
        .overrideProvider(PG_POOL_LOGS)
        .useValue(makeMockPgPool())
        .compile();

      expect(mod.get(UserRepository)).toBeInstanceOf(UserRepository);
      expect(mod.get(repoToken(User))).toBeInstanceOf(UserRepository);
      expect(mod.get(SessionRepository)).toBeInstanceOf(SessionRepository);
      expect(mod.get(repoToken(SessionEntity))).toBeInstanceOf(
        SessionRepository,
      );
      expect(
        mod.get<BaseRepository<Setting>>(repoToken(Setting)),
      ).toBeInstanceOf(RawRepository);
      expect(
        mod.get<BaseRepository<AuditLog>>(repoToken(AuditLog)),
      ).toBeInstanceOf(RawRepository);
      await mod.close();
    });
  });

  describe('3. @EntityMeta + @Field auto-derivation & toEntitySchema', () => {
    it('derivePgTableConfig & toEntitySchema sinh đúng metadata, custom idField, hidden, select:false và context registry', () => {
      expect(entitiesOf('main')).toContain(DualWidget);
      expect(entitiesOf('logs')).toContain(DualLogItem);

      const pgCfg = deriveTable(DualWidget);
      expect(pgCfg).toMatchObject({
        table: 'dual_widgets',
        idField: 'id',
        softDelete: true,
      });
      expect(pgCfg.columns).toMatchObject({
        name: { column: 'name', type: 'string' },
        unitPrice: { column: 'unit_price', type: 'number' },
        isActive: { column: 'is_active', type: 'boolean' },
        metadata: { column: 'metadata', type: 'json' },
        apiSecret: { column: 'api_secret', hidden: true },
        heavyNotes: { column: 'heavy_notes', select: false },
      });

      const logCfg = deriveTable(DualLogItem);
      expect(logCfg.idField).toBe('eventCode');
      expect(logCfg.softDelete).toBe(false);

      const widgetSchema = toEntitySchema(DualWidget);
      expect(widgetSchema).toBeInstanceOf(EntitySchema);
      const meta = widgetSchema.meta;
      expect(meta.tableName).toBe('dual_widgets');
      expect(meta.filters.softDelete).toMatchObject({
        cond: { deletedAt: null },
        default: true,
      });
      expect(meta.properties.unitPrice).toMatchObject({
        fieldNames: ['unit_price'],
        type: 'integer',
      });
      expect(meta.properties.apiSecret).toMatchObject({
        fieldNames: ['api_secret'],
        hidden: true,
      });

      const logSchema = toEntitySchema(DualLogItem);
      expect(logSchema.meta.tableName).toBe('dual_audit_items');
      expect(logSchema.meta.properties.eventCode).toMatchObject({
        fieldNames: ['event_code'],
        primary: true,
      });
    });

    it('subclass kế thừa BaseEntity với @Field({ primary: true }) và @EntityMeta({ softDelete: true, softDeleteColumn: "removed_at" }) suy luận nhất quán trên cả PG lẫn MikroORM', async () => {
      @EntityMeta({
        table: 'custom_pk_soft',
        softDelete: true,
        softDeleteColumn: 'removed_at',
      })
      class CustomPkSoftEntity extends BaseEntity {
        @Field({ primary: true, length: 32 })
        code!: string;

        @Field({ length: 80 })
        label!: string;
      }

      const pgCfg = deriveTable(CustomPkSoftEntity);
      expect(pgCfg.idField).toBe('code');
      expect(pgCfg.softDelete).toBe(true);
      expect(pgCfg.softDeleteColumn).toBe('removed_at');
      expect(pgCfg.columns.deletedAt).toMatchObject({ column: 'removed_at' });

      const ormSchema = toEntitySchema(CustomPkSoftEntity);
      expect(ormSchema.meta.tableName).toBe('custom_pk_soft');
      expect(ormSchema.meta.properties.id.primary).toBeFalsy();
      expect(ormSchema.meta.properties.code).toMatchObject({
        fieldNames: ['code'],
        primary: true,
      });
      expect(ormSchema.meta.properties.deletedAt).toMatchObject({
        fieldNames: ['removed_at'],
      });

      const mongoSchema = toEntitySchema(CustomPkSoftEntity, {
        isMongo: true,
      });
      expect(mongoSchema).not.toBe(ormSchema);
      expect(mongoSchema.meta.properties.code).toMatchObject({
        fieldNames: ['_id'],
        primary: true,
      });
      expect(mongoSchema.meta.properties.label).toMatchObject({
        fieldNames: ['label'],
      });
      expect(ormSchema.meta.properties.code.fieldNames).toEqual(['code']);

      const mongoOrm = await MikroORM.init({
        driver: MongoDriver,
        entities: [mongoSchema],
        clientUrl: 'mongodb://localhost:27017/dual_mongo_probe',
        connect: false,
      });
      await mongoOrm.close(true);
    });
  });

  describe('4. OrmRepository parity (fork, ALS tx, INVALID_TX_HANDLE, normalizeWrite, scope, softDelete, hidden, compileDollarPlaceholders)', () => {
    it('thực thi đầy đủ parity behaviors trên EntityManager của MikroORM', async () => {
      const orm = await MikroORM.init({
        driver: PostgreSqlDriver,
        entities: [toEntitySchema(DualWidget)],
        dbName: 'dual_parity_test',
        connect: false,
      });

      try {
        const executedRaw: Array<{ sql: string; params: unknown[] }> = [];
        const findOneCalls: Array<{ where: unknown; opts: unknown }> = [];
        const findCalls: Array<{ where: unknown; opts: unknown }> = [];
        const nativeUpdateCalls: Array<{ where: unknown; data: unknown }> = [];
        const nativeDeleteCalls: Array<{ where: unknown }> = [];
        let forkCount = 0;

        const makeMockFork = () => {
          const forked = orm.em.fork({ clear: true });
          const conn = forked.getConnection();
          jest
            .spyOn(conn, 'execute')
            .mockImplementation((sql: unknown, params: unknown[] = []) => {
              executedRaw.push({
                sql: typeof sql === 'string' ? sql : '',
                params: [...params],
              });
              return Promise.resolve([{ total: 7 }] as never);
            });
          jest
            .spyOn(forked, 'findOne')
            .mockImplementation((_e, where, opts) => {
              findOneCalls.push({ where, opts });
              return Promise.resolve({
                id: 'w-1',
                name: 'Widget',
                unitPrice: 100,
                isActive: true,
                apiSecret: 'super-secret',
              } as never);
            });
          jest.spyOn(forked, 'find').mockImplementation((_e, where, opts) => {
            findCalls.push({ where, opts });
            return Promise.resolve([
              {
                id: 'w-1',
                name: 'Widget 1',
                unitPrice: 100,
                isActive: true,
                apiSecret: 'secret-1',
              },
              {
                id: 'w-2',
                name: 'Widget 2',
                unitPrice: 200,
                isActive: true,
                apiSecret: 'secret-2',
              },
            ] as never);
          });
          jest.spyOn(forked, 'count').mockResolvedValue(2);
          jest
            .spyOn(forked, 'nativeUpdate')
            .mockImplementation((_e, where, data) => {
              nativeUpdateCalls.push({ where, data });
              return Promise.resolve(1);
            });
          jest.spyOn(forked, 'nativeDelete').mockImplementation((_e, where) => {
            nativeDeleteCalls.push({ where });
            return Promise.resolve(1);
          });
          jest.spyOn(forked, 'persist').mockReturnValue(forked);
          jest.spyOn(forked, 'flush').mockResolvedValue(undefined);
          jest
            .spyOn(forked, 'transactional')
            .mockImplementation((cb: (txEm: typeof forked) => unknown) =>
              Promise.resolve(cb(forked)),
            );
          return forked;
        };

        const activeFork = makeMockFork();
        jest.spyOn(orm.em, 'fork').mockImplementation(() => {
          forkCount += 1;
          return activeFork;
        });

        class NormalizedWidgetOrmRepo extends OrmRepository<DualWidget> {
          constructor(em: EntityManager) {
            super(em, DualWidget);
          }
          protected normalizeWrite(
            data: Record<string, unknown>,
            mode: 'create' | 'update',
          ): Record<string, unknown> {
            void mode;
            if (typeof data.name !== 'string') return data;
            return { ...data, name: data.name.trim() };
          }
        }

        const repo = new NormalizedWidgetOrmRepo(orm.em);
        expect(repo.idField).toBe('id');
        expect(repo.supportsSoftDelete).toBe(true);

        // Non-tx reads fork cleanly & apply attachHiddenFields on both lean and non-lean
        const nonLean = await repo.getOne(
          { name: 'Widget' },
          { scope: { isActive: true }, nullable: true },
        );
        expect(forkCount).toBeGreaterThanOrEqual(1);
        expect(nonLean?.apiSecret).toBe('super-secret');
        expect(JSON.parse(JSON.stringify(nonLean))).not.toHaveProperty(
          'apiSecret',
        );
        expect(findOneCalls[0]!.where).toMatchObject({
          deletedAt: null,
        });

        const leanHit = await repo.getOne(
          { id: 'w-1' },
          { lean: true, nullable: true },
        );
        expect(leanHit?.apiSecret).toBe('super-secret');
        expect(JSON.parse(JSON.stringify(leanHit))).not.toHaveProperty(
          'apiSecret',
        );

        // INVALID_TX_HANDLE khi truyền nhầm PgClient hoặc object lạ
        await expect(
          repo.getOne(
            { id: 'w-1' },
            { nullable: true, tx: { query: jest.fn(), release: jest.fn() } },
          ),
        ).rejects.toMatchObject({ status: 400, code: 'INVALID_TX_HANDLE' });

        // OrmRepository.getById không được rò rỉ config.populate.getOne khi populate.getById không khai báo
        const populateRepo = new OrmRepository(orm.em, DualWidget, {
          populate: { getOne: ['metadata'] },
        });
        findOneCalls.length = 0;
        await populateRepo.getById('w-1');
        expect(
          (findOneCalls[0]!.opts as { populate?: unknown }).populate,
        ).toBeUndefined();
        await populateRepo.getOne({ id: 'w-1' });
        expect(
          (findOneCalls[1]!.opts as { populate?: unknown }).populate,
        ).toEqual(['metadata']);

        // requireFilter chặn filter rỗng trên mọi đường ghi
        await expect(repo.updateMany({}, { name: 'X' })).rejects.toMatchObject({
          status: 400,
          code: 'EMPTY_FILTER_FORBIDDEN',
        });
        await expect(repo.deleteMany({})).rejects.toMatchObject({
          status: 400,
          code: 'EMPTY_FILTER_FORBIDDEN',
        });

        // normalizeWrite + updateOne + deleteMany (soft vs hard)
        await repo.updateMany({ isActive: true }, { name: '  Trimmed  ' });
        expect(nativeUpdateCalls[0]!.data).toMatchObject({ name: 'Trimmed' });
        expect(nativeUpdateCalls[0]!.where).toMatchObject({ deletedAt: null });

        await repo.deleteMany({ isActive: false }, { hard: true });
        expect(nativeDeleteCalls).toHaveLength(1);

        // $in: [], $or: [], null in $in/$nin không crash và biên dịch đúng filter
        await repo.getMany({
          id: { $in: [] },
          heavyNotes: { $in: ['A', null] },
          apiSecret: { $nin: ['x', null] },
          $or: [],
        });
        expect(findCalls.length).toBeGreaterThanOrEqual(1);

        // getPage({ withTotal: false }) bỏ COUNT(*) và lấy đúng limit bản ghi
        const page = await repo.getPage(
          {},
          { page: 1, limit: 1, withTotal: false },
        );
        expect(page.total).toBe(-1);
        expect(page.totalPages).toBe(-1);
        expect(page.data).toHaveLength(1);
        expect(
          (findCalls[findCalls.length - 1]!.opts as { limit?: number }).limit,
        ).toBe(1);

        // getMap tự gộp keyField khi có select
        const map = await repo.getMap('name', {}, { select: ['unitPrice'] });
        expect(map.get('Widget 1')?.unitPrice).toBe(100);

        // raw() biên dịch $1..$n sang ? qua compileDollarPlaceholders
        const rawRows = await repo.raw<{ total: number }>(
          'SELECT COUNT(*)::int AS total FROM dual_widgets WHERE unit_price > $2 AND name = $1',
          ['A', 50],
        );
        expect(rawRows).toEqual([{ total: 7 }]);
        expect(executedRaw[0]).toEqual({
          sql: 'SELECT COUNT(*)::int AS total FROM dual_widgets WHERE unit_price > ? AND name = ?',
          params: [50, 'A'],
        });

        // AsyncLocalStorage transactional() lan truyền txEm xuống nested calls và streamKeyset()
        const forksBeforeTx = forkCount;
        await repo.transactional(async () => {
          const forksAtTxStart = forkCount;
          await repo.getOne({ id: 'w-inside' }, { nullable: true });
          await repo.transactional(async () => {
            await repo.count({ isActive: true });
          });
          const stream = repo.streamKeyset(
            { isActive: true },
            { batchSize: 10 },
          );
          await stream.next();
          expect(forkCount).toBe(forksAtTxStart);
        });
        expect(forkCount - forksBeforeTx).toBe(1);

        // withScope({ $or: [] }, scope) giữ nguyên { $or: [] } không bị nới thành toàn bộ scope
        const scopedEmptyOr = withScope<DualWidget>(
          { $or: [] },
          { isActive: true },
        );
        expect(scopedEmptyOr).toEqual({
          $and: [{ $or: [] }, { isActive: true }],
        });
        expect(
          compileMikroFilter(scopedEmptyOr, {
            idField: 'id',
            jsonFields: new Set(),
          }),
        ).toEqual({
          $and: [{ id: { $in: [] } }, { isActive: true }],
        });
      } finally {
        await orm.close(true);
      }
    });

    it('4 module ORM repositories (User, Session, Setting, AuditLog) giữ nguyên parity nghiệp vụ và isolation', async () => {
      const orm = await MikroORM.init({
        driver: PostgreSqlDriver,
        entities: [
          toEntitySchema(User),
          toEntitySchema(SessionEntity),
          toEntitySchema(Setting),
          toEntitySchema(AuditLog),
        ],
        dbName: 'module_orm_parity',
        connect: false,
      });

      try {
        const origFork = orm.em.fork.bind(orm.em);
        const makeFork = () => {
          const forked = origFork({ clear: true });
          jest
            .spyOn(forked, 'transactional')
            .mockImplementation((cb: (txEm: typeof forked) => unknown) =>
              Promise.resolve(cb(forked)),
            );
          return forked;
        };

        // 1. UserRepository + OrmRepository<User>: normalizeWrite, failLogin, resetLogin
        const userFork = makeFork();
        const userEntity = Object.assign(new User(), {
          id: 'u-1',
          email: 'mixed@example.com',
          failedLoginAttempts: 0,
          lockedUntil: null,
        });
        jest.spyOn(userFork, 'create').mockReturnValue(userEntity);
        jest.spyOn(userFork, 'persist').mockReturnValue(userFork);
        jest.spyOn(userFork, 'flush').mockResolvedValue(undefined);
        jest.spyOn(userFork, 'nativeUpdate').mockResolvedValue(1);
        jest.spyOn(userFork, 'findOne').mockResolvedValue(userEntity);
        jest.spyOn(orm.em, 'fork').mockReturnValue(userFork);

        const userOrmRepo = new OrmRepository(orm.em, User);
        const createdUser = await userOrmRepo.create({
          email: 'mixed@example.com',
          firstName: 'An',
          lastName: 'Le',
        });
        expect(createdUser).toBe(userEntity);

        const userSqlCalls: Array<{ sql: string; params: readonly unknown[] }> =
          [];
        const userSqlPool: PgPool = {
          query: ((sql: string, params: readonly unknown[] = []) => {
            userSqlCalls.push({ sql, params });
            return Promise.resolve({
              rows: [
                {
                  id: 'u-1',
                  email: 'mixed@example.com',
                  failed_login_attempts: 0,
                  locked_until: null,
                },
              ],
              rowCount: 1,
            });
          }) as PgPool['query'],
          connect: jest.fn(),
          end: jest.fn().mockResolvedValue(undefined),
        };
        const userSqlRepo = new UserRepository(userSqlPool);
        await userSqlRepo.create({
          email: '  Mixed@Example.COM  ',
          firstName: 'An',
          lastName: 'Le',
        });
        expect(userSqlCalls[0]!.params).toContain('mixed@example.com');

        const lockUntil = new Date('2026-12-16T12:00:00Z');
        await userSqlRepo.failLogin('u-1', 5, lockUntil);
        expect(userSqlCalls[1]!.sql).toContain('failed_login_attempts');
        expect(userSqlCalls[1]!.params).toEqual([5, lockUntil, 'u-1']);

        const userSvc = new UserService(userSqlRepo, {
          get: jest.fn().mockReturnValue({ bcryptRounds: 4 }),
        } as never);
        const resetUser = await userSvc.resetLogin('u-1');
        expect(resetUser.failedLoginAttempts).toBe(0);

        // 2. SessionRepository: getWithUser/getByHash (ẩn refreshTokenHash, trả null khi rỗng) & rotate
        const now = new Date('2026-12-16T00:00:00Z');
        const sessJoinRow = {
          id: 's-1',
          created_at: now,
          updated_at: now,
          deleted_at: null,
          user_id: 'u-1',
          refresh_token_hash: 'secret-refresh-hash',
          is_revoked: false,
          revoked_at: null,
          expires_at: new Date('2026-12-23T00:00:00Z'),
          ip_address: '127.0.0.1',
          user_agent: 'jest',
          u_id: 'u-1',
          u_email: 'u@example.com',
          u_role: Role.USER,
          u_is_active: true,
          u_deleted_at: null,
        };
        const sessPool: PgPool = {
          query: jest
            .fn()
            .mockResolvedValueOnce({ rows: [sessJoinRow], rowCount: 1 })
            .mockResolvedValueOnce({ rows: [], rowCount: 0 })
            .mockResolvedValueOnce({ rows: [sessJoinRow], rowCount: 1 })
            .mockResolvedValueOnce({ rows: [], rowCount: 1 })
            .mockResolvedValueOnce({
              rows: [],
              rowCount: 0,
            }) as unknown as PgPool['query'],
          connect: jest.fn(),
          end: jest.fn().mockResolvedValue(undefined),
        };

        const sessSqlRepo = new SessionRepository(sessPool);
        const byId = await sessSqlRepo.getWithUser('s-1');
        expect(byId?.user.email).toBe('u@example.com');
        expect(byId?.refreshTokenHash).toBe('secret-refresh-hash');
        expect(JSON.parse(JSON.stringify(byId))).not.toHaveProperty(
          'refreshTokenHash',
        );
        await expect(sessSqlRepo.getWithUser('missing')).resolves.toBeNull();
        const byToken = await sessSqlRepo.getByHash('secret-refresh-hash');
        expect(byToken?.id).toBe('s-1');

        await expect(
          sessSqlRepo.rotate({
            sessionId: 's-1',
            currentHash: 'h1',
            nextHash: 'h2',
            expiresAt: new Date('2026-12-24T00:00:00Z'),
          }),
        ).resolves.toBe(true);
        await expect(
          sessSqlRepo.rotate({
            sessionId: 's-1',
            currentHash: 'stale',
            nextHash: 'h3',
            expiresAt: new Date('2026-12-24T00:00:00Z'),
          }),
        ).resolves.toBe(false);

        // 3. SettingService + OrmRepository<Setting>: set() thực thi upsertMany + getOne trong transactional()
        const setFork = makeFork();
        const settingEnt = Object.assign(new Setting(), {
          id: 'st-1',
          key: SettingKey.GENERAL_INFO,
          value: { appName: 'QLDT' },
        });
        const setUpsert = jest
          .spyOn(setFork, 'upsertMany')
          .mockResolvedValue([] as never);
        const setFindOne = jest
          .spyOn(setFork, 'findOne')
          .mockResolvedValue(settingEnt);
        jest.spyOn(orm.em, 'fork').mockReturnValue(setFork);

        const setOrmRepo = new OrmRepository(orm.em, Setting);
        const settingSvc = new SettingService(setOrmRepo);
        const upserted = await settingSvc.set(SettingKey.GENERAL_INFO, {
          appName: 'QLDT',
        });
        expect(upserted.value).toEqual({ appName: 'QLDT' });
        expect(setUpsert).toHaveBeenCalledTimes(1);
        expect(setFindOne).toHaveBeenCalledWith(
          Setting,
          { key: SettingKey.GENERAL_INFO, deletedAt: null },
          expect.any(Object),
        );

        // 4. AuditLogService + OrmRepository<AuditLog>: log, logMany, cleanup với { detached: true } tách biệt khỏi ambient tx
        const ambientFork = makeFork();
        const detachedFork = makeFork();
        const auditEnt = Object.assign(new AuditLog(), {
          id: 'al-1',
          action: 'LOGIN',
        });
        jest.spyOn(detachedFork, 'create').mockReturnValue(auditEnt);
        jest.spyOn(detachedFork, 'persist').mockReturnValue(detachedFork);
        jest.spyOn(detachedFork, 'flush').mockResolvedValue(undefined);
        const detachedInsertMany = jest
          .spyOn(detachedFork, 'insertMany')
          .mockResolvedValue([] as never);
        const detachedDelete = jest
          .spyOn(detachedFork, 'nativeDelete')
          .mockResolvedValue(4);
        const ambientCreate = jest.spyOn(ambientFork, 'create');

        const forkSpy = jest
          .spyOn(orm.em, 'fork')
          .mockImplementation(() => detachedFork);

        const auditOrmRepo = new OrmRepository(orm.em, AuditLog);
        const auditSvc = new AuditLogService(auditOrmRepo);
        await auditOrmRepo.transactional(async () => {
          forkSpy.mockReturnValue(detachedFork);
          await auditSvc.log({ action: 'LOGIN' });
          await auditSvc.logMany([{ action: 'LOGOUT' }]);
          const purged = await auditSvc.cleanup(90);
          expect(purged).toBe(4);
        }, ambientFork);

        expect(ambientCreate).not.toHaveBeenCalled();
        expect(detachedInsertMany).toHaveBeenCalledTimes(1);
        expect(detachedDelete).toHaveBeenCalledWith(
          AuditLog,
          { createdAt: { $lt: expect.any(Date) as unknown as Date } },
          expect.any(Object),
        );
      } finally {
        await orm.close(true);
      }
    });
  });

  describe('5. Architectural separation invariant (0 ORM in raw/common/entities; 0 pg in orm; single-choice modules)', () => {
    it('src/infra/repositories/postgres/**, src/common/**, entities và *-sql.repository.ts có 0 ORM import; mikro-orm/** có 0 pg import; không còn *-raw/*-orm hay repositories/mongo', () => {
      const root = process.cwd();
      expect(existsSync(join(root, 'src/infra/repositories/mongo'))).toBe(
        false,
      );
      const ormImportRe =
        /(?:from\s+|import\s+|import\(\s*|require\(\s*)['"](?:@mikro-orm\/|typeorm|prisma|@prisma\/|sequelize|mongoose|knex|@\/infra\/repositories\/mikro-orm\/|(?:\.\.\/)+(?:infra\/)?(?:repositories\/)?mikro-orm\/)/;
      const pgImportRe =
        /(?:from\s+|import\s+|import\(\s*|require\(\s*)['"](?:pg(?:\/|['"])|@\/infra\/repositories\/postgres\/|(?:\.\.\/)+(?:infra\/)?(?:repositories\/)?postgres\/)/;

      expect(
        'import { RawRepository } from "../../repositories/postgres/raw.repository";',
      ).toMatch(pgImportRe);
      expect(
        'import { OrmRepository } from "../mikro-orm/orm.repository";',
      ).toMatch(ormImportRe);

      const moduleFiles = walkTsFiles(join(root, 'src/modules'));
      const legacyDupRepos = moduleFiles.filter(
        (f) =>
          f.endsWith('-raw.repository.ts') || f.endsWith('-orm.repository.ts'),
      );
      expect(legacyDupRepos).toEqual([]);

      const ormFreeFiles = [
        ...walkTsFiles(join(root, 'src/infra/repositories/postgres')),
        ...walkTsFiles(join(root, 'src/common')),
        ...walkTsFiles(join(root, 'src/infra/repositories/common')),
        ...moduleFiles.filter(
          (f) =>
            f.endsWith('.entity.ts') ||
            f.endsWith('-sql.repository.ts') ||
            f.endsWith('-mongo.repository.ts') ||
            f.endsWith('.repository.ts'),
        ),
      ];
      expect(ormFreeFiles.length).toBeGreaterThan(10);
      for (const file of ormFreeFiles) {
        expect(readFileSync(file, 'utf8')).not.toMatch(ormImportRe);
      }

      const ormLayerFiles = [
        ...walkTsFiles(join(root, 'src/infra/repositories/mikro-orm')),
      ];
      for (const file of ormLayerFiles) {
        expect(readFileSync(file, 'utf8')).not.toMatch(pgImportRe);
      }
    });
  });
});
