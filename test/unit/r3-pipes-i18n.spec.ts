import { readFileSync, readdirSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { Controller, Get, Post, Query } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { APP_FILTER, APP_PIPE } from '@nestjs/core';
import type { JwtService } from '@nestjs/jwt';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { Test } from '@nestjs/testing';
import * as bcrypt from 'bcrypt';
import * as exceljs from 'exceljs';
import type { Response } from 'express';
import {
  AcceptLanguageResolver,
  HeaderResolver,
  I18nModule,
  QueryResolver,
} from 'nestjs-i18n';
import { AppModule } from '@/app.module';
import { Role } from '@/common/constants';
import type { BaseRecord } from '@/common/entity/base.entity';
import { AppError } from '@/common/errors/app.error';
import { AppExceptionFilter } from '@/common/filters/exception.filter';
import type { AuthUser } from '@/common/interfaces/auth-user';
import { validationPipe } from '@/common/pipes/validation.pipe';
import type { BaseControllerConfig } from '@/infra/controllers/base.controller';
import {
  ImportDto,
  ImportQueryDto,
  toImportPayload,
} from '@/infra/controllers/exchange.routes';
import { Field } from '@/infra/dto/field.decorator';
import {
  applyScope,
  type ParsedQueryInput,
  type QueryParseConfig,
  RequestQueryPipe,
  SelectQueryPipe,
} from '@/infra/query/query.pipe';
import { READ_METHODS } from '@/infra/repositories/common/repository';
import {
  PG_POOL_LOGS,
  PG_POOL_MAIN,
  type PgPool,
  type PgQueryResult,
} from '@/infra/repositories/postgres/postgres.module';
import { AuditLogController } from '@/modules/audit-logs/controllers/audit-log.controller';
import { CleanupAuditLogQueryDto } from '@/modules/audit-logs/dto/audit-log.dto';
import type { AuditLogQueueService } from '@/modules/audit-logs/services/audit-log-queue.service';
import { AuditLogService } from '@/modules/audit-logs/services/audit-log.service';
import { AuthProvider } from '@/modules/auth/auth.types';
import { RefreshTokenDto } from '@/modules/auth/dto/auth.dto';
import type { SessionRepository } from '@/modules/auth/repositories/session.repository';
import { AuthService } from '@/modules/auth/services/auth.service';
import { SessionService } from '@/modules/auth/services/session.service';
import { JwtStrategy } from '@/modules/auth/strategies/jwt.strategy';
import { SettingKey } from '@/modules/settings/dto/setting.dto';
import {
  SettingController,
  SettingValuePipe,
} from '@/modules/settings/controllers/setting.controller';
import { SettingService } from '@/modules/settings/services/setting.service';
import { User } from '@/modules/users/entities/user.entity';
import { UserController } from '@/modules/users/controllers/user.controller';
import type { UserService } from '@/modules/users/services/user.service';

class PipeProbeEntity implements BaseRecord {
  @Field({ primary: true, optional: true })
  id!: string;

  @Field({ length: 80 })
  name!: string;

  @Field({ type: 'number' })
  score!: number;

  @Field()
  ownerId!: string;

  @Field({ type: 'timestamptz', nullable: true })
  deletedAt?: Date | null;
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

describe('R2 & R3 Acceptance — Lookup Consolidation, Pipes, DTOs & i18n Formatting', () => {
  const pipe = validationPipe();

  describe('R2 — Removal of findOne/findById & nullable AuthService lookups', () => {
    it('READ_METHODS và toàn bộ base repositories / BaseService / src/modules không còn method findOne hoặc findById', () => {
      expect(READ_METHODS).toEqual(['getById', 'getOne', 'getMany', 'getPage']);

      const root = process.cwd();
      const targetFiles = [
        join(root, 'src/infra/repositories/common/repository.ts'),
        join(root, 'src/infra/services/base.service.ts'),
        join(root, 'src/infra/repositories/postgres/raw.repository.ts'),
        join(root, 'src/infra/repositories/mikro-orm/orm.repository.ts'),
        ...collectTsFiles(join(root, 'src/modules')),
      ];

      const methodDeclRe =
        /^\s*(?:public\s+|protected\s+|private\s+|abstract\s+|override\s+|async\s+)*(?:findOne|findById)\s*\(/m;
      const callerRe = /\.(?:repo|service|userService)\.(?:findOne|findById)\(/;

      for (const file of targetFiles) {
        const content = readFileSync(file, 'utf8');
        expect(content).not.toMatch(methodDeclRe);
        expect(content).not.toMatch(callerRe);
      }
    });

    it('AuthService dùng getOne/getById({ nullable: true }) trả 401 đúng contract khi missing, locked hoặc OAuth auto-register', async () => {
      const userService = {
        getOne: jest.fn(),
        getById: jest.fn(),
        create: jest.fn(),
        createOAuth: jest.fn(),
        syncAvatar: jest.fn(),
        failLogin: jest.fn(),
        resetLogin: jest.fn(),
      } as unknown as UserService;
      const sessionService = {
        create: jest.fn().mockResolvedValue({
          session: { id: 's-1' },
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
      const authService = new AuthService(
        userService,
        sessionService,
        auditQueue,
      );

      // 1. login: getOne trả null -> 401 error-invalid-credentials (không rò rỉ 404)
      (userService.getOne as jest.Mock).mockResolvedValueOnce(null);
      await expect(
        authService.login({
          email: 'Missing@Example.com',
          password: 'Secret123!',
        }),
      ).rejects.toMatchObject({
        status: 401,
        code: 'error-invalid-credentials',
      });
      expect(userService.getOne).toHaveBeenCalledWith(
        { email: 'missing@example.com' },
        { nullable: true },
      );

      // 2. login: tài khoản bị khóa -> 401 error-account-locked-minutes với args.minutes
      const lockedUser = Object.assign(new User(), {
        id: 'u-locked',
        email: 'locked@example.com',
        provider: AuthProvider.LOCAL,
        password: await bcrypt.hash('Secret123!', 4),
        isActive: true,
        failedLoginAttempts: 5,
        lockedUntil: new Date(Date.now() + 5 * 60_000),
      });
      (userService.getOne as jest.Mock).mockResolvedValueOnce(lockedUser);
      await expect(
        authService.login({
          email: 'locked@example.com',
          password: 'Secret123!',
        }),
      ).rejects.toMatchObject({
        status: 401,
        code: 'error-account-locked-minutes',
        args: { minutes: expect.any(Number) as number },
      });

      // 3. me: getById trả null -> 401 error-user-not-found
      (userService.getById as jest.Mock).mockResolvedValueOnce(null);
      await expect(authService.me('missing-id')).rejects.toMatchObject({
        status: 401,
        code: 'error-user-not-found',
      });
      expect(userService.getById).toHaveBeenCalledWith('missing-id', {
        nullable: true,
      });

      // 4. loginOAuth: thiếu email -> 401; getOne(withDeleted, nullable) trả null -> auto-register
      await expect(
        authService.loginOAuth({
          provider: AuthProvider.GOOGLE,
          providerId: 'g-1',
          email: '',
          firstName: 'A',
          lastName: 'B',
        }),
      ).rejects.toMatchObject({
        status: 401,
        code: 'error-invalid-credentials',
      });

      const newOAuthUser = Object.assign(new User(), {
        id: 'u-oauth',
        email: 'new@example.com',
        firstName: 'A',
        lastName: 'B',
        role: Role.USER,
        provider: AuthProvider.GOOGLE,
      });
      (userService.getOne as jest.Mock).mockResolvedValueOnce(null);
      (userService.createOAuth as jest.Mock).mockResolvedValueOnce(
        newOAuthUser,
      );
      const oauthRes = await authService.loginOAuth({
        provider: AuthProvider.GOOGLE,
        providerId: 'g-1',
        email: '  New@Example.com ',
        firstName: 'A',
        lastName: 'B',
      });
      expect(userService.getOne).toHaveBeenLastCalledWith(
        { email: 'new@example.com' },
        { withDeleted: true, nullable: true },
      );
      expect(userService.createOAuth).toHaveBeenCalledTimes(1);
      expect(oauthRes.user.email).toBe('new@example.com');
    });

    it('SessionService.toAuthUser & JwtStrategy.validate chia sẻ cùng guard payload/session', async () => {
      const repo = {
        getWithUser: jest.fn(),
      } as unknown as SessionRepository;
      const jwt = {
        sign: jest.fn(),
        verify: jest.fn(),
      } as unknown as JwtService;
      const cfg = {
        get: jest.fn().mockReturnValue({ jwtSecret: 'test-secret' }),
      } as unknown as ConfigService;

      const sessionSvc = new SessionService(repo, jwt, cfg);
      const strategy = new JwtStrategy(cfg, sessionSvc);

      await expect(
        strategy.validate({
          sub: 'u-1',
          sessionId: 's-1',
          type: 'refresh' as 'access',
        }),
      ).rejects.toMatchObject({
        status: 401,
        code: 'error-invalid-token-type',
      });

      await expect(
        strategy.validate({ sub: '', sessionId: 's-1', type: 'access' }),
      ).rejects.toMatchObject({
        status: 401,
        code: 'error-invalid-token-payload',
      });

      (repo.getWithUser as jest.Mock).mockResolvedValueOnce(null);
      await expect(
        strategy.validate({ sub: 'u-1', sessionId: 's-1', type: 'access' }),
      ).rejects.toMatchObject({ status: 401, code: 'error-session-revoked' });

      (repo.getWithUser as jest.Mock).mockResolvedValueOnce({
        id: 's-1',
        isRevoked: false,
        expiresAt: new Date(Date.now() + 60_000),
        user: {
          id: 'u-1',
          email: 'u@example.com',
          role: Role.USER,
          isActive: true,
          deletedAt: null,
        },
      });
      await expect(
        strategy.validate({ sub: 'u-1', sessionId: 's-1', type: 'access' }),
      ).resolves.toEqual({
        id: 'u-1',
        email: 'u@example.com',
        role: Role.USER,
        sessionId: 's-1',
      });
    });
  });

  describe('R3 — Boundary Pipes (RequestQueryPipe, SelectQueryPipe, ImportQueryDto, CleanupAuditLogQueryDto, RefreshTokenDto, SettingValuePipe)', () => {
    it('RequestQueryPipe, SelectQueryPipe và applyScope phân tách parse đầu vào với quyền/scope người dùng', () => {
      const cfg: QueryParseConfig<PipeProbeEntity> = {
        entity: PipeProbeEntity,
        softDelete: true,
        access: { restore: [Role.ADMIN] },
        query: {
          filterable: ['name', 'score'],
          sortable: ['name', 'score'],
          selectable: ['id', 'name', 'score'],
        },
        scope: (u) =>
          u?.role === Role.ADMIN ? {} : { ownerId: u?.id ?? 'anon' },
      };
      const reqPipe = new RequestQueryPipe(cfg);
      const selPipe = new SelectQueryPipe(cfg);

      expect(() => reqPipe.transform('not-an-object')).toThrow(AppError);
      try {
        reqPipe.transform(['bad']);
      } catch (err) {
        expect(err).toMatchObject({
          status: 400,
          code: 'VALIDATION_ERROR',
          details: [{ field: 'query', code: 'INVALID_OBJECT' }],
        });
      }

      expect(() => reqPipe.transform({ 'filter[secret]': '1' })).toThrow(
        AppError,
      );
      expect(() => reqPipe.transform({ 'filter[name][$regex]': '.*' })).toThrow(
        AppError,
      );

      const parsedQuery = reqPipe.transform({
        'filter[name]': 'Alpha',
        sort: '-score',
        fields: 'id,name',
        withDeleted: 'true',
      });
      expect(parsedQuery.hasExplicitSort).toBe(true);
      expect(parsedQuery.wantsDeleted).toBe(true);

      const normalUser: AuthUser = {
        id: 'u-1',
        email: 'u@x.com',
        role: Role.USER,
        sessionId: 's-1',
      };
      const adminUser: AuthUser = { ...normalUser, role: Role.ADMIN };

      const userApplied = applyScope(parsedQuery, cfg, normalUser);
      expect(userApplied.withDeleted).toBe(false);
      expect(userApplied.where).toEqual({
        $and: [{ name: 'Alpha' }, { ownerId: 'u-1' }],
      });

      const adminApplied = applyScope(parsedQuery, cfg, adminUser);
      expect(adminApplied.withDeleted).toBe(true);
      expect(adminApplied.where).toEqual({ name: 'Alpha' });

      const parsedSelect = selPipe.transform({
        fields: 'id,name',
        withDeleted: 'true',
      });
      expect(applyScope(parsedSelect, cfg, normalUser)).toEqual({
        withDeleted: false,
        select: ['id', 'name'],
        scope: { ownerId: 'u-1' },
      });
      expect(applyScope(parsedSelect, cfg, adminUser)).toEqual({
        withDeleted: true,
        select: ['id', 'name'],
      });
    });

    it('ImportQueryDto validate qua ValidationPipe và toImportPayload ưu tiên body ?? query', async () => {
      const validQuery = (await pipe.transform(
        { onConflict: 'upsert', mode: 'partial' },
        { type: 'query', metatype: ImportQueryDto },
      )) as ImportQueryDto;
      expect(validQuery).toMatchObject({
        onConflict: 'upsert',
        mode: 'partial',
      });

      await expect(
        pipe.transform(
          { onConflict: 'drop_table' },
          { type: 'query', metatype: ImportQueryDto },
        ),
      ).rejects.toMatchObject({ status: 400, code: 'VALIDATION_ERROR' });

      await expect(
        pipe.transform(
          { onConflict: 'skip', extra: '1' },
          { type: 'query', metatype: ImportQueryDto },
        ),
      ).rejects.toMatchObject({
        status: 400,
        code: 'VALIDATION_ERROR',
        details: [{ field: 'extra', code: 'FIELD_NOT_ALLOWED' }],
      });

      const body = Object.assign(new ImportDto(), { mode: 'atomic' as const });
      expect(toImportPayload(undefined, body, validQuery)).toEqual({
        buffer: undefined,
        rows: undefined,
        onConflict: 'upsert',
        mode: 'atomic',
      });
    });

    it('CleanupAuditLogQueryDto & RefreshTokenDto validate chặt ở boundary pipe', async () => {
      const defaultDto = (await pipe.transform(
        {},
        { type: 'query', metatype: CleanupAuditLogQueryDto },
      )) as CleanupAuditLogQueryDto;
      expect(defaultDto.days).toBe(90);

      const customDto = (await pipe.transform(
        { days: '30' },
        { type: 'query', metatype: CleanupAuditLogQueryDto },
      )) as CleanupAuditLogQueryDto;
      expect(customDto.days).toBe(30);

      for (const badQuery of [
        { days: '0' },
        { days: '-5' },
        { days: 'abc' },
        { days: '1.5' },
        { days: '30', extraParam: '1' },
      ]) {
        await expect(
          pipe.transform(badQuery, {
            type: 'query',
            metatype: CleanupAuditLogQueryDto,
          }),
        ).rejects.toMatchObject({ status: 400, code: 'VALIDATION_ERROR' });
      }

      await expect(
        pipe.transform(
          { refreshToken: '' },
          { type: 'body', metatype: RefreshTokenDto },
        ),
      ).rejects.toMatchObject({
        status: 400,
        code: 'VALIDATION_ERROR',
        details: [{ field: 'refreshToken', code: 'isNotEmpty' }],
      });
    });

    it('SettingController là singleton; SettingValuePipe chặn payload sai với 400 error-setting-invalid', async () => {
      expect(
        Reflect.getMetadata('__scope__', SettingController),
      ).toBeUndefined();

      const settingPipe = new SettingValuePipe();

      for (const invalid of [
        { key: 'UNKNOWN_KEY', body: { value: { enabled: true } } },
        { key: SettingKey.MAINTENANCE_SETTINGS, body: 'not-object' },
        { key: SettingKey.MAINTENANCE_SETTINGS, body: { value: ['array'] } },
        {
          key: SettingKey.MAINTENANCE_SETTINGS,
          body: { value: { enabled: 'not-bool', unknownField: 1 } },
        },
      ]) {
        await expect(settingPipe.transform(invalid)).rejects.toMatchObject({
          status: 400,
          code: 'error-setting-invalid',
        });
      }

      const valid = await settingPipe.transform({
        key: SettingKey.GENERAL_INFO,
        body: { value: { appName: 'HocTap' } },
      });
      expect(valid.key).toBe(SettingKey.GENERAL_INFO);
      expect(valid.value).toMatchObject({ appName: 'HocTap' });

      const settingService = {
        get: jest.fn(),
        set: jest
          .fn()
          .mockResolvedValue({ key: valid.key, value: valid.value }),
      } as unknown as SettingService;
      const auditSvc = {
        cleanup: jest.fn().mockResolvedValue(2),
      } as unknown as AuditLogService;

      const mod = await Test.createTestingModule({
        controllers: [SettingController, AuditLogController],
        providers: [
          { provide: SettingService, useValue: settingService },
          { provide: AuditLogService, useValue: auditSvc },
        ],
      }).compile();

      const c1 = mod.get(SettingController);
      const c2 = mod.get(SettingController);
      expect(c1).toBe(c2);
      await c1.updateByKey(SettingKey.GENERAL_INFO, valid);
      expect(settingService.set).toHaveBeenCalledWith(
        SettingKey.GENERAL_INFO,
        valid.value,
      );
      await expect(
        c1.updateByKey(SettingKey.GENERAL_INFO, valid),
      ).resolves.toBeDefined();
      await mod.close();
    });
  });

  describe('R3 — AppExceptionFilter + nestjs-i18n translation & detail fallback (vi / en)', () => {
    it('dịch error-account-locked-minutes {minutes}, error-setting-invalid, RECORD_NOT_FOUND, ValidationPipe details và giữ nguyên parser INVALID_RANGE', async () => {
      const probeCfg: BaseControllerConfig<PipeProbeEntity> = {
        entity: PipeProbeEntity,
        query: { filterable: ['score'] },
      };

      @Controller('i18n-probe')
      class I18nProbeController {
        @Post('locked')
        locked() {
          throw AppError.unauthorized('error-account-locked-minutes', {
            minutes: 12,
          });
        }

        @Post('setting-invalid')
        settingInvalid() {
          throw AppError.badRequest('error-setting-invalid', [
            { field: 'enabled', code: 'isBoolean', message: 'isBoolean' },
          ]);
        }

        @Get('missing')
        missing() {
          throw AppError.notFound('RECORD_NOT_FOUND');
        }

        @Post('refresh-dto')
        refreshDto(@Query() q: CleanupAuditLogQueryDto) {
          return q;
        }

        @Get('query-range')
        queryRange(
          @Query(new RequestQueryPipe(probeCfg))
          parsed: ParsedQueryInput<PipeProbeEntity>,
        ) {
          return parsed;
        }

        @Post('missing-header')
        missingHeader() {
          throw AppError.badRequest('IMPORT_INVALID_HEADERS', [
            {
              field: 'email',
              code: 'MISSING_HEADER',
              message: 'Thiếu cột bắt buộc "Email"',
              args: { label: 'Email' },
            },
          ]);
        }
      }

      const mod = await Test.createTestingModule({
        imports: [
          I18nModule.forRoot({
            fallbackLanguage: 'vi',
            loaderOptions: {
              path: join(process.cwd(), 'src/common/i18n/'),
              watch: false,
            },
            resolvers: [
              new QueryResolver(['lang']),
              new HeaderResolver(['x-custom-lang']),
              AcceptLanguageResolver,
            ],
          }),
        ],
        controllers: [I18nProbeController],
        providers: [
          { provide: APP_PIPE, useFactory: () => validationPipe() },
          { provide: APP_FILTER, useClass: AppExceptionFilter },
        ],
      }).compile();

      const app = mod.createNestApplication({ logger: false });
      await app.listen(0, '127.0.0.1');

      try {
        const addr = (app.getHttpServer() as Server).address() as AddressInfo;
        const base = `http://127.0.0.1:${addr.port}/i18n-probe`;

        // 1. Parameterized error-account-locked-minutes in vi & en
        for (const [lang, expectedSubstr] of [
          ['vi', '12 phút'],
          ['en', '12 minutes'],
        ] as const) {
          const res = await fetch(`${base}/locked?lang=${lang}`, {
            method: 'POST',
          });
          expect(res.status).toBe(401);
          const body = (await res.json()) as {
            error: { code: string; message: string };
          };
          expect(body.error.code).toBe('error-account-locked-minutes');
          expect(body.error.message).toContain(expectedSubstr);
        }

        // 2. error-setting-invalid in vi & en
        const setVi = await fetch(`${base}/setting-invalid?lang=vi`, {
          method: 'POST',
        });
        expect(setVi.status).toBe(400);
        expect(
          ((await setVi.json()) as { error: { code: string; message: string } })
            .error,
        ).toMatchObject({
          code: 'error-setting-invalid',
          message: 'Giá trị cấu hình không hợp lệ',
        });

        const setEn = await fetch(`${base}/setting-invalid?lang=en`, {
          method: 'POST',
        });
        expect(setEn.status).toBe(400);
        expect(
          ((await setEn.json()) as { error: { code: string; message: string } })
            .error,
        ).toMatchObject({
          code: 'error-setting-invalid',
          message: 'Setting value is invalid',
        });

        // 3. 404 RECORD_NOT_FOUND in vi & en
        const nfEn = await fetch(`${base}/missing?lang=en`);
        expect(nfEn.status).toBe(404);
        expect(
          ((await nfEn.json()) as { error: { code: string; message: string } })
            .error,
        ).toMatchObject({
          code: 'RECORD_NOT_FOUND',
          message: 'Requested record not found',
        });

        // 4. CleanupAuditLogQueryDto unknown field -> details[].code = FIELD_NOT_ALLOWED translated
        const extraEn = await fetch(`${base}/refresh-dto?unknown=1`, {
          method: 'POST',
          headers: { 'x-custom-lang': 'en' },
        });
        expect(extraEn.status).toBe(400);
        const extraBody = (await extraEn.json()) as {
          error: {
            code: string;
            details?: Array<{ field: string; code: string; message: string }>;
          };
        };
        expect(extraBody.error.code).toBe('VALIDATION_ERROR');
        expect(extraBody.error.details?.[0]).toMatchObject({
          field: 'unknown',
          code: 'FIELD_NOT_ALLOWED',
          message: 'Field is not allowed',
        });

        // 5. parser.ts INVALID_RANGE detailed message is preserved (NOT overwritten by generic error-message.INVALID_RANGE)
        const rangeRes = await fetch(`${base}/query-range?page=0`, {
          headers: { 'x-custom-lang': 'en' },
        });
        expect(rangeRes.status).toBe(400);
        const rangeBody = (await rangeRes.json()) as {
          error: {
            code: string;
            details?: Array<{ field: string; code: string; message: string }>;
          };
        };
        expect(rangeBody.error.code).toBe('VALIDATION_ERROR');
        expect(rangeBody.error.details?.[0]).toEqual({
          field: 'page',
          code: 'INVALID_RANGE',
          message: 'page >= 1',
        });

        const betweenRes = await fetch(
          `${base}/query-range?filter[score][between]=10`,
          { headers: { 'x-custom-lang': 'en' } },
        );
        expect(betweenRes.status).toBe(400);
        const betweenBody = (await betweenRes.json()) as {
          error: {
            details?: Array<{ field: string; code: string; message: string }>;
          };
        };
        expect(betweenBody.error.details?.[0]).toEqual({
          field: 'score',
          code: 'INVALID_RANGE',
          message: 'score between cần đúng 2 mốc',
        });

        for (const [lang, expectedLimitMsg, expectedHeaderMsg] of [
          [
            'vi',
            'limit phải nằm trong khoảng từ 1 đến 100.',
            'Thiếu cột bắt buộc "Email"',
          ],
          [
            'en',
            'limit must be between 1 and 100.',
            'Missing required column "Email"',
          ],
        ] as const) {
          const limitRes = await fetch(`${base}/query-range?limit=999`, {
            headers: { 'x-custom-lang': lang },
          });
          expect(limitRes.status).toBe(400);
          const limitBody = (await limitRes.json()) as {
            error: { details?: unknown[] };
          };
          expect(limitBody.error.details?.[0]).toEqual({
            field: 'limit',
            code: 'INVALID_RANGE',
            message: expectedLimitMsg,
          });

          const headerRes = await fetch(`${base}/missing-header`, {
            method: 'POST',
            headers: { 'x-custom-lang': lang },
          });
          expect(headerRes.status).toBe(400);
          const headerBody = (await headerRes.json()) as {
            error: { details?: unknown[] };
          };
          expect(headerBody.error.details?.[0]).toEqual({
            field: 'email',
            code: 'MISSING_HEADER',
            message: expectedHeaderMsg,
          });
        }
      } finally {
        await app.close();
      }
    });

    it('Swagger OpenAPI ẩn @Field({ hidden: true }), sinh đầy đủ schema BulkUpdateUserDto/DeleteManyDto, không nhân đôi tag và importErrors tôn trọng ?onConflict=error', async () => {
      const savedRedis = process.env.REDIS_HOST;
      delete process.env.REDIS_HOST;

      const makePool = (existingEmail?: string): PgPool => ({
        query: jest.fn((sql: string) => {
          if (existingEmail && sql.includes('FROM "users"')) {
            return Promise.resolve({
              rows: [
                {
                  id: 'u-existing',
                  email: existingEmail,
                  first_name: 'Old',
                  last_name: 'User',
                  role: Role.USER,
                  provider: AuthProvider.LOCAL,
                  is_active: true,
                  failed_login_attempts: 0,
                  created_at: new Date(),
                  updated_at: new Date(),
                  deleted_at: null,
                },
              ],
              rowCount: 1,
            } as PgQueryResult);
          }
          return Promise.resolve({ rows: [], rowCount: 0 } as PgQueryResult);
        }) as PgPool['query'],
        connect: jest.fn(),
        end: jest.fn().mockResolvedValue(undefined),
      });

      const mod = await Test.createTestingModule({
        imports: [AppModule],
      })
        .overrideProvider(PG_POOL_MAIN)
        .useValue(makePool('dup@example.com'))
        .overrideProvider(PG_POOL_LOGS)
        .useValue(makePool())
        .compile();

      const app = mod.createNestApplication({ logger: false });
      await app.init();

      try {
        const doc = SwaggerModule.createDocument(
          app,
          new DocumentBuilder().setTitle('API').setVersion('2.0').build(),
        );
        const schemas = doc.components?.schemas as Record<
          string,
          { properties?: Record<string, unknown>; required?: string[] }
        >;

        expect(Object.keys(schemas.User?.properties ?? {})).not.toContain(
          'password',
        );
        expect(Object.keys(schemas.CreateUserDto?.properties ?? {})).toContain(
          'password',
        );
        expect(
          Object.keys(schemas.BulkUpdateUserDto?.properties ?? {}),
        ).toEqual(expect.arrayContaining(['ids', 'data']));
        expect(schemas.BulkUpdateUserDto?.required).toEqual(
          expect.arrayContaining(['ids', 'data']),
        );
        expect(Object.keys(schemas.DeleteManyDto?.properties ?? {})).toEqual([
          'ids',
        ]);

        expect(doc.paths['/users']?.get?.tags).toEqual(['users']);
        expect(doc.paths['/audit-logs']?.get?.tags).toEqual(['audit-logs']);

        const errParams =
          doc.paths['/users/import/errors.xlsx']?.post?.parameters ?? [];
        const errParamNames = errParams.map((p) =>
          'name' in p ? p.name : undefined,
        );
        expect(errParamNames).toEqual(
          expect.arrayContaining(['onConflict', 'mode']),
        );

        // Xác nhận importErrors truyền query ?onConflict=error vào errorWorkbook
        const userCtrl = app.get<unknown>(UserController) as {
          importErrors: (
            file: undefined,
            body: ImportDto,
            query: ImportQueryDto,
            res: Response,
          ) => Promise<void>;
        };
        let workbookBuf: Buffer | undefined;
        const fakeRes = {
          req: {
            user: {
              id: 'admin-1',
              email: 'admin@example.com',
              role: Role.ADMIN,
              sessionId: 's-1',
            } satisfies AuthUser,
          },
          setHeader: jest.fn(),
          end: jest.fn((buf: Buffer) => {
            workbookBuf = buf;
          }),
        } as unknown as Response;

        const body = Object.assign(new ImportDto(), {
          rows: [
            {
              email: 'dup@example.com',
              firstName: 'An',
              lastName: 'Nguyen',
              password: 'Password123!',
            },
          ],
        });
        const query = Object.assign(new ImportQueryDto(), {
          onConflict: 'error' as const,
        });
        await userCtrl.importErrors(undefined, body, query, fakeRes);

        if (!workbookBuf) throw new Error('Expected error workbook buffer');
        const wb = new exceljs.Workbook();
        const copy = new Uint8Array(workbookBuf.byteLength);
        copy.set(workbookBuf);
        await wb.xlsx.load(copy.buffer);
        const sheet = wb.getWorksheet('Dữ liệu');
        expect(sheet?.getRow(1).getCell(6).text).toBe('Lỗi');
        const errText = sheet?.getRow(2).getCell(6).text ?? '';
        expect(errText).toContain('đã tồn tại');
      } finally {
        await app.close();
        if (savedRedis !== undefined) process.env.REDIS_HOST = savedRedis;
      }
    }, 15_000);
  });
});
