import { Controller, Injectable } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { MikroOrmModule } from '@mikro-orm/nestjs';
import { Entity, MikroORM, Property, type Opt } from '@mikro-orm/core';
import {
  IsBoolean,
  IsDate,
  IsEmail,
  IsIn,
  IsNumber,
  IsOptional,
  IsString,
  Min,
} from 'class-validator';
import * as exceljs from 'exceljs';
import type { AddressInfo } from 'net';
import { AppModule } from '@/app.module';
import { BaseEntity } from '@/common/entity/base.entity';
import { Role } from '@/common/constants/role.constant';
import { DB_CONTEXTS, DB_ORMS } from '@/database/database.constants';
import { ENTITY_REGISTRY } from '@/database/entity-registry';
import { BaseController } from '@/infra/controllers/base.controller';
import { ExcelColumn } from '@/infra/dto/excel-column.decorator';
import type {
  ImportCommitResult,
  ImportValidationResult,
} from '@/infra/exchange/exchange.types';
import type { BaseRepository } from '@/infra/repositories/common/base-repository.interface';
import {
  InjectRepo,
  provideRepo,
} from '@/infra/repositories/common/repository';
import { BaseService } from '@/infra/services/base.service';
import { User } from '@/modules/users/entities/user.entity';

@Entity({ tableName: 'p5_staff_records' })
class StaffRecord extends BaseEntity {
  @Property({ unique: true, length: 150 })
  email!: string;

  @Property({ length: 150 })
  fullName!: string;

  @Property({ default: 'staff' })
  tier: Opt<'vip' | 'staff'> = 'staff';

  @Property({ default: 0 })
  quota: Opt<number> = 0;

  @Property({ default: true })
  active: Opt<boolean> = true;

  @Property({ type: 'timestamptz', nullable: true })
  joinedAt?: Date;

  @Property({ nullable: true, hidden: true })
  pinCode?: string;
}

class CreateStaffDto {
  @ExcelColumn({ label: 'Email', key: true, example: 'nv01@example.com' })
  @IsEmail()
  email!: string;

  @ExcelColumn({
    label: 'Họ và tên',
    required: true,
    example: 'Nguyễn Văn A',
  })
  @IsString()
  fullName!: string;

  @ExcelColumn({
    label: 'Nhóm',
    enumLabels: { vip: 'Cao cấp', staff: 'Nhân viên' },
    example: 'staff',
  })
  @IsOptional()
  @IsIn(['vip', 'staff'])
  tier?: 'vip' | 'staff';

  @ExcelColumn({ label: 'Hạn mức', example: 100 })
  @IsOptional()
  @IsNumber()
  @Min(0)
  quota?: number;

  @ExcelColumn({ label: 'Kích hoạt', example: true })
  @IsOptional()
  @IsBoolean()
  active?: boolean;

  @ExcelColumn({ label: 'Ngày vào', example: '15/08/2026' })
  @IsOptional()
  @IsDate()
  joinedAt?: Date;

  @ExcelColumn({ label: 'Mã PIN', sensitive: true })
  @IsOptional()
  @IsString()
  pinCode?: string;
}

let simulateMidCommitCrash = false;

@Injectable()
class StaffService extends BaseService<
  StaffRecord,
  CreateStaffDto,
  CreateStaffDto
> {
  constructor(@InjectRepo(StaffRecord) repo: BaseRepository<StaffRecord>) {
    super(repo);
  }
}

@Controller('p5-staff')
class StaffController extends BaseController({
  entity: StaffRecord,
  softDelete: true,
  dto: {
    create: CreateStaffDto,
    update: CreateStaffDto,
    import: CreateStaffDto,
  },
  query: {
    filterable: ['email', 'tier', 'active'],
    sortable: ['createdAt', 'email', 'quota'],
    searchable: ['email', 'fullName'],
  },
  import: {
    validateBatch: (rows) =>
      rows.flatMap((row, rowIndex) =>
        row.tier === 'vip' && (row.quota ?? 0) < 50
          ? [
              {
                rowIndex,
                field: 'quota',
                code: 'VIP_MIN_QUOTA',
                message: 'Nhóm Cao cấp cần hạn mức tối thiểu 50',
              },
            ]
          : [],
      ),
    beforeSave: (rows) => {
      if (simulateMidCommitCrash) {
        throw new Error('SIMULATED_MID_TX_CRASH');
      }
      return rows;
    },
  },
  export: {
    fileName: 'nhan-su.xlsx',
  },
}) {
  constructor(service: StaffService) {
    super(service);
  }
}

interface Envelope<T> {
  success: boolean;
  data: T;
  error?: {
    code: string;
    message: string;
    details?: Array<{ field?: string; code: string; message: string }>;
  };
}

async function makeExcelBuffer(
  headers: string[],
  rows: Array<Array<exceljs.CellValue>>,
): Promise<Buffer> {
  const wb = new exceljs.Workbook();
  const ws = wb.addWorksheet('Dữ liệu');
  ws.addRow(headers);
  for (const r of rows) ws.addRow(r);
  return Buffer.from(await wb.xlsx.writeBuffer());
}

describe('Phase 5 — Import / Export v2 Full User-Journey, Concurrency & 5,000-Row Perf Suite', () => {
  let app: NestExpressApplication;
  let baseUrl = '';
  let mainOrm!: MikroORM;
  let logsOrm!: MikroORM;
  let adminToken = '';
  const seenWriteQueryUids = new Set<string>();
  let mainWriteSqlCount = 0;

  const uploadXlsx = async <T = unknown>(
    path: string,
    buf: Buffer,
    fileName = 'upload.xlsx',
  ): Promise<{ status: number; body: Envelope<T>; rawBuffer: Buffer }> => {
    const form = new FormData();
    form.append(
      'file',
      new Blob([new Uint8Array(buf)], {
        type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      }),
      fileName,
    );

    const res = await fetch(`${baseUrl}${path}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: form,
    });
    const arr = await res.arrayBuffer();
    const rawBuffer = Buffer.from(arr);
    const contentType = res.headers.get('content-type') ?? '';
    if (contentType.includes('application/json')) {
      return {
        status: res.status,
        body: JSON.parse(rawBuffer.toString('utf8')) as Envelope<T>,
        rawBuffer,
      };
    }
    return {
      status: res.status,
      body: { success: res.ok, data: null as T },
      rawBuffer,
    };
  };

  const apiJson = async <T = unknown>(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<{ status: number; body: Envelope<T>; rawBuffer: Buffer }> => {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${adminToken}`,
        ...(body !== undefined && { 'Content-Type': 'application/json' }),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const rawBuffer = Buffer.from(await res.arrayBuffer());
    const contentType = res.headers.get('content-type') ?? '';
    if (contentType.includes('application/json')) {
      return {
        status: res.status,
        body: JSON.parse(rawBuffer.toString('utf8')) as Envelope<T>,
        rawBuffer,
      };
    }
    return {
      status: res.status,
      body: { success: res.ok, data: null as T },
      rawBuffer,
    };
  };

  beforeAll(async () => {
    if (!ENTITY_REGISTRY[DB_CONTEXTS.MAIN].includes(StaffRecord)) {
      ENTITY_REGISTRY[DB_CONTEXTS.MAIN].push(StaffRecord);
    }

    const mod = await Test.createTestingModule({
      imports: [
        AppModule,
        MikroOrmModule.forFeature({
          entities: [StaffRecord],
          contextName: DB_CONTEXTS.MAIN,
        }),
      ],
      controllers: [StaffController],
      providers: [provideRepo(StaffRecord), StaffService],
    }).compile();

    app = mod.createNestApplication<NestExpressApplication>({ logger: false });
    app.useBodyParser('json', { limit: '5mb' });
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

    interface KnexEmitter {
      getKnex(): {
        on(
          event: 'query',
          listener: (ev: { sql: string; __knexQueryUid?: string }) => void,
        ): void;
      };
    }
    // Ranh giới ORM: đếm câu lệnh INSERT/UPDATE thực tế từ Knex trên main DB (khử trùng lặp sự kiện trx bubble theo __knexQueryUid)
    (mainOrm.em.getConnection() as unknown as KnexEmitter)
      .getKnex()
      .on('query', (ev) => {
        const sql = ev.sql.trim().toLowerCase();
        if (sql.startsWith('insert ') || sql.startsWith('update ')) {
          if (ev.__knexQueryUid) {
            if (seenWriteQueryUids.has(ev.__knexQueryUid)) return;
            seenWriteQueryUids.add(ev.__knexQueryUid);
          }
          mainWriteSqlCount += 1;
        }
      });

    const addr = app.getHttpServer().address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;

    const reg = await fetch(`${baseUrl}/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'admin.p5@example.com',
        password: 'Password123!',
        firstName: 'Admin',
        lastName: 'P5',
      }),
    });
    const regJson = (await reg.json()) as Envelope<{
      accessToken: string;
      user: { id: string };
    }>;
    await mainOrm.em
      .fork()
      .nativeUpdate(User, { id: regJson.data.user.id }, { role: Role.ADMIN });
    adminToken = regJson.data.accessToken;
  }, 30000);

  afterAll(async () => {
    simulateMidCommitCrash = false;
    if (app) await app.close();
    for (const orm of [mainOrm, logsOrm]) {
      if (orm && (await orm.isConnected())) {
        await orm.close(true);
      }
    }
  });

  it('1. Edge Cases File (§10): file rỗng, file hỏng, chỉ có header, sai cột bắt buộc, vượt 5.000 dòng -> toàn bộ trả 400 sạch sẽ', async () => {
    const emptyRes = await uploadXlsx(
      '/p5-staff/import/validate',
      Buffer.alloc(0),
    );
    expect(emptyRes.status).toBe(400);
    expect(emptyRes.body.error?.code).toBe('IMPORT_EMPTY_FILE');

    const corruptRes = await uploadXlsx(
      '/p5-staff/import/validate',
      Buffer.from('not-a-valid-zip-xlsx-stream'),
    );
    expect(corruptRes.status).toBe(400);
    expect(corruptRes.body.error?.code).toBe('INVALID_EXCEL_FILE');

    const headerOnly = await makeExcelBuffer(['Email *', 'Họ và tên *'], []);
    const headerOnlyRes = await uploadXlsx(
      '/p5-staff/import/validate',
      headerOnly,
    );
    expect(headerOnlyRes.status).toBe(400);
    expect(headerOnlyRes.body.error?.code).toBe('IMPORT_EMPTY_FILE');

    const wrongHeaders = await makeExcelBuffer(
      ['Cột lạ 1', 'Họ và tên *'],
      [['x', 'Nguyễn B']],
    );
    const wrongHeaderRes = await uploadXlsx(
      '/p5-staff/import/validate',
      wrongHeaders,
    );
    expect(wrongHeaderRes.status).toBe(400);
    expect(wrongHeaderRes.body.error?.code).toBe('IMPORT_INVALID_HEADERS');

    const tooManyRows = Array.from({ length: 5001 }, (_, i) => ({
      email: `over${i}@example.com`,
      fullName: `User ${i}`,
    }));
    const overLimitRes = await apiJson('POST', '/p5-staff/import/validate', {
      rows: tooManyRows,
    });
    expect(overLimitRes.status).toBe(400);
    expect(overLimitRes.body.error?.code).toBe('IMPORT_MAX_ROWS_EXCEEDED');
  });

  it('2. Hành trình người dùng thật (§6.2 & §10): Normalize ô công thức/Unicode/Enum nhãn Việt/Ngày nghiêm ngặt + DUPLICATE_IN_FILE + Soft-deleted EXISTS + Tải file lỗi sửa rồi upload lại thành công', async () => {
    // Seed 1 nhân sự rồi xoá mềm để kiểm chứng preload nhận diện cả bản ghi đã xoá mềm!
    const seed = await apiJson<{ id: string }>('POST', '/p5-staff', {
      email: 'deleted.staff@example.com',
      fullName: 'Đã Xoá Mềm',
      tier: 'staff',
      quota: 10,
    });
    expect(seed.status).toBe(201);
    expect(
      (await apiJson('DELETE', `/p5-staff/${seed.body.data.id}`)).status,
    ).toBe(204);

    const decomposedName =
      'Nguy\u0065\u0302\u0303n V\u0103n Chu\u0061\u0302\u0309n';
    const uploadBuf = await makeExcelBuffer(
      [
        'Email *',
        'Họ và tên *',
        'Nhóm',
        'Hạn mức',
        'Kích hoạt',
        'Ngày vào',
        'Mã PIN',
      ],
      [
        // Dòng 2: hợp lệ hoàn toàn (email hoa + khoảng trắng, Unicode tổ hợp, nhãn Việt 'Cao cấp', ô công thức Excel, boolean 'Có', ngày dd/MM/yyyy)
        [
          '  FRESH.VIP@EXAMPLE.COM ',
          decomposedName,
          'Cao cấp',
          { formula: '50+70', result: 120 },
          'Có',
          '29/02/2024',
          '9999',
        ],
        // Dòng 3: trùng email trong cùng file với dòng 2 -> DUPLICATE_IN_FILE
        [
          'fresh.vip@example.com',
          'Bản Sao Trong File',
          'Nhân viên',
          10,
          'Không',
          '01/03/2026',
          '',
        ],
        // Dòng 4: trùng email với bản ghi ĐÃ XOÁ MỀM trong DB -> EXISTS_WILL_UPDATE
        [
          'deleted.staff@example.com',
          'Khôi Phục Từ Import',
          'Nhân viên',
          25,
          '1',
          '10/05/2026',
          '',
        ],
        // Dòng 5: sai ngày lịch ('31/02/2026') + vi phạm validateBatch (Cao cấp nhưng quota = 10 < 50)
        [
          'bad.row@example.com',
          '=CMD()',
          'Cao cấp',
          10,
          'Có',
          '31/02/2026',
          '',
        ],
      ],
    );

    const dryRun = await uploadXlsx<ImportValidationResult>(
      '/p5-staff/import/validate',
      uploadBuf,
    );
    expect(dryRun.status).toBe(200);
    expect(dryRun.body.data.summary).toEqual({
      total: 4,
      valid: 2,
      invalid: 2,
      willCreate: 1,
      willUpdate: 1,
      willSkip: 0,
    });
    expect(dryRun.body.data.rows.map((r) => r.status)).toEqual([
      'VALID',
      'DUPLICATE_IN_FILE',
      'EXISTS_WILL_UPDATE',
      'INVALID',
    ]);
    // Chuẩn hoá NFC thành công trên nhánh VALID của discriminated union
    const firstRow = dryRun.body.data.rows[0];
    expect(firstRow?.status).toBe('VALID');
    if (firstRow?.status === 'VALID') {
      expect(firstRow.data.fullName).toBe(decomposedName.normalize('NFC'));
    }

    // All-or-nothing chặn commit khi còn dòng lỗi -> 422 và 0 dòng mới được ghi vào DB!
    const blockedCommit = await uploadXlsx(
      '/p5-staff/import/commit',
      uploadBuf,
    );
    expect(blockedCommit.status).toBe(422);
    expect(
      await mainOrm.em.fork().count(StaffRecord, {
        email: 'fresh.vip@example.com',
      }),
    ).toBe(0);

    // Tải file lỗi .xlsx, kiểm tra cột "Lỗi" và escapeFormula, sửa trực tiếp trên workbook lỗi rồi upload lại (GIỮ NGUYÊN cột "Lỗi"!)
    const errFile = await uploadXlsx('/p5-staff/import/errors.xlsx', uploadBuf);
    expect(errFile.status).toBe(200);

    const errWb = new exceljs.Workbook();
    await errWb.xlsx.load(
      errFile.rawBuffer as unknown as Parameters<typeof errWb.xlsx.load>[0],
    );
    const errSheet = errWb.getWorksheet('Dữ liệu')!;
    expect(errSheet.getRow(1).getCell(8).value).toBe('Lỗi');
    // Công thức độc hại '=CMD()' đã bị bọc nháy đơn "'=CMD()" trong file lỗi
    expect(errSheet.getRow(5).getCell(2).value).toBe("'=CMD()");
    expect(errSheet.getRow(5).getCell(8).text).toContain('Ngày vào');

    // Người dùng sửa dòng 3 (đổi email không trùng) và sửa dòng 5 (quota=80, ngày 28/02/2026, tên hợp lệ) ngay trên file lỗi
    errSheet.getRow(3).getCell(1).value = 'unique.second@example.com';
    errSheet.getRow(5).getCell(2).value = 'Đã Sửa Tên';
    errSheet.getRow(5).getCell(4).value = 80;
    errSheet.getRow(5).getCell(6).value = '28/02/2026';

    const fixedBuf = Buffer.from(await errWb.xlsx.writeBuffer());
    const committed = await uploadXlsx<ImportCommitResult>(
      '/p5-staff/import/commit',
      fixedBuf,
    );
    expect(committed.status).toBe(200);
    expect(committed.body.data).toEqual({
      created: 3,
      updated: 1,
      skipped: 0,
      failed: 0,
    });

    // Bản ghi xoá mềm trước đó đã được kích hoạt lại (deletedAt === null) và giữ nguyên id gốc!
    const revived = await mainOrm.em
      .fork()
      .findOneOrFail(StaffRecord, { email: 'deleted.staff@example.com' });
    expect(revived.id).toBe(seed.body.data.id);
    expect(revived.deletedAt).toBeNull();
    expect(revived.fullName).toBe('Khôi Phục Từ Import');
  });

  it('3. Transaction Rollback khi lỗi giữa chừng, Partial Mode, Idempotency (chạy lại 2 lần không nhân bản) & Concurrency (2 request song song)', async () => {
    // 3a. Lỗi DB/hook giữa transaction -> rollback 100%
    simulateMidCommitCrash = true;
    const crashed = await apiJson('POST', '/p5-staff/import/commit', {
      rows: [
        { email: 'tx.never1@example.com', fullName: 'Never 1' },
        { email: 'tx.never2@example.com', fullName: 'Never 2' },
      ],
    });
    simulateMidCommitCrash = false;
    expect(crashed.status).toBe(500);
    expect(
      await mainOrm.em.fork().count(StaffRecord, {
        email: { $like: 'tx.never%' },
      }),
    ).toBe(0);

    // 3b. Partial mode: ghi dòng đúng, bỏ qua dòng sai
    const partialRes = await apiJson<ImportCommitResult>(
      'POST',
      '/p5-staff/import/commit',
      {
        mode: 'partial',
        rows: [
          {
            email: 'partial.ok@example.com',
            fullName: 'Partial OK',
            quota: 15,
          },
          { email: 'not-an-email', fullName: 'Partial Bad', quota: -5 },
        ],
      },
    );
    expect(partialRes.status).toBe(200);
    expect(partialRes.body.data).toEqual({
      created: 1,
      updated: 0,
      skipped: 0,
      failed: 1,
    });

    // 3c. Idempotency: gửi cùng 1 danh sách 2 lần liên tiếp -> lần 1 tạo mới, lần 2 cập nhật, tổng bản ghi không đổi
    const idemPayload = {
      onConflict: 'upsert',
      rows: [
        { email: 'idem1@example.com', fullName: 'Idem V1', quota: 10 },
        { email: 'idem2@example.com', fullName: 'Idem V1', quota: 20 },
      ],
    };
    const run1 = await apiJson<ImportCommitResult>(
      'POST',
      '/p5-staff/import/commit',
      idemPayload,
    );
    expect(run1.body.data).toMatchObject({ created: 2, updated: 0 });

    const run2 = await apiJson<ImportCommitResult>(
      'POST',
      '/p5-staff/import/commit',
      {
        onConflict: 'upsert',
        rows: [
          { email: 'idem1@example.com', fullName: 'Idem V2', quota: 99 },
          { email: 'idem2@example.com', fullName: 'Idem V2', quota: 88 },
        ],
      },
    );
    expect(run2.body.data).toMatchObject({ created: 0, updated: 2 });
    expect(
      await mainOrm.em.fork().count(StaffRecord, {
        email: { $in: ['idem1@example.com', 'idem2@example.com'] },
      }),
    ).toBe(2);

    // 3d. Concurrency: 2 request commit song song trùng tập email với onConflict='upsert' -> cả 2 đều 200, không sinh bản ghi trùng!
    const [concA, concB] = await Promise.all([
      apiJson<ImportCommitResult>('POST', '/p5-staff/import/commit', {
        onConflict: 'upsert',
        rows: [
          { email: 'race1@example.com', fullName: 'From A', quota: 11 },
          { email: 'race2@example.com', fullName: 'From A', quota: 12 },
        ],
      }),
      apiJson<ImportCommitResult>('POST', '/p5-staff/import/commit', {
        onConflict: 'upsert',
        rows: [
          { email: 'race1@example.com', fullName: 'From B', quota: 21 },
          { email: 'race2@example.com', fullName: 'From B', quota: 22 },
        ],
      }),
    ]);
    expect(concA.status).toBe(200);
    expect(concB.status).toBe(200);
    expect(
      await mainOrm.em.fork().count(StaffRecord, {
        email: { $in: ['race1@example.com', 'race2@example.com'] },
      }),
    ).toBe(2);
  });

  it('4. Streaming Export .xlsx (§6.3): dùng lại bộ lọc danh sách, loại bỏ tuyệt đối cột sensitive và bọc Formula Injection', async () => {
    await apiJson('POST', '/p5-staff', {
      email: 'formula.export@example.com',
      fullName: '=HYPERLINK("http://evil.tld","Click")',
      tier: 'vip',
      quota: 500,
      pinCode: 'SECRET-PIN-999',
    });

    const exp = await apiJson(
      'GET',
      '/p5-staff/export.xlsx?filter[email]=formula.export@example.com',
    );
    expect(exp.status).toBe(200);

    const wb = new exceljs.Workbook();
    await wb.xlsx.load(
      exp.rawBuffer as unknown as Parameters<typeof wb.xlsx.load>[0],
    );
    const ws = wb.getWorksheet('Dữ liệu')!;
    const headers = [1, 2, 3, 4, 5, 6, 7].map(
      (i) => ws.getRow(1).getCell(i).text,
    );
    // Không có cột Mã PIN (sensitive: true)!
    expect(headers).not.toContain('Mã PIN');
    expect(headers.slice(0, 6)).toEqual([
      'Email',
      'Họ và tên',
      'Nhóm',
      'Hạn mức',
      'Kích hoạt',
      'Ngày vào',
    ]);

    expect(ws.rowCount).toBe(2);
    expect(ws.getRow(2).getCell(1).value).toBe('formula.export@example.com');
    expect(ws.getRow(2).getCell(2).value).toBe(
      '\'=HYPERLINK("http://evil.tld","Click")',
    );
    expect(ws.getRow(2).getCell(3).value).toBe('Cao cấp');
  });

  it('5. Module Users Import/Export thật + Benchmark 5.000 dòng (§10: validate < 3s, commit < 10s, RAM < 150MB, số câu SQL ghi = ceil(5000/500) = 10)', async () => {
    // 5a. Kiểm chứng trực tiếp trên module Users thật (băm bcrypt trong beforeImportSave + không lộ password khi export)
    const userCommit = await apiJson<ImportCommitResult>(
      'POST',
      '/users/import/commit',
      {
        rows: [
          {
            email: 'imported.user1@example.com',
            password: 'Password123!',
            firstName: 'Imported',
            lastName: 'One',
          },
        ],
      },
    );
    expect(userCommit.status).toBe(200);
    expect(userCommit.body.data.created).toBe(1);

    // Đăng nhập thật bằng mật khẩu vừa import để chứng minh beforeImportSave đã băm chuẩn!
    const loginImported = await fetch(`${baseUrl}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'imported.user1@example.com',
        password: 'Password123!',
      }),
    });
    expect(loginImported.status).toBe(201);

    const userExport = await apiJson(
      'GET',
      '/users/export.xlsx?filter[email]=imported.user1@example.com',
    );
    expect(userExport.status).toBe(200);
    const userWb = new exceljs.Workbook();
    await userWb.xlsx.load(
      userExport.rawBuffer as unknown as Parameters<typeof userWb.xlsx.load>[0],
    );
    const userHeaders = [1, 2, 3, 4, 5, 6, 7, 8].map(
      (i) => userWb.getWorksheet('Dữ liệu')?.getRow(1).getCell(i).text ?? '',
    );
    expect(userHeaders).not.toContain('Mật khẩu');

    // 5b. Benchmark 5.000 dòng trên p5-staff (onConflict: 'skip' cho 5.000 dòng mới tinh -> đúng 10 câu INSERT lô 500!)
    const rows5k = Array.from({ length: 5000 }, (_, idx) => ({
      email: `perf5k.${idx}@example.com`,
      fullName: `Nhân sự Hiệu Năng ${idx}`,
      tier: idx % 5 === 0 ? 'vip' : 'staff',
      quota: 100,
      active: true,
    }));

    const heapBefore = process.memoryUsage().heapUsed;

    const tVal0 = performance.now();
    const val5k = await apiJson<ImportValidationResult>(
      'POST',
      '/p5-staff/import/validate',
      { onConflict: 'skip', rows: rows5k },
    );
    const validateMs = Math.round(performance.now() - tVal0);
    expect(val5k.status).toBe(200);
    expect(val5k.body.data.summary.willCreate).toBe(5000);

    seenWriteQueryUids.clear();
    mainWriteSqlCount = 0;
    const tCom0 = performance.now();
    const com5k = await apiJson<ImportCommitResult>(
      'POST',
      '/p5-staff/import/commit',
      { onConflict: 'skip', rows: rows5k },
    );
    const commitMs = Math.round(performance.now() - tCom0);
    const heapDeltaMb = Number(
      ((process.memoryUsage().heapUsed - heapBefore) / (1024 * 1024)).toFixed(
        2,
      ),
    );

    console.log('P5_5000_ROW_BENCHMARK:', {
      validateMs,
      commitMs,
      heapDeltaMb,
      writeQueries: mainWriteSqlCount,
      ormBatchSize: mainOrm.config.get('batchSize'),
    });

    expect(com5k.status).toBe(200);
    expect(com5k.body.data.created).toBe(5000);
    expect(validateMs).toBeLessThan(3000);
    expect(commitMs).toBeLessThan(10000);
    expect(heapDeltaMb).toBeLessThan(150);
    // ceil(5000 / 500) = đúng 10 câu INSERT lô!
    expect(mainWriteSqlCount).toBe(10);
  }, 30000);
});
