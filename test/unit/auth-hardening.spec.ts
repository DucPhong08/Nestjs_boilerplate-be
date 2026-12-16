import { createHash } from 'node:crypto';
import type { ExecutionContext } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import * as bcrypt from 'bcrypt';
import { Role } from '@/common/constants';
import { Authorize, Public } from '@/common/decorators';
import { AppError } from '@/common/errors/app.error';
import { JwtAuthGuard } from '@/common/guards/jwt-auth.guard';
import { RolesGuard } from '@/common/guards/roles.guard';
import { validationPipe } from '@/common/pipes/validation.pipe';
import type { AuthConfig } from '@/config/configuration';
import { pageResult } from '@/infra/repositories/common/helpers';
import type {
  PgClient,
  PgPool,
  PgQueryResult,
} from '@/infra/repositories/postgres/postgres.module';
import type { AuditLogQueueService } from '@/modules/audit-logs/services/audit-log-queue.service';
import {
  AuthProvider,
  jwtOptions,
  type JwtPayload,
} from '@/modules/auth/auth.types';
import {
  LoginDto,
  RefreshTokenDto,
  RegisterDto,
} from '@/modules/auth/dto/auth.dto';
import { SessionRepository } from '@/modules/auth/repositories/session.repository';
import { AuthService } from '@/modules/auth/services/auth.service';
import { SessionService } from '@/modules/auth/services/session.service';
import { JwtStrategy } from '@/modules/auth/strategies/jwt.strategy';
import { UserRepository } from '@/modules/users/repositories/user.repository';
import { UserService } from '@/modules/users/services/user.service';

jest.mock('bcrypt', () => {
  const actual = jest.requireActual<typeof bcrypt>('bcrypt');
  return {
    ...actual,
    compare: jest.fn((data: string | Buffer, encrypted: string) =>
      actual.compare(data, encrypted),
    ),
  };
});

interface RecordedQuery {
  sql: string;
  params: readonly unknown[];
}

function makeMockPool(
  handler?: (sql: string, params: readonly unknown[]) => PgQueryResult,
) {
  const calls: RecordedQuery[] = [];
  const exec = (
    sql: string,
    params: readonly unknown[] = [],
  ): Promise<PgQueryResult> => {
    calls.push({ sql, params: [...params] });
    return Promise.resolve(
      handler ? handler(sql, params) : { rows: [], rowCount: 0 },
    );
  };
  const makeQuery = (): PgClient['query'] => {
    return <R = Record<string, unknown>>(
      sql: string,
      p?: readonly unknown[],
    ): Promise<PgQueryResult<R>> => exec(sql, p) as Promise<PgQueryResult<R>>;
  };
  const pool: PgPool = {
    query: makeQuery(),
    connect: jest.fn(() =>
      Promise.resolve({
        query: makeQuery(),
        release: jest.fn(),
      }),
    ),
    end: jest.fn().mockResolvedValue(undefined),
  };
  return { pool, calls };
}

function makeConfig(overrides: Partial<AuthConfig> = {}): ConfigService {
  const auth: AuthConfig = {
    jwtSecret: 'test-jwt-secret-at-least-16-chars',
    jwtExpiresIn: '15m',
    jwtRefreshExpiresIn: '7d',
    jwtIssuer: 'hoc-tap-auth',
    jwtAudience: 'hoc-tap-client',
    bcryptRounds: 4,
    ...overrides,
  };
  return {
    get: jest.fn((key: string) => (key === 'auth' ? auth : undefined)),
  } as unknown as ConfigService;
}

function makeJwtService(secret = 'test-jwt-secret-at-least-16-chars') {
  return new JwtService({
    secret,
    signOptions: {
      expiresIn: '15m',
      issuer: 'hoc-tap-auth',
      audience: 'hoc-tap-client',
    },
    verifyOptions: {
      issuer: 'hoc-tap-auth',
      audience: 'hoc-tap-client',
    },
  });
}

function makeSessionRow(overrides: Record<string, unknown> = {}) {
  const future = new Date(Date.now() + 60 * 60 * 1000);
  return {
    id: 'sess-1',
    created_at: new Date('2026-01-01T00:00:00Z'),
    updated_at: new Date('2026-01-01T00:00:00Z'),
    deleted_at: null,
    user_id: 'user-1',
    refresh_token_hash: 'hash-1',
    is_revoked: false,
    revoked_at: null,
    expires_at: future,
    ip_address: '127.0.0.1',
    user_agent: 'jest-agent',
    u_id: 'user-1',
    u_email: 'user@example.com',
    u_role: Role.USER,
    u_is_active: true,
    u_deleted_at: null,
    ...overrides,
  };
}

function makeUserRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'user-1',
    created_at: new Date('2026-01-01T00:00:00Z'),
    updated_at: new Date('2026-01-01T00:00:00Z'),
    deleted_at: null,
    email: 'user@example.com',
    first_name: 'An',
    last_name: 'Nguyen',
    password: 'hashed-password',
    avatar: null,
    role: Role.USER,
    provider: AuthProvider.LOCAL,
    is_active: true,
    failed_login_attempts: 0,
    locked_until: null,
    ...overrides,
  };
}

function makeHttpContext(
  handler: (...args: unknown[]) => unknown,
  cls: new (...args: unknown[]) => unknown,
  req: Record<string, unknown> = {},
): ExecutionContext {
  return {
    getHandler: () => handler,
    getClass: () => cls,
    getType: () => 'http',
    switchToHttp: () => ({
      getRequest: () => req,
      getResponse: () => ({}),
      getNext: () => jest.fn(),
    }),
  } as unknown as ExecutionContext;
}

describe('Auth Hardening & Basic Flow Acceptance (R1)', () => {
  describe('1. DTO Validation Boundaries via validationPipe()', () => {
    const pipe = validationPipe();

    it.each([
      [
        'mật khẩu rỗng',
        { email: 'user@example.com', password: '' },
        'password',
      ],
      ['thiếu mật khẩu', { email: 'user@example.com' }, 'password'],
      [
        'email không hợp lệ',
        { email: 'not-an-email', password: 'Password1!' },
        'email',
      ],
    ])(
      'LoginDto từ chối %s với HTTP 400 VALIDATION_ERROR',
      async (_label, body, field) => {
        try {
          await pipe.transform(body, { type: 'body', metatype: LoginDto });
          throw new Error('Expected validationPipe to reject');
        } catch (err) {
          expect(err).toBeInstanceOf(AppError);
          const appErr = err as AppError;
          expect(appErr.status).toBe(400);
          expect(appErr.code).toBe('VALIDATION_ERROR');
          expect(appErr.details?.some((d) => d.field === field)).toBe(true);
        }
      },
    );

    it('LoginDto chấp nhận email và mật khẩu hợp lệ', async () => {
      const res = (await pipe.transform(
        { email: 'user@example.com', password: 'Password123!' },
        { type: 'body', metatype: LoginDto },
      )) as LoginDto;
      expect(res).toBeInstanceOf(LoginDto);
      expect(res.email).toBe('user@example.com');
      expect(res.password).toBe('Password123!');
    });

    it('RegisterDto chặn mass assignment (role, isActive) với FIELD_NOT_ALLOWED và mật khẩu < 8 ký tự', async () => {
      try {
        await pipe.transform(
          {
            email: 'new@example.com',
            password: 'Password123!',
            firstName: 'An',
            lastName: 'Le',
            role: Role.ADMIN,
            isActive: true,
          },
          { type: 'body', metatype: RegisterDto },
        );
        throw new Error(
          'Expected validationPipe to reject non-whitelisted fields',
        );
      } catch (err) {
        const appErr = err as AppError;
        expect(appErr.status).toBe(400);
        expect(appErr.code).toBe('VALIDATION_ERROR');
        expect(
          appErr.details?.some(
            (d) => d.field === 'role' && d.code === 'FIELD_NOT_ALLOWED',
          ),
        ).toBe(true);
      }

      await expect(
        pipe.transform(
          {
            email: 'new@example.com',
            password: 'short',
            firstName: 'An',
            lastName: 'Le',
          },
          { type: 'body', metatype: RegisterDto },
        ),
      ).rejects.toMatchObject({ status: 400, code: 'VALIDATION_ERROR' });
    });

    it('RefreshTokenDto từ chối refreshToken rỗng với 400', async () => {
      await expect(
        pipe.transform(
          { refreshToken: '' },
          { type: 'body', metatype: RefreshTokenDto },
        ),
      ).rejects.toMatchObject({ status: 400, code: 'VALIDATION_ERROR' });
    });
  });

  describe('2. UserRepository.failLogin (expired lockout reset & param order)', () => {
    it('giữ nguyên thứ tự tham số [maxAttempts, lockUntil, userId] và SQL reset về 1 khi locked_until đã hết hạn', async () => {
      const { pool, calls } = makeMockPool(() => ({ rows: [], rowCount: 1 }));
      const repo = new UserRepository(pool);
      const lockUntil = new Date('2026-12-16T12:00:00Z');

      await repo.failLogin('u-1', 5, lockUntil);

      expect(calls).toHaveLength(1);
      const call = calls[0]!;
      expect(call.params).toEqual([5, lockUntil, 'u-1']);

      const normalizedSql = call.sql.replace(/\s+/g, ' ');
      expect(normalizedSql).toContain(
        'WHEN "locked_until" IS NOT NULL AND "locked_until" <= NOW() THEN 1 ELSE "failed_login_attempts" + 1',
      );
      expect(normalizedSql).toContain(
        'WHEN "locked_until" IS NOT NULL AND "locked_until" <= NOW() THEN CASE WHEN 1 >= $1 THEN $2 ELSE NULL END WHEN "failed_login_attempts" + 1 >= $1 THEN $2 ELSE "locked_until"',
      );
      expect(normalizedSql).toContain('WHERE "id" = $3');
    });
  });

  describe('3. jwtOptions(config)', () => {
    const origNodeEnv = process.env.NODE_ENV;
    const origMode = process.env.MODE;

    afterEach(() => {
      process.env.NODE_ENV = origNodeEnv;
      if (origMode === undefined) delete process.env.MODE;
      else process.env.MODE = origMode;
    });

    it('ném lỗi khi NODE_ENV=production (isProd()) mà thiếu auth.jwtSecret', () => {
      process.env.NODE_ENV = 'production';
      delete process.env.MODE;
      const cfg = makeConfig({ jwtSecret: '' });

      expect(() => jwtOptions(cfg)).toThrow(/Thiếu cấu hình auth\.jwtSecret/);
    });

    it('trả về secret cấu hình khi ở production và có jwtSecret hợp lệ', () => {
      process.env.NODE_ENV = 'production';
      delete process.env.MODE;
      const cfg = makeConfig({
        jwtSecret: 'prod-super-secret-value-12345',
        jwtIssuer: 'custom-iss',
        jwtAudience: 'custom-aud',
        jwtExpiresIn: '10m',
      });

      const settings = jwtOptions(cfg);
      expect(settings).toEqual({
        secret: 'prod-super-secret-value-12345',
        signOptions: {
          expiresIn: '10m',
          issuer: 'custom-iss',
          audience: 'custom-aud',
        },
        verifyOptions: {
          issuer: 'custom-iss',
          audience: 'custom-aud',
        },
      });
    });

    it('fallback về dev-access-secret trong môi trường non-prod khi thiếu jwtSecret', () => {
      process.env.NODE_ENV = 'test';
      delete process.env.MODE;
      const cfg = makeConfig({ jwtSecret: '' });

      const settings = jwtOptions(cfg);
      expect(settings.secret).toBe('dev-access-secret');
    });
  });

  describe('4. SessionService constructor duration validation & token lifecycle', () => {
    it.each([
      [{ jwtExpiresIn: 'not-a-duration' }, /auth\.jwtExpiresIn/],
      [{ jwtExpiresIn: '0s' }, /auth\.jwtExpiresIn/],
      [{ jwtExpiresIn: '-5m' }, /auth\.jwtExpiresIn/],
      [{ jwtExpiresIn: '500ms' }, /auth\.jwtExpiresIn phải >= 1s/],
      [{ jwtRefreshExpiresIn: 'invalid' }, /auth\.jwtRefreshExpiresIn/],
      [{ jwtRefreshExpiresIn: '0d' }, /auth\.jwtRefreshExpiresIn/],
      [{ jwtRefreshExpiresIn: '-1h' }, /auth\.jwtRefreshExpiresIn/],
    ])('từ chối cấu hình thời hạn không hợp lệ %p', (overrideCfg, pattern) => {
      const { pool } = makeMockPool();
      const repo = new SessionRepository(pool);
      const jwt = makeJwtService();

      expect(
        () => new SessionService(repo, jwt, makeConfig(overrideCfg)),
      ).toThrow(pattern);
    });

    it('rotate() từ chối refresh token rỗng/khoảng trắng với 401 error-invalid-refresh-token mà không truy vấn DB', async () => {
      const { pool, calls } = makeMockPool();
      const service = new SessionService(
        new SessionRepository(pool),
        makeJwtService(),
        makeConfig(),
      );

      for (const blank of ['', '   ', '\t\n']) {
        await expect(service.rotate(blank)).rejects.toMatchObject({
          status: 401,
          code: 'error-invalid-refresh-token',
        });
      }
      expect(calls).toHaveLength(0);
    });

    it('rotate() từ chối concurrent replay khi rotate UPDATE trả về 0 dòng ảnh hưởng (401)', async () => {
      const rawToken = 'valid-raw-refresh-token-value';
      const tokenHash = createHash('sha256').update(rawToken).digest('hex');
      const { pool, calls } = makeMockPool((sql) => {
        if (sql.includes('FROM "sessions"')) {
          return {
            rows: [makeSessionRow({ refresh_token_hash: tokenHash })],
            rowCount: 1,
          };
        }
        return { rows: [], rowCount: 0 };
      });
      const service = new SessionService(
        new SessionRepository(pool),
        makeJwtService(),
        makeConfig(),
      );

      await expect(
        service.rotate(rawToken, { ipAddress: '10.0.0.1' }),
      ).rejects.toMatchObject({
        status: 401,
        code: 'error-invalid-refresh-token',
      });
      expect(calls).toHaveLength(2);
      expect(calls[1]?.sql).toContain('UPDATE "sessions"');
    });

    it('rotate() cấp cặp token mới và lưu SHA-256 hash mới khi phiên hợp lệ', async () => {
      const rawToken = 'active-refresh-token';
      const oldHash = createHash('sha256').update(rawToken).digest('hex');
      const { pool, calls } = makeMockPool((sql) => {
        if (sql.includes('FROM "sessions"')) {
          return {
            rows: [makeSessionRow({ refresh_token_hash: oldHash })],
            rowCount: 1,
          };
        }
        return { rows: [], rowCount: 1 };
      });
      const jwt = makeJwtService();
      const service = new SessionService(
        new SessionRepository(pool),
        jwt,
        makeConfig({ jwtExpiresIn: '15m' }),
      );

      const pair = await service.rotate(rawToken, {
        ipAddress: '10.0.0.2',
        userAgent: 'UA/2.0',
      });

      expect(pair.tokenType).toBe('Bearer');
      expect(pair.expiresIn).toBe(900);
      expect(pair.refreshToken).not.toBe(rawToken);
      expect(pair.refreshToken).toHaveLength(64);
      const decoded = jwt.verify<JwtPayload>(pair.accessToken);
      expect(decoded.sub).toBe('user-1');
      expect(decoded.sessionId).toBe('sess-1');
      expect(decoded.type).toBe('access');

      const nextHash = createHash('sha256')
        .update(pair.refreshToken)
        .digest('hex');
      expect(calls[1]?.params[0]).toBe(nextHash);
      expect(calls[1]?.params[6]).toBe(oldHash);
    });

    it('revoke() lọc { id: sessionId, isRevoked: false } để logout lặp lại không ghi đè revokedAt', async () => {
      let revokedOnce = false;
      const { pool, calls } = makeMockPool((sql) => {
        if (sql.startsWith('UPDATE "sessions"')) {
          if (!revokedOnce) {
            revokedOnce = true;
            return { rows: [], rowCount: 1 };
          }
          return { rows: [], rowCount: 0 };
        }
        return { rows: [], rowCount: 0 };
      });
      const service = new SessionService(
        new SessionRepository(pool),
        makeJwtService(),
        makeConfig(),
      );

      expect(await service.revoke('sess-1')).toBe(true);
      expect(await service.revoke('sess-1')).toBe(false);

      expect(calls[0]?.sql).toContain('"id" =');
      expect(calls[0]?.sql).toContain('"is_revoked" =');
      expect(calls[0]?.params).toContain('sess-1');
      expect(calls[0]?.params).toContain(false);
    });

    it('toAuthUser() từ chối token sai type, phiên đã revoke hoặc hết hạn', async () => {
      const { pool } = makeMockPool(() => ({
        rows: [makeSessionRow({ is_revoked: true })],
        rowCount: 1,
      }));
      const service = new SessionService(
        new SessionRepository(pool),
        makeJwtService(),
        makeConfig(),
      );

      await expect(
        service.toAuthUser({
          sub: 'user-1',
          sessionId: 'sess-1',
          type: 'refresh' as unknown as 'access',
        }),
      ).rejects.toMatchObject({
        status: 401,
        code: 'error-invalid-token-type',
      });

      await expect(
        service.toAuthUser({
          sub: 'user-1',
          sessionId: 'sess-1',
          type: 'access',
        }),
      ).rejects.toMatchObject({ status: 401, code: 'error-session-revoked' });
    });
  });

  describe('5. AuthService core flows (register, login, logout, logout-all, me)', () => {
    function buildAuthHarness(
      handler: (sql: string, params: readonly unknown[]) => PgQueryResult,
    ) {
      const { pool, calls } = makeMockPool(handler);
      const cfg = makeConfig();
      const userRepo = new UserRepository(pool);
      const userService = new UserService(userRepo, cfg);
      const sessionRepo = new SessionRepository(pool);
      const jwt = makeJwtService();
      const sessionService = new SessionService(sessionRepo, jwt, cfg);
      const auditDispatch = jest.fn();
      const auditQueue = {
        dispatch: auditDispatch,
      } as unknown as AuditLogQueueService;
      const authService = new AuthService(
        userService,
        sessionService,
        auditQueue,
      );
      return { authService, calls, auditDispatch, jwt };
    }

    it('register() chuẩn hóa email, băm mật khẩu, mở phiên và trả AuthResult không lộ password', async () => {
      const { authService, calls, auditDispatch } = buildAuthHarness(
        (sql, params) => {
          if (sql.startsWith('INSERT INTO "users"')) {
            return {
              rows: [
                makeUserRow({
                  id: 'u-new',
                  email:
                    typeof params[0] === 'string'
                      ? params[0]
                      : 'newuser@example.com',
                }),
              ],
              rowCount: 1,
            };
          }
          if (sql.startsWith('INSERT INTO "sessions"')) {
            return {
              rows: [makeSessionRow({ id: 'sess-new', user_id: 'u-new' })],
              rowCount: 1,
            };
          }
          return { rows: [], rowCount: 0 };
        },
      );

      const res = await authService.register(
        {
          email: '  NewUser@Example.COM ',
          password: 'Password123!',
          firstName: 'An',
          lastName: 'Tran',
        },
        { ipAddress: '127.0.0.1', userAgent: 'Jest' },
      );

      expect(res.tokenType).toBe('Bearer');
      expect(res.accessToken).toBeTruthy();
      expect(res.refreshToken).toHaveLength(64);
      expect(res.user.email).toBe('newuser@example.com');
      expect('password' in res.user).toBe(false);

      const userInsert = calls.find((c) =>
        c.sql.startsWith('INSERT INTO "users"'),
      );
      expect(userInsert).toBeDefined();
      expect(userInsert?.params).not.toContain('Password123!');
      expect(auditDispatch).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'USER_REGISTERED', uId: 'u-new' }),
      );
    });

    it('login() thực hiện timing-safe bcrypt.compare khi không tìm thấy user và ném 401', async () => {
      const compareMock = bcrypt.compare as unknown as jest.Mock<
        Promise<boolean>,
        [string | Buffer, string]
      >;
      compareMock.mockClear();
      const { authService, auditDispatch } = buildAuthHarness(() => ({
        rows: [],
        rowCount: 0,
      }));

      await expect(
        authService.login({
          email: 'missing@example.com',
          password: 'Password123!',
        }),
      ).rejects.toMatchObject({
        status: 401,
        code: 'error-invalid-credentials',
      });

      expect(compareMock).toHaveBeenCalledTimes(1);
      expect(compareMock.mock.calls[0]?.[0]).toBe('Password123!');
      expect(auditDispatch).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'LOGIN_FAILED',
          uId: 'unknown',
        }),
      );
    });

    it('login() từ chối tài khoản đang bị brute-force lockout với 401 error-account-locked-minutes', async () => {
      const compareMock = bcrypt.compare as unknown as jest.Mock<
        Promise<boolean>,
        [string | Buffer, string]
      >;
      compareMock.mockClear();
      const lockedUntil = new Date(Date.now() + 5 * 60_000);
      const { authService } = buildAuthHarness(() => ({
        rows: [
          makeUserRow({ locked_until: lockedUntil, failed_login_attempts: 5 }),
        ],
        rowCount: 1,
      }));

      await expect(
        authService.login({
          email: 'user@example.com',
          password: 'Password123!',
        }),
      ).rejects.toMatchObject({
        status: 401,
        code: 'error-account-locked-minutes',
      });
      expect(compareMock).not.toHaveBeenCalled();
    });

    it('login() ghi nhận lần sai mật khẩu, kiểm tra isActive sau khi khớp mật khẩu và reset bộ đếm khi thành công', async () => {
      const passwordHash = await bcrypt.hash('Password123!', 4);

      // Sai mật khẩu -> gọi UPDATE failLogin với [5, lockAt, 'user-1']
      const failHarness = buildAuthHarness((sql) => {
        if (sql.includes('FROM "users"')) {
          return {
            rows: [makeUserRow({ password: passwordHash })],
            rowCount: 1,
          };
        }
        return { rows: [], rowCount: 1 };
      });
      await expect(
        failHarness.authService.login({
          email: 'user@example.com',
          password: 'WrongPassword!',
        }),
      ).rejects.toMatchObject({
        status: 401,
        code: 'error-invalid-credentials',
      });
      const lockUpdate = failHarness.calls.find((c) =>
        c.sql.includes('"failed_login_attempts" = CASE'),
      );
      expect(lockUpdate?.params[0]).toBe(5);
      expect(lockUpdate?.params[1]).toBeInstanceOf(Date);
      expect(lockUpdate?.params[2]).toBe('user-1');

      // Đúng mật khẩu nhưng tài khoản bị khóa hoạt động (isActive=false) -> 401 error-user-disabled
      const disabledHarness = buildAuthHarness(() => ({
        rows: [makeUserRow({ password: passwordHash, is_active: false })],
        rowCount: 1,
      }));
      await expect(
        disabledHarness.authService.login({
          email: 'user@example.com',
          password: 'Password123!',
        }),
      ).rejects.toMatchObject({
        status: 401,
        code: 'error-user-disabled',
      });

      // Đăng nhập thành công sau lần sai trước đó -> reset failedLoginAttempts & mở phiên
      const okHarness = buildAuthHarness((sql) => {
        if (sql.includes('FROM "users"')) {
          return {
            rows: [
              makeUserRow({
                password: passwordHash,
                failed_login_attempts: 3,
                locked_until: null,
              }),
            ],
            rowCount: 1,
          };
        }
        if (sql.startsWith('UPDATE "users"')) {
          return {
            rows: [makeUserRow({ failed_login_attempts: 0 })],
            rowCount: 1,
          };
        }
        if (sql.startsWith('INSERT INTO "sessions"')) {
          return { rows: [makeSessionRow()], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      });
      const loginRes = await okHarness.authService.login({
        email: 'user@example.com',
        password: 'Password123!',
      });
      expect(loginRes.user.id).toBe('user-1');
      expect(
        okHarness.calls.some((c) => c.sql.startsWith('UPDATE "users"')),
      ).toBe(true);
    });

    it('me(userId) từ chối user không tồn tại (401 error-user-not-found) và user bị khóa (401 error-user-disabled)', async () => {
      const missing = buildAuthHarness(() => ({ rows: [], rowCount: 0 }));
      await expect(missing.authService.me('u-missing')).rejects.toMatchObject({
        status: 401,
        code: 'error-user-not-found',
      });

      const disabled = buildAuthHarness(() => ({
        rows: [makeUserRow({ is_active: false })],
        rowCount: 1,
      }));
      await expect(disabled.authService.me('user-1')).rejects.toMatchObject({
        status: 401,
        code: 'error-user-disabled',
      });

      const active = buildAuthHarness(() => ({
        rows: [makeUserRow({ is_active: true })],
        rowCount: 1,
      }));
      const profile = await active.authService.me('user-1');
      expect(profile).toEqual({
        id: 'user-1',
        email: 'user@example.com',
        firstName: 'An',
        lastName: 'Nguyen',
        role: Role.USER,
        provider: AuthProvider.LOCAL,
        avatar: null,
        isActive: true,
      });
    });

    it('logout() và logoutAll() hủy phiên và gửi audit event tương ứng', async () => {
      const { authService, calls, auditDispatch } = buildAuthHarness((sql) => {
        if (sql.startsWith('UPDATE "sessions"')) {
          return { rows: [], rowCount: 3 };
        }
        return { rows: [], rowCount: 0 };
      });

      const outSingle = await authService.logout('sess-1', 'user-1', {
        ipAddress: '127.0.0.1',
      });
      expect(outSingle).toEqual({ success: true });
      expect(auditDispatch).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'LOGOUT', entityId: 'sess-1' }),
      );

      const outAll = await authService.logoutAll('user-1', undefined, {
        ipAddress: '127.0.0.1',
      });
      expect(outAll).toEqual({ success: true, revokedCount: 3 });
      expect(calls[1]?.params).toContain('user-1');
      expect(auditDispatch).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'ALL_SESSIONS_REVOKED',
          uId: 'user-1',
        }),
      );
    });
  });

  describe('6. JwtAuthGuard (default-deny + @Public) & RolesGuard', () => {
    class ProtectedController {
      @Public()
      publicEndpoint() {
        return 'ok';
      }

      @Authorize(Role.USER)
      userEndpoint() {
        return 'user';
      }

      @Authorize(Role.ADMIN)
      adminEndpoint() {
        return 'admin';
      }

      unannotatedEndpoint() {
        return 'missing-policy';
      }
    }

    const ctrl = new ProtectedController();

    it('JwtAuthGuard cho qua route @Public(), từ chối 401 khi thiếu token và xác thực thành công khi token hợp lệ', async () => {
      const { pool } = makeMockPool(() => ({
        rows: [makeSessionRow()],
        rowCount: 1,
      }));
      const cfg = makeConfig();
      const jwt = makeJwtService();
      const sessionService = new SessionService(
        new SessionRepository(pool),
        jwt,
        cfg,
      );
      new JwtStrategy(cfg, sessionService);
      const guard = new JwtAuthGuard(new Reflector());

      expect(
        guard.canActivate(
          makeHttpContext(ctrl.publicEndpoint, ProtectedController),
        ),
      ).toBe(true);

      await expect(
        Promise.resolve(
          guard.canActivate(
            makeHttpContext(ctrl.userEndpoint, ProtectedController, {
              headers: {},
            }),
          ),
        ),
      ).rejects.toMatchObject({ status: 401 });

      const accessToken = jwt.sign({
        sub: 'user-1',
        sessionId: 'sess-1',
        type: 'access',
      });
      const authedReq: Record<string, unknown> = {
        headers: { authorization: `Bearer ${accessToken}` },
      };
      await expect(
        Promise.resolve(
          guard.canActivate(
            makeHttpContext(ctrl.userEndpoint, ProtectedController, authedReq),
          ),
        ),
      ).resolves.toBe(true);
      expect(authedReq.user).toEqual({
        id: 'user-1',
        email: 'user@example.com',
        role: Role.USER,
        sessionId: 'sess-1',
      });
    });

    it('RolesGuard chặn fail-closed route thiếu metadata, cho qua @Public() và kiểm tra role chính xác', () => {
      const guard = new RolesGuard(new Reflector());
      const user = {
        id: 'u-1',
        email: 'u@example.com',
        role: Role.USER,
        sessionId: 's-1',
      };
      const admin = {
        id: 'a-1',
        email: 'a@example.com',
        role: Role.ADMIN,
        sessionId: 's-2',
      };

      expect(
        guard.canActivate(
          makeHttpContext(ctrl.unannotatedEndpoint, ProtectedController, {
            user: admin,
          }),
        ),
      ).toBe(false);
      expect(
        guard.canActivate(
          makeHttpContext(ctrl.publicEndpoint, ProtectedController),
        ),
      ).toBe(true);
      expect(
        guard.canActivate(
          makeHttpContext(ctrl.adminEndpoint, ProtectedController, { user }),
        ),
      ).toBe(false);
      expect(
        guard.canActivate(
          makeHttpContext(ctrl.adminEndpoint, ProtectedController, {
            user: admin,
          }),
        ),
      ).toBe(true);
      expect(
        guard.canActivate(
          makeHttpContext(ctrl.userEndpoint, ProtectedController, { user }),
        ),
      ).toBe(true);
      expect(
        guard.canActivate(
          makeHttpContext(ctrl.userEndpoint, ProtectedController, {
            user: admin,
          }),
        ),
      ).toBe(true);
    });

    it('pageResult chuẩn hóa an toàn page <= 0 và limit <= 0 / NaN / Infinity / -0 không sinh Infinity/NaN hay cắt cụt data', () => {
      expect(pageResult(['a', 'b'], 10, 0, 0)).toEqual({
        data: ['a', 'b'],
        total: 10,
        page: 1,
        limit: 10,
        totalPages: 1,
      });
      expect(pageResult(['a', 'b', 'c'], 25, -2, -5)).toEqual({
        data: ['a', 'b', 'c'],
        total: 25,
        page: 1,
        limit: 10,
        totalPages: 3,
      });
      expect(pageResult(['a', 'b'], 10, Number.NaN, Number.NaN)).toEqual({
        data: ['a', 'b'],
        total: 10,
        page: 1,
        limit: 10,
        totalPages: 1,
      });
      expect(
        pageResult(
          ['a', 'b'],
          10,
          Number.POSITIVE_INFINITY,
          Number.POSITIVE_INFINITY,
        ),
      ).toEqual({
        data: ['a', 'b'],
        total: 10,
        page: 1,
        limit: 10,
        totalPages: 1,
      });
      expect(
        pageResult(
          ['a', 'b'],
          Number.POSITIVE_INFINITY,
          Number.NEGATIVE_INFINITY,
          0.5,
        ),
      ).toEqual({
        data: ['a', 'b'],
        total: -1,
        page: 1,
        limit: 10,
        totalPages: -1,
      });
      const negZero = pageResult([], -0, 1, 10);
      expect(Object.is(negZero.total, 0)).toBe(true);
      expect(Object.is(negZero.totalPages, 0)).toBe(true);
      expect(pageResult(['a', 'b'], -1, 0, 0)).toEqual({
        data: ['a', 'b'],
        total: -1,
        page: 1,
        limit: 10,
        totalPages: -1,
      });
    });
  });
});
