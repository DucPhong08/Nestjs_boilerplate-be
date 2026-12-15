import { Controller, Injectable, INestApplication, Post } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { MikroOrmModule } from '@mikro-orm/nestjs';
import { Entity, MikroORM, Property, type Opt } from '@mikro-orm/core';
import { IsEmail, IsString, MaxLength, MinLength } from 'class-validator';
import type { Server } from 'http';
import type { AddressInfo } from 'net';
import { AppModule } from '@/app.module';
import { BaseEntity } from '@/common/entity/base.entity';
import { AppError, type ErrorDetail } from '@/common/errors/app.error';
import { Authorize } from '@/common/decorators/authorize.decorator';
import { Role } from '@/common/constants/role.constant';
import { DB_CONTEXTS, DB_ORMS } from '@/database/database.constants';
import { ENTITY_REGISTRY } from '@/database/entity-registry';
import { User } from '@/modules/users/entities/user.entity';
import { AuditLog } from '@/modules/audit-logs/entities/audit-log.entity';
import { BaseController } from '@/infra/controllers/base.controller';
import { MonitoringController } from '@/infra/monitoring/monitoring.controller';
import type { BaseRepository } from '@/infra/repositories/common/base-repository.interface';
import {
  InjectRepo,
  provideRepo,
} from '@/infra/repositories/common/repository';
import type { PageResult } from '@/infra/repositories/common/repository.types';
import { MikroOrmRepository } from '@/infra/repositories/mikro-orm/mikro-orm.repository';
import { BaseService } from '@/infra/services/base.service';

// 1. Entity KHÔNG bật xoá mềm (kế thừa BaseEntity -> KHÔNG có cột deleted_at)
@Entity({ tableName: 'p3_hard_tags' })
class HardTag extends BaseEntity {
  @Property({ unique: true })
  slug!: string;

  @Property()
  name!: string;
}

class CreateHardTagDto {
  @IsString()
  @MinLength(2)
  @MaxLength(50)
  slug!: string;

  @IsString()
  @MinLength(1)
  name!: string;
}

class UpdateHardTagDto {
  @IsString()
  @MinLength(1)
  name?: string;
}

@Injectable()
class HardTagService extends BaseService<
  HardTag,
  CreateHardTagDto,
  UpdateHardTagDto
> {
  constructor(@InjectRepo(HardTag) repo: BaseRepository<HardTag>) {
    super(repo);
  }

  async createBatchAtomic(items: CreateHardTagDto[], failAtSecond = false) {
    return this.repo.transactional(async (tx) => {
      const first = items[0];
      const second = items[1];
      if (first) await this.create(first, { tx });
      if (failAtSecond) {
        throw AppError.unprocessable('SIMULATED_TX_ABORT');
      }
      if (second) await this.create(second, { tx });
    });
  }
}

@Controller('p3-tags')
class HardTagController extends BaseController({
  entity: HardTag,
  tag: 'p3-tags',
  dto: { create: CreateHardTagDto, update: UpdateHardTagDto },
  access: { read: 'public', write: [Role.ADMIN] },
  routes: {
    except: ['updateMany', 'deleteMany'],
  },
  query: {
    filterable: ['slug', 'name'],
    sortable: ['createdAt', 'name'],
    searchable: ['slug', 'name'],
    maxLimit: 50,
  },
}) {
  constructor(private readonly tagService: HardTagService) {
    super(tagService);
  }

  @Post('tx-abort-probe')
  @Authorize(Role.ADMIN)
  txAbortProbe() {
    return this.tagService.createBatchAtomic(
      [
        { slug: 'tx-rolled-back-1', name: 'Rollback 1' },
        { slug: 'tx-rolled-back-2', name: 'Rollback 2' },
      ],
      true,
    );
  }
}

// 2. Entity CÓ bật xoá mềm opt-in qua Resource (softDelete: true)
@Entity({ tableName: 'p3_soft_accounts' })
class SoftAccount extends BaseEntity {
  @Property({ unique: true })
  email!: string;

  @Property()
  fullName!: string;

  @Property({ default: Role.USER })
  role: Opt<Role> = Role.USER;

  @Property({ default: true })
  isActive: Opt<boolean> = true;

  @Property({ default: 0 })
  failedLoginAttempts: Opt<number> = 0;

  @Property({ hidden: true, nullable: true })
  secretHash?: string;
}

class CreateSoftAccountDto {
  @IsEmail()
  email!: string;

  @IsString()
  @MinLength(2)
  fullName!: string;
}

class UpdateSoftAccountDto {
  @IsString()
  @MinLength(2)
  fullName?: string;
}

@Injectable()
class SoftAccountService extends BaseService<
  SoftAccount,
  CreateSoftAccountDto,
  UpdateSoftAccountDto
> {
  constructor(@InjectRepo(SoftAccount) repo: BaseRepository<SoftAccount>) {
    super(repo);
  }
}

@Controller('p3-accounts')
class SoftAccountController extends BaseController({
  entity: SoftAccount,
  tag: 'p3-accounts',
  dto: { create: CreateSoftAccountDto, update: UpdateSoftAccountDto },
  softDelete: true,
  access: {
    read: [Role.USER, Role.ADMIN],
    write: [Role.ADMIN],
    restore: [Role.ADMIN],
  },
  query: {
    filterable: ['email', 'role', 'isActive'],
    sortable: ['createdAt', 'email'],
    searchable: ['email', 'fullName'],
    maxLimit: 20,
  },
}) {
  constructor(service: SoftAccountService) {
    super(service);
  }
}

interface ErrorEnvelope {
  success: false;
  error: {
    code: string;
    message: string;
    details?: ErrorDetail[];
  };
}

interface SuccessEnvelope<T> {
  success: true;
  data: T;
}

type Envelope<T> = SuccessEnvelope<T> | ErrorEnvelope;

interface AuthData {
  accessToken: string;
  user: { id: string };
}

describe('Phase 3 — Base v2 End-to-End & Dual-DB Acceptance Suite', () => {
  let app: INestApplication;
  let baseUrl = '';
  let mainOrm!: MikroORM;
  let logsOrm!: MikroORM;
  let userToken = '';
  let adminToken = '';

  const api = async <T = unknown>(
    method: string,
    path: string,
    opts?: { token?: string; body?: unknown },
  ): Promise<{ status: number; body: Envelope<T> }> => {
    const headers: Record<string, string> = {};
    if (opts?.token) headers.Authorization = `Bearer ${opts.token}`;
    if (opts?.body !== undefined) headers['Content-Type'] = 'application/json';

    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers,
      body: opts?.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
    const text = await res.text();
    const body = text
      ? (JSON.parse(text) as Envelope<T>)
      : ({ success: true, data: undefined as T } as Envelope<T>);
    return { status: res.status, body };
  };

  beforeAll(async () => {
    ENTITY_REGISTRY[DB_CONTEXTS.MAIN].push(HardTag, SoftAccount);

    const mod = await Test.createTestingModule({
      imports: [
        AppModule,
        MikroOrmModule.forFeature({
          entities: [HardTag, SoftAccount],
          contextName: DB_CONTEXTS.MAIN,
        }),
      ],
      controllers: [HardTagController, SoftAccountController],
      providers: [
        provideRepo(HardTag),
        HardTagService,
        provideRepo(SoftAccount),
        SoftAccountService,
      ],
    }).compile();

    app = mod.createNestApplication({ logger: false });

    const orms = app.get<MikroORM[]>(DB_ORMS);
    const [firstOrm, secondOrm] = orms;
    if (!firstOrm || !secondOrm) throw new Error('Missing DB contexts');
    mainOrm = firstOrm;
    logsOrm = secondOrm;

    await mainOrm.schema.dropSchema();
    await logsOrm.schema.dropSchema();
    await mainOrm.schema.updateSchema();
    await logsOrm.schema.updateSchema();

    await app.init();
    await app.listen(0, '127.0.0.1');

    const addr = (app.getHttpServer() as Server).address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;

    const regUser = await api<AuthData>('POST', '/auth/register', {
      body: {
        email: 'p3.user@example.com',
        password: 'Password123!',
        firstName: 'P3',
        lastName: 'User',
      },
    });
    if (!regUser.body.success) throw new Error('Failed user register');
    userToken = regUser.body.data.accessToken;

    const regAdmin = await api<AuthData>('POST', '/auth/register', {
      body: {
        email: 'p3.admin@example.com',
        password: 'Password123!',
        firstName: 'P3',
        lastName: 'Admin',
      },
    });
    if (!regAdmin.body.success) throw new Error('Failed admin register');
    await mainOrm.em
      .fork()
      .nativeUpdate(
        User,
        { id: regAdmin.body.data.user.id },
        { role: Role.ADMIN },
      );
    adminToken = regAdmin.body.data.accessToken;
  }, 30000);

  afterAll(async () => {
    if (app) await app.close();
    for (const orm of [mainOrm, logsOrm]) {
      if (orm && (await orm.isConnected())) await orm.close(true);
    }
  });

  it('1. Swagger OpenAPI JSON & Disabled Routes: route trong except KHÔNG được mount (404 cho mọi role) và biến mất hoàn toàn khỏi Swagger JSON', async () => {
    const doc = SwaggerModule.createDocument(
      app,
      new DocumentBuilder().setTitle('Test').setVersion('2.0').build(),
    );

    expect(doc.paths['/p3-tags']).toBeDefined();
    expect(doc.paths['/p3-tags/many']).toBeDefined();
    expect(doc.paths['/p3-tags/{id}']).toBeDefined();
    // Các route trong except + restore (vì HardTag không bật softDelete) KHÔNG có trong Swagger JSON!
    expect(doc.paths['/p3-tags/one']).toBeUndefined();
    expect(doc.paths['/p3-tags/bulk']).toBeUndefined();
    expect(doc.paths['/p3-tags/{id}/restore']).toBeUndefined();

    // Trên SoftAccount có softDelete: true -> có {id}/restore và /bulk, nhưng không có /one
    expect(doc.paths['/p3-accounts/{id}/restore']).toBeDefined();
    expect(doc.paths['/p3-accounts/bulk']).toBeDefined();
    expect(doc.paths['/p3-accounts/one']).toBeUndefined();

    // Route không đụng wildcard /:id (như POST /:id/restore trên HardTag) trả 404 cho cả 3 role
    for (const token of [undefined, userToken, adminToken]) {
      expect(
        (await api('POST', '/p3-tags/any-id/restore', { token })).status,
      ).toBe(404);
    }

    // Với PUT /p3-tags/bulk & DELETE /p3-tags/bulk khi đã tắt bulkUpdate/bulkDelete:
    // Express khớp sang PUT/DELETE /p3-tags/:id (id='bulk') và ADMIN nhận 404 RECORD_NOT_FOUND
    expect(
      (
        await api('PUT', '/p3-tags/bulk', {
          token: adminToken,
          body: { name: 'ValidName' },
        })
      ).status,
    ).toBe(404);
    expect(
      (await api('DELETE', '/p3-tags/bulk', { token: adminToken })).status,
    ).toBe(404);
  });

  it('2. Sinh ma trận Role × Route trực tiếp từ ResourceDefinition cho HardTag (public read, admin write)', async () => {
    const created = await api<HardTag>('POST', '/p3-tags', {
      token: adminToken,
      body: { slug: 'nestjs', name: 'NestJS' },
    });
    expect(created.status).toBe(201);
    if (!created.body.success) throw new Error('Expected success');
    const tagId = created.body.data.id;

    const routeSamples: Array<{
      method: string;
      path: string;
      body?: unknown;
      expectAnon: number;
      expectUser: number;
    }> = [
      { method: 'GET', path: '/p3-tags', expectAnon: 200, expectUser: 200 },
      {
        method: 'GET',
        path: '/p3-tags/many',
        expectAnon: 200,
        expectUser: 200,
      },
      {
        method: 'GET',
        path: `/p3-tags/${tagId}`,
        expectAnon: 200,
        expectUser: 200,
      },
      {
        method: 'POST',
        path: '/p3-tags',
        body: { slug: 'mikro-orm', name: 'MikroORM' },
        expectAnon: 401,
        expectUser: 403,
      },
      {
        method: 'PUT',
        path: `/p3-tags/${tagId}`,
        body: { name: 'NestJS 11' },
        expectAnon: 401,
        expectUser: 403,
      },
      {
        method: 'POST',
        path: `/p3-tags/${tagId}/restore`,
        expectAnon: 404,
        expectUser: 404,
      },
    ];

    for (const sample of routeSamples) {
      const anonRes = await api(sample.method, sample.path, {
        body: sample.body,
      });
      const userRes = await api(sample.method, sample.path, {
        token: userToken,
        body: sample.body,
      });
      expect(anonRes.status).toBe(sample.expectAnon);
      expect(userRes.status).toBe(sample.expectUser);
    }
  });

  it('3. Chống Mass Assignment (E1 & E5) + Unique Constraint 409 EMAIL_TAKEN (E9): chặn field nhạy cảm với 400 VALIDATION_ERROR kèm details[]', async () => {
    const attack = await api('POST', '/p3-accounts', {
      token: adminToken,
      body: {
        email: 'hacked@example.com',
        fullName: 'Hacker',
        role: Role.ADMIN,
        isActive: false,
        failedLoginAttempts: 99,
      },
    });
    expect(attack.status).toBe(400);
    expect(attack.body.success).toBe(false);
    if (attack.body.success) throw new Error('Expected failure');
    expect(attack.body.error.code).toBe('VALIDATION_ERROR');
    const rejectedFields = attack.body.error.details?.map((d) => d.field) ?? [];
    expect(rejectedFields).toEqual(
      expect.arrayContaining(['role', 'isActive', 'failedLoginAttempts']),
    );

    // Đảm bảo 0 dòng nào lọt xuống DB
    const countInDb = await mainOrm.em
      .fork()
      .count(SoftAccount, { email: 'hacked@example.com' });
    expect(countInDb).toBe(0);

    // Tạo hợp lệ rồi tạo trùng email -> DB unique ném lỗi, AllExceptionsFilter map sang 409 EMAIL_TAKEN
    const first = await api<SoftAccount>('POST', '/p3-accounts', {
      token: adminToken,
      body: { email: 'unique.acc@example.com', fullName: 'First User' },
    });
    expect(first.status).toBe(201);

    const dup = await api('POST', '/p3-accounts', {
      token: adminToken,
      body: { email: 'unique.acc@example.com', fullName: 'Second User' },
    });
    expect(dup.status).toBe(409);
    if (dup.body.success) throw new Error('Expected 409');
    expect(dup.body.error.code).toBe('EMAIL_TAKEN');
    expect(dup.body.error.details?.[0]?.field).toBe('email');
  });

  it('4. Soft Delete Opt-In theo Resource config & 404 RECORD_NOT_FOUND: HardTag xoá cứng thật khỏi DB; SoftAccount ẩn dòng xoá khỏi Role.USER', async () => {
    // Mọi thực thể kế thừa duy nhất 1 BaseEntity chuẩn; hành vi xoá mềm do config softDelete quyết định
    const cols = await (mainOrm.em
      .getConnection()
      .execute(
        `SELECT table_name, column_name FROM information_schema.columns WHERE table_name IN ('p3_hard_tags', 'p3_soft_accounts', 'settings') AND column_name = 'deleted_at'`,
      ) as Promise<Array<{ table_name: string; column_name: string }>>);
    expect(cols).toHaveLength(3);

    // HardTag (softDelete mặc định = false): DELETE xoá cứng vật lý khỏi DB, gọi lại DELETE trả 404 RECORD_NOT_FOUND
    const tag = await api<HardTag>('POST', '/p3-tags', {
      token: adminToken,
      body: { slug: 'ephemeral-tag', name: 'Temp' },
    });
    if (!tag.body.success) throw new Error('Expected tag create');
    expect(
      (
        await api('DELETE', `/p3-tags/${tag.body.data.id}`, {
          token: adminToken,
        })
      ).status,
    ).toBe(204);
    const hardRemaining = await mainOrm.em
      .fork()
      .count(HardTag, { id: tag.body.data.id }, { filters: false });
    expect(hardRemaining).toBe(0);
    const secondDelTag = await api('DELETE', `/p3-tags/${tag.body.data.id}`, {
      token: adminToken,
    });
    expect(secondDelTag.status).toBe(404);
    if (!secondDelTag.body.success) {
      expect(secondDelTag.body.error.code).toBe('RECORD_NOT_FOUND');
    }

    // SoftAccount: tạo -> xoá mềm -> kiểm tra D2 (404) & E18 (Role.USER gửi softDelete=true vẫn KHÔNG thấy)
    const acc = await api<SoftAccount>('POST', '/p3-accounts', {
      token: adminToken,
      body: { email: 'soft.target@example.com', fullName: 'Soft Target' },
    });
    if (!acc.body.success) throw new Error('Expected acc create');
    const accId = acc.body.data.id;

    expect(
      (await api('DELETE', `/p3-accounts/${accId}`, { token: adminToken }))
        .status,
    ).toBe(204);

    // D2: GET/PUT/DELETE trên bản ghi đã xoá mềm trả 404 RECORD_NOT_FOUND
    expect(
      (await api('GET', `/p3-accounts/${accId}`, { token: adminToken })).status,
    ).toBe(404);
    expect(
      (
        await api('PUT', `/p3-accounts/${accId}`, {
          token: adminToken,
          body: { fullName: 'Ghost' },
        })
      ).status,
    ).toBe(404);
    expect(
      (await api('DELETE', `/p3-accounts/${accId}`, { token: adminToken }))
        .status,
    ).toBe(404);

    // E18 fixed: Role.USER gửi cả softDelete=true lẫn withDeleted=true đều bị lờ đi -> 404 trên /:id và không có trong danh sách
    expect(
      (
        await api('GET', `/p3-accounts/${accId}?softDelete=true`, {
          token: userToken,
        })
      ).status,
    ).toBe(404);
    const userListAttempt = await api<PageResult<SoftAccount>>(
      'GET',
      '/p3-accounts?softDelete=true&withDeleted=true',
      { token: userToken },
    );
    expect(userListAttempt.status).toBe(200);
    if (!userListAttempt.body.success) throw new Error('Expected 200');
    expect(userListAttempt.body.data.data.some((a) => a.id === accId)).toBe(
      false,
    );

    // Role.ADMIN nằm trong access.restore -> gửi withDeleted=true xem được và gọi POST /:id/restore khôi phục thành công
    const adminViewDeleted = await api<SoftAccount>(
      'GET',
      `/p3-accounts/${accId}?withDeleted=true`,
      { token: adminToken },
    );
    expect(adminViewDeleted.status).toBe(200);

    expect(
      (await api('POST', `/p3-accounts/${accId}/restore`, { token: userToken }))
        .status,
    ).toBe(403);
    const restored = await api<SoftAccount>(
      'POST',
      `/p3-accounts/${accId}/restore`,
      { token: adminToken },
    );
    expect(restored.status).toBe(200);
    expect(
      (await api('GET', `/p3-accounts/${accId}`, { token: userToken })).status,
    ).toBe(200);
  });

  it('5. Query Injection, withTotal=false, streamKeyset & Transaction Rollback (tx)', async () => {
    // Filter field lạ & operator lạ -> 400
    const badField = await api('GET', '/p3-accounts?filter[secretHash]=abc', {
      token: userToken,
    });
    expect(badField.status).toBe(400);
    if (!badField.body.success) {
      expect(badField.body.error.code).toBe('QUERY_FIELD_NOT_ALLOWED');
      expect(badField.body.error.details?.[0]?.field).toBe('secretHash');
    }

    const badOp = await api('GET', '/p3-accounts?filter[email][$where]=1==1', {
      token: userToken,
    });
    expect(badOp.status).toBe(400);
    if (!badOp.body.success) {
      expect(badOp.body.error.code).toBe('QUERY_OPERATOR_NOT_ALLOWED');
    }

    // Seed thêm 1 tag thứ 2 để kiểm chứng withTotal=false trả hasNext=true khi còn trang kế tiếp
    await api('POST', '/p3-tags', {
      token: adminToken,
      body: { slug: 'typescript', name: 'TypeScript' },
    });

    // withTotal=false bỏ COUNT(*)
    const noTotal = await api<PageResult<HardTag>>(
      'GET',
      '/p3-tags?limit=1&withTotal=false',
    );
    expect(noTotal.status).toBe(200);
    if (!noTotal.body.success) throw new Error('Expected 200');
    expect(noTotal.body.data.total).toBe(-1);
    expect(noTotal.body.data.hasNext).toBe(true);

    // streamKeyset đọc theo lô không nghẽn IdentityMap
    const tagService = app.get(HardTagService);
    const streamedIds: string[] = [];
    for await (const chunk of tagService.repo.streamKeyset(
      {},
      { batchSize: 1 },
    )) {
      streamedIds.push(...chunk.map((item) => item.id));
    }
    expect(streamedIds.length).toBeGreaterThanOrEqual(2);

    // Transaction rollback: lỗi ở phần tử thứ 2 phải rollback luôn phần tử thứ 1 (DB có 0 dòng tx-rolled-back-*)
    const txAbort = await api('POST', '/p3-tags/tx-abort-probe', {
      token: adminToken,
    });
    expect(txAbort.status).toBe(422);
    const leakedTxRows = await mainOrm.em.fork().count(HardTag, {
      slug: { $like: 'tx-rolled-back-%' },
    });
    expect(leakedTxRows).toBe(0);
  });

  it('6. Dual-DB thực tế: PostgreSQL (main) + MongoDB (logs trên 127.0.0.1:27018) khởi động và đọc/ghi đồng thời thành công', async () => {
    const prevDriver = process.env.DB_LOGS_DRIVER;
    const prevUri = process.env.DB_LOGS_URI;
    const prevDb = process.env.DB_LOGS_DATABASE;

    process.env.DB_LOGS_DRIVER = 'mongodb';
    process.env.DB_LOGS_URI = 'mongodb://127.0.0.1:27018/hoc_tap_logs_dual_p3';
    process.env.DB_LOGS_DATABASE = 'hoc_tap_logs_dual_p3';

    let dualOrms: MikroORM[] = [];
    try {
      const dualMod = await Test.createTestingModule({
        imports: [AppModule],
      }).compile();
      const dualApp = dualMod.createNestApplication({ logger: false });
      await dualApp.init();

      dualOrms = dualApp.get<MikroORM[]>(DB_ORMS);
      const [pgOrm, mongoOrm] = dualOrms;
      if (!pgOrm || !mongoOrm) throw new Error('Expected 2 ORMs');

      expect(pgOrm.config.getDriver().constructor.name).toBe(
        'PostgreSqlDriver',
      );
      expect(mongoOrm.config.getDriver().constructor.name).toBe('MongoDriver');

      const mongoRepo = new MikroOrmRepository(mongoOrm.em.fork(), AuditLog);
      const createdLog = await mongoRepo.create({
        action: 'DUAL_DB_VERIFIED',
        entityType: 'user',
        uId: 'u-dual-1',
      });
      expect(typeof createdLog.id).toBe('string');

      const fetched = await mongoRepo.getById(createdLog.id);
      expect(fetched.action).toBe('DUAL_DB_VERIFIED');

      await mongoRepo.deleteById(createdLog.id);
      await expect(mongoRepo.getById(createdLog.id)).rejects.toMatchObject({
        status: 404,
        code: 'RECORD_NOT_FOUND',
      });

      const dualMonitor = new MonitoringController(dualOrms);
      const dualReady = await dualMonitor.ready();
      expect(dualReady).toMatchObject({
        status: 'ready',
        databases: { main: 'up', logs: 'up' },
      });

      await dualApp.close();
    } finally {
      for (const orm of dualOrms) {
        if (await orm.isConnected()) await orm.close(true);
      }
      process.env.DB_LOGS_DRIVER = prevDriver;
      process.env.DB_LOGS_URI = prevUri;
      process.env.DB_LOGS_DATABASE = prevDb;
    }
  });

  it('7. Opt-in SoftDelete & Import DTO Poka-Yoke + Base Default Limit=10 + Raw SQL & QueryBuilder tham gia cùng Transaction', async () => {
    // 7a. BaseController mặc định không mở /restore khi không bật softDelete, và bắt buộc dto.import khi bật import
    const DefaultHardCtrl = BaseController({ entity: SoftAccount });
    const ExplicitSoftCtrl = BaseController({
      entity: SoftAccount,
      softDelete: true,
    });
    const defaultProto = DefaultHardCtrl.prototype as Record<string, object>;
    const explicitProto = ExplicitSoftCtrl.prototype as Record<string, object>;
    expect(Reflect.hasMetadata('path', defaultProto.restore!)).toBe(false);
    expect(Reflect.hasMetadata('path', explicitProto.restore!)).toBe(true);
    expect(() =>
      BaseController({
        entity: HardTag,
        import: { enabled: true },
      }),
    ).toThrow(/dto\.import/);

    // 7b. Mặc định phân trang tại Base trả limit = 10 khi client không truyền ?limit
    const defaultPage = await api<PageResult<{ id: string }>>(
      'GET',
      '/p3-tags',
    );
    expect(defaultPage.status).toBe(200);
    if (!defaultPage.body.success) throw new Error('Expected success');
    expect(defaultPage.body.data.limit).toBe(10);

    // 7c. Escape hatch repo.qb() & repo.raw() chạy tham số hoá và rollback nguyên tử cùng transaction
    const tagService = app.get(HardTagService);
    const slugMap = await tagService.repo.getMap('slug', { slug: 'nestjs' });
    expect(slugMap.get('nestjs')?.name).toBe('NestJS');

    const qbCount = await tagService.repo
      .qb('t')
      .where({ slug: 'nestjs' })
      .getCount();
    expect(qbCount).toBe(1);

    await expect(
      tagService.repo.transactional(async (tx) => {
        await tagService.repo.create(
          { slug: 'tx-rollback-raw', name: 'Rollback Test' },
          { tx },
        );
        const insideTx = await tagService.repo.raw<{ slug: string }>(
          'select slug from p3_hard_tags where slug = ?',
          ['tx-rollback-raw'],
          tx,
        );
        expect(insideTx).toHaveLength(1);
        throw new Error('Force rollback');
      }),
    ).rejects.toThrow('Force rollback');

    const afterRollback = await tagService.repo.raw<{ slug: string }>(
      'select slug from p3_hard_tags where slug = ?',
      ['tx-rollback-raw'],
    );
    expect(afterRollback).toHaveLength(0);
  });

  it('8. Base Hardening: Readiness Probe DB thật, X-Request-Id, chặn empty filter {} trên updateOne/deleteOne và chặn null trên cột NOT NULL', async () => {
    // 8a. Readiness probe kiểm tra SELECT 1 xuống cả 2 DB context (main, logs)
    const readyRes = await fetch(`${baseUrl}/monitoring/ready`, {
      headers: { 'X-Request-Id': 'req-ready-probe-01' },
    });
    expect(readyRes.status).toBe(200);
    expect(readyRes.headers.get('x-request-id')).toBe('req-ready-probe-01');
    const readyJson = (await readyRes.json()) as {
      success: boolean;
      data: { status: string; databases: Record<string, string> };
    };
    expect(readyJson).toMatchObject({
      success: true,
      data: {
        status: 'ready',
        databases: { main: 'up', logs: 'up' },
      },
    });

    // 8b. Chặn xoá/sửa nhầm toàn bảng khi gọi deleteOne / updateOne với filter rỗng {} + đính kèm requestId vào envelope lỗi
    const tagSvc = app.get(HardTagService);
    await expect(tagSvc.deleteOne({})).rejects.toMatchObject({
      status: 400,
      code: 'EMPTY_FILTER_FORBIDDEN',
    });
    await expect(tagSvc.updateOne({}, { name: 'X' })).rejects.toMatchObject({
      status: 400,
      code: 'EMPTY_FILTER_FORBIDDEN',
    });

    const missingTagRes = await fetch(`${baseUrl}/p3-tags/missing-tag-id`, {
      headers: { 'X-Request-Id': 'req-err-trace-02' },
    });
    expect(missingTagRes.status).toBe(404);
    const missingTagBody = (await missingTagRes.json()) as {
      success: boolean;
      requestId?: string;
      error: { code: string };
    };
    expect(missingTagBody).toMatchObject({
      success: false,
      requestId: 'req-err-trace-02',
      error: { code: 'RECORD_NOT_FOUND' },
    });

    // 8c. PartialDto từ chối null trên cột NOT NULL (firstName: null -> 400) nhưng nhận null trên cột nullable: true (avatar: null -> 200)
    const meRes = await api<{ id: string }>('GET', '/auth/me', {
      token: adminToken,
    });
    if (!meRes.body.success) throw new Error('Expected /auth/me success');
    const adminId = meRes.body.data.id;

    const nullNotNullCol = await api('PUT', `/users/${adminId}`, {
      token: adminToken,
      body: { firstName: null },
    });
    expect(nullNotNullCol.status).toBe(400);

    const nullNullableCol = await api<{ avatar: string | null }>(
      'PUT',
      `/users/${adminId}`,
      {
        token: adminToken,
        body: { avatar: null },
      },
    );
    expect(nullNullableCol.status).toBe(200);

    // 8d. PUT /users/bulk băm mật khẩu bcrypt (không lưu plaintext), AuditLog che password='[REDACTED]', và restore chặn BOLA theo scope
    const bulkTarget = await api<{ id: string }>('POST', '/users', {
      token: adminToken,
      body: {
        email: 'bulk.hash.target@example.com',
        password: 'InitialPassword123!',
        firstName: 'Bulk',
        lastName: 'Target',
      },
    });
    expect(bulkTarget.status).toBe(201);
    if (!bulkTarget.body.success) throw new Error('Expected user created');
    const bulkUserId = bulkTarget.body.data.id;

    const bulkUpd = await api<{ count: number }>('PUT', '/users/bulk', {
      token: adminToken,
      body: {
        ids: [bulkUserId],
        data: { password: 'NewBulkPassword456!' },
      },
    });
    expect(bulkUpd.status).toBe(200);

    const dbUser = await mainOrm.em
      .fork()
      .findOneOrFail(User, { id: bulkUserId });
    expect(dbUser.password).not.toBe('NewBulkPassword456!');
    expect(dbUser.password?.startsWith('$2b$')).toBe(true);

    await new Promise((r) => setTimeout(r, 80));
    const latestLogs = await logsOrm.em
      .fork()
      .find(
        AuditLog,
        { endpoint: '/users/bulk' },
        { orderBy: { createdAt: 'desc' }, limit: 1 },
      );
    expect(latestLogs[0]?.data).toMatchObject({
      data: { password: '[REDACTED]' },
    });

    // Kiểm tra BOLA trên restore khi truyền scope khác đơn vị
    const softSvc = app.get(SoftAccountService);
    const scopedTarget = await softSvc.create({
      email: 'scoped.restore@example.com',
      fullName: 'Scoped Dept A',
    });
    await softSvc.deleteById(scopedTarget.id);
    await expect(
      softSvc.restore(scopedTarget.id, {
        scope: { email: 'other.dept@example.com' },
      }),
    ).rejects.toMatchObject({ status: 404, code: 'RECORD_NOT_FOUND' });
    const restoredInScope = await softSvc.restore(scopedTarget.id, {
      scope: { email: 'scoped.restore@example.com' },
    });
    expect(restoredInScope.id).toBe(scopedTarget.id);
  });
});
