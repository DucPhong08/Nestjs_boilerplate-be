import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { Injectable } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Role } from '@/common/constants';
import type { BaseRecord } from '@/common/entity/base.entity';
import { AppError } from '@/common/errors/app.error';
import { attachHiddenFields } from '@/infra/repositories/common/helpers';
import { RawRepository } from '@/infra/repositories/postgres/raw.repository';
import {
  DEFAULT_PG_POOL_TOKEN,
  InjectPgPool,
  ManagedPgPool,
  PgPoolProvider,
  pgPoolConfig,
  openPgPool,
  type PgClient,
  type PgPool,
  type PgQueryResult,
  type PgTableConfig,
  exec,
  mapRow,
  mapRows,
  query,
  queryOne,
  queryOneOrThrow,
  runInTx,
  withTx,
} from '@/infra/repositories/postgres/postgres.module';
import {
  deriveTable,
  normalizeTable,
  quoteIdent,
  resolveColumn,
  compileWhere,
} from '@/infra/repositories/postgres/sql';
import { EntityMeta, Field } from '@/infra/dto/field.decorator';
import type { BaseRepository } from '@/infra/repositories/common/repository';
import { BaseService } from '@/infra/services/base.service';
import { AuditLog } from '@/modules/audit-logs/entities/audit-log.entity';
import { AuditLogService } from '@/modules/audit-logs/services/audit-log.service';
import { SessionRepository } from '@/modules/auth/repositories/session.repository';
import { SessionService } from '@/modules/auth/services/session.service';
import { SettingKey } from '@/modules/settings/dto/setting.dto';
import { Setting } from '@/modules/settings/entities/setting.entity';
import { SettingService } from '@/modules/settings/services/setting.service';
import { UserRepository } from '@/modules/users/repositories/user.repository';
import { UserService } from '@/modules/users/services/user.service';

interface UserRecord extends BaseRecord {
  email: string;
  firstName: string;
  status: string;
  role: string;
  age?: number | null;
  meta?: Record<string, unknown> | null;
}

class UserRecordModel implements UserRecord {
  id!: string;
  email!: string;
  firstName!: string;
  status!: string;
  role!: string;
  age?: number | null;
  meta?: Record<string, unknown> | null;
  createdAt?: Date;
  updatedAt?: Date;
  deletedAt?: Date | null;
}

interface OrderRecord extends BaseRecord {
  userId: string;
  totalAmount: number;
}

class OrderRecordModel implements OrderRecord {
  id!: string;
  userId!: string;
  totalAmount!: number;
  createdAt?: Date;
  updatedAt?: Date;
  deletedAt?: Date | null;
}

const USER_TABLE: PgTableConfig<UserRecord> = {
  table: 'public.users',
  columns: {
    id: 'id',
    email: 'email',
    firstName: 'first_name',
    status: 'status',
    role: 'role',
    age: 'age',
    meta: { column: 'meta', type: 'json' },
    createdAt: 'created_at',
    updatedAt: 'updated_at',
    deletedAt: 'deleted_at',
  },
  softDelete: true,
};

const ORDER_TABLE: PgTableConfig<OrderRecord> = {
  table: 'orders',
  columns: {
    id: 'id',
    userId: 'user_id',
    totalAmount: 'total_amount',
    createdAt: 'created_at',
    updatedAt: 'updated_at',
  },
};

interface RecordedCall {
  target: string;
  sql: string;
  params: readonly unknown[];
}

function makeMockPool(
  handler?: (
    sql: string,
    params: readonly unknown[],
    target: string,
  ) => PgQueryResult | Promise<PgQueryResult>,
) {
  const calls: RecordedCall[] = [];
  let clientSeq = 0;

  const execCall = (
    target: string,
    sql: string,
    params: readonly unknown[] = [],
  ): Promise<PgQueryResult> => {
    calls.push({ target, sql, params: [...params] });
    if (handler) return Promise.resolve(handler(sql, params, target));
    return Promise.resolve({ rows: [], rowCount: 0 });
  };

  const makeQueryFn = (tag: string): PgClient['query'] => {
    const spy = jest.fn((sql: string, p?: readonly unknown[]) =>
      execCall(tag, sql, p),
    );
    return <R = Record<string, unknown>>(
      sql: string,
      p?: readonly unknown[],
    ): Promise<PgQueryResult<R>> => spy(sql, p) as Promise<PgQueryResult<R>>;
  };

  const makeClient = (tag: string): PgClient & { release: jest.Mock } => ({
    query: makeQueryFn(tag),
    release: jest.fn(),
  });

  const clients: Array<PgClient & { release: jest.Mock }> = [];
  const pool: PgPool = {
    query: makeQueryFn('pool'),
    connect: jest.fn(() => {
      const client = makeClient(`client${++clientSeq}`);
      clients.push(client);
      return Promise.resolve(client);
    }),
    end: jest.fn().mockResolvedValue(undefined),
  };

  return { pool, calls, clients, makeClient };
}

function collectTransitiveLocalImports(
  entryFiles: string[],
  rootDir: string,
): Set<string> {
  const visited = new Set<string>();
  const queue = [...entryFiles];
  const importRe =
    /(?:import|export)\s+(?:type\s+)?(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)|require\(\s*['"]([^'"]+)['"]\s*\)/g;

  while (queue.length) {
    const file = queue.pop()!;
    if (visited.has(file)) continue;
    visited.add(file);
    const content = readFileSync(file, 'utf8');
    let match: RegExpExecArray | null;
    while ((match = importRe.exec(content)) !== null) {
      const spec = match[1] ?? match[2] ?? match[3] ?? '';
      let targetPath: string | undefined;
      if (spec.startsWith('@/')) {
        targetPath = resolve(rootDir, 'src', `${spec.slice(2)}.ts`);
      } else if (spec.startsWith('.')) {
        targetPath = resolve(dirname(file), `${spec}.ts`);
      }
      if (targetPath && existsSync(targetPath) && !visited.has(targetPath)) {
        queue.push(targetPath);
      }
    }
  }
  return visited;
}

describe('Backend R1 — src/infra/repositories/postgres & Inline Raw SQL Repositories (Zero ORM)', () => {
  describe('Zero-ORM invariant', () => {
    it('không chứa import/require/tham chiếu tới bất kỳ ORM nào trong src/infra/repositories/postgres/** và mọi transitive imports', () => {
      const root = process.cwd();
      const dbDir = join(root, 'src/infra/repositories/postgres');
      const entries = [
        'pg.d.ts',
        'postgres.module.ts',
        'sql.ts',
        'raw.repository.ts',
      ].map((f) => join(dbDir, f));

      const allFiles = collectTransitiveLocalImports(entries, root);
      const bannedPattern =
        /(@mikro-orm|typeorm|prisma|@prisma\/client|sequelize|mongoose|knex)/i;

      for (const file of allFiles) {
        const content = readFileSync(file, 'utf8');
        expect(content).not.toMatch(bannedPattern);
      }
      expect(allFiles.size).toBeGreaterThanOrEqual(entries.length);
    });
  });

  describe('Env config & fail-fast driver validation', () => {
    it('fail-fast khi DB_*_DRIVER=mongodb hoặc URI mongodb://, hỗ trợ TIMEZONE/SCHEMA/SSL và chặn POOL_MIN > POOL_MAX', () => {
      const saved = { ...process.env };
      try {
        process.env.DB_LOGS_DRIVER = 'mongodb';
        expect(() => pgPoolConfig('logs')).toThrow(/MongoDB/i);

        delete process.env.DB_LOGS_DRIVER;
        process.env.DB_LOGS_URI = 'mongodb://localhost:27017/logs';
        expect(() => pgPoolConfig('logs')).toThrow(/MongoDB/i);

        delete process.env.DB_LOGS_URI;
        process.env.DB_LOGS_POOL_MIN = '20';
        process.env.DB_LOGS_POOL_MAX = '5';
        expect(() => pgPoolConfig('logs')).toThrow(/POOL_MIN/);

        process.env.DB_LOGS_POOL_MIN = '2';
        process.env.DB_LOGS_POOL_MAX = '10';
        process.env.DB_LOGS_TIMEZONE = 'UTC';
        process.env.DB_LOGS_SCHEMA = 'audit';
        process.env.DB_LOGS_SSL = 'true';
        process.env.DB_LOGS_SSL_REJECT_UNAUTHORIZED = 'false';

        const cfg = pgPoolConfig('logs');
        expect(cfg).toMatchObject({
          min: 2,
          max: 10,
          options: '-c timezone=UTC -c search_path=audit',
          ssl: { rejectUnauthorized: false },
        });
      } finally {
        process.env = saved;
      }
    });
  });

  describe('Direct query(), queryOne(), queryOneOrThrow(), exec(), mapRow(), mapRows() & attachHiddenFields()', () => {
    it('thực thi SQL tham số hóa trực tiếp và chuyển hóa kết quả nhanh gọn', async () => {
      const { pool, calls } = makeMockPool((sql) => {
        if (sql.includes('WHERE id = $1')) {
          return {
            rows: [
              {
                id: 'u-1',
                first_name: 'An',
                is_active: 't',
                failed_login_attempts: '2',
                created_at: '2026-01-01T00:00:00.000Z',
                password: 'secret-hash',
              },
            ],
            rowCount: 1,
          };
        }
        if (sql.startsWith('UPDATE')) {
          return { rows: [], rowCount: 3 };
        }
        return { rows: [], rowCount: 0 };
      });

      const list = await query(
        pool,
        'SELECT * FROM users WHERE id = $1',
        ['u-1'],
        (r) =>
          mapRow<{
            id: string;
            firstName: string;
            isActive: boolean;
            failedLoginAttempts: number;
            createdAt: Date;
            password: string;
          }>(r, {
            camelCaseKeys: true,
            booleans: ['isActive'],
            numbers: ['failedLoginAttempts'],
            dates: ['createdAt'],
            hidden: ['password'],
          }),
      );

      expect(list).toHaveLength(1);
      expect(list[0]).toMatchObject({
        id: 'u-1',
        firstName: 'An',
        isActive: true,
        failedLoginAttempts: 2,
      });
      expect(list[0]!.createdAt).toBeInstanceOf(Date);
      expect(list[0]!.password).toBe('secret-hash');
      expect(JSON.parse(JSON.stringify(list[0]))).not.toHaveProperty(
        'password',
      );

      const batch = mapRows([{ id: '1', token_hash: 'h1' }], {
        camelCaseKeys: true,
        hidden: ['tokenHash'],
      });
      expect(JSON.parse(JSON.stringify(batch[0]))).toEqual({ id: '1' });

      const missing = await queryOne(
        pool,
        'SELECT * FROM users WHERE id = $2',
        ['none'],
      );
      expect(missing).toBeNull();

      await expect(
        queryOneOrThrow(pool, 'SELECT * FROM users WHERE id = $2', ['none']),
      ).rejects.toMatchObject({ status: 404, code: 'RECORD_NOT_FOUND' });

      await expect(
        exec(pool, 'UPDATE users SET is_active = $1', [false]),
      ).resolves.toEqual({ count: 3 });

      const objWithHidden = attachHiddenFields({ id: '1', secret: 'abc' }, [
        'secret',
      ]);
      expect(objWithHidden.secret).toBe('abc');
      expect(JSON.parse(JSON.stringify(objWithHidden))).toEqual({ id: '1' });
      expect(calls[0]!.params).toEqual(['u-1']);
    });
  });

  describe('Module Repositories Inline SQL (Session, User, Setting, AuditLog)', () => {
    it('SessionRepository chạy 1 câu INNER JOIN users + rotate/revoke/revokeAll và ẩn refreshTokenHash', async () => {
      const now = new Date('2026-06-01T00:00:00Z');
      const { pool, calls } = makeMockPool((sql) => {
        if (sql.includes('INNER JOIN "users"')) {
          return {
            rows: [
              {
                id: 's-1',
                user_id: 'u-1',
                refresh_token_hash: 'hash-1',
                is_revoked: false,
                revoked_at: null,
                expires_at: new Date(Date.now() + 60_000),
                ip_address: '127.0.0.1',
                user_agent: 'jest',
                created_at: now,
                updated_at: now,
                deleted_at: null,
                u_id: 'u-1',
                u_email: 'user@x.com',
                u_role: Role.USER,
                u_is_active: true,
                u_deleted_at: null,
              },
            ],
            rowCount: 1,
          };
        }
        return { rows: [], rowCount: 1 };
      });

      const sessionRepo = new SessionRepository(pool);
      const found = await sessionRepo.getWithUser('s-1');
      expect(found?.user).toMatchObject({
        id: 'u-1',
        email: 'user@x.com',
        role: Role.USER,
        isActive: true,
      });
      expect(found?.refreshTokenHash).toBe('hash-1');
      expect(JSON.parse(JSON.stringify(found))).not.toHaveProperty(
        'refreshTokenHash',
      );
      expect(calls[0]!.sql).toContain('INNER JOIN "users"');

      await expect(
        sessionRepo.rotate({
          sessionId: 's-1',
          currentHash: 'hash-1',
          nextHash: 'hash-2',
          expiresAt: new Date(Date.now() + 60_000),
        }),
      ).resolves.toBe(true);
      const sessionSvc = new SessionService(
        sessionRepo,
        { sign: jest.fn(), verify: jest.fn() } as never,
        { get: jest.fn().mockReturnValue({}) } as never,
      );
      await expect(sessionSvc.revoke('s-1')).resolves.toBe(true);
      await expect(sessionSvc.revokeAll('u-1', 's-1')).resolves.toBe(1);
    });

    it('UserRepository chuẩn hóa email trên mọi đường ghi và cập nhật atomic failLogin / resetLogin', async () => {
      const now = new Date('2026-06-01T00:00:00Z');
      const { pool, calls } = makeMockPool(() => ({
        rows: [
          {
            id: 'u-1',
            email: 'mixed@example.com',
            first_name: 'An',
            last_name: 'Le',
            password: 'hashed-pw',
            role: Role.USER,
            provider: 'local',
            is_active: true,
            failed_login_attempts: 0,
            locked_until: null,
            created_at: now,
            updated_at: now,
            deleted_at: null,
          },
        ],
        rowCount: 1,
      }));

      const userRepo = new UserRepository(pool);
      const created = await userRepo.create({
        email: '  Mixed@Example.COM  ',
        firstName: 'An',
        lastName: 'Le',
        password: 'hashed-pw',
      });
      expect(created.email).toBe('mixed@example.com');
      expect(calls[0]!.params).toContain('mixed@example.com');
      expect(JSON.parse(JSON.stringify(created))).not.toHaveProperty(
        'password',
      );

      await userRepo.failLogin('u-1', 5, now);
      expect(calls[1]!.sql).toContain('"locked_until" <= NOW() THEN 1');
      expect(calls[1]!.sql).toContain(
        'CASE WHEN 1 >= $1 THEN $2 ELSE NULL END',
      );
      expect(calls[1]!.sql).toContain(
        'WHEN "failed_login_attempts" + 1 >= $1 THEN $2',
      );
      expect(calls[1]!.params).toEqual([5, now, 'u-1']);

      const userSvc = new UserService(userRepo, {
        get: jest.fn().mockReturnValue({ bcryptRounds: 4 }),
      } as never);
      const reset = await userSvc.resetLogin('u-1');
      expect(reset.failedLoginAttempts).toBe(0);
      expect(calls[2]!.sql).toContain('"failed_login_attempts" = $1');
    });

    it('SettingService thực thi ON CONFLICT ("key") DO UPDATE và AuditLogService bypass ambient tx qua { detached: true }', async () => {
      const now = new Date();
      const { pool, calls } = makeMockPool((sql) => {
        if (
          sql.includes('FROM "settings"') ||
          sql.includes('INTO "settings"')
        ) {
          return {
            rows: [
              {
                id: 'st-1',
                key: SettingKey.GENERAL_INFO,
                value: { appName: 'QLDT' },
                created_at: now,
                updated_at: now,
                deleted_at: null,
              },
            ],
            rowCount: 1,
          };
        }
        return {
          rows: [
            { id: 'al-1', action: 'LOGIN', created_at: now, updated_at: now },
          ],
          rowCount: 1,
        };
      });

      const settingRepo = new RawRepository(pool, Setting);
      const settingSvc = new SettingService(settingRepo);
      const saved = await settingSvc.set(SettingKey.GENERAL_INFO, {
        appName: 'QLDT',
      });
      expect(saved.value).toEqual({ appName: 'QLDT' });
      expect(
        calls.some((c) => c.sql.includes('ON CONFLICT ("key") DO UPDATE')),
      ).toBe(true);

      calls.length = 0;
      const auditRepo = new RawRepository(pool, AuditLog);
      const auditSvc = new AuditLogService(auditRepo);
      await runInTx(pool, async () => {
        await auditSvc.log({ action: 'LOGIN', uId: 'u-1' });
        await auditSvc.logMany([{ action: 'LOGOUT', uId: 'u-1' }]);
        await auditSvc.cleanup(90);
      });

      // log & cleanup chạy trực tiếp trên pool (bỏ qua ambient client1)
      expect(
        calls.some(
          (c) =>
            c.target === 'pool' && c.sql.includes('INSERT INTO "audit_logs"'),
        ),
      ).toBe(true);
      expect(
        calls.some(
          (c) =>
            c.target === 'pool' && c.sql.includes('DELETE FROM "audit_logs"'),
        ),
      ).toBe(true);
      // logMany mở client riêng biệt thay vì dùng ambient client1
      expect(
        calls.some(
          (c) =>
            c.target !== 'pool' && c.target !== 'client1' && c.sql === 'BEGIN',
        ),
      ).toBe(true);
    });
  });

  describe('Schema & identifier safety (RawRepository)', () => {
    it('fail-closed khi thiếu columns (RAW_SCHEMA_COLUMNS_REQUIRED)', () => {
      const { pool } = makeMockPool();
      expect(
        () =>
          new RawRepository<UserRecord>(pool, UserRecordModel, {
            table: 'users',
            columns: {},
          }),
      ).toThrow(AppError);

      try {
        new RawRepository<UserRecord>(pool, UserRecordModel, {
          table: 'users',
          columns: {},
        });
      } catch (err) {
        expect(err).toMatchObject({
          status: 400,
          code: 'RAW_SCHEMA_COLUMNS_REQUIRED',
        });
      }
    });

    it('tự động dẫn xuất PgTableConfig từ @EntityMeta + @Field mà không cần khai báo columns thủ công', async () => {
      @EntityMeta({ table: 'auto_items', softDelete: true })
      class AutoItemEntity implements BaseRecord {
        @Field({ primary: true, optional: true })
        code!: string;

        id!: string;

        @Field({ length: 100 })
        displayName!: string;

        @Field({ column: 'unit_price_vnd', type: 'number' })
        unitPrice!: number;

        @Field({ type: 'boolean', default: true })
        isEnabled = true;

        @Field({ type: 'jsonb', nullable: true })
        extraMeta?: Record<string, unknown>;

        @Field({ hidden: true, nullable: true })
        internalKey?: string;

        @Field({ select: false, nullable: true })
        heavyBlob?: string;

        @Field({ type: 'timestamptz', optional: true })
        createdAt?: Date;

        @Field({ type: 'timestamptz', optional: true })
        updatedAt?: Date;

        @Field({ type: 'timestamptz', nullable: true })
        deletedAt?: Date | null;
      }

      const derived = deriveTable(AutoItemEntity);
      expect(derived.table).toBe('auto_items');
      expect(derived.idField).toBe('code');
      expect(derived.softDelete).toBe(true);
      expect(derived.columns).toMatchObject({
        code: { column: 'code' },
        displayName: { column: 'display_name', type: 'string' },
        unitPrice: { column: 'unit_price_vnd', type: 'number' },
        isEnabled: { column: 'is_enabled', type: 'boolean' },
        extraMeta: { column: 'extra_meta', type: 'json' },
        internalKey: { column: 'internal_key', hidden: true },
        heavyBlob: { column: 'heavy_blob', select: false },
      });

      const { pool, calls } = makeMockPool(() => ({
        rows: [
          {
            code: 'A1',
            display_name: 'Item',
            unit_price_vnd: '25000',
            is_enabled: 't',
            extra_meta: { ok: true },
            internal_key: 'sec',
          },
        ],
        rowCount: 1,
      }));
      const repo = new RawRepository(pool, AutoItemEntity);
      expect(repo.idField).toBe('code');
      expect(repo.supportsSoftDelete).toBe(true);

      const hit = await repo.getOne({ code: 'A1' });
      expect(hit.unitPrice).toBe(25000);
      expect(hit.isEnabled).toBe(true);
      expect(hit.extraMeta).toEqual({ ok: true });
      expect(hit.internalKey).toBe('sec');
      expect(JSON.parse(JSON.stringify(hit))).not.toHaveProperty('internalKey');
      expect(calls[0]!.sql).not.toContain('"heavy_blob"');
      expect(calls[0]!.sql).toContain('"deleted_at" IS NULL');

      expect(() => deriveTable(UserRecordModel)).toThrow(AppError);
      try {
        deriveTable(UserRecordModel);
      } catch (err) {
        expect(err).toMatchObject({
          status: 400,
          code: 'RAW_SCHEMA_TABLE_REQUIRED',
        });
      }
    });

    it('quoteIdent kiểm tra chặt identifier và từ chối SQL injection', () => {
      expect(quoteIdent('users')).toBe('"users"');
      expect(quoteIdent('public.users')).toBe('"public"."users"');
      expect(quoteIdent('_audit_2')).toBe('"_audit_2"');

      for (const bad of [
        '',
        'users; DROP TABLE users--',
        'users"name',
        '123bad',
        'a.b.c',
        'users name',
        '$bad',
      ]) {
        expect(() => quoteIdent(bad)).toThrow(AppError);
      }
    });

    it('resolveColumn chặn trường ngoài allowlist với QUERY_FIELD_NOT_ALLOWED và sort hướng không hợp lệ', async () => {
      const normalized = normalizeTable(USER_TABLE);
      expect(resolveColumn('firstName', normalized)).toBe('"first_name"');
      for (const badField of ['passwordHash', '$where']) {
        expect(() => resolveColumn(badField, normalized)).toThrow(AppError);
        try {
          resolveColumn(badField, normalized);
        } catch (err) {
          expect(err).toMatchObject({
            status: 400,
            code: 'QUERY_FIELD_NOT_ALLOWED',
          });
        }
      }

      const { pool } = makeMockPool();
      const repo = new RawRepository<UserRecord>(
        pool,
        UserRecordModel,
        USER_TABLE,
      );
      await expect(
        repo.getMany({ secret: 'x' } as Record<string, unknown>),
      ).rejects.toMatchObject({ status: 400, code: 'QUERY_FIELD_NOT_ALLOWED' });

      await expect(
        repo.getMany({}, { sort: { firstName: 'SIDEWAYS' as 'asc' } }),
      ).rejects.toMatchObject({ status: 400, code: 'QUERY_SORT_NOT_ALLOWED' });
    });
  });

  describe('Parameterized WHERE compiler & empty-filter safety', () => {
    const schema = normalizeTable(USER_TABLE);

    it('luôn bind $1, $2 cho mọi giá trị, không nội suy chuỗi độc hại và xử lý đủ operator', () => {
      const sqli = "'; DROP TABLE users; --";
      const compiled = compileWhere<UserRecord>(
        {
          email: sqli,
          age: { $gte: 18, $lt: 60 },
          status: { $in: ['active', 'pending'] },
          role: { $nin: ['banned'] },
          firstName: { $ilike: '%an\\_100\\%' },
          deletedAt: { $eq: null },
          $or: [{ role: 'admin' }, { status: 'vip' }],
        },
        schema,
        { withDeleted: true },
      );

      expect(compiled.sql).not.toContain(sqli);
      expect(compiled.sql).toContain('"email" = $1');
      expect(compiled.sql).toContain('"age" >= $2');
      expect(compiled.sql).toContain('"age" < $3');
      expect(compiled.sql).toContain('"status" IN ($4, $5)');
      expect(compiled.sql).toContain('"role" NOT IN ($6)');
      expect(compiled.sql).toContain(`"first_name" ILIKE $7 ESCAPE '\\'`);
      expect(compiled.sql).toContain('"deleted_at" IS NULL');
      expect(compiled.sql).toContain('("role" = $8 OR "status" = $9)');
      expect(compiled.params).toEqual([
        sqli,
        18,
        60,
        'active',
        'pending',
        'banned',
        '%an\\_100\\%',
        'admin',
        'vip',
      ]);
    });

    it('hỗ trợ { col: null }, $ne: null, $like, $in: [], $nin: [], $or: [] và bỏ qua undefined', () => {
      const c1 = compileWhere<UserRecord>(
        {
          email: undefined,
          age: null,
          status: { $ne: null },
          firstName: { $like: 'Ng%' },
          role: { $in: [] },
          id: { $nin: [] },
        },
        schema,
        { withDeleted: true },
      );
      expect(c1.sql).toBe(
        '"age" IS NULL AND "status" IS NOT NULL AND "first_name" LIKE $1 ESCAPE \'\\\' AND 1 = 0 AND 1 = 1',
      );
      expect(c1.params).toEqual(['Ng%']);

      const c2 = compileWhere<UserRecord>({ $or: [] }, schema, {
        withDeleted: true,
      });
      expect(c2.sql).toBe('1 = 0');
    });

    it('chặn filter rỗng sau khi loại undefined/$and:[] trên updateOne, updateMany, deleteOne, deleteMany', async () => {
      const { pool } = makeMockPool();
      const repo = new RawRepository<UserRecord>(
        pool,
        UserRecordModel,
        USER_TABLE,
      );

      for (const emptyWhere of [
        {},
        { email: undefined },
        { email: {} },
        { email: { $eq: undefined } },
        { role: { $nin: [] } },
        { $and: [] },
        { $and: [{}] },
        { $and: [{ role: { $nin: [] } }] },
        { $or: [{ email: undefined }] },
        { $or: [{ role: { $nin: [] } }] },
      ]) {
        await expect(
          repo.updateOne(emptyWhere, { firstName: 'x' }),
        ).rejects.toMatchObject({
          status: 400,
          code: 'EMPTY_FILTER_FORBIDDEN',
        });
        await expect(
          repo.updateMany(emptyWhere, { firstName: 'x' }),
        ).rejects.toMatchObject({
          status: 400,
          code: 'EMPTY_FILTER_FORBIDDEN',
        });
        await expect(repo.deleteOne(emptyWhere)).rejects.toMatchObject({
          status: 400,
          code: 'EMPTY_FILTER_FORBIDDEN',
        });
        await expect(repo.deleteMany(emptyWhere)).rejects.toMatchObject({
          status: 400,
          code: 'EMPTY_FILTER_FORBIDDEN',
        });
      }
    });

    it('tuần tự hóa jsonFields bằng JSON.stringify với ép kiểu ::jsonb trong WHERE', () => {
      const cArr = compileWhere<UserRecord>(
        { meta: ['x', 'y'] as unknown as Record<string, unknown> },
        schema,
        { withDeleted: true },
      );
      expect(cArr.sql).toBe('"meta"::jsonb = $1::jsonb');
      expect(cArr.params).toEqual(['["x","y"]']);

      const cObj = compileWhere<UserRecord>({ meta: { level: 3 } }, schema, {
        withDeleted: true,
      });
      expect(cObj.sql).toBe('"meta"::jsonb = $1::jsonb');
      expect(cObj.params).toEqual(['{"level":3}']);

      const cEmptyObj = compileWhere<UserRecord>({ meta: {} }, schema, {
        withDeleted: true,
      });
      expect(cEmptyObj.sql).toBe('"meta"::jsonb = $1::jsonb');
      expect(cEmptyObj.params).toEqual(['{}']);

      const cOps = compileWhere<UserRecord>(
        {
          meta: {
            $eq: { a: 1 },
            $ne: ['z'] as unknown as Record<string, unknown>,
          },
        },
        schema,
        { withDeleted: true },
      );
      expect(cOps.sql).toBe(
        '"meta"::jsonb = $1::jsonb AND "meta"::jsonb <> $2::jsonb',
      );
      expect(cOps.params).toEqual(['{"a":1}', '["z"]']);

      expect(() =>
        compileWhere<UserRecord>(
          { meta: { $regex: 'a' } as unknown as Record<string, unknown> },
          schema,
        ),
      ).toThrow(AppError);
    });
  });

  describe('CRUD, Soft Delete, Batch Union/Chunking, StreamKeyset & JSON fields', () => {
    it('chạy đủ create, getOne ({ nullable: true } & non-null), getMany, getMap, count, exists, getPage (withTotal true/false) và map snake_case/jsonFields', async () => {
      const now = new Date('2026-01-01T00:00:00Z');
      const dbRow = {
        id: 'u-1',
        email: 'a@b.com',
        first_name: 'An',
        status: 'active',
        role: 'user',
        age: 20,
        meta: { level: 3 },
        created_at: now,
        updated_at: now,
        deleted_at: null,
      };
      const dbRow2 = { ...dbRow, id: 'u-2', email: 'b@b.com' };

      const { pool, calls } = makeMockPool((sql) => {
        if (sql.startsWith('INSERT INTO')) {
          return { rows: [dbRow], rowCount: 1 };
        }
        if (sql.includes('COUNT(*) AS total')) {
          return { rows: [{ total: '3' }], rowCount: 1 };
        }
        if (sql.startsWith('SELECT 1 AS ok')) {
          return { rows: [{ ok: 1 }], rowCount: 1 };
        }
        if (sql.includes('LIMIT $2 OFFSET $3')) {
          return { rows: [dbRow, dbRow2], rowCount: 2 };
        }
        if (sql.includes('LIMIT $1 OFFSET $2')) {
          return { rows: [dbRow, dbRow2], rowCount: 2 };
        }
        return { rows: [dbRow], rowCount: 1 };
      });

      const repo = new RawRepository<UserRecord>(
        pool,
        UserRecordModel,
        USER_TABLE,
      );

      const created = await repo.create({
        email: 'a@b.com',
        firstName: 'An',
        status: 'active',
        role: 'user',
        meta: { level: 3 },
      });
      expect(created.firstName).toBe('An');
      expect(created.meta).toEqual({ level: 3 });
      expect(calls[0]!.sql).toContain('INSERT INTO "public"."users"');
      expect(calls[0]!.params).toContain('{"level":3}');

      const found = await repo.getOne({ id: 'u-1' }, { nullable: true });
      expect(found?.id).toBe('u-1');
      expect(calls[1]!.sql).toContain('"deleted_at" IS NULL');

      const withDeleted = await repo.getOne(
        { email: 'a@b.com' },
        { withDeleted: true, nullable: true },
      );
      expect(withDeleted?.email).toBe('a@b.com');
      expect(calls[2]!.sql).not.toContain('"deleted_at" IS NULL');

      const map = await repo.getMap('email', { status: 'active' });
      expect(map.get('a@b.com')?.id).toBe('u-1');

      const partialMap = await repo.getMap(
        'email',
        { status: 'active' },
        { select: ['firstName'] },
      );
      expect(partialMap.get('a@b.com')?.firstName).toBe('An');
      const partialCall = calls[calls.length - 1]!;
      expect(partialCall.sql).toContain('"first_name" AS "firstName"');
      expect(partialCall.sql).toContain('"email" AS "email"');

      await expect(
        repo.getMap('secretKey' as keyof UserRecord),
      ).rejects.toMatchObject({
        status: 400,
        code: 'QUERY_FIELD_NOT_ALLOWED',
      });

      expect(await repo.count({ status: 'active' })).toBe(3);
      expect(await repo.exists({ status: 'active' })).toBe(true);

      const pageWithTotal = await repo.getPage(
        { status: 'active' },
        { page: 1, limit: 2, withTotal: true },
      );
      expect(pageWithTotal).toMatchObject({
        total: 3,
        page: 1,
        limit: 2,
        totalPages: 2,
      });

      const pageProbe = await repo.getPage(
        {},
        { page: 1, limit: 1, withTotal: false },
      );
      expect(pageProbe.total).toBe(-1);
      expect(pageProbe.totalPages).toBe(-1);
      expect(pageProbe.data).toHaveLength(1);
      expect(calls[calls.length - 1]!.params).toEqual([1, 0]);
    });

    it('getOne, updateOne, deleteOne, restore ném 404 RECORD_NOT_FOUND khi 0 dòng; soft-delete áp dụng cả trên ghi và restore', async () => {
      const { pool, calls } = makeMockPool(() => ({ rows: [], rowCount: 0 }));
      const repo = new RawRepository<UserRecord>(
        pool,
        UserRecordModel,
        USER_TABLE,
      );

      await expect(repo.getOne({ id: 'missing' })).rejects.toMatchObject({
        status: 404,
        code: 'RECORD_NOT_FOUND',
      });
      await expect(repo.getOne({ email: 'missing' })).rejects.toMatchObject({
        status: 404,
        code: 'RECORD_NOT_FOUND',
      });
      await expect(
        repo.updateOne({ id: 'missing' }, { firstName: 'B' }),
      ).rejects.toMatchObject({ status: 404, code: 'RECORD_NOT_FOUND' });
      await expect(repo.deleteOne({ id: 'missing' })).rejects.toMatchObject({
        status: 404,
        code: 'RECORD_NOT_FOUND',
      });
      await expect(repo.restore('missing')).rejects.toMatchObject({
        status: 404,
        code: 'RECORD_NOT_FOUND',
      });

      expect(calls[2]!.sql).toContain(
        'WHERE "id" = $3 AND "deleted_at" IS NULL RETURNING',
      );
      expect(calls[3]!.sql).toBe(
        'UPDATE "public"."users" SET "deleted_at" = $1, "updated_at" = $1 WHERE "id" = $2 AND "deleted_at" IS NULL',
      );
      expect(calls[4]!.sql).toContain('"id" = $2 AND "deleted_at" IS NOT NULL');

      await expect(
        repo.updateOne({ status: 'pending' }, { firstName: 'C' }),
      ).rejects.toMatchObject({ status: 404, code: 'RECORD_NOT_FOUND' });
      expect(calls[5]!.sql).toContain(
        'WITH "_target" AS (SELECT "id" FROM "public"."users" WHERE "status" = $3 AND "deleted_at" IS NULL LIMIT 1 FOR UPDATE)',
      );

      await expect(repo.deleteOne({ status: 'pending' })).rejects.toMatchObject(
        { status: 404, code: 'RECORD_NOT_FOUND' },
      );
      expect(calls[6]!.sql).toContain(
        'WITH "_target" AS (SELECT "id" FROM "public"."users" WHERE "status" = $2 AND "deleted_at" IS NULL LIMIT 1 FOR UPDATE)',
      );
    });

    it('deleteMany hỗ trợ xóa cứng khi softDelete=false, xóa mềm mặc định và hard: true khi softDelete=true', async () => {
      const { pool, calls } = makeMockPool(() => ({ rows: [], rowCount: 2 }));
      const hardRepo = new RawRepository<OrderRecord>(
        pool,
        OrderRecordModel,
        ORDER_TABLE,
      );
      expect(hardRepo.supportsSoftDelete).toBe(false);

      await expect(hardRepo.deleteMany({ userId: 'u-1' })).resolves.toEqual({
        count: 2,
      });
      expect(calls[0]!.sql).toBe('DELETE FROM "orders" WHERE "user_id" = $1');

      const softRepo = new RawRepository<OrderRecord>(pool, OrderRecordModel, {
        ...ORDER_TABLE,
        softDelete: true,
      });
      expect(softRepo.supportsSoftDelete).toBe(true);

      await softRepo.deleteMany({ userId: 'u-1' });
      expect(calls[1]!.sql).toContain(
        'UPDATE "orders" SET "deleted_at" = $1, "updated_at" = $1 WHERE "user_id" = $2 AND "deleted_at" IS NULL',
      );

      await softRepo.deleteMany({ userId: 'u-1' }, { hard: true });
      expect(calls[2]!.sql).toBe('DELETE FROM "orders" WHERE "user_id" = $1');

      await softRepo
        .restore('ord-1', { scope: { userId: 'u-1' } })
        .catch(() => {});
      expect(calls[3]!.sql).toContain(
        '("id" = $2 AND "deleted_at" IS NOT NULL) AND "user_id" = $3',
      );
    });

    it('insertMany dùng DEFAULT cho ô undefined; upsertMany nhóm theo chữ ký cột và chia chunk <= 60k params', async () => {
      const { pool, calls } = makeMockPool((sql) => {
        if (sql.startsWith('INSERT INTO')) return { rows: [], rowCount: null };
        return { rows: [], rowCount: 0 };
      });
      const repo = new RawRepository<UserRecord>(
        pool,
        UserRecordModel,
        USER_TABLE,
      );

      const upsertRes = await repo.upsertMany(
        [
          { email: 'a@b.com', firstName: 'A' },
          { email: 'b@b.com', firstName: 'B', meta: { tag: 1 }, age: 25 },
        ],
        ['email'],
      );
      expect(upsertRes).toEqual({ count: 2 });

      const upsertCalls = calls.filter((c) => c.sql.startsWith('INSERT INTO'));
      expect(upsertCalls).toHaveLength(2);
      expect(upsertCalls[0]!.sql).toContain(
        'ON CONFLICT ("email") DO UPDATE SET',
      );
      expect(upsertCalls[0]!.sql).toContain(
        '"first_name" = EXCLUDED."first_name"',
      );
      expect(upsertCalls[0]!.sql).not.toContain('"meta" = EXCLUDED."meta"');
      expect(upsertCalls[0]!.sql).not.toContain('"age" = EXCLUDED."age"');
      expect(upsertCalls[0]!.sql).not.toContain('"id" = EXCLUDED."id"');
      expect(upsertCalls[0]!.sql).not.toContain(
        '"created_at" = EXCLUDED."created_at"',
      );
      expect(upsertCalls[0]!.sql).not.toContain('"email" = EXCLUDED."email"');

      expect(upsertCalls[1]!.sql).toContain('"meta" = EXCLUDED."meta"');
      expect(upsertCalls[1]!.sql).toContain('"age" = EXCLUDED."age"');
      expect(upsertCalls[1]!.params).toContain('{"tag":1}');

      calls.length = 0;
      const bigBatch = Array.from({ length: 15_000 }, (_, i) => ({
        email: `u${i}@b.com`,
        firstName: `N${i}`,
        status: 'active',
      }));
      const bulkRes = await repo.insertMany(bigBatch, { chunkSize: 15_000 });
      expect(bulkRes).toEqual({ count: 15_000 });
      const insertCalls = calls.filter((c) => c.sql.startsWith('INSERT INTO'));
      expect(insertCalls.length).toBeGreaterThanOrEqual(2);
      for (const c of insertCalls) {
        expect(c.params.length).toBeLessThanOrEqual(60_000);
      }

      calls.length = 0;
      await expect(
        repo.insertMany(
          [
            { email: 'c1@b.com', firstName: 'C1' },
            { email: 'c2@b.com', firstName: 'C2' },
          ],
          { chunkSize: 0 },
        ),
      ).resolves.toEqual({ count: 2 });
      expect(calls.filter((c) => c.sql.startsWith('INSERT INTO'))).toHaveLength(
        2,
      );

      calls.length = 0;
      await expect(
        repo.insertMany([{ email: 'c3@b.com', firstName: 'C3' }], {
          chunkSize: -5,
        }),
      ).resolves.toEqual({ count: 1 });
      expect(calls.filter((c) => c.sql.startsWith('INSERT INTO'))).toHaveLength(
        1,
      );
    });

    it('streamKeyset đóng ngoặc (<where>) AND "id" > $cursor, luôn chọn idField và chạy hết batch', async () => {
      const { pool, calls } = makeMockPool((_sql, params) => {
        const cursor = params.length === 4 ? String(params[2]) : undefined;
        if (!cursor) {
          return {
            rows: [
              { id: 'id-1', email: '1@b.com' },
              { id: 'id-2', email: '2@b.com' },
            ],
            rowCount: 2,
          };
        }
        return {
          rows: [{ id: 'id-3', email: '3@b.com' }],
          rowCount: 1,
        };
      });

      const repo = new RawRepository<UserRecord>(
        pool,
        UserRecordModel,
        USER_TABLE,
      );
      const collected: UserRecord[] = [];
      for await (const batch of repo.streamKeyset(
        { $or: [{ role: 'admin' }, { status: 'active' }] },
        { select: ['email'], batchSize: 2 },
      )) {
        collected.push(...batch);
      }

      expect(collected.map((r) => r.id)).toEqual(['id-1', 'id-2', 'id-3']);
      expect(calls[0]!.sql).toBe(
        'SELECT "email" AS "email", "id" AS "id" FROM "public"."users" WHERE ("role" = $1 OR "status" = $2) AND "deleted_at" IS NULL ORDER BY "id" ASC LIMIT $3',
      );
      expect(calls[1]!.sql).toBe(
        'SELECT "email" AS "email", "id" AS "id" FROM "public"."users" WHERE (("role" = $1 OR "status" = $2) AND "id" > $3) AND "deleted_at" IS NULL ORDER BY "id" ASC LIMIT $4',
      );
      expect(calls[1]!.params).toEqual(['admin', 'active', 'id-2', 2]);
    });

    it('raw() thực thi SQL với placeholder $1, $2 trên executor đúng', async () => {
      const { pool, calls } = makeMockPool(() => ({
        rows: [{ total: 42 }],
        rowCount: 1,
      }));
      const repo = new RawRepository<UserRecord>(
        pool,
        UserRecordModel,
        USER_TABLE,
      );
      const rows = await repo.raw<{ total: number }>(
        'SELECT COUNT(*)::int AS total FROM public.users WHERE status = $1',
        ['active'],
      );
      expect(rows).toEqual([{ total: 42 }]);
      expect(calls[0]!.params).toEqual(['active']);
    });
  });

  describe('Transactions, Nested Savepoints, Ambient AsyncLocalStorage & NestJS DI', () => {
    it('chạy BEGIN / COMMIT / client.release() khi thành công và ROLLBACK khi lỗi', async () => {
      const { pool, calls, clients } = makeMockPool();
      const repo = new RawRepository<UserRecord>(
        pool,
        UserRecordModel,
        USER_TABLE,
      );

      await repo.transactional(async () => {
        await repo.count({ status: 'active' });
      });
      expect(calls.map((c) => c.sql)).toEqual([
        'BEGIN',
        'SELECT COUNT(*) AS total FROM "public"."users" WHERE "status" = $1 AND "deleted_at" IS NULL',
        'COMMIT',
      ]);
      expect(calls[1]!.target).toBe('client1');
      expect(clients[0]!.release).toHaveBeenCalledTimes(1);

      calls.length = 0;
      await expect(
        repo.transactional(async () => {
          await repo.count({ status: 'active' });
          throw new Error('tx-boom');
        }),
      ).rejects.toThrow('tx-boom');
      expect(calls.map((c) => c.sql)).toEqual([
        'BEGIN',
        'SELECT COUNT(*) AS total FROM "public"."users" WHERE "status" = $1 AND "deleted_at" IS NULL',
        'ROLLBACK',
      ]);
      expect(clients[1]!.release).toHaveBeenCalledTimes(1);
    });

    it('lồng SAVEPOINT, ROLLBACK TO SAVEPOINT khi nhánh con lỗi nhưng outer tx vẫn COMMIT, và chia sẻ ambient tx cùng pool kể cả với existingTx', async () => {
      const { pool, calls, makeClient } = makeMockPool();
      const userRepo = new RawRepository<UserRecord>(
        pool,
        UserRecordModel,
        USER_TABLE,
      );
      const orderRepo = new RawRepository<OrderRecord>(
        pool,
        OrderRecordModel,
        ORDER_TABLE,
      );

      await userRepo.transactional(async () => {
        await userRepo.count({ status: 'active' });
        await expect(
          orderRepo.transactional(async () => {
            await orderRepo.count({ userId: 'u-1' });
            throw new Error('inner-err');
          }),
        ).rejects.toThrow('inner-err');
        await orderRepo.count({ userId: 'u-2' });
      });

      expect(calls.map((c) => c.sql)).toEqual([
        'BEGIN',
        'SELECT COUNT(*) AS total FROM "public"."users" WHERE "status" = $1 AND "deleted_at" IS NULL',
        'SAVEPOINT sp_1',
        'SELECT COUNT(*) AS total FROM "orders" WHERE "user_id" = $1',
        'ROLLBACK TO SAVEPOINT sp_1',
        'RELEASE SAVEPOINT sp_1',
        'SELECT COUNT(*) AS total FROM "orders" WHERE "user_id" = $1',
        'COMMIT',
      ]);
      expect(calls.every((c) => c.target === 'client1')).toBe(true);

      calls.length = 0;
      const extClient = makeClient('ext');
      await withTx(
        pool,
        async () => {
          await orderRepo.count({ userId: 'u-9' });
        },
        extClient,
      );
      expect(calls).toEqual([
        { target: 'ext', sql: 'SAVEPOINT sp_2', params: [] },
        {
          target: 'ext',
          sql: 'SELECT COUNT(*) AS total FROM "orders" WHERE "user_id" = $1',
          params: ['u-9'],
        },
        { target: 'ext', sql: 'RELEASE SAVEPOINT sp_2', params: [] },
      ]);

      calls.length = 0;
      await userRepo.transactional(async () => {
        await userRepo.transactional(async () => {
          await orderRepo.transactional(async () => {
            await orderRepo.count({ userId: 'u-10' });
          });
        });
      });
      const savepoints = calls
        .map((c) => c.sql)
        .filter((s) => s.startsWith('SAVEPOINT '));
      expect(savepoints).toEqual(['SAVEPOINT sp_3', 'SAVEPOINT sp_4']);
      expect(new Set(savepoints).size).toBe(2);

      await expect(
        userRepo.getOne({ id: '1' }, { nullable: true, tx: { bad: true } }),
      ).rejects.toMatchObject({ status: 400, code: 'INVALID_TX_HANDLE' });
    });

    it('NestJS DI với PgPoolProvider, @InjectPgPool, BaseService và OnModuleDestroy gọi pool.end()', async () => {
      @Injectable()
      class UserPgRepo extends RawRepository<UserRecord> {
        constructor(@InjectPgPool('main') pool: PgPool) {
          super(pool, UserRecordModel, USER_TABLE);
        }
      }

      @Injectable()
      class UserPgService extends BaseService<UserRecord> {
        constructor(repo: BaseRepository<UserRecord>) {
          super(repo);
        }
      }

      const moduleRef = await Test.createTestingModule({
        providers: [
          PgPoolProvider(DEFAULT_PG_POOL_TOKEN, () => ({
            host: '127.0.0.1',
            port: 55432,
            database: 'test_db',
          })),
          UserPgRepo,
          {
            provide: UserPgService,
            useFactory: (repo: UserPgRepo) => new UserPgService(repo),
            inject: [UserPgRepo],
          },
        ],
      }).compile();

      const managedPool = moduleRef.get<ManagedPgPool>(DEFAULT_PG_POOL_TOKEN);
      const endSpy = jest
        .spyOn(managedPool, 'end')
        .mockResolvedValue(undefined);
      const svc = moduleRef.get(UserPgService);

      expect(svc.repo).toBeInstanceOf(RawRepository);
      expect(svc.repo.supportsSoftDelete).toBe(true);

      await moduleRef.close();
      expect(endSpy).toHaveBeenCalledTimes(1);

      const realPool = openPgPool({ host: '127.0.0.1', port: 55432 });
      await realPool.end();
    });
  });
});
