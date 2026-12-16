import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { ClassSerializerInterceptor, Controller, Get } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { instanceToPlain } from 'class-transformer';
import { Role } from '@/common/constants';
import type { BaseRecord } from '@/common/entity/base.entity';
import { AppError } from '@/common/errors/app.error';
import { TransformInterceptor } from '@/common/interceptors/transform.interceptor';
import { RawRepository } from '@/infra/repositories/postgres/raw.repository';
import {
  pgPoolConfig,
  type PgPool,
  type PgQueryResult,
  type PgTableConfig,
  mapRow,
} from '@/infra/repositories/postgres/postgres.module';
import {
  normalizeTable,
  compileWhere,
} from '@/infra/repositories/postgres/sql';
import {
  SessionRepository,
  type SessionWithUser,
} from '@/modules/auth/repositories/session.repository';
import { User } from '@/modules/users/entities/user.entity';
import { UserRepository } from '@/modules/users/repositories/user.repository';

interface ProbeRecord extends BaseRecord {
  name: string;
  meta?: unknown;
}

class ProbeEntity implements ProbeRecord {
  id!: string;
  name!: string;
  meta?: unknown;
  createdAt?: Date;
  updatedAt?: Date;
  deletedAt?: Date | null;
}

const PROBE_TABLE: PgTableConfig<ProbeRecord> = {
  table: 'probe_items',
  columns: {
    id: 'id',
    name: 'name',
    meta: { column: 'meta', type: 'json' },
  },
  timestamps: false,
};

function makeStaticPool(
  handler: (
    sql: string,
    params: readonly unknown[],
  ) => PgQueryResult | Promise<PgQueryResult>,
): PgPool {
  return {
    query: <R = Record<string, unknown>>(
      sql: string,
      params: readonly unknown[] = [],
    ) => Promise.resolve(handler(sql, params)) as Promise<PgQueryResult<R>>,
    connect: () => Promise.reject(new Error('connect not used')),
    end: () => Promise.resolve(undefined),
  };
}

describe('Backend R1 Regression Tests (Gate 2 Fixed Bugs)', () => {
  describe('Bug 1: Hidden fields remain redacted across ClassSerializerInterceptor, HTTP, instanceToPlain, object spread & JSON.stringify', () => {
    const now = new Date('2026-06-01T00:00:00.000Z');
    const userRow = {
      id: 'u-1',
      email: 'user@example.com',
      first_name: 'An',
      last_name: 'Le',
      password: '$2b$10$REAL_PASSWORD_HASH_SECRET',
      avatar: null,
      role: Role.USER,
      provider: 'local',
      is_active: true,
      failed_login_attempts: 0,
      locked_until: null,
      created_at: now,
      updated_at: now,
      deleted_at: null,
    };
    const sessionRow = {
      id: 's-1',
      user_id: 'u-1',
      refresh_token_hash: 'SECRET_REFRESH_HASH',
      is_revoked: false,
      revoked_at: null,
      expires_at: new Date('2026-06-08T00:00:00.000Z'),
      ip_address: '127.0.0.1',
      user_agent: 'jest-agent',
      created_at: now,
      updated_at: now,
      deleted_at: null,
      u_id: 'u-1',
      u_email: 'user@example.com',
      u_role: Role.USER,
      u_is_active: true,
      u_deleted_at: null,
    };

    it('ẩn password và refreshTokenHash trên lean User, mapRow, SessionWithUser qua instanceToPlain, spread, JSON.stringify và HTTP roundtrip', async () => {
      const userRepo = new UserRepository(
        makeStaticPool(() => ({ rows: [userRow], rowCount: 1 })),
      );
      const sessionRepo = new SessionRepository(
        makeStaticPool(() => ({ rows: [sessionRow], rowCount: 1 })),
      );

      const entityUser = await userRepo.getOne({ id: 'u-1' });
      const leanUser = await userRepo.getOne({ id: 'u-1' }, { lean: true });
      const mappedPlain = mapRow<{ id: string; password: string }>(
        { id: 'u-1', password: 'SECRET_MAPPED_PASSWORD' },
        { hidden: ['password'] },
      );
      const sessionWithUser = await sessionRepo.getWithUser('s-1');
      expect(sessionWithUser).not.toBeNull();
      const swu = sessionWithUser as SessionWithUser;

      // Đọc nội bộ vẫn khả dụng (như AuthService.login / SessionService.rotate)
      expect(entityUser.password).toBe('$2b$10$REAL_PASSWORD_HASH_SECRET');
      expect(leanUser.password).toBe('$2b$10$REAL_PASSWORD_HASH_SECRET');
      expect(mappedPlain.password).toBe('SECRET_MAPPED_PASSWORD');
      expect(swu.refreshTokenHash).toBe('SECRET_REFRESH_HASH');

      // Object spread không copy thuộc tính ẩn vì đã đặt non-enumerable
      const spreadEntity = { ...entityUser };
      const spreadLean = { ...leanUser };
      const spreadMapped = { ...mappedPlain };
      const spreadSession = { ...swu };
      expect('password' in spreadEntity).toBe(false);
      expect('password' in spreadLean).toBe(false);
      expect('password' in spreadMapped).toBe(false);
      expect('refreshTokenHash' in spreadSession).toBe(false);

      // JSON.stringify và class-transformer instanceToPlain đều loại bỏ trường ẩn
      for (const candidate of [entityUser, leanUser, mappedPlain]) {
        expect(JSON.parse(JSON.stringify(candidate))).not.toHaveProperty(
          'password',
        );
        expect(instanceToPlain(candidate)).not.toHaveProperty('password');
      }
      expect(JSON.parse(JSON.stringify(swu))).not.toHaveProperty(
        'refreshTokenHash',
      );
      expect(instanceToPlain(swu)).not.toHaveProperty('refreshTokenHash');

      // Nest HTTP roundtrip thực tế qua ClassSerializerInterceptor + TransformInterceptor
      @Controller('regression-hidden')
      class RegressionHiddenController {
        @Get('entity')
        getEntity(): User {
          return entityUser;
        }

        @Get('lean')
        getLean(): User {
          return leanUser;
        }

        @Get('mapped')
        getMapped(): { id: string; password: string } {
          return mappedPlain;
        }

        @Get('session')
        getSession(): SessionWithUser {
          return swu;
        }

        @Get('spread')
        getSpread(): Partial<User> {
          return { ...leanUser };
        }
      }

      const mod = await Test.createTestingModule({
        controllers: [RegressionHiddenController],
        providers: [
          { provide: APP_INTERCEPTOR, useClass: ClassSerializerInterceptor },
          { provide: APP_INTERCEPTOR, useClass: TransformInterceptor },
        ],
      }).compile();

      const app = mod.createNestApplication();
      await app.listen(0, '127.0.0.1');
      try {
        const addr = (app.getHttpServer() as Server).address() as AddressInfo;
        const baseUrl = `http://127.0.0.1:${addr.port}`;

        for (const path of ['entity', 'lean', 'mapped', 'spread']) {
          const res = await fetch(`${baseUrl}/regression-hidden/${path}`);
          expect(res.status).toBe(200);
          const payload = (await res.json()) as {
            success: boolean;
            data: Record<string, unknown>;
          };
          expect(payload.success).toBe(true);
          expect(payload.data).not.toHaveProperty('password');
        }

        const sessionRes = await fetch(`${baseUrl}/regression-hidden/session`);
        expect(sessionRes.status).toBe(200);
        const sessionPayload = (await sessionRes.json()) as {
          success: boolean;
          data: Record<string, unknown>;
        };
        expect(sessionPayload.success).toBe(true);
        expect(sessionPayload.data).not.toHaveProperty('refreshTokenHash');
        expect(sessionPayload.data.user).toMatchObject({
          id: 'u-1',
          email: 'user@example.com',
        });
      } finally {
        await app.close();
      }
    });
  });

  describe('Bug 2: Non-plain objects & invalid scalar values rejected in compileWhere & RawRepository', () => {
    const table = normalizeTable(PROBE_TABLE, ProbeEntity);
    const repo = new RawRepository(
      makeStaticPool(() => ({ rows: [], rowCount: 0 })),
      ProbeEntity,
      PROBE_TABLE,
    );

    it.each([
      ['RegExp', /abc/],
      ['Set', new Set(['a'])],
      ['Map', new Map([['a', 1]])],
      ['Function', () => 'x'],
      ['Symbol', Symbol('x')],
    ])(
      'compileWhere và RawRepository.getMany/getOne/updateMany từ chối %s với 400 VALIDATION_ERROR',
      async (_label, badVal) => {
        expect(() => compileWhere({ name: badVal } as never, table)).toThrow(
          AppError,
        );
        try {
          compileWhere({ name: badVal } as never, table);
        } catch (err) {
          expect(err).toMatchObject({ status: 400, code: 'VALIDATION_ERROR' });
        }

        await expect(
          repo.getMany({ name: badVal } as never),
        ).rejects.toMatchObject({
          status: 400,
          code: 'VALIDATION_ERROR',
        });

        await expect(
          repo.getOne({ name: badVal } as never, { nullable: true }),
        ).rejects.toMatchObject({
          status: 400,
          code: 'VALIDATION_ERROR',
        });

        await expect(
          repo.updateMany({ name: badVal } as never, { name: 'next' }),
        ).rejects.toMatchObject({
          status: 400,
          code: 'VALIDATION_ERROR',
        });
      },
    );

    it('từ chối RegExp/Set/Map trên json field và node gốc không phải plain object', () => {
      for (const badVal of [/abc/, new Set([1]), new Map([['k', 'v']])]) {
        expect(() => compileWhere({ meta: badVal } as never, table)).toThrow(
          AppError,
        );
        try {
          compileWhere({ meta: badVal } as never, table);
        } catch (err) {
          expect(err).toMatchObject({ status: 400, code: 'VALIDATION_ERROR' });
        }
      }

      expect(() => compileWhere(/root/ as never, table)).toThrow(AppError);
      try {
        compileWhere(/root/ as never, table);
      } catch (err) {
        expect(err).toMatchObject({ status: 400, code: 'VALIDATION_ERROR' });
      }
    });
  });

  describe('Bug 3: pgPoolConfig case-insensitive MongoDB URI & pool bounds validation', () => {
    it.each([
      { DB_MAIN_URI: 'MONGODB://localhost:27017/app' },
      { DB_MAIN_URI: '  MongoDB+srv://user:pass@cluster.example.com/db  ' },
      { DB_MAIN_DRIVER: 'MongoDB' },
    ])(
      'chặn không phân biệt hoa/thường cấu hình MongoDB ($DB_MAIN_URI$DB_MAIN_DRIVER)',
      (env) => {
        const saved = { ...process.env };
        try {
          Object.assign(process.env, env);
          expect(() => pgPoolConfig('main')).toThrow(/MongoDB/i);
        } finally {
          process.env = saved;
        }
      },
    );

    it('fail-fast khi POOL_MIN < 0, POOL_MAX < 1, không phải số nguyên, hoặc POOL_MIN > POOL_MAX', () => {
      const saved = { ...process.env };
      try {
        delete process.env.DB_MAIN_DRIVER;
        delete process.env.DB_MAIN_URI;

        process.env.DB_MAIN_POOL_MIN = '-1';
        process.env.DB_MAIN_POOL_MAX = '5';
        expect(() => pgPoolConfig('main')).toThrow(/POOL_MIN/);

        process.env.DB_MAIN_POOL_MIN = '0';
        process.env.DB_MAIN_POOL_MAX = '0';
        expect(() => pgPoolConfig('main')).toThrow(/POOL_MAX/);

        process.env.DB_MAIN_POOL_MIN = '1.5';
        process.env.DB_MAIN_POOL_MAX = '5';
        expect(() => pgPoolConfig('main')).toThrow(/POOL_MIN/);

        process.env.DB_MAIN_POOL_MIN = '10';
        process.env.DB_MAIN_POOL_MAX = '2';
        expect(() => pgPoolConfig('main')).toThrow(/POOL_MIN/);

        process.env.DB_MAIN_POOL_MIN = '0';
        process.env.DB_MAIN_POOL_MAX = '1';
        expect(pgPoolConfig('main')).toMatchObject({
          min: 0,
          max: 1,
        });
      } finally {
        process.env = saved;
      }
    });
  });
});
