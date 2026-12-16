import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { ArgumentsHost } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { Role } from '@/common/constants';
import type { BaseRecord } from '@/common/entity/base.entity';
import { AppError } from '@/common/errors/app.error';
import { AppExceptionFilter } from '@/common/filters/exception.filter';
import type { AuthUser } from '@/common/interfaces/auth-user';
import {
  isPlainObject,
  readProp,
  stripUndefined,
  flattenErrors,
} from '@/common/utils';
import {
  BaseController,
  type BaseControllerConfig,
} from '@/infra/controllers/base.controller';
import { RawRepository } from '@/infra/repositories/postgres/raw.repository';
import {
  getPgPoolToken,
  PG_POOL_MAIN,
  type PgClient,
  type PgPool,
  type PgQueryResult,
  currentTx,
  poolScopeKey,
} from '@/infra/repositories/postgres/postgres.module';
import {
  type ParsedQueryInput,
  type ParsedSelectInput,
  parseWithDeleted,
  RequestQueryPipe,
  SelectQueryPipe,
} from '@/infra/query/query.pipe';
import type { BaseRepository } from '@/infra/repositories/common/repository';
import { BaseService } from '@/infra/services/base.service';
import { User } from '@/modules/users/entities/user.entity';
import type { UserRepository } from '@/modules/users/repositories/user.repository';
import { UserService } from '@/modules/users/services/user.service';

class SampleItem implements BaseRecord {
  id = 'item-1';
  name = 'Sample';
  createdAt?: Date;
  updatedAt?: Date;
  deletedAt?: Date | null;
}

class SampleService extends BaseService<SampleItem> {
  constructor(repo: BaseRepository<SampleItem>) {
    super(repo);
  }
}

function collectTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectTsFiles(full));
    else if (entry.isFile() && entry.name.endsWith('.ts')) out.push(full);
  }
  return out;
}

function makeMockPool() {
  const calls: string[] = [];
  let clientSeq = 0;

  const makeClient = (tag: string): PgClient & { release: jest.Mock } => ({
    query: jest.fn((sql: string) => {
      calls.push(`${tag}:${sql}`);
      if (sql.startsWith('INSERT') || sql.startsWith('UPDATE')) {
        return Promise.resolve({
          rows: [{ id: 'item-1', name: 'ok' }],
          rowCount: 1,
        } as PgQueryResult);
      }
      return Promise.resolve({ rows: [], rowCount: 1 } as PgQueryResult);
    }) as PgClient['query'],
    release: jest.fn(),
  });

  const pool: PgPool = {
    query: jest.fn((sql: string) => {
      calls.push(`pool:${sql}`);
      return Promise.resolve({
        rows: [{ id: 'item-1', name: 'ok' }],
        rowCount: 1,
      } as PgQueryResult);
    }) as PgPool['query'],
    connect: jest.fn(() => Promise.resolve(makeClient(`c${++clientSeq}`))),
    end: jest.fn().mockResolvedValue(undefined),
  };

  return { pool, calls, makeClient };
}

function makeHttpHost() {
  let statusCode = 0;
  let body: unknown;
  const res = {
    headersSent: false,
    status: jest.fn().mockImplementation((code: number) => {
      statusCode = code;
      return res;
    }),
    json: jest.fn().mockImplementation((payload: unknown) => {
      body = payload;
      return res;
    }),
    end: jest.fn(),
  };
  const req = { method: 'POST', url: '/test' };
  const host = {
    getType: () => 'http',
    switchToHttp: () => ({
      getResponse: () => res,
      getRequest: () => req,
    }),
  } as unknown as ArgumentsHost;
  return { host, getResult: () => ({ statusCode, body }) };
}

describe('Milestone 1 — Backend Base Refactor Verification (Zero ORM)', () => {
  describe('Zero @mikro-orm/* leakage & dead code removal', () => {
    it('không có @mikro-orm/* import trong các tầng ORM-free của src/ và đã gỡ bỏ tầng legacy cũ', () => {
      const root = process.cwd();
      const ormFreeFiles = [
        ...collectTsFiles(join(root, 'src/common')),
        ...collectTsFiles(join(root, 'src/infra/repositories/postgres')),
        ...collectTsFiles(join(root, 'src/infra/repositories/common')),
        ...collectTsFiles(join(root, 'src/infra/dto')),
        ...collectTsFiles(join(root, 'src/infra/services')),
        ...collectTsFiles(join(root, 'src/infra/controllers')),
        ...collectTsFiles(join(root, 'src/infra/query')),
        ...collectTsFiles(join(root, 'src/infra/exchange')),
        ...collectTsFiles(join(root, 'src/infra/excel')),
        ...collectTsFiles(join(root, 'src/infra/cache')),
        ...collectTsFiles(join(root, 'src/infra/monitoring')),
        ...collectTsFiles(join(root, 'src/infra/websocket')),
        ...collectTsFiles(join(root, 'src/modules')).filter(
          (f) => !f.endsWith('-orm.repository.ts'),
        ),
      ];
      expect(ormFreeFiles.length).toBeGreaterThan(0);

      for (const file of ormFreeFiles) {
        const content = readFileSync(file, 'utf8');
        expect(content).not.toMatch(/@mikro-orm\//);
      }

      expect(
        existsSync(
          join(root, 'src/common/decorators/optional-prop.decorator.ts'),
        ),
      ).toBe(false);
      expect(existsSync(join(root, 'src/database'))).toBe(false);
      expect(existsSync(join(root, 'src/infra/repositories/raw'))).toBe(false);
    });

    it('getPgPoolToken tạo đúng token cho main và logs context', () => {
      expect(getPgPoolToken('main')).toBe(PG_POOL_MAIN);
      expect(getPgPoolToken('logs')).toBe('PG_POOL_LOGS');
    });

    it('object utils & validation utils hoạt động đúng', () => {
      expect(readProp({ a: 42 }, 'a')).toBe(42);
      expect(isPlainObject({ a: 1 })).toBe(true);
      expect(isPlainObject(null)).toBe(false);
      expect(isPlainObject([])).toBe(false);
      expect(isPlainObject(new Date())).toBe(false);
      const target: Record<string, unknown> = { a: 1, b: undefined };
      stripUndefined(target);
      expect(target).toEqual({ a: 1 });
      expect('b' in target).toBe(false);

      const details = flattenErrors(
        [
          {
            property: 'user',
            children: [
              {
                property: 'extra',
                constraints: { whitelistValidation: 'not allowed' },
              },
            ],
          },
        ],
        { mapWhitelistCode: true },
      );
      expect(details).toEqual([
        {
          field: 'user.extra',
          code: 'FIELD_NOT_ALLOWED',
          message: 'not allowed',
        },
      ]);
    });
  });

  describe('RawRepository ambient tx propagation, savepoints, executor precedence & safety guards', () => {
    it('lan truyền ambient tx qua AsyncLocalStorage, lồng savepoint và khôi phục outer tx sau lỗi bắt lại', async () => {
      const { pool, calls } = makeMockPool();
      const scopeKey = poolScopeKey(pool);
      const repo = new RawRepository<SampleItem>(pool, SampleItem, {
        table: 'items',
        columns: { id: 'id', name: 'name' },
      });

      await repo.transactional(async (outerTx) => {
        expect(currentTx(scopeKey)).toBe(outerTx);
        await repo.create({ name: 'first' });

        await expect(
          repo.transactional(async (innerTx) => {
            expect(innerTx).toBe(outerTx);
            expect(currentTx(scopeKey)).toBe(innerTx);
            await repo.getOne({ name: 'nested' }, { nullable: true });
            throw new Error('inner-fail');
          }),
        ).rejects.toThrow('inner-fail');

        expect(currentTx(scopeKey)).toBe(outerTx);
        await repo.getOne({ name: 'after-catch' }, { nullable: true });
      });

      expect(currentTx(scopeKey)).toBeUndefined();
      expect(calls[0]).toBe('c1:BEGIN');
      expect(calls.some((c) => c === 'c1:SAVEPOINT sp_1')).toBe(true);
      expect(calls.some((c) => c === 'c1:ROLLBACK TO SAVEPOINT sp_1')).toBe(
        true,
      );
      expect(calls.some((c) => c === 'c1:RELEASE SAVEPOINT sp_1')).toBe(true);
      expect(calls[calls.length - 1]).toBe('c1:COMMIT');
    });

    it('tuân thủ thứ tự ưu tiên executor: explicit tx > currentTx > pool', async () => {
      const { pool, calls, makeClient } = makeMockPool();
      const explicitClient = makeClient('explicit');
      const repo = new RawRepository<SampleItem>(pool, SampleItem, {
        table: 'items',
        columns: { id: 'id', name: 'name' },
      });

      await repo.getOne({ name: 'direct-pool' });
      expect(calls[0]).toContain('pool:SELECT');

      await repo.transactional(async () => {
        await repo.getOne({ name: 'ambient' }, { nullable: true });
        await repo.getOne(
          { name: 'explicit' },
          { nullable: true, tx: explicitClient },
        );
      });

      expect(calls.some((c) => c.startsWith('c1:SELECT'))).toBe(true);
      expect(calls.some((c) => c.startsWith('explicit:SELECT'))).toBe(true);

      await expect(
        repo.getOne({ name: 'bad' }, { nullable: true, tx: { bad: true } }),
      ).rejects.toMatchObject({ status: 400, code: 'INVALID_TX_HANDLE' });
    });

    it('chặn bộ lọc rỗng ({}, undefined values, $and: []) trên updateOne, updateMany, deleteOne, deleteMany', async () => {
      const { pool } = makeMockPool();
      const repo = new RawRepository<SampleItem>(pool, SampleItem, {
        table: 'items',
        softDelete: true,
        columns: { id: 'id', name: 'name', deletedAt: 'deleted_at' },
      });

      for (const emptyWhere of [
        {},
        { name: undefined },
        { name: {} },
        { name: { $eq: undefined } },
        { name: { $nin: [] } },
        { $and: [] },
        { $and: [{}] },
        { $and: [{ name: {} }, { name: { $nin: [] } }] },
        { $or: [{ name: undefined }] },
      ]) {
        await expect(
          repo.updateMany(emptyWhere, { name: 'x' }),
        ).rejects.toMatchObject({
          status: 400,
          code: 'EMPTY_FILTER_FORBIDDEN',
        });
        await expect(repo.deleteMany(emptyWhere)).rejects.toMatchObject({
          status: 400,
          code: 'EMPTY_FILTER_FORBIDDEN',
        });
        await expect(
          repo.updateOne(emptyWhere, { name: 'x' }),
        ).rejects.toMatchObject({
          status: 400,
          code: 'EMPTY_FILTER_FORBIDDEN',
        });
        await expect(repo.deleteOne(emptyWhere)).rejects.toMatchObject({
          status: 400,
          code: 'EMPTY_FILTER_FORBIDDEN',
        });
      }

      await expect(repo.deleteMany({ deletedAt: null })).resolves.toMatchObject(
        { count: 1 },
      );
      await expect(
        repo.deleteMany({ deletedAt: { $eq: null } }),
      ).resolves.toMatchObject({ count: 1 });
      await expect(
        repo.deleteMany({ deletedAt: { $ne: null } }),
      ).resolves.toMatchObject({ count: 1 });
      await expect(
        repo.deleteMany({ id: { $in: ['item-1'] } }),
      ).resolves.toMatchObject({ count: 1 });
    });

    it('streamKeyset kế thừa ambient tx trong transactional() và fallback sang pool khi ngoài transaction', async () => {
      const { pool, calls } = makeMockPool();
      const repo = new RawRepository<SampleItem>(pool, SampleItem, {
        table: 'items',
        columns: { id: 'id', name: 'name' },
      });

      await repo.streamKeyset({ name: 'out' }).next();
      await repo.transactional(async () => {
        await repo.streamKeyset({ name: 'in' }).next();
      });

      expect(calls.some((c) => c.startsWith('pool:SELECT'))).toBe(true);
      expect(calls.some((c) => c.startsWith('c1:SELECT'))).toBe(true);
    });
  });

  describe('AllExceptionsFilter native Postgres & Mongo error mapping', () => {
    const filter = new AppExceptionFilter();

    it('map chuẩn 23505 (EMAIL_TAKEN & UNIQUE_VIOLATION), 11000 Mongo, 23503, 23502, 22P02', () => {
      const cases: Array<{
        err: unknown;
        status: number;
        code: string;
        field?: string;
      }> = [
        {
          err: Object.assign(new Error('dup email'), {
            code: '23505',
            detail: 'Key (email)=(a@b.com) already exists.',
          }),
          status: 409,
          code: 'EMAIL_TAKEN',
          field: 'email',
        },
        {
          err: Object.assign(new Error('dup slug'), {
            code: '23505',
            detail: 'Key (slug)=(nestjs) already exists.',
          }),
          status: 409,
          code: 'UNIQUE_VIOLATION',
          field: 'slug',
        },
        {
          err: Object.assign(new Error('E11000'), {
            code: 11000,
            keyPattern: { email: 1 },
          }),
          status: 409,
          code: 'EMAIL_TAKEN',
          field: 'email',
        },
        {
          err: Object.assign(new Error('E11000'), {
            code: 11000,
            keyValue: { slug: 's1' },
          }),
          status: 409,
          code: 'UNIQUE_VIOLATION',
          field: 'slug',
        },
        {
          err: Object.assign(new Error('fk'), { code: '23503' }),
          status: 409,
          code: 'FOREIGN_KEY_VIOLATION',
        },
        {
          err: Object.assign(new Error('not null'), {
            code: '23502',
            column: 'full_name',
          }),
          status: 400,
          code: 'NOT_NULL_VIOLATION',
          field: 'fullName',
        },
        {
          err: Object.assign(new Error('bad uuid'), { code: '22P02' }),
          status: 400,
          code: 'VALIDATION_ERROR',
        },
      ];

      for (const tc of cases) {
        const { host, getResult } = makeHttpHost();
        filter.catch(tc.err, host);
        const res = getResult();
        expect(res.statusCode).toBe(tc.status);
        expect(res.body).toMatchObject({
          success: false,
          error: {
            code: tc.code,
            ...(tc.field && {
              details: [{ field: tc.field, code: tc.code }],
            }),
          },
        });
      }
    });
  });

  describe('BaseService delegations, UserService ActionContext, BaseController getById/getOne', () => {
    it('BaseService ủy quyền count, exists, getMap, transactional và định tuyến *ById qua *One xuống repo', async () => {
      const sample = new SampleItem();
      const repo = {
        entityClass: SampleItem,
        idField: 'id' as const,
        supportsSoftDelete: false,
        count: jest.fn().mockResolvedValue(5),
        exists: jest.fn().mockResolvedValue(true),
        getMap: jest.fn().mockResolvedValue(new Map([['a', sample]])),
        getById: jest.fn().mockResolvedValue(sample),
        getOne: jest.fn().mockResolvedValue(sample),
        updateById: jest.fn().mockResolvedValue(sample),
        updateOne: jest.fn().mockResolvedValue(sample),
        deleteById: jest.fn().mockResolvedValue(undefined),
        deleteOne: jest.fn().mockResolvedValue(undefined),
        transactional: jest
          .fn()
          .mockImplementation((fn: (tx: unknown) => Promise<unknown>, tx) =>
            fn(tx ?? 'tx-1'),
          ),
      } as unknown as BaseRepository<SampleItem>;
      const svc = new SampleService(repo);

      await expect(svc.count({ name: 'a' })).resolves.toBe(5);
      await expect(svc.exists({ name: 'a' })).resolves.toBe(true);
      await expect(svc.getMap('id', { name: 'a' })).resolves.toBeInstanceOf(
        Map,
      );
      await expect(
        svc.transactional((tx) => Promise.resolve(tx), 'outer-tx'),
      ).resolves.toBe('outer-tx');

      await expect(svc.getById('item-1')).resolves.toBe(sample);
      expect(repo.getById).toHaveBeenCalledWith('item-1', undefined);

      await expect(svc.getById('item-1', { nullable: true })).resolves.toBe(
        sample,
      );
      expect(repo.getById).toHaveBeenLastCalledWith('item-1', {
        nullable: true,
      });

      await expect(svc.getById('item-1', { withDeleted: true })).resolves.toBe(
        sample,
      );
      expect(repo.getById).toHaveBeenLastCalledWith('item-1', {
        withDeleted: true,
      });

      await expect(
        svc.getOne({ name: 'Sample' }, { nullable: true }),
      ).resolves.toBe(sample);
      expect(repo.getOne).toHaveBeenLastCalledWith(
        { name: 'Sample' },
        { nullable: true },
      );

      class CustomNotFoundService extends BaseService<SampleItem> {
        constructor(r: BaseRepository<SampleItem>) {
          super(r, { notFoundCode: 'CUSTOM_SAMPLE_MISSING' });
        }
      }
      const missingRepo = {
        getById: jest.fn().mockResolvedValue(null),
        getOne: jest.fn().mockResolvedValue(null),
      } as unknown as BaseRepository<SampleItem>;
      const customSvc = new CustomNotFoundService(missingRepo);
      await expect(customSvc.getById('missing')).rejects.toMatchObject({
        status: 404,
        code: 'CUSTOM_SAMPLE_MISSING',
      });
      await expect(customSvc.getOne({ name: 'missing' })).rejects.toMatchObject(
        {
          status: 404,
          code: 'CUSTOM_SAMPLE_MISSING',
        },
      );
      await expect(
        customSvc.getById('missing', { nullable: true }),
      ).resolves.toBeNull();

      await expect(
        svc.updateById('item-1', { name: 'Next' }, { tx: 'tx-u' }),
      ).resolves.toBe(sample);
      expect(repo.updateById).toHaveBeenCalledWith(
        'item-1',
        { name: 'Next' },
        { tx: 'tx-u' },
      );

      await expect(
        svc.deleteById('item-1', { hard: true }),
      ).resolves.toBeUndefined();
      expect(repo.deleteById).toHaveBeenCalledWith('item-1', { hard: true });
    });

    it('UserService chuyển tiếp ctx?: ActionContext trong updateProfile, createOAuth, syncAvatar', async () => {
      const repo = {
        idField: 'id' as const,
        updateById: jest.fn().mockResolvedValue(new User()),
        updateOne: jest.fn().mockResolvedValue(new User()),
        create: jest.fn().mockResolvedValue(new User()),
      } as unknown as UserRepository;
      const cfg = { get: jest.fn().mockReturnValue({ bcryptRounds: 4 }) };
      const svc = new UserService(repo, cfg as unknown as ConfigService);
      const ctx = { tx: 'tx-handle' };

      await svc.updateProfile('u-1', { firstName: 'An' }, ctx);
      expect(repo.updateById).toHaveBeenCalledWith(
        'u-1',
        { firstName: 'An' },
        ctx,
      );

      await svc.createOAuth(
        'a@b.com',
        {
          provider: 'google',
          providerId: 'g-123',
          email: 'a@b.com',
          firstName: 'An',
          lastName: 'Le',
        },
        ctx,
      );
      expect(repo.create).toHaveBeenCalledWith(
        expect.objectContaining({ email: 'a@b.com', provider: 'google' }),
        ctx,
      );

      await svc.syncAvatar('u-1', 'https://img', ctx);
      expect(repo.updateById).toHaveBeenLastCalledWith(
        'u-1',
        { avatar: 'https://img' },
        ctx,
      );
    });

    it('parseWithDeleted kiểm tra boolean & quyền restore; BaseController fail-fast khi thiếu supportsSoftDelete, getById bỏ qua filter/sort thừa và getOne chỉ truyền sort khi client gửi ?sort=', async () => {
      const user: AuthUser = {
        id: 'u1',
        email: 'u@x.com',
        role: Role.USER,
        sessionId: 's1',
      };
      const admin: AuthUser = { ...user, role: Role.ADMIN };
      const cfg = {
        softDelete: true,
        access: { restore: [Role.ADMIN] },
      };

      expect(parseWithDeleted({ withDeleted: 'true' }, cfg, user)).toBe(false);
      expect(parseWithDeleted({ withDeleted: 'true' }, cfg, admin)).toBe(true);
      expect(() =>
        parseWithDeleted({ withDeleted: 'invalid' }, cfg, admin),
      ).toThrow(AppError);

      const getById = jest.fn().mockResolvedValue(new SampleItem());
      const getOne = jest.fn().mockResolvedValue(new SampleItem());
      const ctrlCfg: BaseControllerConfig<SampleItem> = {
        entity: SampleItem,
        softDelete: true,
        routes: { include: ['getOne'] },
        query: { filterable: ['name'], sortable: ['name'] },
      };
      const Ctrl = BaseController(ctrlCfg);
      const queryPipe = new RequestQueryPipe(ctrlCfg);
      const selectPipe = new SelectQueryPipe(ctrlCfg);

      expect(
        () =>
          new Ctrl({
            repo: { idField: 'id', supportsSoftDelete: false },
          } as unknown as SampleService),
      ).toThrow(/SampleItem.*softDelete/);

      const ctrl = new Ctrl({
        repo: { idField: 'id', supportsSoftDelete: true },
        getById,
        getOne,
      } as unknown as SampleService) as unknown as {
        getById: (
          u: AuthUser | undefined,
          id: string,
          parsed: ParsedSelectInput<SampleItem>,
        ) => Promise<SampleItem>;
        getOne: (
          u: AuthUser | undefined,
          parsed: ParsedQueryInput<SampleItem>,
        ) => Promise<SampleItem>;
      };

      await ctrl.getById(
        admin,
        'id-1',
        selectPipe.transform({
          'filter[unknownField]': 'ignored',
          sort: '-badSort',
          withDeleted: 'true',
        }),
      );
      expect(getById).toHaveBeenCalledWith('id-1', { withDeleted: true });

      await ctrl.getOne(
        admin,
        queryPipe.transform({ 'filter[name]': 'Sample' }),
      );
      expect(getOne).toHaveBeenLastCalledWith(
        { name: 'Sample' },
        { withDeleted: false },
      );

      await ctrl.getOne(
        admin,
        queryPipe.transform({ 'filter[name]': 'Sample', sort: '-name' }),
      );
      expect(getOne).toHaveBeenLastCalledWith(
        { name: 'Sample' },
        { withDeleted: false, sort: { name: 'desc', id: 'asc' } },
      );
    });
  });
});
