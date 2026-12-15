import { Controller, Delete, INestApplication } from '@nestjs/common';
import { DiscoveryModule } from '@nestjs/core';
import { Test, TestingModule } from '@nestjs/testing';
import type { Server } from 'http';
import type { AddressInfo } from 'net';
import { MikroORM } from '@mikro-orm/core';
import { AppModule } from '@/app.module';
import { Authorize } from '@/common/decorators/authorize.decorator';
import { RoutePolicyScanner } from '@/common/guards/route-policy.scanner';
import { Role } from '@/common/constants/role.constant';
import { DB_ORMS } from '@/database/database.constants';
import { BaseController } from '@/infra/controllers/base.controller';
import { AuditLog } from '@/modules/audit-logs/entities/audit-log.entity';
import { SettingKey } from '@/modules/settings/constants/setting-key.constant';
import { CreateUserDto } from '@/modules/users/dto/create-user.dto';
import { UpdateUserDto } from '@/modules/users/dto/update-user.dto';
import { User } from '@/modules/users/entities/user.entity';
import { UserService } from '@/modules/users/services/user.service';
import { UsersModule } from '@/modules/users/users.module';

interface ApiEnvelope<T = unknown> {
  success: boolean;
  data: T;
  error?: {
    code: string;
    message: string;
    details?: Array<{ field?: string; code: string; message: string }>;
  };
}

interface HttpRes<T = unknown> {
  status: number;
  body: ApiEnvelope<T>;
}

interface UserDtoShape {
  id: string;
  email: string;
  firstName: string;
  lastName: string;
  role: Role;
  password?: string;
  deletedAt?: string | null;
}

interface AuthResponseShape {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
  tokenType: string;
  user: UserDtoShape;
}

interface PageShape<T> {
  data: T[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
  hasNext: boolean;
}

interface AuditLogShape {
  id: string;
  action: string;
}

@Controller('p4-probe-mixed')
class ProbeMixedRoleController extends BaseController({
  entity: User,
  dto: { create: CreateUserDto, update: UpdateUserDto },
  softDelete: true,
  routes: { include: ['updateOne', 'deleteOne'] },
  access: {
    read: [Role.USER, Role.ADMIN],
    write: [Role.ADMIN],
    restore: [Role.ADMIN],
  },
  query: {
    filterable: ['email', 'role', 'isActive'],
    sortable: ['createdAt', 'email'],
    searchable: ['email', 'firstName'],
  },
}) {
  constructor(userService: UserService) {
    super(userService);
  }

  @Delete('annotated-admin-op')
  @Authorize(Role.ADMIN)
  annotatedAdminOp() {
    return { adminOnlyExecuted: true };
  }
}

async function pollUntil(
  check: () => Promise<boolean>,
  timeoutMs = 2000,
  intervalMs = 25,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, intervalMs);
      timer.unref();
    });
  }
  throw new Error(`pollUntil timed out after ${timeoutMs}ms`);
}

describe('Phase 4 — Full System E2E, Role Matrix, Regression Proofs & Query Metrics', () => {
  let app: INestApplication;
  let baseUrl = '';
  let mainOrm!: MikroORM;
  let logsOrm!: MikroORM;

  let userToken = '';
  let userRefreshToken = '';
  let regularUserId = '';

  let adminToken = '';
  let adminUserId = '';

  let mainQueryCount = 0;
  let logsQueryCount = 0;

  const api = async <T = unknown>(
    method: string,
    path: string,
    opts?: { token?: string; body?: unknown },
  ): Promise<HttpRes<T>> => {
    const headers: Record<string, string> = {};
    if (opts?.token) headers.Authorization = `Bearer ${opts.token}`;
    if (opts?.body !== undefined) headers['Content-Type'] = 'application/json';

    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers,
      redirect: 'manual',
      body: opts?.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });

    const text = await res.text();
    let parsed: ApiEnvelope<T> = { success: false, data: null as T };
    if (text) {
      try {
        parsed = JSON.parse(text) as ApiEnvelope<T>;
      } catch {
        parsed = { success: false, data: text as T };
      }
    }
    return { status: res.status, body: parsed };
  };

  const measureQueries = async <T>(
    fn: () => Promise<T>,
    expectAuditWrite = false,
  ): Promise<{ result: T; mainQueries: number; logsQueries: number }> => {
    mainQueryCount = 0;
    logsQueryCount = 0;
    const result = await fn();
    if (expectAuditWrite) {
      await pollUntil(() => Promise.resolve(logsQueryCount >= 3), 2000, 10);
    }
    return {
      result,
      mainQueries: mainQueryCount,
      logsQueries: logsQueryCount,
    };
  };

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule, UsersModule],
      controllers: [ProbeMixedRoleController],
    }).compile();

    app = moduleFixture.createNestApplication({ logger: false });

    const orms = app.get<MikroORM[]>(DB_ORMS);
    const [firstOrm, secondOrm] = orms;
    if (!firstOrm || !secondOrm) {
      throw new Error('Dual DB contexts (main, logs) must be initialized');
    }
    mainOrm = firstOrm;
    logsOrm = secondOrm;

    await mainOrm.schema.dropSchema();
    await logsOrm.schema.dropSchema();
    await mainOrm.schema.updateSchema();
    await logsOrm.schema.updateSchema();

    await app.init();
    await app.listen(0, '127.0.0.1');

    interface KnexEmitter {
      getKnex(): { on(event: 'query', listener: () => void): void };
    }
    // Ranh giới ORM: truy cập Knex instance bên dưới AbstractSqlConnection để đếm SQL
    (mainOrm.em.getConnection() as unknown as KnexEmitter)
      .getKnex()
      .on('query', () => {
        mainQueryCount += 1;
      });
    // Ranh giới ORM: truy cập Knex instance bên dưới AbstractSqlConnection của logs context
    (logsOrm.em.getConnection() as unknown as KnexEmitter)
      .getKnex()
      .on('query', () => {
        logsQueryCount += 1;
      });

    const httpServer = app.getHttpServer() as Server;
    const addr = httpServer.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;

    // 1. Đăng ký tài khoản USER thường
    const regUser = await api<AuthResponseShape>('POST', '/auth/register', {
      body: {
        email: 'user.p0@example.com',
        password: 'Password123!',
        firstName: 'Normal',
        lastName: 'User',
      },
    });
    expect(regUser.status).toBe(201);
    userToken = regUser.body.data.accessToken;
    userRefreshToken = regUser.body.data.refreshToken;
    regularUserId = regUser.body.data.user.id;

    // 2. Đăng ký tài khoản ADMIN và nâng role trong DB test
    const regAdmin = await api<AuthResponseShape>('POST', '/auth/register', {
      body: {
        email: 'admin.p0@example.com',
        password: 'Password123!',
        firstName: 'System',
        lastName: 'Admin',
      },
    });
    expect(regAdmin.status).toBe(201);
    adminUserId = regAdmin.body.data.user.id;
    await mainOrm.em
      .fork()
      .nativeUpdate(User, { id: adminUserId }, { role: Role.ADMIN });
    adminToken = regAdmin.body.data.accessToken;
  }, 30000);

  afterAll(async () => {
    if (app) {
      await app.close();
    }
    for (const orm of [mainOrm, logsOrm]) {
      if (orm && (await orm.isConnected())) {
        await orm.close(true);
      }
    }
  });

  // ===========================================================================
  // 1. Monitoring Routes
  // ===========================================================================
  describe('MonitoringController (/monitoring)', () => {
    it('GET /monitoring/health là public cho cả Anon, USER, ADMIN và trả envelope { success: true, data }', async () => {
      for (const token of [undefined, userToken, adminToken]) {
        const res = await api<{ status: string }>('GET', '/monitoring/health', {
          token,
        });
        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({
          success: true,
          data: { status: 'ok' },
        });
      }
    });

    it('GET /monitoring/stats tuân thủ ma trận quyền (Anon: 401, USER: 403, ADMIN: 200)', async () => {
      expect((await api('GET', '/monitoring/stats')).status).toBe(401);
      expect(
        (await api('GET', '/monitoring/stats', { token: userToken })).status,
      ).toBe(403);

      const adminRes = await api<{ worker: { pid: number } }>(
        'GET',
        '/monitoring/stats',
        { token: adminToken },
      );
      expect(adminRes.status).toBe(200);
      expect(adminRes.body.success).toBe(true);
      expect(adminRes.body.data.worker.pid).toBeGreaterThan(0);
    });
  });

  // ===========================================================================
  // 2. Auth Routes (Sửa E4 & E20: role đơn nhất, không còn SYSTEM_USER)
  // ===========================================================================
  describe('AuthController (/auth)', () => {
    it('GET /auth/me trả profile chuẩn role: Role đơn nhất (Anon: 401, USER: 200, ADMIN: 200)', async () => {
      expect((await api('GET', '/auth/me')).status).toBe(401);

      const meUser = await api<UserDtoShape>('GET', '/auth/me', {
        token: userToken,
      });
      expect(meUser.status).toBe(200);
      expect(meUser.body).toMatchObject({
        success: true,
        data: {
          id: regularUserId,
          email: 'user.p0@example.com',
          role: Role.USER,
        },
      });
      expect(meUser.body.data.password).toBeUndefined();

      const meAdmin = await api<UserDtoShape>('GET', '/auth/me', {
        token: adminToken,
      });
      expect(meAdmin.status).toBe(200);
      expect(meAdmin.body.data.role).toBe(Role.ADMIN);
    });

    it('POST /auth/refresh xoay vòng token; /logout & /logout-all chặn Anon (401) và thu hồi phiên (201)', async () => {
      expect((await api('POST', '/auth/logout')).status).toBe(401);
      expect((await api('POST', '/auth/logout-all')).status).toBe(401);

      const rotated = await api<{ accessToken: string; refreshToken: string }>(
        'POST',
        '/auth/refresh',
        { body: { refreshToken: userRefreshToken } },
      );
      expect(rotated.status).toBe(201);
      expect(rotated.body.success).toBe(true);

      const replay = await api('POST', '/auth/refresh', {
        body: { refreshToken: userRefreshToken },
      });
      expect(replay.status).toBe(401);
      expect(replay.body.success).toBe(false);

      userToken = rotated.body.data.accessToken;
      userRefreshToken = rotated.body.data.refreshToken;

      const regExtra = await api<AuthResponseShape>('POST', '/auth/register', {
        body: {
          email: 'extra.auth@example.com',
          password: 'Password123!',
          firstName: 'Extra',
          lastName: 'Session',
        },
      });
      expect(regExtra.status).toBe(201);
      const extraToken1 = regExtra.body.data.accessToken;

      const loginExtra2 = await api<AuthResponseShape>('POST', '/auth/login', {
        body: { email: 'extra.auth@example.com', password: 'Password123!' },
      });
      expect(loginExtra2.status).toBe(201);
      const extraToken2 = loginExtra2.body.data.accessToken;

      const logoutOne = await api('POST', '/auth/logout', {
        token: extraToken1,
      });
      expect(logoutOne.status).toBe(201);
      expect(
        (await api('GET', '/auth/me', { token: extraToken1 })).status,
      ).toBe(401);

      const logoutAll = await api<{ success: boolean; revokedCount: number }>(
        'POST',
        '/auth/logout-all',
        { token: extraToken2 },
      );
      expect(logoutAll.status).toBe(201);
      expect(logoutAll.body.data).toEqual({ success: true, revokedCount: 1 });

      const tempAdmin = await api<UserDtoShape>('POST', '/users', {
        token: adminToken,
        body: {
          email: 'admin.logout@example.com',
          password: 'Password123!',
          firstName: 'Temp',
          lastName: 'Admin',
        },
      });
      expect(tempAdmin.status).toBe(201);
      await mainOrm.em
        .fork()
        .nativeUpdate(
          User,
          { id: tempAdmin.body.data.id },
          { role: Role.ADMIN },
        );

      const adminS1 = await api<AuthResponseShape>('POST', '/auth/login', {
        body: { email: 'admin.logout@example.com', password: 'Password123!' },
      });
      const adminS2 = await api<AuthResponseShape>('POST', '/auth/login', {
        body: { email: 'admin.logout@example.com', password: 'Password123!' },
      });
      expect(adminS1.status).toBe(201);
      expect(adminS2.status).toBe(201);
      expect(
        (
          await api('POST', '/auth/logout', {
            token: adminS1.body.data.accessToken,
          })
        ).status,
      ).toBe(201);
      const adminLogoutAll = await api<{
        success: boolean;
        revokedCount: number;
      }>('POST', '/auth/logout-all', { token: adminS2.body.data.accessToken });
      expect(adminLogoutAll.status).toBe(201);
      expect(adminLogoutAll.body.data).toEqual({
        success: true,
        revokedCount: 1,
      });
    });

    it('GET /auth/google, /auth/facebook (+callback) chuyển hướng OAuth (302); register trùng email -> 409 EMAIL_TAKEN; login sai mật khẩu -> 401', async () => {
      expect((await api('GET', '/auth/google')).status).toBe(302);
      expect((await api('GET', '/auth/google/callback')).status).toBe(302);
      expect((await api('GET', '/auth/facebook')).status).toBe(302);
      expect((await api('GET', '/auth/facebook/callback')).status).toBe(302);

      const dupReg = await api('POST', '/auth/register', {
        body: {
          email: 'user.p0@example.com',
          password: 'Password123!',
          firstName: 'Dup',
          lastName: 'User',
        },
      });
      expect(dupReg.status).toBe(409);
      expect(dupReg.body.error?.code).toBe('EMAIL_TAKEN');

      const badLogin = await api('POST', '/auth/login', {
        body: { email: 'user.p0@example.com', password: 'WrongPassword!' },
      });
      expect(badLogin.status).toBe(401);
      expect(badLogin.body.success).toBe(false);
    });
  });

  // ===========================================================================
  // 3. Users Routes (CrudController v2 + Soft Delete + Restore + Profile)
  // ===========================================================================
  describe('UserController (/users) on Base v2', () => {
    it('Ma trận quyền: Anonymous -> 401, USER -> 403 trên mọi route quản trị /users', async () => {
      const adminOnlyRoutes: Array<[string, string, unknown?]> = [
        [
          'POST',
          '/users',
          {
            email: 'blocked@example.com',
            password: 'Password123!',
            firstName: 'A',
            lastName: 'B',
          },
        ],
        ['GET', '/users'],
        ['GET', '/users/many'],
        ['GET', `/users/${regularUserId}`],
        ['PUT', `/users/${regularUserId}`, { firstName: 'Hack' }],
        [
          'PUT',
          '/users/bulk',
          { ids: [regularUserId], data: { firstName: 'Hack' } },
        ],
        ['DELETE', `/users/${regularUserId}`],
        ['DELETE', '/users/bulk', { ids: [regularUserId] }],
        ['POST', `/users/${regularUserId}/restore`],
      ];

      for (const [method, path, body] of adminOnlyRoutes) {
        expect((await api(method, path, { body })).status).toBe(401);
        expect(
          (await api(method, path, { token: userToken, body })).status,
        ).toBe(403);
      }
    });

    it('ADMIN chạy trọn vòng đời CRUD + D2 (getById/updateById/deleteById trả 404 RECORD_NOT_FOUND khi không tìm thấy) + Restore', async () => {
      const createRes = await api<UserDtoShape>('POST', '/users', {
        token: adminToken,
        body: {
          email: 'crud.target@example.com',
          password: 'Password123!',
          firstName: 'Crud',
          lastName: 'Target',
        },
      });
      expect(createRes.status).toBe(201);
      expect(createRes.body.data.password).toBeUndefined();
      const createdId = createRes.body.data.id;

      const manyRes = await api<UserDtoShape[]>(
        'GET',
        '/users/many?filter[email]=crud.target@example.com',
        { token: adminToken },
      );
      expect(manyRes.status).toBe(200);
      expect(manyRes.body.data).toHaveLength(1);
      expect(manyRes.body.data[0]?.id).toBe(createdId);
      expect(manyRes.body.data[0]?.password).toBeUndefined();

      const pageRes = await api<PageShape<UserDtoShape>>(
        'GET',
        '/users?page=1&limit=5&q=crud.target',
        { token: adminToken },
      );
      expect(pageRes.status).toBe(200);
      expect(pageRes.body.data).toMatchObject({
        page: 1,
        limit: 5,
        total: 1,
        hasNext: false,
      });

      const byIdRes = await api<UserDtoShape>('GET', `/users/${createdId}`, {
        token: adminToken,
      });
      expect(byIdRes.status).toBe(200);
      expect(byIdRes.body.data.id).toBe(createdId);

      const updateRes = await api<UserDtoShape>('PUT', `/users/${createdId}`, {
        token: adminToken,
        body: { firstName: 'UpdatedName' },
      });
      expect(updateRes.status).toBe(200);
      expect(updateRes.body.data.firstName).toBe('UpdatedName');

      const delRes = await api('DELETE', `/users/${createdId}`, {
        token: adminToken,
      });
      expect(delRes.status).toBe(204);

      // Chuẩn D2 (sửa E16): không tìm thấy -> 404 RECORD_NOT_FOUND
      const missingGet = await api('GET', `/users/${createdId}`, {
        token: adminToken,
      });
      expect(missingGet.status).toBe(404);
      expect(missingGet.body.error?.code).toBe('RECORD_NOT_FOUND');

      const missingPut = await api('PUT', `/users/${createdId}`, {
        token: adminToken,
        body: { firstName: 'Ghost' },
      });
      expect(missingPut.status).toBe(404);
      expect(missingPut.body.error?.code).toBe('RECORD_NOT_FOUND');

      const missingDel = await api('DELETE', `/users/${createdId}`, {
        token: adminToken,
      });
      expect(missingDel.status).toBe(404);
      expect(missingDel.body.error?.code).toBe('RECORD_NOT_FOUND');

      // Khôi phục bản ghi đã xoá mềm qua POST /users/:id/restore
      const restored = await api<UserDtoShape>(
        'POST',
        `/users/${createdId}/restore`,
        { token: adminToken },
      );
      expect(restored.status).toBe(200);
      expect(restored.body.data.deletedAt).toBeNull();
    });

    it('PATCH /users/profile cho phép cả USER lẫn ADMIN cập nhật thông tin cá nhân', async () => {
      expect(
        (await api('PATCH', '/users/profile', { body: { firstName: 'X' } }))
          .status,
      ).toBe(401);

      const userRes = await api<UserDtoShape>('PATCH', '/users/profile', {
        token: userToken,
        body: { firstName: 'SelfUpdatedUser' },
      });
      expect(userRes.status).toBe(200);
      expect(userRes.body.data.firstName).toBe('SelfUpdatedUser');

      const adminRes = await api<UserDtoShape>('PATCH', '/users/profile', {
        token: adminToken,
        body: { firstName: 'SelfUpdatedAdmin' },
      });
      expect(adminRes.status).toBe(200);
      expect(adminRes.body.data.firstName).toBe('SelfUpdatedAdmin');
    });

    it('Sửa E6: route bị tắt không đăng ký vào Express; khi bật đủ trên /p4-probe-mixed thì chạy trọn updateOne/bulkUpdate/deleteOne/bulkDelete', async () => {
      // Trên /users: updateOne & deleteOne bị except nhưng PUT /:id / DELETE /:id đang bật nên Express khớp :id='one' -> ADMIN nhận 404 RECORD_NOT_FOUND
      expect(
        (
          await api('PUT', '/users/one?filter[email]=user.p0@example.com', {
            token: adminToken,
            body: { firstName: 'No' },
          })
        ).status,
      ).toBe(404);
      expect(
        (
          await api('DELETE', '/users/one?filter[email]=user.p0@example.com', {
            token: adminToken,
          })
        ).status,
      ).toBe(404);

      const u1 = await api<UserDtoShape>('POST', '/p4-probe-mixed', {
        token: adminToken,
        body: {
          email: 'bulk1@example.com',
          password: 'Password123!',
          firstName: 'B1',
          lastName: 'Test',
        },
      });
      const u2 = await api<UserDtoShape>('POST', '/p4-probe-mixed', {
        token: adminToken,
        body: {
          email: 'bulk2@example.com',
          password: 'Password123!',
          firstName: 'B2',
          lastName: 'Test',
        },
      });
      expect(u1.status).toBe(201);
      expect(u2.status).toBe(201);

      const updOne = await api<UserDtoShape>(
        'PUT',
        '/p4-probe-mixed/one?filter[email]=bulk1@example.com',
        { token: adminToken, body: { firstName: 'B1Updated' } },
      );
      expect(updOne.status).toBe(200);
      expect(updOne.body.data.firstName).toBe('B1Updated');

      const updBulk = await api<{ count: number }>(
        'PUT',
        '/p4-probe-mixed/bulk',
        {
          token: adminToken,
          body: {
            ids: [u1.body.data.id, u2.body.data.id],
            data: { lastName: 'BulkEdited' },
          },
        },
      );
      expect(updBulk.status).toBe(200);
      expect(updBulk.body.data).toEqual({ count: 2 });

      const delOne = await api(
        'DELETE',
        '/p4-probe-mixed/one?filter[email]=bulk1@example.com',
        { token: adminToken },
      );
      expect(delOne.status).toBe(204);

      // Gọi PUT /one hoặc DELETE /one không truyền filter bị chặn 400 EMPTY_FILTER_FORBIDDEN (không được xoá/sửa toàn bảng)
      const emptyPutOne = await api('PUT', '/p4-probe-mixed/one', {
        token: adminToken,
        body: { firstName: 'Wipe' },
      });
      expect(emptyPutOne.status).toBe(400);
      expect(emptyPutOne.body.error?.code).toBe('EMPTY_FILTER_FORBIDDEN');

      const emptyDelOne = await api('DELETE', '/p4-probe-mixed/one', {
        token: adminToken,
      });
      expect(emptyDelOne.status).toBe(400);
      expect(emptyDelOne.body.error?.code).toBe('EMPTY_FILTER_FORBIDDEN');

      const delBulk = await api<{ count: number }>(
        'DELETE',
        '/p4-probe-mixed/bulk',
        {
          token: adminToken,
          body: { ids: [u2.body.data.id] },
        },
      );
      expect(delBulk.status).toBe(200);
      expect(delBulk.body.data).toEqual({ count: 1 });
    });
  });

  // ===========================================================================
  // 4. Settings & AuditLogs Routes on Base v2
  // ===========================================================================
  describe('SettingController (/settings) & AuditLogController (/audit-logs)', () => {
    it('Settings: chặn Anon (401) & USER (403); trả 404 RECORD_NOT_FOUND khi chưa cấu hình (D2); ADMIN đọc/ghi hợp lệ', async () => {
      const path = `/settings/key/${SettingKey.MAINTENANCE_SETTINGS}`;
      const validBody = {
        value: {
          scheduledStart: '2026-12-06T00:00:00.000Z',
          scheduledEnd: '2026-12-06T02:00:00.000Z',
          titleVi: 'Bảo trì định kỳ',
          titleEn: 'Scheduled maintenance',
          enabled: false,
        },
      };

      expect((await api('GET', path)).status).toBe(401);
      expect(
        (await api('PUT', `${path}/value`, { body: validBody })).status,
      ).toBe(401);
      expect((await api('GET', path, { token: userToken })).status).toBe(403);
      expect(
        (
          await api('PUT', `${path}/value`, {
            token: userToken,
            body: validBody,
          })
        ).status,
      ).toBe(403);

      const emptyRes = await api('GET', path, { token: adminToken });
      expect(emptyRes.status).toBe(404);
      expect(emptyRes.body.error?.code).toBe('RECORD_NOT_FOUND');

      const putRes = await api<{ key: string }>('PUT', `${path}/value`, {
        token: adminToken,
        body: validBody,
      });
      expect(putRes.status).toBe(200);
      expect(putRes.body.data.key).toBe(SettingKey.MAINTENANCE_SETTINGS);

      const getRes = await api<{ key: string; value: { titleVi: string } }>(
        'GET',
        path,
        { token: adminToken },
      );
      expect(getRes.status).toBe(200);
      expect(getRes.body.data.value.titleVi).toBe('Bảo trì định kỳ');

      expect(
        (
          await api('GET', '/settings/key/INVALID_SETTING_KEY', {
            token: adminToken,
          })
        ).status,
      ).toBe(400);
    });

    it('AuditLogs: phủ đủ list/many/:id/cleanup; các route ghi bị tắt không mount trả Express 404 cho mọi role (sửa E6)', async () => {
      await pollUntil(async () => {
        const check = await api<PageShape<AuditLogShape>>(
          'GET',
          '/audit-logs?page=1&limit=5',
          { token: adminToken },
        );
        return check.status === 200 && check.body.data.total >= 1;
      });

      expect((await api('GET', '/audit-logs')).status).toBe(401);
      expect((await api('DELETE', '/audit-logs/cleanup?days=365')).status).toBe(
        401,
      );
      expect(
        (await api('GET', '/audit-logs', { token: userToken })).status,
      ).toBe(403);
      expect(
        (
          await api('DELETE', '/audit-logs/cleanup?days=365', {
            token: userToken,
          })
        ).status,
      ).toBe(403);

      const pageRes = await api<PageShape<AuditLogShape>>(
        'GET',
        '/audit-logs?page=1&limit=10',
        { token: adminToken },
      );
      expect(pageRes.status).toBe(200);
      expect(pageRes.body.data.total).toBeGreaterThanOrEqual(1);
      const firstLog = pageRes.body.data.data[0];
      if (!firstLog) {
        throw new Error('Expected at least one audit log');
      }

      for (const readPath of [
        '/audit-logs/many?limit=5',
        `/audit-logs/${firstLog.id}`,
      ]) {
        expect((await api('GET', readPath)).status).toBe(401);
        expect((await api('GET', readPath, { token: userToken })).status).toBe(
          403,
        );
      }

      const manyRes = await api<AuditLogShape[]>(
        'GET',
        `/audit-logs/many?limit=5&filter[action]=${encodeURIComponent(firstLog.action)}`,
        { token: adminToken },
      );
      expect(manyRes.status).toBe(200);
      expect(manyRes.body.data.length).toBeGreaterThanOrEqual(1);

      const byIdRes = await api<AuditLogShape>(
        'GET',
        `/audit-logs/${firstLog.id}`,
        { token: adminToken },
      );
      expect(byIdRes.status).toBe(200);
      expect(byIdRes.body.data.id).toBe(firstLog.id);

      // Sửa E6: 8 route ghi/restore không nằm trong only: ['list','many','getById'] -> KHÔNG đăng ký vào Express -> trả 404 cho cả Anon, USER, ADMIN!
      const unmountedWriteRoutes: Array<[string, string, unknown?]> = [
        ['POST', '/audit-logs', { action: 'FAKE' }],
        ['PUT', '/audit-logs/one', { action: 'NO' }],
        ['PUT', '/audit-logs/bulk', { ids: [firstLog.id], data: {} }],
        ['PUT', `/audit-logs/${firstLog.id}`, { action: 'NO' }],
        ['DELETE', '/audit-logs/one'],
        ['DELETE', '/audit-logs/bulk', { ids: [firstLog.id] }],
        ['DELETE', `/audit-logs/${firstLog.id}`],
        ['POST', `/audit-logs/${firstLog.id}/restore`],
      ];

      for (const [method, path, body] of unmountedWriteRoutes) {
        expect((await api(method, path, { body })).status).toBe(404);
        expect(
          (await api(method, path, { token: userToken, body })).status,
        ).toBe(404);
        expect(
          (await api(method, path, { token: adminToken, body })).status,
        ).toBe(404);
      }

      const logsEm = logsOrm.em.fork();
      const oldLog = logsEm.create(AuditLog, {
        action: 'EXPIRED_LOG',
        createdAt: new Date(Date.now() - 400 * 86_400_000),
        updatedAt: new Date(Date.now() - 400 * 86_400_000),
      });
      await logsEm.persist(oldLog).flush();

      expect(
        (
          await api('DELETE', '/audit-logs/cleanup?days=abc', {
            token: adminToken,
          })
        ).status,
      ).toBe(400);

      const cleanupRes = await api<{ deleted: number }>(
        'DELETE',
        '/audit-logs/cleanup?days=365',
        { token: adminToken },
      );
      expect(cleanupRes.status).toBe(200);
      expect(cleanupRes.body.data.deleted).toBe(1);
    });
  });

  // ===========================================================================
  // 5. Bằng chứng Hồi quy Bảo mật (E1, E3a, E3b, E5, E18, Query Injection — ĐÃ SỬA)
  // ===========================================================================
  describe('Security Regression Proofs — E1, E3, E5, E18 & Query Allowlist', () => {
    it('[VERIFIED D1 — Sửa E3a] Subclass quên gắn @Authorize trên custom route bị RoutePolicyScanner chặn boot ngay', async () => {
      @Controller('unannotated-e3a-probe')
      class UnannotatedSubclassController extends BaseController({
        entity: User,
      }) {
        constructor() {
          super(undefined as never);
        }

        @Delete('unannotated-admin-op')
        unannotatedAdminOp() {
          return { leaked: true };
        }
      }

      const brokenMod = await Test.createTestingModule({
        imports: [DiscoveryModule],
        controllers: [UnannotatedSubclassController],
        providers: [RoutePolicyScanner],
      }).compile();
      const brokenApp = brokenMod.createNestApplication({ logger: false });
      await expect(brokenApp.init()).rejects.toThrow(
        /UnannotatedSubclassController\.unannotatedAdminOp/,
      );

      expect(
        (await api('GET', '/p4-probe-mixed/many', { token: userToken })).status,
      ).toBe(200);
      expect(
        (await api('DELETE', '/p4-probe-mixed/annotated-admin-op')).status,
      ).toBe(401);
      expect(
        (
          await api('PUT', `/p4-probe-mixed/${regularUserId}`, {
            token: userToken,
            body: { firstName: 'Blocked' },
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await api('DELETE', '/p4-probe-mixed/annotated-admin-op', {
            token: userToken,
          })
        ).status,
      ).toBe(403);

      const adminRes = await api<{ adminOnlyExecuted: boolean }>(
        'DELETE',
        '/p4-probe-mixed/annotated-admin-op',
        { token: adminToken },
      );
      expect(adminRes.status).toBe(200);
      expect(adminRes.body).toEqual({
        success: true,
        data: { adminOnlyExecuted: true },
      });
    });

    it('[VERIFIED D1 — Sửa E3b] Các route Import / Export trên CrudController v2 mặc định khoá quyền ADMIN: chặn Anon (401) & Role.USER (403), chỉ cho ADMIN (200)', async () => {
      for (const [method, path] of [
        ['GET', '/users/import/template'],
        ['POST', '/users/import/validate'],
        ['POST', '/users/import/commit'],
        ['GET', '/users/export.xlsx'],
      ] as const) {
        expect((await api(method, path)).status).toBe(401);
        expect((await api(method, path, { token: userToken })).status).toBe(
          403,
        );
      }
      expect(
        (await api('GET', '/users/import/template', { token: adminToken }))
          .status,
      ).toBe(200);
    });

    it('[VERIFIED — Sửa E18] Role.USER chỉ có quyền read gửi ?softDelete=true hoặc ?withDeleted=true hoặc filter[deletedAt] đều KHÔNG thấy bản ghi xoá mềm', async () => {
      const secret = await api<UserDtoShape>('POST', '/users', {
        token: adminToken,
        body: {
          email: 'soft.deleted.target@example.com',
          password: 'Password123!',
          firstName: 'Deleted',
          lastName: 'Target',
        },
      });
      expect(secret.status).toBe(201);
      const deletedId = secret.body.data.id;

      expect(
        (await api('DELETE', `/users/${deletedId}`, { token: adminToken }))
          .status,
      ).toBe(204);

      expect(
        (
          await api('GET', `/p4-probe-mixed/${deletedId}?softDelete=true`, {
            token: userToken,
          })
        ).status,
      ).toBe(404);
      expect(
        (
          await api('GET', `/p4-probe-mixed/${deletedId}?withDeleted=true`, {
            token: userToken,
          })
        ).status,
      ).toBe(404);

      const filterDeleted = await api(
        'GET',
        '/p4-probe-mixed/many?filter[deletedAt][null]=false',
        { token: userToken },
      );
      expect(filterDeleted.status).toBe(400);
      expect(filterDeleted.body.error?.code).toBe('QUERY_FIELD_NOT_ALLOWED');

      // Chỉ Role.ADMIN có quyền restore mới xem được qua ?withDeleted=true
      const adminPeek = await api<UserDtoShape>(
        'GET',
        `/p4-probe-mixed/${deletedId}?withDeleted=true`,
        { token: adminToken },
      );
      expect(adminPeek.status).toBe(200);
      expect(adminPeek.body.data.deletedAt).not.toBeNull();
    });

    it('[VERIFIED — Sửa E1 & E5] Allowlist CreateUserDto + 1 ValidationPipe duy nhất chặn đứng Mass Assignment (role, isActive, failedLoginAttempts) và field lạ trên cả route base lẫn custom (400)', async () => {
      const massAttempt = await api('POST', '/users', {
        token: adminToken,
        body: {
          email: 'mass.assign@example.com',
          password: 'Password123!',
          firstName: 'Mass',
          lastName: 'Assigned',
          role: Role.ADMIN,
          isActive: false,
          failedLoginAttempts: 99,
        },
      });
      expect(massAttempt.status).toBe(400);
      expect(massAttempt.body.error?.code).toBe('VALIDATION_ERROR');

      const customExtra = await api('PATCH', '/users/profile', {
        token: userToken,
        body: { firstName: 'Valid', unknownExtraField: 'rejected' },
      });
      expect(customExtra.status).toBe(400);

      const baseExtra = await api('PUT', `/users/${regularUserId}`, {
        token: adminToken,
        body: { firstName: 'Valid', unknownExtraField: 'rejected' },
      });
      expect(baseExtra.status).toBe(400);
    });

    it('[VERIFIED — Sửa Query Injection & Crash] Chặn trường ngoài allowlist, chặn $where/$regex, và validate chặt between thiếu mốc (400 thay vì crash 500)', async () => {
      expect(
        (
          await api('GET', '/users/many?filter[password]=secret', {
            token: adminToken,
          })
        ).status,
      ).toBe(400);

      expect(
        (
          await api('GET', '/users/many?filter[$where]=1==1', {
            token: adminToken,
          })
        ).status,
      ).toBe(400);

      expect(
        (
          await api('GET', '/audit-logs/many?filter[metadata]=x', {
            token: adminToken,
          })
        ).status,
      ).toBe(400);

      const badBetween = await api(
        'GET',
        '/users/many?filter[createdAt][between]=2026-01-01',
        { token: adminToken },
      );
      expect(badBetween.status).toBe(400);
      expect(badBetween.body.error?.code).toBe('VALIDATION_ERROR');
    });
  });

  // ===========================================================================
  // 6. Phase 4 Query Counter trên từng route (So sánh trực tiếp với P0)
  // ===========================================================================
  describe('Phase 4 Query Count per Route', () => {
    it('Đo số query SQL thực tế sau khi gỡ bỏ checkUniqueEmail / pre-getById thừa (sửa E9)', async () => {
      const created = await measureQueries(
        () =>
          api<UserDtoShape>('POST', '/users', {
            token: adminToken,
            body: {
              email: 'qcount.target@example.com',
              password: 'Password123!',
              firstName: 'Query',
              lastName: 'Count',
            },
          }),
        true,
      );
      expect(created.result.status).toBe(201);
      const targetId = created.result.body.data.id;

      const metrics = {
        'GET /monitoring/health': await measureQueries(() =>
          api('GET', '/monitoring/health'),
        ),
        'POST /auth/login': await measureQueries(
          () =>
            api('POST', '/auth/login', {
              body: { email: 'user.p0@example.com', password: 'Password123!' },
            }),
          true,
        ),
        'GET /auth/me': await measureQueries(() =>
          api('GET', '/auth/me', { token: userToken }),
        ),
        'POST /users': created,
        'GET /users': await measureQueries(() =>
          api('GET', '/users?page=1&limit=10', { token: adminToken }),
        ),
        'GET /users/many': await measureQueries(() =>
          api('GET', '/users/many?limit=10', { token: adminToken }),
        ),
        'GET /users/:id': await measureQueries(() =>
          api('GET', `/users/${targetId}`, { token: adminToken }),
        ),
        'PUT /users/:id (change email)': await measureQueries(
          () =>
            api('PUT', `/users/${targetId}`, {
              token: adminToken,
              body: {
                email: 'qcount.changed@example.com',
                firstName: 'Changed',
              },
            }),
          true,
        ),
        'PATCH /users/profile': await measureQueries(() =>
          api('PATCH', '/users/profile', {
            token: userToken,
            body: { firstName: 'ProfileMetric' },
          }),
        ),
        'DELETE /users/:id': await measureQueries(
          () => api('DELETE', `/users/${targetId}`, { token: adminToken }),
          true,
        ),
        'GET /settings/key/:key': await measureQueries(() =>
          api('GET', `/settings/key/${SettingKey.MAINTENANCE_SETTINGS}`, {
            token: adminToken,
          }),
        ),
        'PUT /settings/key/:key/value': await measureQueries(
          () =>
            api(
              'PUT',
              `/settings/key/${SettingKey.MAINTENANCE_SETTINGS}/value`,
              {
                token: adminToken,
                body: {
                  value: {
                    scheduledStart: '2026-12-06T00:00:00.000Z',
                    scheduledEnd: '2026-12-06T02:00:00.000Z',
                    titleVi: 'Metric',
                    titleEn: 'Metric',
                    enabled: true,
                  },
                },
              },
            ),
          true,
        ),
        'GET /audit-logs': await measureQueries(() =>
          api('GET', '/audit-logs?page=1&limit=10', { token: adminToken }),
        ),
      };

      const table = Object.fromEntries(
        Object.entries(metrics).map(([k, v]) => [
          k,
          {
            status: v.result.status,
            mainQueries: v.mainQueries,
            logsQueries: v.logsQueries,
            totalQueries: v.mainQueries + v.logsQueries,
          },
        ]),
      );

      console.log('P4_QUERY_METRICS:', JSON.stringify(table, null, 2));
      expect(table['GET /monitoring/health']).toMatchObject({
        status: 200,
        totalQueries: 0,
      });
      // P0 là 2 mainQueries -> P4 tận dụng Identity Map của RequestContext từ JwtStrategy JOIN giảm còn đúng 1 mainQuery!
      expect(table['GET /auth/me']).toMatchObject({
        status: 200,
        mainQueries: 1,
      });
      // P0 là 5 mainQueries -> P4 giảm còn 4 (bỏ checkUniqueEmail pre-select)
      expect(table['POST /users']).toMatchObject({
        status: 201,
        mainQueries: 4,
      });
      expect(table['GET /users']).toMatchObject({
        status: 200,
        mainQueries: 3,
      });
      expect(table['GET /users/many']).toMatchObject({
        status: 200,
        mainQueries: 2,
      });
      expect(table['GET /users/:id']).toMatchObject({
        status: 200,
        mainQueries: 2,
      });
      // P0 là 7 mainQueries -> P4 giảm mạnh còn 5 (bỏ getById + checkUniqueEmail thừa)
      expect(table['PUT /users/:id (change email)']).toMatchObject({
        status: 200,
        mainQueries: 5,
      });
      // P0 là 5 mainQueries -> P4 giảm còn 4
      expect(table['PATCH /users/profile']).toMatchObject({
        status: 200,
        mainQueries: 4,
      });
      // P0 là 5 mainQueries -> P4 giảm còn 2 (1 JwtStrategy + 1 atomic nativeUpdate)!
      expect(table['DELETE /users/:id']).toMatchObject({
        status: 204,
        mainQueries: 2,
      });
      expect(table['GET /settings/key/:key']).toMatchObject({
        status: 200,
        mainQueries: 2,
      });
      // P0 là 6 mainQueries -> P4 giảm còn 5
      expect(table['PUT /settings/key/:key/value']).toMatchObject({
        status: 200,
        mainQueries: 5,
      });
      expect(table['GET /audit-logs']).toMatchObject({
        status: 200,
        mainQueries: 1,
        logsQueries: 2,
      });

      const throttledLogin = await api('POST', '/auth/login', {
        body: { email: 'user.p0@example.com', password: 'Password123!' },
      });
      expect(throttledLogin.status).toBe(429);
    });
  });
});
