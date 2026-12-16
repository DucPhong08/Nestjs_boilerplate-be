import 'reflect-metadata';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { instanceToPlain } from 'class-transformer';
import { Role } from '@/common/constants';
import type { BaseRecord } from '@/common/entity/base.entity';
import { AppError } from '@/common/errors/app.error';
import type { AuthUser } from '@/common/interfaces/auth-user';
import { BaseController } from '@/infra/controllers/base.controller';
import { EntityMeta, Field } from '@/infra/dto/field.decorator';
import {
  applyScope,
  canViewDeleted,
  type ParsedQueryInput,
  type ParsedSelectInput,
  parseQueryInput,
  RequestQueryPipe,
} from '@/infra/query/query.pipe';
import { pageSort } from '@/infra/repositories/common/helpers';
import {
  AbstractRepository,
  assertFound,
  type BaseRepository,
  type BulkResult,
  DB_CONTEXT_NAMES,
  DB_CONTEXTS,
  ORM_CONTEXT_NAMES,
  type PageResult,
  type QueryOptions,
  type TxHandle,
  type WhereFilter,
} from '@/infra/repositories/common/repository';
// eslint-disable-next-line no-restricted-imports -- Bao phủ OrmRepository trong bộ test chuẩn hóa nền tảng
import { OrmRepository } from '@/infra/repositories/mikro-orm/orm.repository';
import type {
  PgClient,
  PgPool,
  PgQueryResult,
} from '@/infra/repositories/postgres/postgres.module';
import { RawRepository } from '@/infra/repositories/postgres/raw.repository';
import {
  compilePageSql,
  tableConfig,
  toPgTable,
} from '@/infra/repositories/postgres/sql';
import { BaseService } from '@/infra/services/base.service';
import { SettingValuePipe } from '@/modules/settings/controllers/setting.controller';
import { SettingKey } from '@/modules/settings/dto/setting.dto';

@EntityMeta({ table: 'norm_articles', softDelete: true })
class ArticleFixture implements BaseRecord {
  @Field({ primary: true })
  id!: string;

  @Field({ length: 120 })
  name!: string;

  @Field({ hidden: true, nullable: true })
  secretToken?: string | null;

  @Field({ type: 'timestamptz' })
  createdAt?: Date;

  @Field({ type: 'timestamptz' })
  updatedAt?: Date;

  @Field({ type: 'timestamptz', nullable: true })
  deletedAt?: Date | null;
}

@EntityMeta({ table: 'norm_semesters', timestamps: false })
class SemesterFixture implements BaseRecord {
  @Field({ primary: true, length: 32 })
  code!: string;

  id!: string;

  @Field({ length: 150 })
  name!: string;

  @Field({ type: 'boolean', default: true })
  isActive = true;
}

class CustomService<E extends BaseRecord> extends BaseService<E> {
  constructor(repo: BaseRepository<E>, notFoundCode?: string) {
    super(repo, notFoundCode ? { notFoundCode } : undefined);
  }
}

function makePgPool(
  handler: (sql: string, params: unknown[]) => PgQueryResult,
) {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  const queryFn = jest.fn(
    (sql: string, params: unknown[] = []): Promise<PgQueryResult> => {
      calls.push({ sql, params: [...params] });
      return Promise.resolve(handler(sql, params));
    },
  );
  const client: PgClient & { release: jest.Mock } = {
    query: queryFn as unknown as PgClient['query'],
    release: jest.fn(),
  };
  const pool: PgPool = {
    query: queryFn as unknown as PgPool['query'],
    connect: jest.fn(() => Promise.resolve(client)),
    end: jest.fn(() => Promise.resolve()),
  };
  return { pool, client, calls };
}

function makeFakeEm() {
  const findOneCalls: Array<{ where: unknown; opts: unknown }> = [];
  const findCalls: Array<{ where: unknown; opts: unknown }> = [];
  const findAndCountCalls: Array<{ where: unknown; opts: unknown }> = [];

  let findOneResult: unknown = null;
  let findResult: unknown[] = [];
  let findAndCountResult: [unknown[], number] = [[], 0];

  const em = {
    getPlatform: () => ({
      usesDifferentSerializedPrimaryKey: () => false,
    }),
    getConnection: () => ({
      execute: jest.fn(() => Promise.resolve([])),
    }),
    getTransactionContext: () => undefined,
    transactional: jest.fn(
      <T>(fn: (txEm: unknown) => Promise<T>): Promise<T> => fn(em),
    ),
    fork: jest.fn(),
    findOne: jest.fn((_e: unknown, where: unknown, opts: unknown) => {
      findOneCalls.push({ where, opts });
      return Promise.resolve(findOneResult);
    }),
    find: jest.fn((_e: unknown, where: unknown, opts: unknown) => {
      findCalls.push({ where, opts });
      return Promise.resolve(findResult);
    }),
    findAndCount: jest.fn((_e: unknown, where: unknown, opts: unknown) => {
      findAndCountCalls.push({ where, opts });
      return Promise.resolve(findAndCountResult);
    }),
  };
  em.fork.mockImplementation(() => em);

  return {
    em: em as unknown as ConstructorParameters<typeof OrmRepository>[0],
    findOneCalls,
    findCalls,
    findAndCountCalls,
    setFindOneResult(val: unknown) {
      findOneResult = val;
    },
    setFindResult(rows: unknown[]) {
      findResult = rows;
    },
    setFindAndCountResult(rows: unknown[], total: number) {
      findAndCountResult = [rows, total];
    },
  };
}

class ProbeAbstractRepo extends AbstractRepository<ArticleFixture> {
  readonly entityClass = ArticleFixture;
  readonly idField = 'id' as const;
  readonly supportsSoftDelete = true;

  public nextRow: ArticleFixture | null = null;
  public fetchCalls: Array<{
    where: WhereFilter<ArticleFixture>;
    opts?: QueryOptions<ArticleFixture>;
    method?: 'getOne' | 'getById';
  }> = [];

  protected fetchOne(
    where: WhereFilter<ArticleFixture>,
    opts?: QueryOptions<ArticleFixture>,
    method?: 'getOne' | 'getById',
  ): Promise<ArticleFixture | null> {
    this.fetchCalls.push({ where, opts, method });
    return Promise.resolve(this.nextRow);
  }

  transactional<T>(fn: (tx: TxHandle) => Promise<T>): Promise<T> {
    return fn({});
  }
  raw<R = Record<string, unknown>>(): Promise<R[]> {
    return Promise.resolve([]);
  }
  getMany(): Promise<ArticleFixture[]> {
    return Promise.resolve([]);
  }
  getPage(): Promise<PageResult<ArticleFixture>> {
    return Promise.resolve({
      data: [],
      total: 0,
      page: 1,
      limit: 10,
      totalPages: 0,
    });
  }
  getMap(): Promise<Map<string, ArticleFixture>> {
    return Promise.resolve(new Map<string, ArticleFixture>());
  }
  count(): Promise<number> {
    return Promise.resolve(0);
  }
  exists(): Promise<boolean> {
    return Promise.resolve(false);
  }
  create(): Promise<ArticleFixture> {
    throw new Error('not implemented');
  }
  insertMany(): Promise<BulkResult> {
    return Promise.resolve({ count: 0 });
  }
  upsertMany(): Promise<BulkResult> {
    return Promise.resolve({ count: 0 });
  }
  updateOne(): Promise<ArticleFixture> {
    throw new Error('not implemented');
  }
  updateMany(): Promise<BulkResult> {
    return Promise.resolve({ count: 0 });
  }
  deleteOne(): Promise<void> {
    return Promise.resolve();
  }
  deleteMany(): Promise<BulkResult> {
    return Promise.resolve({ count: 0 });
  }
  restore(): Promise<ArticleFixture> {
    throw new Error('not implemented');
  }
  async *streamKeyset(): AsyncGenerator<ArticleFixture[], void, unknown> {
    await Promise.resolve();
    yield [];
  }
}

describe('Platform Normalization (M1)', () => {
  describe('1. pageSort & hành vi dùng chung Postgres / MikroORM', () => {
    it('giữ nguyên sort rỗng {} và sort đã truyền, chỉ điền mặc định khi sort === undefined', () => {
      const emptySort = {};
      expect(pageSort<ArticleFixture>(emptySort, 'id', true)).toBe(emptySort);
      expect(pageSort<ArticleFixture>(emptySort, 'id', true)).toEqual({});

      const customSort = { name: 'asc' as const, id: 'desc' as const };
      expect(pageSort<ArticleFixture>(customSort, 'id', true)).toEqual({
        name: 'asc',
        id: 'desc',
      });
      expect(
        Object.keys(pageSort<ArticleFixture>(customSort, 'id', true)),
      ).toEqual(['name', 'id']);

      expect(pageSort<ArticleFixture>(undefined, 'id', true)).toEqual({
        createdAt: 'desc',
        id: 'asc',
      });
      expect(pageSort<SemesterFixture>(undefined, 'code', true)).toEqual({
        createdAt: 'desc',
        code: 'asc',
      });
      expect(pageSort<ArticleFixture>(undefined, 'id', false)).toEqual({
        id: 'asc',
      });
      expect(pageSort<SemesterFixture>(undefined, 'code', false)).toEqual({
        code: 'asc',
      });
    });

    it('compilePageSql và RawRepository.getPage áp dụng pageSort, withTotal=false và tập rỗng đồng nhất', async () => {
      const articleTable = toPgTable(
        tableConfig(ArticleFixture),
        ArticleFixture,
      );
      const semesterTable = toPgTable(
        tableConfig(SemesterFixture),
        SemesterFixture,
      );

      const defaultArticleSql = compilePageSql({
        table: articleTable,
        where: {},
        opts: undefined,
        fetchLimit: 10,
        offset: 0,
      });
      expect(defaultArticleSql.sql).toContain(
        'ORDER BY "created_at" DESC, "id" ASC',
      );

      const defaultSemesterSql = compilePageSql({
        table: semesterTable,
        where: {},
        opts: undefined,
        fetchLimit: 10,
        offset: 0,
      });
      expect(defaultSemesterSql.sql).toContain('ORDER BY "code" ASC');
      expect(defaultSemesterSql.sql).not.toContain('created_at');

      const emptySortSql = compilePageSql({
        table: articleTable,
        where: {},
        opts: { sort: {} },
        fetchLimit: 10,
        offset: 0,
      });
      expect(emptySortSql.sql).not.toContain('ORDER BY');

      const explicitSortSql = compilePageSql({
        table: articleTable,
        where: {},
        opts: { sort: { name: 'asc' } },
        fetchLimit: 5,
        offset: 5,
      });
      expect(explicitSortSql.sql).toContain('ORDER BY "name" ASC');

      const noTotalPg = makePgPool(() => ({
        rows: [{ id: 'a1', name: 'One' }],
        rowCount: 1,
      }));
      const rawArticleRepo = new RawRepository(noTotalPg.pool, ArticleFixture);
      const noTotalPage = await rawArticleRepo.getPage(
        {},
        { page: 2, limit: 5, withTotal: false },
      );
      expect(noTotalPage).toEqual({
        data: [expect.objectContaining({ id: 'a1', name: 'One' })],
        total: -1,
        page: 2,
        limit: 5,
        totalPages: -1,
      });
      expect(noTotalPg.calls).toHaveLength(1);
      expect(noTotalPg.calls[0]?.sql).not.toContain('COUNT(*)');

      const emptyCountPg = makePgPool((sql) =>
        sql.includes('COUNT(*)')
          ? { rows: [{ total: '0' }], rowCount: 1 }
          : { rows: [], rowCount: 0 },
      );
      const emptyRepo = new RawRepository(emptyCountPg.pool, SemesterFixture);
      const emptyPage = await emptyRepo.getPage({}, { page: 1, limit: 10 });
      expect(emptyPage).toEqual({
        data: [],
        total: 0,
        page: 1,
        limit: 10,
        totalPages: 0,
      });
      expect(emptyCountPg.calls).toHaveLength(2);
    });

    it('OrmRepository.getPage áp dụng cùng pageSort, giữ sort={}, withTotal=false và tập rỗng', async () => {
      const fakeArticleEm = makeFakeEm();
      const ormArticle = new OrmRepository(fakeArticleEm.em, ArticleFixture);

      fakeArticleEm.setFindAndCountResult([], 0);
      const emptyRes = await ormArticle.getPage();
      expect(emptyRes).toEqual({
        data: [],
        total: 0,
        page: 1,
        limit: 10,
        totalPages: 0,
      });
      expect(fakeArticleEm.findAndCountCalls[0]?.opts).toMatchObject({
        orderBy: { createdAt: 'desc', id: 'asc' },
        limit: 10,
        offset: 0,
      });

      await ormArticle.getPage({}, { sort: {} });
      expect(fakeArticleEm.findAndCountCalls[1]?.opts).not.toHaveProperty(
        'orderBy',
      );

      await ormArticle.getPage({}, { sort: { name: 'asc' } });
      expect(fakeArticleEm.findAndCountCalls[2]?.opts).toMatchObject({
        orderBy: { name: 'asc' },
      });

      fakeArticleEm.setFindResult([{ id: 'a1', name: 'Fast' }]);
      const fastPage = await ormArticle.getPage(
        {},
        { page: 3, limit: 4, withTotal: false },
      );
      expect(fastPage).toEqual({
        data: [{ id: 'a1', name: 'Fast' }],
        total: -1,
        page: 3,
        limit: 4,
        totalPages: -1,
      });
      expect(fakeArticleEm.findCalls).toHaveLength(1);
      expect(fakeArticleEm.findAndCountCalls).toHaveLength(3);

      const fakeSemesterEm = makeFakeEm();
      const ormSemester = new OrmRepository(fakeSemesterEm.em, SemesterFixture);
      await ormSemester.getPage();
      expect(fakeSemesterEm.findAndCountCalls[0]?.opts).toMatchObject({
        orderBy: { code: 'asc' },
      });
    });
  });

  describe('2. assertFound, BaseService.readOne & RawRepository read paths', () => {
    it('assertFound và AbstractRepository.getById/getOne ném 404 RECORD_NOT_FOUND hoặc trả null khi nullable: true', async () => {
      const sample = new ArticleFixture();
      sample.id = 'a1';
      sample.name = 'Sample';

      expect(assertFound(sample)).toBe(sample);
      expect(assertFound(null, true)).toBeNull();
      expect(() => assertFound(null)).toThrow(AppError);
      try {
        assertFound(null, false, 'CUSTOM_MISSING');
      } catch (err) {
        expect(err).toBeInstanceOf(AppError);
        expect((err as AppError).status).toBe(404);
        expect((err as AppError).code).toBe('CUSTOM_MISSING');
      }

      const repo = new ProbeAbstractRepo();
      repo.nextRow = null;

      await expect(repo.getById('missing')).rejects.toMatchObject({
        code: 'RECORD_NOT_FOUND',
        status: 404,
      });
      await expect(repo.getOne({ name: 'none' })).rejects.toMatchObject({
        code: 'RECORD_NOT_FOUND',
        status: 404,
      });
      expect(await repo.getById('missing', { nullable: true })).toBeNull();
      expect(
        await repo.getOne({ name: 'none' }, { nullable: true }),
      ).toBeNull();
      expect(repo.fetchCalls.map((c) => c.method)).toEqual([
        'getById',
        'getOne',
        'getById',
        'getOne',
      ]);
    });

    it('BaseService.readOne dùng notFoundCode bằng cách truyền nullable: true xuống repo và tôn trọng nullable của caller', async () => {
      const repo = new ProbeAbstractRepo();
      const getByIdSpy = jest.spyOn(repo, 'getById');
      const getOneSpy = jest.spyOn(repo, 'getOne');
      const customService = new CustomService(repo, 'ARTICLE_NOT_FOUND');

      await expect(customService.getById('a-404')).rejects.toMatchObject({
        code: 'ARTICLE_NOT_FOUND',
        status: 404,
      });
      expect(getByIdSpy).toHaveBeenLastCalledWith('a-404', { nullable: true });

      await expect(
        customService.getOne({ name: 'missing' }, { withDeleted: true }),
      ).rejects.toMatchObject({ code: 'ARTICLE_NOT_FOUND', status: 404 });
      expect(getOneSpy).toHaveBeenLastCalledWith(
        { name: 'missing' },
        { withDeleted: true, nullable: true },
      );

      expect(
        await customService.getById('a-404', { nullable: true }),
      ).toBeNull();
      expect(
        await customService.getOne({ name: 'missing' }, { nullable: true }),
      ).toBeNull();

      const found = new ArticleFixture();
      found.id = 'a-1';
      found.name = 'Found';
      repo.nextRow = found;
      expect(await customService.getById('a-1')).toBe(found);

      const defaultService = new CustomService(repo);
      repo.nextRow = null;
      await expect(defaultService.getById('a-404')).rejects.toMatchObject({
        code: 'RECORD_NOT_FOUND',
        status: 404,
      });
    });

    it('OrmRepository.fetchOne phân biệt populate.getById và populate.getOne', async () => {
      const fakeEm = makeFakeEm();
      fakeEm.setFindOneResult({ id: 'a-1', name: 'Loaded' });
      const ormRepo = new OrmRepository(fakeEm.em, ArticleFixture, {
        populate: {
          getById: ['author', 'tags'],
          getOne: ['author'],
        },
      });

      await ormRepo.getById('a-1');
      expect(fakeEm.findOneCalls[0]?.opts).toMatchObject({
        populate: ['author', 'tags'],
      });

      await ormRepo.getOne({ name: 'Loaded' });
      expect(fakeEm.findOneCalls[1]?.opts).toMatchObject({
        populate: ['author'],
      });

      await ormRepo.getById('a-1', { populate: ['custom'] });
      expect(fakeEm.findOneCalls[2]?.opts).toMatchObject({
        populate: ['custom'],
      });
    });

    it('RawRepository getMany, getMap, getPage xử lý extra=[key], lean, customSelect, hidden, tx, scope và limit', async () => {
      const mapperCalls: Array<Record<string, unknown>> = [];
      const customTx: PgClient = {
        query: jest.fn(() =>
          Promise.resolve({
            rows: [
              {
                id: 'a-1',
                name: 'Alpha',
                secret_token: 'top-secret',
              },
            ],
            rowCount: 1,
          } as PgQueryResult),
        ) as unknown as PgClient['query'],
      };

      const poolMock = makePgPool(() => {
        throw new Error('Phải dùng customTx khi truyền opts.tx');
      });

      const repo = new RawRepository(poolMock.pool, ArticleFixture, {
        mapper: (raw) => {
          mapperCalls.push(raw);
          const item = new ArticleFixture();
          item.id = typeof raw.id === 'string' ? raw.id : '';
          item.name = `mapped:${typeof raw.name === 'string' ? raw.name : ''}`;
          item.secretToken =
            typeof raw.secret_token === 'string' ? raw.secret_token : '';
          return item;
        },
      });

      const many = await repo.getMany(
        { name: 'Alpha' },
        {
          tx: customTx,
          scope: { id: 'a-1' },
          limit: 7,
          lean: false,
        },
      );
      expect(many).toHaveLength(1);
      expect(many[0]).toBeInstanceOf(ArticleFixture);
      expect(many[0]?.name).toBe('mapped:Alpha');
      expect(Object.keys(many[0] ?? {})).not.toContain('secretToken');
      expect(JSON.stringify(many[0])).not.toContain('top-secret');
      expect(instanceToPlain(many[0])).not.toHaveProperty('secretToken');
      expect(mapperCalls).toHaveLength(1);

      const txQueryMock = customTx.query as jest.Mock;
      const [manySql, manyParams] = txQueryMock.mock.calls[0] as [
        string,
        unknown[],
      ];
      expect(manySql).toContain('"deleted_at" IS NULL');
      expect(manySql).toContain('LIMIT $3');
      expect(manyParams).toEqual(['Alpha', 'a-1', 7]);

      const map = await repo.getMap(
        'id',
        { name: 'Alpha' },
        {
          tx: customTx,
          select: ['name'],
          lean: true,
          limit: 3,
          scope: { name: 'Alpha' },
        },
      );
      expect(mapperCalls).toHaveLength(1);
      const [mapSql, mapParams] = txQueryMock.mock.calls[1] as [
        string,
        unknown[],
      ];
      expect(mapSql).toContain('"name" AS "name", "id" AS "id"');
      expect(mapParams).toEqual(['Alpha', 'Alpha', 3]);
      const entry = map.get('a-1');
      expect(entry).toBeDefined();
      expect(entry).not.toBeInstanceOf(ArticleFixture);
      expect(entry?.name).toBe('Alpha');

      await expect(
        repo.getMap('nonExistentField' as keyof ArticleFixture),
      ).rejects.toMatchObject({ code: 'QUERY_FIELD_NOT_ALLOWED' });

      const countPool = makePgPool((sql) =>
        sql.includes('COUNT(*)')
          ? { rows: [{ total: '1' }], rowCount: 1 }
          : {
              rows: [{ id: 'a-1', name: 'Paged', secret_token: 'hidden-val' }],
              rowCount: 1,
            },
      );
      const pagedRepo = new RawRepository(countPool.pool, ArticleFixture);
      const paged = await pagedRepo.getPage(
        {},
        { select: ['id', 'name'], lean: true, scope: { name: 'Paged' } },
      );
      expect(paged.data[0]).not.toBeInstanceOf(ArticleFixture);
      expect(Object.keys(paged.data[0] ?? {})).not.toContain('secretToken');
      expect(JSON.stringify(paged.data[0])).not.toContain('hidden-val');
      expect(countPool.calls[1]?.sql).toContain(
        '"id" AS "id", "name" AS "name"',
      );
      expect(countPool.calls[1]?.params).toEqual(['Paged', 10, 0]);
    });
  });

  describe('3. Cấu hình ORM_CONTEXT_NAMES & canViewDeleted', () => {
    it('ORM_CONTEXT_NAMES là [DB_CONTEXTS.MAIN, DB_CONTEXTS.LOGS] và khớp DB_CONTEXT_NAMES', () => {
      expect(ORM_CONTEXT_NAMES).toEqual([DB_CONTEXTS.MAIN, DB_CONTEXTS.LOGS]);
      expect([...ORM_CONTEXT_NAMES]).toEqual(DB_CONTEXT_NAMES);
    });

    it('canViewDeleted và RequestQueryPipe/applyScope phân quyền đúng theo softDelete, access.restore và role', () => {
      const adminUser: AuthUser = {
        id: 'u-admin',
        email: 'admin@test.local',
        role: Role.ADMIN,
        sessionId: 'sess-admin',
      };
      const regularUser: AuthUser = {
        id: 'u-user',
        email: 'user@test.local',
        role: Role.USER,
        sessionId: 'sess-user',
      };

      expect(canViewDeleted(false, { softDelete: true }, adminUser)).toBe(
        false,
      );
      expect(canViewDeleted(true, { softDelete: false }, adminUser)).toBe(
        false,
      );
      expect(canViewDeleted(true, { softDelete: true }, undefined)).toBe(false);
      expect(canViewDeleted(true, { softDelete: true }, regularUser)).toBe(
        false,
      );
      expect(canViewDeleted(true, { softDelete: true }, adminUser)).toBe(true);
      expect(
        canViewDeleted(
          true,
          { softDelete: true, access: { restore: [Role.USER] } },
          regularUser,
        ),
      ).toBe(true);
      expect(
        canViewDeleted(
          true,
          { softDelete: true, access: { restore: [Role.USER] } },
          adminUser,
        ),
      ).toBe(false);

      const cfg = {
        entity: ArticleFixture,
        softDelete: true,
        query: { filterable: ['name'] as const },
      };
      const pipe = new RequestQueryPipe(cfg);

      const parsedWithDeleted = pipe.transform({
        withDeleted: 'true',
        'filter[name]': 'Alpha',
      });
      expect(parsedWithDeleted.wantsDeleted).toBe(true);
      expect(applyScope(parsedWithDeleted, cfg, adminUser).withDeleted).toBe(
        true,
      );
      expect(applyScope(parsedWithDeleted, cfg, regularUser).withDeleted).toBe(
        false,
      );
      expect(applyScope(parsedWithDeleted, cfg, undefined).withDeleted).toBe(
        false,
      );

      const parsedAlias = pipe.transform({ softDelete: 'true' });
      expect(parsedAlias.wantsDeleted).toBe(true);

      expect(() => pipe.transform({ withDeleted: 'invalid' })).toThrow(
        AppError,
      );
    });
  });

  describe('4. Khả năng tái sử dụng & Khóa chính tùy chỉnh (SemesterFixture + SettingValuePipe)', () => {
    it('SemesterFixture với @Field({ primary: true }) code hoạt động xuyên suốt RawRepository, OrmRepository, RequestQueryPipe và BaseController read-only', async () => {
      const pgMock = makePgPool((sql) => {
        if (sql.includes('COUNT(*)')) {
          return { rows: [{ total: '1' }], rowCount: 1 };
        }
        return {
          rows: [{ code: '2026-HK1', name: 'Học kỳ 1', is_active: true }],
          rowCount: 1,
        };
      });
      const rawRepo = new RawRepository(pgMock.pool, SemesterFixture);
      expect(rawRepo.idField).toBe('code');

      const fakeEm = makeFakeEm();
      const ormRepo = new OrmRepository(fakeEm.em, SemesterFixture);
      expect(ormRepo.idField).toBe('code');

      const parsedDefault = parseQueryInput({}, { entity: SemesterFixture });
      expect(parsedDefault.sort).toEqual({ code: 'asc' });

      const queryPipe = new RequestQueryPipe({
        entity: SemesterFixture,
        query: { sortable: ['code', 'name'] },
      });
      const parsedExplicit = queryPipe.transform({ sort: '-name' });
      expect(parsedExplicit.sort).toEqual({ name: 'desc', code: 'asc' });

      class SemesterService extends BaseService<SemesterFixture> {
        constructor(repo: BaseRepository<SemesterFixture>) {
          super(repo);
        }
      }

      class SemesterController extends BaseController({
        entity: SemesterFixture,
        routes: { only: ['getPage', 'getMany', 'getById'] },
      }) {
        constructor(service: SemesterService) {
          super(service);
        }
      }

      const proto = SemesterController.prototype as unknown as Record<
        string,
        object | undefined
      >;
      for (const enabledRoute of ['getPage', 'getMany', 'getById']) {
        const handler = proto[enabledRoute];
        expect(handler).toBeDefined();
        expect(Reflect.getMetadata(PATH_METADATA, handler!)).toBeDefined();
        expect(Reflect.getMetadata(METHOD_METADATA, handler!)).toBeDefined();
      }
      for (const disabledRoute of [
        'create',
        'updateById',
        'updateOne',
        'updateMany',
        'deleteById',
        'deleteOne',
        'deleteMany',
        'restore',
      ]) {
        const handler = proto[disabledRoute];
        expect(
          handler ? Reflect.getMetadata(METHOD_METADATA, handler) : undefined,
        ).toBeUndefined();
      }

      interface ReadOnlySemesterCtrl {
        getPage(
          user: AuthUser | undefined,
          parsed: ParsedQueryInput<SemesterFixture>,
        ): Promise<PageResult<SemesterFixture>>;
        getById(
          user: AuthUser | undefined,
          id: string,
          parsed: ParsedSelectInput<SemesterFixture>,
        ): Promise<SemesterFixture>;
      }

      const service = new SemesterService(rawRepo);
      const ctrl = new SemesterController(
        service,
      ) as unknown as ReadOnlySemesterCtrl;
      const admin: AuthUser = {
        id: 'u-1',
        email: 'admin@test.local',
        role: Role.ADMIN,
        sessionId: 'sess-1',
      };
      const page = await ctrl.getPage(admin, parsedDefault);
      expect(page.data[0]?.code).toBe('2026-HK1');
      expect(pgMock.calls[1]?.sql).toContain('ORDER BY "code" ASC');

      const single = await ctrl.getById(admin, '2026-HK1', {
        wantsDeleted: false,
      });
      expect(single.code).toBe('2026-HK1');
      expect(pgMock.calls[2]?.sql).toContain('WHERE "code" = $1');
      expect(pgMock.calls[2]?.params).toEqual(['2026-HK1', 1]);
    });

    it('SettingValuePipe kiểm tra hợp đồng theo SETTING_SCHEMA[key] và từ chối payload sai', async () => {
      const pipe = new SettingValuePipe();

      const validGeneral = await pipe.transform({
        key: SettingKey.GENERAL_INFO,
        body: {
          value: {
            appName: 'HocTap Portal',
            appLogo: 'https://example.com/logo.png',
          },
        },
      });
      expect(validGeneral.key).toBe(SettingKey.GENERAL_INFO);
      expect(validGeneral.value).toMatchObject({
        appName: 'HocTap Portal',
        appLogo: 'https://example.com/logo.png',
      });

      const validMaintenance = await pipe.transform({
        key: SettingKey.MAINTENANCE_SETTINGS,
        body: {
          value: {
            scheduledStart: '2026-12-20T00:00:00.000Z',
            scheduledEnd: '2026-12-20T02:00:00.000Z',
            titleVi: 'Bảo trì định kỳ',
            titleEn: 'Scheduled maintenance',
            enabled: true,
          },
        },
      });
      expect(validMaintenance.value).toMatchObject({
        titleVi: 'Bảo trì định kỳ',
        enabled: true,
      });

      await expect(
        pipe.transform({ key: 'UNKNOWN_KEY', body: { value: {} } }),
      ).rejects.toMatchObject({ code: 'error-setting-invalid', status: 400 });

      await expect(
        pipe.transform({
          key: SettingKey.GENERAL_INFO,
          body: { value: { appName: 'Ok', extraField: 'blocked' } },
        }),
      ).rejects.toMatchObject({ code: 'error-setting-invalid', status: 400 });

      await expect(
        pipe.transform({
          key: SettingKey.GENERAL_INFO,
          body: { value: { appName: 'Ok', appLogo: 'not-a-valid-url' } },
        }),
      ).rejects.toMatchObject({ code: 'error-setting-invalid', status: 400 });
    });
  });
});
