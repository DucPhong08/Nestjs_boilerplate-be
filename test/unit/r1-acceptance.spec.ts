import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { ConfigService } from '@nestjs/config';
import type { JwtService } from '@nestjs/jwt';
import { Role } from '@/common/constants';
import { attachHiddenFields } from '@/infra/repositories/common/helpers';
import { RawRepository } from '@/infra/repositories/postgres/raw.repository';
import {
  pgPoolConfig,
  type PgClient,
  type PgPool,
  type PgQueryResult,
  mapRow,
  queryOneOrThrow,
  currentTx,
  poolScopeKey,
  runInTx,
} from '@/infra/repositories/postgres/postgres.module';
import { AuditLog } from '@/modules/audit-logs/entities/audit-log.entity';
import { AuditLogService } from '@/modules/audit-logs/services/audit-log.service';
import { AuthProvider } from '@/modules/auth/auth.types';
import {
  SessionRepository,
  type SessionWithUser,
} from '@/modules/auth/repositories/session.repository';
import { SessionService } from '@/modules/auth/services/session.service';
import { SettingKey } from '@/modules/settings/dto/setting.dto';
import { Setting } from '@/modules/settings/entities/setting.entity';
import { SettingService } from '@/modules/settings/services/setting.service';
import { User } from '@/modules/users/entities/user.entity';
import { UserRepository } from '@/modules/users/repositories/user.repository';
import { UserService } from '@/modules/users/services/user.service';

interface RecordedQuery {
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
  const calls: RecordedQuery[] = [];
  const clients: Array<PgClient & { release: jest.Mock }> = [];
  let seq = 0;

  const execCall = (
    target: string,
    sql: string,
    params: readonly unknown[] = [],
  ): Promise<PgQueryResult> => {
    calls.push({ target, sql, params: [...params] });
    if (handler) return Promise.resolve(handler(sql, params, target));
    return Promise.resolve({ rows: [], rowCount: 0 });
  };

  const makeQueryFn = (target: string): PgClient['query'] => {
    const spy = jest.fn((sql: string, p?: readonly unknown[]) =>
      execCall(target, sql, p),
    );
    return <R = Record<string, unknown>>(
      sql: string,
      p?: readonly unknown[],
    ): Promise<PgQueryResult<R>> => spy(sql, p) as Promise<PgQueryResult<R>>;
  };

  const pool: PgPool = {
    query: makeQueryFn('pool'),
    connect: jest.fn(() => {
      const client: PgClient & { release: jest.Mock } = {
        query: makeQueryFn(`client${++seq}`),
        release: jest.fn(),
      };
      clients.push(client);
      return Promise.resolve(client);
    }),
    end: jest.fn().mockResolvedValue(undefined),
  };

  return { pool, calls, clients };
}

function walkTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist') continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkTsFiles(full));
    else if (entry.isFile() && entry.name.endsWith('.ts')) out.push(full);
  }
  return out;
}

describe('Backend R1 Black-Box Acceptance & Regression Contract', () => {
  describe('1. Zero-ORM imports across ORM-free layers & removed legacy layers', () => {
    it('chứa 0 import/require ORM trong các tầng ORM-free của src/ và các spec non-ORM trong test/', () => {
      const root = process.cwd();
      const ormFreeSrcFiles = [
        ...walkTsFiles(join(root, 'src/common')),
        ...walkTsFiles(join(root, 'src/infra/repositories/postgres')),
        ...walkTsFiles(join(root, 'src/infra/repositories/common')),
        ...walkTsFiles(join(root, 'src/infra/controllers')),
        ...walkTsFiles(join(root, 'src/infra/services')),
        ...walkTsFiles(join(root, 'src/infra/query')),
        ...walkTsFiles(join(root, 'src/infra/dto')),
        ...walkTsFiles(join(root, 'src/infra/excel')),
        ...walkTsFiles(join(root, 'src/infra/exchange')),
        ...walkTsFiles(join(root, 'src/infra/cache')),
        ...walkTsFiles(join(root, 'src/infra/monitoring')),
        ...walkTsFiles(join(root, 'src/infra/websocket')),
        ...walkTsFiles(join(root, 'src/modules')).filter(
          (f) => !f.endsWith('-orm.repository.ts'),
        ),
      ];
      const nonOrmTestFiles = walkTsFiles(join(root, 'test')).filter(
        (f) =>
          !f.includes('dual-repository') &&
          !f.includes('mikro') &&
          !f.includes('mongo'),
      );
      const files = [...ormFreeSrcFiles, ...nonOrmTestFiles];
      const ormImportRe =
        /(?:^|\n)\s*(?:import|export)\s+(?:type\s+)?(?:[^'"\n]*?\s+from\s+)?['"](?:@mikro-orm\/|typeorm|prisma|@prisma\/|sequelize|mongoose|knex)|(?:import|require)\(\s*['"](?:@mikro-orm\/|typeorm|prisma|@prisma\/|sequelize|mongoose|knex)/m;

      expect(files.length).toBeGreaterThan(20);
      for (const file of files) {
        const content = readFileSync(file, 'utf8');
        expect(content).not.toMatch(ormImportRe);
      }
    });

    it('đã gỡ bỏ hoàn toàn src/database, raw/, repository-token.ts và mọi *-repository.interface.ts của module', () => {
      const root = process.cwd();
      const removedPaths = [
        'src/database',
        'src/infra/repositories/raw',
        'src/infra/repositories/common/repository-token.ts',
        'src/modules/auth/repositories/session-repository.interface.ts',
        'src/modules/users/repositories/user-repository.interface.ts',
        'src/modules/settings/repositories/setting-repository.interface.ts',
        'src/modules/audit-logs/repositories/audit-log-repository.interface.ts',
      ];
      for (const rel of removedPaths) {
        expect(existsSync(join(root, rel))).toBe(false);
      }

      const allSrc = walkTsFiles(join(root, 'src'));
      const repoInterfaces = allSrc.filter((f) =>
        f.endsWith('-repository.interface.ts'),
      );
      expect(repoInterfaces).toEqual([]);
      expect(
        existsSync(join(root, 'src/infra/repositories/common/repository.ts')),
      ).toBe(true);
    });
  });

  describe('2. pgPoolConfig fail-fast, timezone/schema/SSL & prod guard', () => {
    it.each([
      { env: { DB_MAIN_DRIVER: 'mongo' } },
      { env: { DB_MAIN_DRIVER: 'MongoDB' } },
      { env: { DB_MAIN_URI: 'mongodb://localhost:27017/app' } },
      { env: { DB_LOGS_URI: 'mongodb+srv://cluster.example.com/logs' } },
    ])('fail-fast khi cấu hình MongoDB ($env)', ({ env }) => {
      const saved = { ...process.env };
      try {
        Object.assign(process.env, env);
        const ctx = 'DB_LOGS_URI' in env ? 'logs' : 'main';
        expect(() => pgPoolConfig(ctx)).toThrow(/MongoDB/i);
      } finally {
        process.env = saved;
      }
    });

    it('xử lý mặc định TIMEZONE +07:00, chặn TIMEZONE/SCHEMA chứa ký tự nguy hiểm, SSL false/true, connectionString & prod DB required', () => {
      const saved = { ...process.env };
      try {
        delete process.env.DB_MAIN_TIMEZONE;
        delete process.env.DB_MAIN_SCHEMA;
        delete process.env.DB_MAIN_SSL;
        delete process.env.DB_MAIN_URI;
        delete process.env.DB_MAIN_DRIVER;

        const defaults = pgPoolConfig('main');
        expect(defaults.options).toBe('-c timezone=+07:00');
        expect(defaults.ssl).toBeUndefined();

        process.env.DB_MAIN_SSL = 'false';
        expect(pgPoolConfig('main').ssl).toBe(false);

        process.env.DB_MAIN_SSL = 'true';
        delete process.env.DB_MAIN_SSL_REJECT_UNAUTHORIZED;
        expect(pgPoolConfig('main').ssl).toBe(true);

        process.env.DB_MAIN_URI = 'postgresql://user:pass@db:5432/prod';
        expect(pgPoolConfig('main')).toMatchObject({
          connectionString: 'postgresql://user:pass@db:5432/prod',
        });

        process.env.DB_MAIN_TIMEZONE = 'UTC; DROP TABLE users';
        expect(() => pgPoolConfig('main')).toThrow(/TIMEZONE/);

        process.env.DB_MAIN_TIMEZONE = 'UTC';
        process.env.DB_MAIN_SCHEMA = 'public; --';
        expect(() => pgPoolConfig('main')).toThrow(/SCHEMA/);

        delete process.env.DB_MAIN_SCHEMA;
        delete process.env.DB_MAIN_URI;
        delete process.env.DB_MAIN_DATABASE;
        delete process.env.MODE;
        process.env.NODE_ENV = 'production';
        expect(() => pgPoolConfig('main')).toThrow(/DB_MAIN_DATABASE/);
      } finally {
        process.env = saved;
      }
    });
  });

  describe('3. tx.ts — rollbackFailed release(true), savepoint drop tolerance & pool isolation', () => {
    it('gọi client.release(true) khi ROLLBACK thất bại và giữ nguyên lỗi gốc', async () => {
      const { pool, clients } = makeMockPool((sql) => {
        if (sql === 'ROLLBACK') {
          return Promise.reject(new Error('connection-lost-on-rollback'));
        }
        return { rows: [], rowCount: 0 };
      });

      await expect(
        runInTx(pool, () => Promise.reject(new Error('domain-failure'))),
      ).rejects.toThrow('domain-failure');

      expect(clients[0]!.release).toHaveBeenCalledWith(true);
    });

    it('bỏ qua lỗi ROLLBACK TO SAVEPOINT để giữ nguyên lỗi gốc của nhánh con', async () => {
      const { pool } = makeMockPool((sql) => {
        if (sql.startsWith('ROLLBACK TO SAVEPOINT')) {
          return Promise.reject(new Error('savepoint-gone'));
        }
        return { rows: [], rowCount: 0 };
      });

      await runInTx(pool, async () => {
        await expect(
          runInTx(pool, () => Promise.reject(new Error('inner-root-cause'))),
        ).rejects.toThrow('inner-root-cause');
      });
    });

    it('existingTx === pool mở BEGIN mới thay vì savepoint, và mỗi pool giữ AsyncLocalStorage scope riêng', async () => {
      const main = makeMockPool();
      const logs = makeMockPool();

      await runInTx(
        main.pool,
        async (mainTx) => {
          expect(currentTx(poolScopeKey(main.pool))).toBe(mainTx);
          expect(currentTx(poolScopeKey(logs.pool))).toBeUndefined();

          await runInTx(logs.pool, async (logsTx) => {
            expect(logsTx).not.toBe(mainTx);
            expect(currentTx(poolScopeKey(logs.pool))).toBe(logsTx);
            await Promise.resolve();
          });
        },
        main.pool,
      );

      expect(main.calls.map((c) => c.sql)).toEqual(['BEGIN', 'COMMIT']);
      expect(logs.calls.map((c) => c.sql)).toEqual(['BEGIN', 'COMMIT']);
    });
  });

  describe('4. query.ts — queryOneOrThrow errorCode, mapRow coercion & non-enumerable toJSON()', () => {
    it('queryOneOrThrow hỗ trợ errorCode tùy chỉnh, mapRow ép strings/booleans/null an toàn và attachHiddenFields tạo toJSON non-enumerable', async () => {
      const { pool } = makeMockPool(() => ({ rows: [], rowCount: 0 }));

      await expect(
        queryOneOrThrow(pool, 'SELECT 1', [], { errorCode: 'CUSTOM_MISSING' }),
      ).rejects.toMatchObject({ status: 404, code: 'CUSTOM_MISSING' });

      const mapped = mapRow<{
        code: string;
        flagFalse: boolean;
        flagZero: boolean;
        emptyVal: null;
        secret: string;
      }>(
        {
          code: 1001,
          flag_false: 'f',
          flag_zero: '0',
          empty_val: null,
          secret: 's3cr3t',
        },
        {
          camelCaseKeys: true,
          strings: ['code'],
          booleans: ['flagFalse', 'flagZero'],
          hidden: ['secret'],
        },
      );

      expect(mapped.code).toBe('1001');
      expect(mapped.flagFalse).toBe(false);
      expect(mapped.flagZero).toBe(false);
      expect(mapped.emptyVal).toBeNull();
      expect(mapped.secret).toBe('s3cr3t');
      expect(
        Object.getOwnPropertyDescriptor(mapped, 'toJSON')?.enumerable,
      ).toBe(false);
      expect(Object.keys(mapped)).not.toContain('toJSON');
      expect(JSON.parse(JSON.stringify(mapped))).toEqual({
        code: '1001',
        flagFalse: false,
        flagZero: false,
        emptyVal: null,
      });

      const baseObj = {
        id: 'x',
        token: 'tok',
        toJSON() {
          return { id: this.id, token: this.token, computed: true };
        },
      };
      attachHiddenFields(baseObj, ['token']);
      expect(JSON.parse(JSON.stringify(baseObj))).toEqual({
        id: 'x',
        computed: true,
      });
    });
  });

  describe('5. SessionRepository & SessionService full black-box contracts', () => {
    const baseUserRow = {
      u_id: 'u-1',
      u_email: 'user@example.com',
      u_role: Role.USER,
      u_is_active: true,
      u_deleted_at: null,
    };

    const makeSessionRow = (overrides: Record<string, unknown> = {}) => {
      const now = new Date('2026-06-01T00:00:00Z');
      return {
        id: 's-1',
        user_id: 'u-1',
        refresh_token_hash: 'hash-1',
        is_revoked: false,
        revoked_at: null,
        expires_at: new Date(Date.now() + 3_600_000),
        ip_address: '10.0.0.1',
        user_agent: 'Mozilla',
        created_at: now,
        updated_at: now,
        deleted_at: null,
        ...baseUserRow,
        ...overrides,
      };
    };

    it('SessionRepository: create, getByHash JOIN, rotate atomic guard & revokeAllByUser không có exceptSessionId', async () => {
      const { pool, calls } = makeMockPool((sql) => {
        if (sql.startsWith('INSERT INTO "sessions"')) {
          return { rows: [makeSessionRow()], rowCount: 1 };
        }
        if (sql.includes('s."refresh_token_hash" = $1')) {
          return { rows: [makeSessionRow()], rowCount: 1 };
        }
        if (sql.startsWith('UPDATE "sessions"\n')) {
          return { rows: [], rowCount: 0 };
        }
        return { rows: [], rowCount: 2 };
      });

      const repo = new SessionRepository(pool);
      const created = await repo.create({
        userId: 'u-1',
        refreshTokenHash: 'hash-1',
        expiresAt: new Date(Date.now() + 60_000),
        ipAddress: '10.0.0.1',
        userAgent: 'Mozilla',
      });
      expect(created.userId).toBe('u-1');
      expect(created.isRevoked).toBe(false);
      expect(created.refreshTokenHash).toBe('hash-1');
      expect(JSON.parse(JSON.stringify(created))).not.toHaveProperty(
        'refreshTokenHash',
      );
      expect(calls[0]!.sql).toContain('INSERT INTO "sessions"');

      const byHash = await repo.getByHash('hash-1');
      expect(byHash?.user.email).toBe('user@example.com');
      expect(calls[1]!.sql).toContain('INNER JOIN "users"');
      expect(calls[1]!.params).toEqual(['hash-1']);

      const rotated = await repo.rotate({
        sessionId: 's-1',
        currentHash: 'stale-hash',
        nextHash: 'hash-2',
        expiresAt: new Date(Date.now() + 60_000),
      });
      expect(rotated).toBe(false);
      expect(calls[2]!.sql).toContain(
        'WHERE "id" = $6 AND "refresh_token_hash" = $7 AND "is_revoked" = false AND "expires_at" > $8 AND "deleted_at" IS NULL',
      );

      const sessionSvc = new SessionService(
        repo,
        { sign: jest.fn(), verify: jest.fn() } as unknown as JwtService,
        { get: jest.fn().mockReturnValue({}) } as unknown as ConfigService,
      );
      const revokedCount = await sessionSvc.revokeAll('u-1');
      expect(revokedCount).toBe(2);
      expect(calls[3]!.sql).not.toContain('"id" <>');
      expect(calls[3]!.sql).toContain(
        '("user_id" = $4 AND "is_revoked" = $5) AND "deleted_at" IS NULL',
      );
      expect(calls[3]!.params).toEqual([
        true,
        expect.any(Date),
        expect.any(Date),
        'u-1',
        false,
      ]);

      await sessionSvc.revokeAll('u-1', 's-keep');
      expect(calls[4]!.sql).toContain('"id" <> $6');
      expect(calls[4]!.params).toContain('s-keep');
    });

    it('SessionService: create, validate, authenticate & rotate xử lý đúng token hashing, session revoked/expired/disabled và replay race', async () => {
      const future = new Date(Date.now() + 3_600_000);
      const past = new Date(Date.now() - 60_000);
      const sha256 = (s: string) =>
        createHash('sha256').update(s).digest('hex');

      const baseSessionWithUser = (
        overrides: Partial<SessionWithUser> = {},
      ): SessionWithUser => ({
        id: 's-1',
        userId: 'u-1',
        refreshTokenHash: sha256('raw-refresh'),
        isRevoked: false,
        expiresAt: future,
        ipAddress: '1.1.1.1',
        userAgent: 'UA',
        createdAt: new Date(),
        updatedAt: new Date(),
        deletedAt: null,
        user: {
          id: 'u-1',
          email: 'u@x.com',
          role: Role.USER,
          isActive: true,
          deletedAt: null,
        },
        ...overrides,
      });

      const repo = {
        create: jest.fn().mockResolvedValue(baseSessionWithUser()),
        getWithUser: jest.fn(),
        getByHash: jest.fn(),
        rotate: jest.fn(),
        updateMany: jest
          .fn()
          .mockResolvedValueOnce({ count: 1 })
          .mockResolvedValueOnce({ count: 3 }),
      } as unknown as SessionRepository;

      const jwt = {
        sign: jest.fn().mockReturnValue('signed-access-jwt'),
        verify: jest.fn(),
      } as unknown as JwtService;

      const cfg = {
        get: jest.fn().mockReturnValue({
          jwtExpiresIn: '15m',
          jwtRefreshExpiresIn: '7d',
        }),
      } as unknown as ConfigService;

      const svc = new SessionService(repo, jwt, cfg);
      const user = Object.assign(new User(), {
        id: 'u-1',
        email: 'u@x.com',
        role: Role.USER,
        provider: AuthProvider.LOCAL,
      });

      const created = await svc.create(user, {
        ipAddress: '1.1.1.1',
        userAgent: 'UA',
      });
      expect(created.tokens.accessToken).toBe('signed-access-jwt');
      expect(created.tokens.tokenType).toBe('Bearer');
      expect(created.tokens.expiresIn).toBe(900);
      expect(repo.create).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: 'u-1',
          refreshTokenHash: sha256(created.tokens.refreshToken),
          isRevoked: false,
        }),
      );

      // validate() branches
      (repo.getWithUser as jest.Mock).mockResolvedValueOnce(null);
      await expect(svc.validate('s-1')).resolves.toBeNull();

      (repo.getWithUser as jest.Mock).mockResolvedValueOnce(
        baseSessionWithUser({ isRevoked: true }),
      );
      await expect(svc.validate('s-1')).resolves.toBeNull();

      (repo.getWithUser as jest.Mock).mockResolvedValueOnce(
        baseSessionWithUser({ expiresAt: past }),
      );
      await expect(svc.validate('s-1')).resolves.toBeNull();

      (repo.getWithUser as jest.Mock).mockResolvedValueOnce(
        baseSessionWithUser({
          user: { ...baseSessionWithUser().user, isActive: false },
        }),
      );
      await expect(svc.validate('s-1')).resolves.toBeNull();

      (repo.getWithUser as jest.Mock).mockResolvedValueOnce(
        baseSessionWithUser({
          user: { ...baseSessionWithUser().user, deletedAt: new Date() },
        }),
      );
      await expect(svc.validate('s-1')).resolves.toBeNull();

      (repo.getWithUser as jest.Mock).mockResolvedValueOnce(
        baseSessionWithUser(),
      );
      await expect(svc.validate('s-1')).resolves.toMatchObject({ id: 's-1' });

      // authenticate()
      (jwt.verify as jest.Mock).mockReturnValueOnce({
        sub: 'u-1',
        sessionId: 's-1',
        type: 'access',
        exp: 9999999,
      });
      (repo.getWithUser as jest.Mock).mockResolvedValueOnce(
        baseSessionWithUser(),
      );
      await expect(svc.authenticate('jwt')).resolves.toEqual({
        user: {
          id: 'u-1',
          email: 'u@x.com',
          role: Role.USER,
          sessionId: 's-1',
        },
        exp: 9999999,
      });

      (jwt.verify as jest.Mock).mockReturnValueOnce({
        sub: 'u-other',
        sessionId: 's-1',
        type: 'access',
      });
      (repo.getWithUser as jest.Mock).mockResolvedValueOnce(
        baseSessionWithUser(),
      );
      await expect(svc.authenticate('jwt')).rejects.toMatchObject({
        status: 401,
        code: 'error-session-revoked',
      });

      // rotate() branches
      await expect(svc.rotate('')).rejects.toMatchObject({
        status: 401,
        code: 'error-invalid-refresh-token',
      });

      (repo.getByHash as jest.Mock).mockResolvedValueOnce(
        baseSessionWithUser({ expiresAt: past }),
      );
      await expect(svc.rotate('raw-refresh')).rejects.toMatchObject({
        status: 401,
        code: 'error-token-expired',
      });

      (repo.getByHash as jest.Mock).mockResolvedValueOnce(
        baseSessionWithUser({
          user: { ...baseSessionWithUser().user, isActive: false },
        }),
      );
      await expect(svc.rotate('raw-refresh')).rejects.toMatchObject({
        status: 401,
        code: 'error-user-disabled',
      });

      // Concurrent replay -> rotate returns false -> 401
      (repo.getByHash as jest.Mock).mockResolvedValueOnce(
        baseSessionWithUser(),
      );
      (repo.rotate as jest.Mock).mockResolvedValueOnce(false);
      await expect(svc.rotate('raw-refresh')).rejects.toMatchObject({
        status: 401,
        code: 'error-invalid-refresh-token',
      });

      // Happy rotate
      (repo.getByHash as jest.Mock).mockResolvedValueOnce(
        baseSessionWithUser(),
      );
      (repo.rotate as jest.Mock).mockResolvedValueOnce(true);
      const nextPair = await svc.rotate('raw-refresh', {
        ipAddress: '2.2.2.2',
      });
      expect(nextPair.accessToken).toBe('signed-access-jwt');
      expect(nextPair.refreshToken).not.toBe('raw-refresh');
      expect(repo.rotate).toHaveBeenLastCalledWith(
        expect.objectContaining({
          sessionId: 's-1',
          currentHash: sha256('raw-refresh'),
          nextHash: sha256(nextPair.refreshToken),
          meta: { ipAddress: '2.2.2.2' },
          fallbackIp: '1.1.1.1',
          fallbackUa: 'UA',
        }),
      );

      await expect(svc.revoke('s-1')).resolves.toBe(true);
      await expect(svc.revokeAll('u-1', 's-1')).resolves.toBe(3);
    });
  });

  describe('6. UserRepository write paths, Setting lookups & AuditLog empty batch', () => {
    it('UserRepository chuẩn hóa email trên create, insertMany, upsertMany, updateOne, updateMany và ném 404 khi resetLogin không có dòng', async () => {
      const now = new Date('2026-06-01T00:00:00Z');
      const userRow = {
        id: 'u-1',
        email: 'mixed@example.com',
        first_name: 'An',
        last_name: 'Le',
        password: 'pw',
        role: Role.USER,
        provider: AuthProvider.LOCAL,
        is_active: true,
        failed_login_attempts: 0,
        locked_until: null,
        created_at: now,
        updated_at: now,
        deleted_at: null,
      };
      let returnEmpty = false;
      const { pool, calls } = makeMockPool(() =>
        returnEmpty
          ? { rows: [], rowCount: 0 }
          : { rows: [userRow], rowCount: 1 },
      );

      const userRepo = new UserRepository(pool);
      const rawEmail = '  Mixed@Example.COM  ';

      await userRepo.create({
        email: rawEmail,
        firstName: 'An',
        lastName: 'Le',
      });
      await userRepo.insertMany([{ email: rawEmail, firstName: 'An' }]);
      await userRepo.upsertMany(
        [{ email: rawEmail, firstName: 'An' }],
        ['email'],
      );
      await userRepo.updateOne({ id: 'u-1' }, { email: rawEmail });
      await userRepo.updateMany({ role: Role.USER }, { email: rawEmail });

      const writeCalls = calls.filter(
        (c) => c.sql.startsWith('INSERT') || c.sql.startsWith('UPDATE'),
      );
      expect(writeCalls).toHaveLength(5);
      for (const c of writeCalls) {
        expect(c.params).toContain('mixed@example.com');
        expect(c.params).not.toContain(rawEmail);
      }

      const lockUntil = new Date('2026-06-01T01:00:00Z');
      await userRepo.failLogin('u-1', 5, lockUntil);
      const lockCall = calls[calls.length - 1]!;
      expect(lockCall.params).toEqual([5, lockUntil, 'u-1']);

      returnEmpty = true;
      const userSvc = new UserService(userRepo, {
        get: jest.fn().mockReturnValue({ bcryptRounds: 4 }),
      } as unknown as ConfigService);
      await expect(userSvc.resetLogin('missing')).rejects.toMatchObject({
        status: 404,
        code: 'RECORD_NOT_FOUND',
      });
    });

    it('SettingService getOne({ nullable: true })/get và AuditLogService logMany([]) không chạm pool', async () => {
      const now = new Date();
      let found = false;
      const { pool, calls } = makeMockPool(() =>
        found
          ? {
              rows: [
                {
                  id: 'st-1',
                  key: SettingKey.MAINTENANCE_SETTINGS,
                  value: { enabled: true },
                  created_at: now,
                  updated_at: now,
                  deleted_at: null,
                },
              ],
              rowCount: 1,
            }
          : { rows: [], rowCount: 0 },
      );

      const settingRepo = new RawRepository(pool, Setting);
      const settingSvc = new SettingService(settingRepo);
      await expect(
        settingSvc.getOne(
          { key: SettingKey.MAINTENANCE_SETTINGS },
          { nullable: true },
        ),
      ).resolves.toBeNull();
      await expect(
        settingSvc.get(SettingKey.MAINTENANCE_SETTINGS),
      ).rejects.toMatchObject({ status: 404, code: 'RECORD_NOT_FOUND' });

      found = true;
      const hit = await settingSvc.get(SettingKey.MAINTENANCE_SETTINGS);
      expect(hit.value).toEqual({ enabled: true });

      calls.length = 0;
      const auditRepo = new RawRepository(pool, AuditLog);
      const auditSvc = new AuditLogService(auditRepo);
      await expect(auditSvc.logMany([])).resolves.toEqual({ count: 0 });
      expect(calls).toHaveLength(0);
    });
  });
});
