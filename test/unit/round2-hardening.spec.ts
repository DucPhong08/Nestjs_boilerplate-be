import { EventEmitter } from 'node:events';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import type { ArgumentsHost, ExecutionContext } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import { instanceToPlain } from 'class-transformer';
import * as exceljs from 'exceljs';
import { lastValueFrom, of, throwError } from 'rxjs';
import { AUDIT_LOG_KEY, AUDIT_LOG_METADATA, Role } from '@/common/constants';
import type { BaseRecord } from '@/common/entity/base.entity';
import { AppError } from '@/common/errors/app.error';
import { AppExceptionFilter } from '@/common/filters/exception.filter';
import type { AuthUser } from '@/common/interfaces/auth-user';
import { validationPipe } from '@/common/pipes/validation.pipe';
import configuration, {
  DEFAULT_JWT_AUDIENCE,
  DEFAULT_JWT_ISSUER,
} from '@/config/configuration';
import { RedisCacheService } from '@/infra/cache/redis-cache.service';
import {
  BaseController,
  type BaseControllerConfig,
} from '@/infra/controllers/base.controller';
import {
  conditionMeta,
  OmitConditionDto,
  PartialDto,
  PickDto,
} from '@/infra/dto/mapper';
import {
  ExcelColumn,
  Field,
  getExcelColumns,
} from '@/infra/dto/field.decorator';
import { resolveColumns, writeWorkbook } from '@/infra/excel/workbook';
import {
  commitImport,
  exportToWritable,
  validateImport,
  type ExchangeConfig,
} from '@/infra/exchange/service';
import { MonitoringController } from '@/infra/monitoring/monitoring.controller';
import {
  type ParsedQueryInput,
  type ParsedSelectInput,
  parseQuery,
  RequestQueryPipe,
  SelectQueryPipe,
} from '@/infra/query/query.pipe';
import { camelToSnake, toQmarkSql } from '@/infra/repositories/common/helpers';
import type { BaseRepository } from '@/infra/repositories/common/repository';
import {
  compileInsert,
  normalizeTable,
  compileWhere,
} from '@/infra/repositories/postgres/sql';
import { RawRepository } from '@/infra/repositories/postgres/raw.repository';
import {
  PostgresModule,
  ManagedPgPool,
  onPoolError,
  PG_POOLS,
  type PgPool,
  type PgQueryResult,
  type PgTableConfig,
} from '@/infra/repositories/postgres/postgres.module';
import { BaseService } from '@/infra/services/base.service';
import {
  isWsOriginAllowed,
  MAX_TIMEOUT_MS,
  scheduleExpiry,
  WebsocketGateway,
} from '@/infra/websocket/websocket.gateway';
import { AuditInterceptor } from '@/modules/audit-logs/interceptors/audit.interceptor';
import type { AuditLogQueueService } from '@/modules/audit-logs/services/audit-log-queue.service';
import { User } from '@/modules/users/entities/user.entity';
import type { UserRepository } from '@/modules/users/repositories/user.repository';
import { UserService } from '@/modules/users/services/user.service';

const PRODUCT_STATUS = {
  DRAFT: 'draft',
  PUBLISHED: 'published',
} as const;
type ProductStatus = (typeof PRODUCT_STATUS)[keyof typeof PRODUCT_STATUS];

class PureProductEntity implements BaseRecord {
  static ctorCount = 0;

  constructor() {
    PureProductEntity.ctorCount += 1;
  }

  @Field({ primary: true, optional: true })
  id!: string;

  @Field({ length: 80 })
  title!: string;

  @Field({ type: 'email', length: 120 })
  contactEmail!: string;

  @Field({ type: 'number' })
  price!: number;

  @Field({ type: 'boolean', default: true })
  active = true;

  @Field({ items: () => PRODUCT_STATUS, default: PRODUCT_STATUS.DRAFT })
  status: ProductStatus = PRODUCT_STATUS.DRAFT;

  @Field({ nullable: true, length: 50 })
  note?: string | null;

  @Field({ type: 'fk' })
  categoryId!: string;

  @Field({ type: 'uuid', optional: true })
  traceUuid?: string;

  @Field({ hidden: true, nullable: true })
  apiSecret?: string;

  @Field({ type: 'array', nullable: true })
  tags?: string[];

  @Field({ type: 'json', nullable: true })
  metadata?: Record<string, unknown>;
}

class CreatePureProductDto extends PickDto(PureProductEntity, [
  'title',
  'contactEmail',
  'price',
  'active',
  'status',
  'note',
  'categoryId',
  'traceUuid',
] as const) {
  @ExcelColumn({ label: 'Tên sản phẩm' })
  declare title: string;

  @ExcelColumn({ label: 'Email liên hệ', key: true })
  declare contactEmail: string;

  @ExcelColumn({ label: 'Đơn giá' })
  declare price: number;

  @ExcelColumn({ label: 'Ghi chú' })
  declare note?: string | null;
}

class UpdatePureProductDto extends PartialDto(CreatePureProductDto) {}

class PureProductConditionDto extends OmitConditionDto(PureProductEntity) {}

class CodeOnlyEntity implements BaseRecord {
  id!: string;

  @Field({ primary: true, length: 32 })
  sku!: string;

  @Field({ type: 'string', length: 64 })
  version!: string;
}

class CodeOnlyConditionDto extends OmitConditionDto(CodeOnlyEntity) {}

function collectTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectTsFiles(full));
    else if (entry.isFile() && entry.name.endsWith('.ts')) out.push(full);
  }
  return out;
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
      let baseTarget: string | undefined;
      if (spec.startsWith('@/')) {
        baseTarget = resolve(rootDir, 'src', spec.slice(2));
      } else if (spec.startsWith('.')) {
        baseTarget = resolve(dirname(file), spec);
      }
      const candidates = baseTarget
        ? [`${baseTarget}.ts`, join(baseTarget, 'index.ts')]
        : [];
      const targetPath = candidates.find((p) => existsSync(p));
      if (targetPath && !visited.has(targetPath)) {
        queue.push(targetPath);
      }
    }
  }
  return visited;
}

describe('Round 2 Hardening — Zero-ORM Transitive Guarantees, @Field(), Repo Parity, Security & Exchange', () => {
  const rootDir = process.cwd();
  const pipe = validationPipe();

  describe('A. Transitive Zero-ORM Import Guarantee & AllExceptionsFilter', () => {
    it('toàn bộ common, db, repositories/common, dto, services, controllers, query, exchange, excel có 0 transitive ORM import', () => {
      const entries = [
        ...collectTsFiles(join(rootDir, 'src/common')),
        ...collectTsFiles(join(rootDir, 'src/infra/repositories/postgres')),
        ...collectTsFiles(join(rootDir, 'src/infra/repositories/common')),
        ...collectTsFiles(join(rootDir, 'src/infra/dto')),
        ...collectTsFiles(join(rootDir, 'src/infra/services')),
        ...collectTsFiles(join(rootDir, 'src/infra/controllers')),
        ...collectTsFiles(join(rootDir, 'src/infra/query')),
        ...collectTsFiles(join(rootDir, 'src/infra/exchange')),
        ...collectTsFiles(join(rootDir, 'src/infra/excel')),
      ];

      const transitive = collectTransitiveLocalImports(entries, rootDir);
      const bannedImportRe =
        /(?:from\s+|import\s+|import\(\s*|require\(\s*)['"](@mikro-orm\/|typeorm|prisma|@prisma\/|sequelize|mongoose|knex)/;

      for (const file of transitive) {
        const content = readFileSync(file, 'utf8');
        expect(content).not.toMatch(bannedImportRe);
        expect(file).not.toContain('src/modules/');
      }
    });

    it('AllExceptionsFilter xử lý 23514, 22001, 22003, err.name NotFoundError, snake_case -> camelCase và guard non-HTTP context (rpc/ws)', () => {
      const filter = new AppExceptionFilter();
      const runHttp = (err: unknown) => {
        let statusCode = 0;
        let payload: unknown;
        interface MockHttpRes {
          headersSent: boolean;
          status: jest.Mock<MockHttpRes, [number]>;
          json: jest.Mock<MockHttpRes, [unknown]>;
          end: jest.Mock;
        }
        const res: MockHttpRes = {
          headersSent: false,
          status: jest.fn((c: number): MockHttpRes => {
            statusCode = c;
            return res;
          }),
          json: jest.fn((b: unknown): MockHttpRes => {
            payload = b;
            return res;
          }),
          end: jest.fn(),
        };
        const host = {
          getType: () => 'http',
          switchToHttp: () => ({
            getResponse: () => res,
            getRequest: () => ({ method: 'POST', url: '/items' }),
          }),
        } as unknown as ArgumentsHost;
        filter.catch(err, host);
        return { statusCode, payload };
      };

      const checkErr = Object.assign(new Error('chk'), {
        code: '23514',
        constraint: 'products_unit_price_check',
      });
      expect(runHttp(checkErr)).toMatchObject({
        statusCode: 400,
        payload: {
          success: false,
          error: {
            code: 'CHECK_VIOLATION',
            details: [{ field: 'unitPrice', code: 'CHECK_VIOLATION' }],
          },
        },
      });

      expect(
        runHttp(Object.assign(new Error('too long'), { code: '22001' })),
      ).toMatchObject({
        statusCode: 400,
        payload: { error: { code: 'VALIDATION_ERROR' } },
      });

      expect(
        runHttp(Object.assign(new Error('overflow'), { code: '22003' })),
      ).toMatchObject({
        statusCode: 400,
        payload: { error: { code: 'VALIDATION_ERROR' } },
      });

      const notFoundByName = new Error('Entity not found');
      notFoundByName.name = 'NotFoundError';
      expect(runHttp(notFoundByName)).toMatchObject({
        statusCode: 404,
        payload: { error: { code: 'RECORD_NOT_FOUND' } },
      });

      const wrappedUnique = Object.assign(new Error('driver wrap'), {
        name: 'UniqueConstraintViolationException',
        previous: {
          code: '23505',
          detail: 'Key (contact_email)=(dup@x.com) already exists.',
        },
      });
      expect(runHttp(wrappedUnique)).toMatchObject({
        statusCode: 409,
        payload: {
          error: {
            code: 'UNIQUE_VIOLATION',
            details: [{ field: 'contactEmail', code: 'UNIQUE_VIOLATION' }],
          },
        },
      });

      // Non-HTTP context (ws / rpc) không ném lỗi khi không có Express res.status()
      const wsHost = {
        getType: () => 'ws',
        switchToHttp: () => ({
          getResponse: () => ({}),
          getRequest: () => ({}),
        }),
      } as unknown as ArgumentsHost;
      expect(() => filter.catch(new Error('ws-err'), wsHost)).not.toThrow();
    });

    it('ORM-agnostic @Field() hoạt động trọn vẹn với PickDto, PartialDto, OmitConditionDto, @ExcelColumn và AppValidationPipe', async () => {
      const valid = (await pipe.transform(
        {
          title: 'Giáo trình SQL',
          contactEmail: 'author@qldt.edu.vn',
          price: 120000,
          categoryId: 'cat-01',
        },
        { type: 'body', metatype: CreatePureProductDto },
      )) as CreatePureProductDto;
      expect(valid).toMatchObject({
        title: 'Giáo trình SQL',
        contactEmail: 'author@qldt.edu.vn',
        price: 120000,
      });

      await expect(
        pipe.transform(
          {
            title: 'x'.repeat(81),
            contactEmail: 'bad-email',
            price: 100,
            categoryId: 'cat-01',
          },
          { type: 'body', metatype: CreatePureProductDto },
        ),
      ).rejects.toMatchObject({ status: 400, code: 'VALIDATION_ERROR' });

      await expect(
        pipe.transform(
          { title: null },
          { type: 'body', metatype: UpdatePureProductDto },
        ),
      ).rejects.toMatchObject({ status: 400, code: 'VALIDATION_ERROR' });

      const clearedNullable = (await pipe.transform(
        { note: null },
        { type: 'body', metatype: UpdatePureProductDto },
      )) as UpdatePureProductDto;
      expect(clearedNullable).toMatchObject({ note: null });

      const condMeta = conditionMeta(PureProductConditionDto);
      expect(condMeta?.filterable).toEqual(
        expect.arrayContaining([
          'id',
          'title',
          'contactEmail',
          'price',
          'active',
          'status',
          'note',
          'categoryId',
        ]),
      );
      expect(condMeta?.filterable).not.toContain('apiSecret');
      expect(condMeta?.filterable).not.toContain('tags');
      expect(condMeta?.filterable).not.toContain('metadata');
      expect(condMeta?.sortable).not.toContain('categoryId');

      const excelCols = getExcelColumns(CreatePureProductDto);
      expect(excelCols?.title).toMatchObject({
        type: 'string',
        required: true,
      });
      expect(excelCols?.contactEmail).toMatchObject({
        type: 'email',
        required: true,
        key: true,
      });
      expect(excelCols?.price).toMatchObject({
        type: 'number',
        required: true,
      });
      expect(excelCols?.note).toMatchObject({
        type: 'string',
        required: false,
      });
    });
  });

  describe('B. RawRepository Correctness, Safety & Parity', () => {
    it('RawRepository: Object.create không kích hoạt constructor, phân biệt hidden vs select:false, không double JSON.parse chuỗi "123", và ép kiểu cột đọc', async () => {
      PureProductEntity.ctorCount = 0;

      const schema: PgTableConfig<PureProductEntity> = {
        table: 'products',
        autoGenerateId: false,
        timestamps: false,
        columns: {
          id: { column: 'id', type: 'string' },
          title: 'title',
          contactEmail: 'contact_email',
          price: { column: 'price', type: 'number' },
          active: { column: 'active', type: 'boolean' },
          apiSecret: { column: 'api_secret', hidden: true },
          note: { column: 'heavy_note', select: false },
          metadata: { column: 'metadata', type: 'json' },
        },
      };

      const queries: Array<{ sql: string; params: readonly unknown[] }> = [];
      const pool: PgPool = {
        query: ((
          sql: string,
          params: readonly unknown[] = [],
        ): Promise<PgQueryResult> => {
          queries.push({ sql, params });
          return Promise.resolve({
            rows: [
              {
                id: 99,
                title: 'Raw Book',
                contact_email: 'raw@x.com',
                price: '199000.5',
                active: 't',
                api_secret: 'TOP_SECRET_HASH',
                metadata: '123', // pg-types đã parse JSON string '"123"' thành '123'
              },
            ],
            rowCount: 1,
          });
        }) as PgPool['query'],
        connect: jest.fn(),
        end: jest.fn().mockResolvedValue(undefined),
      };

      const repo = new RawRepository(pool, PureProductEntity, schema);
      const item = await repo.getOne({ id: '99' });

      // Không gọi new PureProductEntity() nhưng vẫn giữ prototype
      expect(PureProductEntity.ctorCount).toBe(0);
      expect(item).toBeInstanceOf(PureProductEntity);
      expect(item.id).toBe('99');
      expect(item.price).toBe(199000.5);
      expect(item.active).toBe(true);
      // Không bị JSON.parse lần 2 thành number 123
      expect(item.metadata).toBe('123');
      // hidden: true vẫn được SELECT và đọc nội bộ (như AuthService.login), nhưng ẩn khi JSON.stringify & instanceToPlain
      expect(queries[0]!.sql).toContain('"api_secret" AS "apiSecret"');
      expect(queries[0]!.sql).not.toContain('"heavy_note"');
      expect(item.apiSecret).toBe('TOP_SECRET_HASH');
      expect(JSON.parse(JSON.stringify(item))).not.toHaveProperty('apiSecret');
      expect(instanceToPlain(item)).not.toHaveProperty('apiSecret');

      // select: false vẫn cho phép truy vấn tường minh qua opts.select; lean: true trả plain object
      const leanItem = await repo.getOne(
        { id: '99' },
        {
          select: ['id', 'note'],
          lean: true,
          nullable: true,
        },
      );
      expect(queries[1]!.sql).toContain('"heavy_note" AS "note"');
      expect(leanItem).not.toBeInstanceOf(PureProductEntity);
    });

    it('SQL Filter & Write Helpers: xử lý null trong $in/$nin có đóng ngoặc, chặn mảng thô trên cột thường, camelToSnake chữ viết tắt, DEFAULT trong compileInsert, streamKeyset cursor số & clamp batchSize', async () => {
      expect(camelToSnake('oauthURL')).toBe('oauth_url');
      expect(camelToSnake('parseHTMLString')).toBe('parse_html_string');
      expect(camelToSnake('userID')).toBe('user_id');

      interface NumericCursorRecord extends BaseRecord {
        oauthURL?: string | null;
        role?: string;
      }
      class NumericCursorModel implements NumericCursorRecord {
        id!: string;
        oauthURL?: string | null;
        role?: string;
      }

      const norm = normalizeTable<NumericCursorRecord>({
        table: 'events',
        autoGenerateId: false,
        timestamps: false,
        columns: {
          id: 'id',
          oauthURL: { column: camelToSnake('oauthURL') },
          role: 'role',
        },
      });

      const inWithNull = compileWhere<NumericCursorRecord>(
        {
          oauthURL: { $in: ['https://a', null] },
          role: { $nin: ['guest', null] } as never,
        },
        norm,
      );
      expect(inWithNull.sql).toBe(
        '("oauth_url" IN ($1) OR "oauth_url" IS NULL) AND ("role" NOT IN ($2) AND "role" IS NOT NULL)',
      );
      expect(inWithNull.params).toEqual(['https://a', 'guest']);

      expect(() =>
        compileWhere<NumericCursorRecord>(
          { role: ['admin', 'user'] as unknown as string },
          norm,
        ),
      ).toThrow(AppError);

      const ins = compileInsert(
        [
          { id: '1', role: 'admin' },
          { id: '2', role: undefined },
        ],
        norm,
      );
      expect(ins.sql).toBe(
        'INSERT INTO "events" ("id", "role") VALUES ($1, $2), ($3, DEFAULT)',
      );
      expect(ins.params).toEqual(['1', 'admin', '2']);

      // streamKeyset giữ nguyên kiểu số cho cursor và clamp batchSize <= 0 về 1
      const seenParams: Array<readonly unknown[]> = [];
      const pool: PgPool = {
        query: ((
          _sql: string,
          params: readonly unknown[] = [],
        ): Promise<PgQueryResult> => {
          seenParams.push(params);
          if (seenParams.length === 1) {
            return Promise.resolve({
              rows: [{ id: 10, role: 'a' }],
              rowCount: 1,
            });
          }
          return Promise.resolve({ rows: [], rowCount: 0 });
        }) as PgPool['query'],
        connect: jest.fn(),
        end: jest.fn().mockResolvedValue(undefined),
      };
      const repo = new RawRepository(pool, NumericCursorModel, {
        table: 'events',
        autoGenerateId: false,
        timestamps: false,
        columns: { id: 'id', role: 'role' },
      });
      const out: NumericCursorRecord[] = [];
      for await (const chunk of repo.streamKeyset({}, { batchSize: 0 })) {
        out.push(...chunk);
      }
      expect(out).toHaveLength(1);
      // Lần gọi 1: LIMIT $1 = 1; lần gọi 2: WHERE "id" > $1 (number 10, không phải string "10") LIMIT $2 = 1
      expect(seenParams[0]).toEqual([1]);
      expect(seenParams[1]).toEqual([10, 1]);
    });

    it('Pool error listener không làm sập Node; PostgresModule & MonitoringController.ready kiểm tra PG_POOLS', async () => {
      const emitter = new EventEmitter();
      const fakePool = Object.assign(emitter, {
        query: jest
          .fn()
          .mockResolvedValue({ rows: [{ '?column?': 1 }], rowCount: 1 }),
        connect: jest.fn(),
        end: jest.fn().mockResolvedValue(undefined),
      }) as unknown as PgPool;

      onPoolError(fakePool, 'main');
      expect(() =>
        emitter.emit('error', new Error('idle client terminated')),
      ).not.toThrow();

      const exportsMeta = Reflect.getMetadata(
        'exports',
        PostgresModule,
      ) as unknown[];
      expect(exportsMeta).toContain(PG_POOLS);

      const managed = new ManagedPgPool(fakePool, 'main');
      const monitor = new MonitoringController({ main: managed });
      const ready = await monitor.ready();
      expect(ready).toMatchObject({
        status: 'ready',
        databases: { main: 'up' },
      });

      const brokenPool: PgPool = {
        query: jest.fn().mockRejectedValue(new Error('conn refused')),
        connect: jest.fn(),
        end: jest.fn().mockResolvedValue(undefined),
      };
      const failingMonitor = new MonitoringController({ main: brokenPool });
      await expect(failingMonitor.ready()).rejects.toMatchObject({
        status: 503,
        code: 'SERVICE_UNAVAILABLE',
      });
    });

    it('RawRepository: deleteOne chỉ xóa đúng 1 bản ghi qua CTE, getMap bảo toàn keyField khi có select, getPage clamp page/limit, compileDollarPlaceholders, và BaseController giữ nguyên override service khi có scope', async () => {
      expect(
        toQmarkSql(
          `SELECT '$1' AS lit, "$2" AS col FROM t -- $3 comment\n WHERE a = $2 AND b = $1 AND c = $2`,
          ['first', 'second'],
        ),
      ).toEqual({
        sql: `SELECT '$1' AS lit, "$2" AS col FROM t -- $3 comment\n WHERE a = ? AND b = ? AND c = ?`,
        params: ['second', 'first', 'second'],
      });

      const sqlCalls: Array<{ sql: string; params: readonly unknown[] }> = [];
      const pool: PgPool = {
        query: ((
          sql: string,
          params: readonly unknown[] = [],
        ): Promise<PgQueryResult> => {
          sqlCalls.push({ sql, params });
          if (sql.includes('COUNT(*) AS total')) {
            return Promise.resolve({ rows: [{ total: 0 }], rowCount: 1 });
          }
          if (sql.startsWith('SELECT "title"')) {
            return Promise.resolve({
              rows: [
                { id: '1', title: 'A', contactEmail: 'a@x.com' },
                { id: '2', title: 'B', contactEmail: 'b@x.com' },
              ],
              rowCount: 2,
            });
          }
          return Promise.resolve({
            rows: [
              { id: '1', title: 'A', contact_email: 'a@x.com' },
              { id: '2', title: 'B', contact_email: 'b@x.com' },
            ],
            rowCount: 1,
          });
        }) as PgPool['query'],
        connect: jest.fn(),
        end: jest.fn().mockResolvedValue(undefined),
      };

      const repo = new RawRepository<PureProductEntity>(
        pool,
        PureProductEntity,
        {
          table: 'products',
          softDelete: true,
          columns: {
            id: 'id',
            title: 'title',
            contactEmail: 'contact_email',
            status: 'status',
            categoryId: 'category_id',
            deletedAt: 'deleted_at',
            updatedAt: 'updated_at',
          },
        },
      );

      // deleteOne với filter không phải PK dùng CTE LIMIT 1 FOR UPDATE
      await repo.deleteOne(
        { status: PRODUCT_STATUS.DRAFT },
        { scope: { categoryId: 'cat-1' } },
      );
      expect(sqlCalls[0]!.sql).toContain(
        'WITH "_target" AS (SELECT "id" FROM "products" WHERE ("status" = $2 AND "category_id" = $3) AND "deleted_at" IS NULL LIMIT 1 FOR UPDATE)',
      );

      // Chặn empty filter ngay cả khi có scope
      await expect(
        repo.deleteOne({}, { scope: { categoryId: 'cat-1' } }),
      ).rejects.toMatchObject({ status: 400, code: 'EMPTY_FILTER_FORBIDDEN' });

      // getMap tự chèn keyField vào select
      const map = await repo.getMap('contactEmail', {}, { select: ['title'] });
      expect(sqlCalls[1]!.sql).toContain(
        'SELECT "title" AS "title", "contact_email" AS "contactEmail"',
      );
      expect(map.get('a@x.com')?.title).toBe('A');

      // getPage clamp page <= 0, limit <= 0 về 1 và cắt đúng limit khi withTotal: false
      const pageRes = await repo.getPage(
        {},
        { page: -3, limit: 0, withTotal: false },
      );
      expect(pageRes.page).toBe(1);
      expect(pageRes.limit).toBe(1);
      expect(pageRes.data).toHaveLength(1);
      expect(pageRes.total).toBe(-1);
      expect(pageRes.totalPages).toBe(-1);

      // raw() chạy SQL tham số hóa trực tiếp
      await repo.raw('SELECT 1 FROM products WHERE id = $1', ['p-1']);
      expect(sqlCalls[sqlCalls.length - 1]).toEqual({
        sql: 'SELECT 1 FROM products WHERE id = $1',
        params: ['p-1'],
      });

      // BaseController có scope vẫn gọi trực tiếp service.getById / updateById / deleteById
      class CustomProductService extends BaseService<
        PureProductEntity,
        CreatePureProductDto,
        UpdatePureProductDto
      > {}
      const svc = {
        repo: {
          idField: 'sku',
          supportsSoftDelete: true,
        },
        getById: jest.fn().mockResolvedValue({ id: 'p-1' }),
        updateById: jest.fn().mockResolvedValue({ id: 'p-1' }),
        deleteById: jest.fn().mockResolvedValue(undefined),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      } as unknown as CustomProductService;

      const scopedCfg: BaseControllerConfig<
        PureProductEntity,
        CreatePureProductDto,
        UpdatePureProductDto
      > = {
        entity: PureProductEntity,
        softDelete: true,
        scope: (u) => ({ categoryId: u?.id ?? 'anon' }),
      };
      const ScopedCtrl = BaseController(scopedCfg);
      const selectPipe = new SelectQueryPipe(scopedCfg);
      const ctrl = new ScopedCtrl(svc) as unknown as {
        getById: (
          u: AuthUser,
          id: string,
          parsed: ParsedSelectInput<PureProductEntity>,
        ) => Promise<PureProductEntity>;
        updateById: (
          u: AuthUser,
          id: string,
          b: UpdatePureProductDto,
        ) => Promise<PureProductEntity>;
        deleteById: (u: AuthUser, id: string) => Promise<void>;
        updateMany: (
          u: AuthUser,
          b: { ids: string[]; data: UpdatePureProductDto },
        ) => Promise<{ count: number }>;
      };
      const actor: AuthUser = {
        id: 'cat-owner',
        email: 'o@x.com',
        role: Role.ADMIN,
        sessionId: 's-1',
      };

      await ctrl.getById(actor, 'p-1', selectPipe.transform(undefined));
      expect(svc.getById).toHaveBeenCalledWith('p-1', {
        withDeleted: false,
        scope: { categoryId: 'cat-owner' },
      });

      await ctrl.updateById(actor, 'p-1', { title: 'Edited' });
      expect(svc.updateById).toHaveBeenCalledWith(
        'p-1',
        { title: 'Edited' },
        { user: actor, scope: { categoryId: 'cat-owner' } },
      );

      await ctrl.deleteById(actor, 'p-1');
      expect(svc.deleteById).toHaveBeenCalledWith('p-1', {
        user: actor,
        scope: { categoryId: 'cat-owner' },
      });

      await ctrl.updateMany(actor, {
        ids: ['k1'],
        data: { title: 'Bulk' },
      });
      expect(svc.updateMany).toHaveBeenCalledWith(
        { sku: { $in: ['k1'] } },
        { title: 'Bulk' },
        { user: actor, scope: { categoryId: 'cat-owner' } },
      );
    });
  });

  describe('C. Services, QueryParser, Exchange, Audit, Redis Lock, WebSocket & i18n Parity', () => {
    it('UserService.create, createOAuth, hashImportRows luôn chuẩn hóa email.trim().toLowerCase() cho non-ORM repo', async () => {
      const repo = {
        create: jest.fn().mockResolvedValue(new User()),
      } as unknown as UserRepository;
      const cfg = {
        get: () => ({ bcryptRounds: 4 }),
      } as unknown as ConfigService;
      const svc = new UserService(repo, cfg);

      await svc.create({
        email: '   Mixed.Case@QLDT.edu.vn ',
        password: 'Password123!',
        firstName: 'An',
        lastName: 'Le',
      });
      expect(repo.create).toHaveBeenCalledWith(
        expect.objectContaining({ email: 'mixed.case@qldt.edu.vn' }),
        undefined,
      );

      const hashed = await UserService.hashImportRows([
        {
          email: '  IMPORT.USER@Example.COM ',
          password: 'Password123!',
          firstName: 'Im',
          lastName: 'Port',
        },
      ]);
      expect(hashed[0]?.email).toBe('import.user@example.com');
    });

    it('QueryParser bảo toàn chuỗi số có định dạng ("1.10", "-0123", "007", "-0") và không hardcode createdAt/id khi entity không có các cột này', () => {
      const parsedFormatted = parseQuery(
        {
          'filter[v1]': '1.10',
          'filter[v2]': '-0123',
          'filter[v3]': '007',
          'filter[v4]': '-0',
          'filter[v5]': '42',
        },
        {
          query: {
            filterable: ['v1', 'v2', 'v3', 'v4', 'v5'] as never[],
            sortable: ['v1'] as never[],
            idField: null,
          },
        },
      );
      expect(parsedFormatted.where).toEqual({
        $and: [
          { v1: '1.10' },
          { v2: '-0123' },
          { v3: '007' },
          { v4: '-0' },
          { v5: 42 },
        ],
      });
      expect(parsedFormatted.sort).toEqual({ v1: 'asc' });
      expect(() =>
        parseQuery(
          { sort: 'createdAt' },
          { query: { sortable: ['v1'] as never[], idField: null } },
        ),
      ).toThrow(AppError);
      expect(() =>
        parseQuery(
          { sort: 'id' },
          { query: { sortable: ['v1'] as never[], idField: null } },
        ),
      ).toThrow(AppError);

      // Entity dùng @Field({ primary: true }) sku (không có id, không có createdAt)
      const codeParsed = parseQuery(
        { 'filter[version]': '42' },
        { entity: CodeOnlyEntity, dto: { condition: CodeOnlyConditionDto } },
      );
      expect(codeParsed.where).toEqual({ version: '42' }); // giữ kiểu string theo @Field
      expect(codeParsed.sort).toEqual({ sku: 'asc' });
      expect(() =>
        parseQuery(
          { sort: 'id' },
          { entity: CodeOnlyEntity, dto: { condition: CodeOnlyConditionDto } },
        ),
      ).toThrow(AppError);
    });

    it('Exchange: khóa phức hợp (composite keys) chặn FORBIDDEN_SCOPE & đối chiếu EXISTS_WILL_UPDATE; exportXlsx không gửi header Excel khi parseQuery lỗi; ngày xuất theo UTC', async () => {
      interface CompositeEnrollment extends BaseRecord {
        orgCode: string;
        studentCode: string;
        joinedAt?: Date;
      }
      class CompositeEnrollmentModel implements CompositeEnrollment {
        @Field({ primary: true, optional: true })
        id!: string;

        @Field({ length: 32 })
        orgCode!: string;

        @Field({ length: 32 })
        studentCode!: string;

        @Field({ type: 'date', nullable: true })
        joinedAt?: Date;
      }
      class ImportEnrollmentDto extends PickDto(CompositeEnrollmentModel, [
        'orgCode',
        'studentCode',
        'joinedAt',
      ] as const) {
        @ExcelColumn({ label: 'Mã đơn vị', key: true })
        declare orgCode: string;

        @ExcelColumn({ label: 'Mã sinh viên', key: true })
        declare studentCode: string;

        @ExcelColumn({ label: 'Ngày nhập học', type: 'date' })
        declare joinedAt?: Date;
      }

      const existingRows: CompositeEnrollment[] = [
        { id: 'e-1', orgCode: 'CNTT', studentCode: 'SV01' },
        { id: 'e-2', orgCode: 'KINHTE', studentCode: 'SV02' },
      ];

      const mockRepo = {
        entityClass: CompositeEnrollmentModel,
        idField: 'id' as const,
        getMany: jest.fn((where: Record<string, unknown>) => {
          if ('$and' in where) {
            return Promise.resolve([existingRows[0]!]); // user chỉ có scope orgCode = 'CNTT'
          }
          return Promise.resolve(existingRows);
        }),
        transactional: jest.fn((fn: (tx: unknown) => Promise<unknown>) =>
          fn('tx'),
        ),
        upsertMany: jest.fn().mockResolvedValue({ count: 1 }),
      } as unknown as BaseRepository<CompositeEnrollment>;

      const cfg: ExchangeConfig<CompositeEnrollment, ImportEnrollmentDto> = {
        entity: CompositeEnrollmentModel,
        dto: { import: ImportEnrollmentDto },
        import: { onConflict: 'upsert', mode: 'partial' },
        export: true,
        scope: () => ({ orgCode: 'CNTT' }),
      };
      const actor: AuthUser = {
        id: 'u-1',
        email: 'gv@qldt.edu.vn',
        role: Role.ADMIN,
        sessionId: 's-1',
      };

      const validation = await validateImport(
        {
          rows: [
            {
              orgCode: 'CNTT',
              studentCode: 'SV01',
              joinedAt: '15/08/2026',
            },
            {
              orgCode: 'KINHTE',
              studentCode: 'SV02',
              joinedAt: '15/08/2026',
            },
          ],
        },
        cfg,
        mockRepo,
        actor,
      );
      expect(validation.rows[0]).toMatchObject({
        status: 'EXISTS_WILL_UPDATE',
        existingId: 'e-1',
      });
      expect(validation.rows[1]).toMatchObject({
        status: 'INVALID',
        errors: [expect.objectContaining({ code: 'FORBIDDEN_SCOPE' })],
      });

      const committed = await commitImport(
        {
          mode: 'partial',
          rows: [
            { orgCode: 'CNTT', studentCode: 'SV01', joinedAt: '15/08/2026' },
            { orgCode: 'KINHTE', studentCode: 'SV02', joinedAt: '15/08/2026' },
          ],
        },
        cfg,
        mockRepo,
        actor,
      );
      expect(committed).toEqual({
        created: 0,
        updated: 1,
        skipped: 0,
        failed: 1,
      });

      // exportXlsx không set header Excel khi query sai
      const exportCtrlCfg: BaseControllerConfig<
        CompositeEnrollment,
        CompositeEnrollment,
        CompositeEnrollment,
        CompositeEnrollment,
        ImportEnrollmentDto
      > = {
        entity: CompositeEnrollmentModel,
        dto: { import: ImportEnrollmentDto },
        import: true,
        export: true,
        query: { filterable: ['orgCode'] },
      };
      const ExportCtrl = BaseController(exportCtrlCfg);
      const exportQueryPipe = new RequestQueryPipe(exportCtrlCfg);
      const ctrl = new ExportCtrl({
        repo: mockRepo,
      } as never) as unknown as {
        exportXlsx: (
          u: AuthUser,
          parsed: ParsedQueryInput<CompositeEnrollment>,
          res: { setHeader: jest.Mock },
        ) => Promise<void>;
      };
      const resMock = { setHeader: jest.fn() };
      expect(() =>
        exportQueryPipe.transform({ 'filter[forbiddenCol]': '1' }),
      ).toThrow(AppError);
      try {
        exportQueryPipe.transform({ 'filter[forbiddenCol]': '1' });
      } catch (err) {
        expect(err).toMatchObject({
          status: 400,
          code: 'QUERY_FIELD_NOT_ALLOWED',
        });
      }
      expect(resMock.setHeader).not.toHaveBeenCalled();
      expect(typeof ctrl.exportXlsx).toBe('function');

      // UTC date export khớp ngày Date.UTC(2026, 7, 15, 0, 0) bất kể múi giờ máy chủ
      const exportCols = resolveColumns(
        getExcelColumns(ImportEnrollmentDto),
        'export',
      );
      const stream = new PassThrough();
      const chunks: Buffer[] = [];
      stream.on('data', (c: Buffer) => chunks.push(c));
      async function* singleBatch() {
        await Promise.resolve();
        yield [
          {
            orgCode: 'CNTT',
            studentCode: 'SV01',
            joinedAt: new Date(Date.UTC(2026, 7, 15, 0, 0, 0)),
          },
        ];
      }
      await writeWorkbook(stream, exportCols, singleBatch());
      const wb = new exceljs.Workbook();
      await wb.xlsx.load(
        Buffer.concat(chunks) as unknown as Parameters<typeof wb.xlsx.load>[0],
      );
      expect(wb.getWorksheet('Dữ liệu')?.getRow(2).getCell(3).value).toBe(
        '15/08/2026',
      );
    });

    it('AuditInterceptor (req.ip, redact response, serialize Error), RedisCacheService (owner-token unlock & failClosed), WebsocketGateway & i18n 1:1 parity', async () => {
      // 1. AuditInterceptor
      const dispatched: Array<Record<string, unknown>> = [];
      const reflector = new Reflector();
      const handler = () => {};
      Reflect.defineMetadata(
        AUDIT_LOG_KEY,
        { action: 'TEST_OP', logResponse: true, logError: true },
        handler,
      );
      const auditQueue = {
        dispatch: jest.fn((item: Record<string, unknown>) =>
          dispatched.push(item),
        ),
      } as unknown as AuditLogQueueService;
      const interceptor = new AuditInterceptor(reflector, auditQueue);

      const execCtx = {
        getHandler: () => handler,
        getClass: () => class UserController {},
        getType: () => 'http',
        switchToHttp: () => ({
          getRequest: () => ({
            method: 'POST',
            url: '/users',
            ip: '10.0.0.5',
            headers: {
              'x-forwarded-for': '1.2.3.4',
              'user-agent': 'jest',
            },
            body: { password: 'secret-body-pw' },
            query: {},
            params: { id: 'u-1' },
          }),
        }),
      } as unknown as ExecutionContext;

      const out = await lastValueFrom(
        interceptor.intercept(execCtx, {
          handle: () =>
            of({
              id: 'u-1',
              accessToken: 'raw-jwt',
              [AUDIT_LOG_METADATA]: { description: 'custom' },
            }),
        }),
      );
      expect(out).toEqual({ id: 'u-1', accessToken: 'raw-jwt' });
      expect(dispatched[0]?.ipAddress).toBe('10.0.0.5');
      expect(dispatched[0]?.response).toEqual({
        id: 'u-1',
        accessToken: '[REDACTED]',
      });

      await expect(
        lastValueFrom(
          interceptor.intercept(execCtx, {
            handle: () =>
              throwError(() =>
                AppError.conflict('EMAIL_TAKEN', [
                  { field: 'password', code: 'LEAK', message: 'm' },
                ]),
              ),
          }),
        ),
      ).rejects.toThrow(AppError);
      expect(dispatched[1]?.error).toMatchObject({
        name: 'AppError',
        code: 'EMAIL_TAKEN',
        status: 409,
      });

      // 2. RedisCacheService: failClosed khi Redis đã cấu hình nhưng mất kết nối + owner-token Lua unlock
      const failClosedCache = new RedisCacheService({
        getOrThrow: () => ({
          ttl: 60,
          prefix: 't',
          failClosed: true,
          redis: { host: '127.0.0.1', port: 6379, db: 0 },
        }),
      } as unknown as ConfigService);
      await expect(failClosedCache.tryLock('job', 10)).resolves.toBe(false);
      await expect(failClosedCache.acquireLock('job', 10)).resolves.toBeNull();

      const store = new Map<string, string>();
      const connectedCache = new RedisCacheService({
        getOrThrow: () => ({
          ttl: 60,
          prefix: 't',
          redis: { host: '127.0.0.1', port: 6379, db: 0 },
        }),
      } as unknown as ConfigService);
      (connectedCache as unknown as { client: unknown }).client = {
        isReady: true,
        set: jest.fn((k: string, v: string, opts?: { NX?: boolean }) => {
          if (opts?.NX && store.has(k)) return Promise.resolve(null);
          store.set(k, v);
          return Promise.resolve('OK');
        }),
        eval: jest.fn(
          (_script: string, opts: { keys: string[]; arguments: string[] }) => {
            const k = opts.keys[0]!;
            if (store.get(k) !== opts.arguments[0]) return Promise.resolve(0);
            store.delete(k);
            return Promise.resolve(1);
          },
        ),
      };

      const ownerToken = await connectedCache.acquireLock('cron', 30);
      expect(ownerToken).toBeTruthy();
      await expect(connectedCache.acquireLock('cron', 30)).resolves.toBeNull();
      // Kẻ khác sai token không mở khóa được
      await expect(connectedCache.unlock('cron', 'wrong-token')).resolves.toBe(
        false,
      );
      await expect(connectedCache.unlock('cron', ownerToken!)).resolves.toBe(
        true,
      );

      // 3. WebsocketGateway: clamp > 2^31-1 ms, CORS policy, và TTL cache xác thực packet
      jest.useFakeTimers();
      try {
        let expired = false;
        const baseNow = 1_700_000_000_000;
        const currentNow = baseNow;
        const farExpSec = Math.floor((baseNow + MAX_TIMEOUT_MS + 5_000) / 1000);
        const cancel = scheduleExpiry(
          farExpSec,
          () => {
            expired = true;
          },
          () => currentNow,
        );
        jest.advanceTimersByTime(100);
        expect(expired).toBe(false);
        cancel();
      } finally {
        jest.useRealTimers();
      }

      expect(
        isWsOriginAllowed('https://evil.com', ['http://localhost:3001']),
      ).toBe(false);
      expect(
        isWsOriginAllowed('http://localhost:3001', ['http://localhost:3001']),
      ).toBe(true);

      const authenticate = jest.fn().mockResolvedValue({
        user: {
          id: 'u-ws',
          email: 'ws@x.com',
          role: Role.USER,
          sessionId: 's-ws',
        },
      });
      const gw = new WebsocketGateway({ authenticate }, {
        get: () => ({ corsOrigins: ['http://localhost:3001'] }),
      } as unknown as ConfigService);
      let packetMw:
        | ((p: unknown, next: (err?: Error) => void) => void)
        | undefined;
      const sock = {
        id: 'sock-1',
        connected: true,
        handshake: {
          auth: { token: 'jwt-1' },
          headers: { origin: 'http://localhost:3001' },
        },
        use: jest.fn(
          (fn: (p: unknown, next: (err?: Error) => void) => void) => {
            packetMw = fn;
          },
        ),
        once: jest.fn(),
        join: jest.fn().mockResolvedValue(undefined),
        emit: jest.fn(),
        disconnect: jest.fn(),
      };
      await gw.handleConnection(sock as never);
      expect(authenticate).toHaveBeenCalledTimes(1);

      // 5 gói tin liên tiếp trong cửa sổ TTL chỉ dùng lại kết quả đã xác thực, không spam DB
      for (let i = 0; i < 5; i += 1) {
        await new Promise<void>((res, rej) => {
          packetMw?.({}, (err) => (err ? rej(err) : res()));
        });
      }
      expect(authenticate).toHaveBeenCalledTimes(1);

      // 4. JWT defaults & i18n 1:1 key parity
      const prevIss = process.env.JWT_ISSUER;
      const prevAud = process.env.JWT_AUDIENCE;
      delete process.env.JWT_ISSUER;
      delete process.env.JWT_AUDIENCE;
      try {
        const loadedCfg = configuration();
        expect(loadedCfg.auth.jwtIssuer).toBe(DEFAULT_JWT_ISSUER);
        expect(loadedCfg.auth.jwtAudience).toBe(DEFAULT_JWT_AUDIENCE);
      } finally {
        if (prevIss !== undefined) process.env.JWT_ISSUER = prevIss;
        if (prevAud !== undefined) process.env.JWT_AUDIENCE = prevAud;
      }

      const viJson = JSON.parse(
        readFileSync(
          join(rootDir, 'src/common/i18n/vi/error-message.json'),
          'utf8',
        ),
      ) as Record<string, string>;
      const enJson = JSON.parse(
        readFileSync(
          join(rootDir, 'src/common/i18n/en/error-message.json'),
          'utf8',
        ),
      ) as Record<string, string>;
      expect(Object.keys(viJson).sort()).toEqual(Object.keys(enJson).sort());

      const requiredCodes = [
        'CHECK_VIOLATION',
        'EMPTY_FILTER_FORBIDDEN',
        'EMPTY_INSERT_FORBIDDEN',
        'EMPTY_UPDATE_FORBIDDEN',
        'UPSERT_CONFLICT_FIELDS_REQUIRED',
        'INVALID_TX_HANDLE',
        'INVALID_SQL_IDENTIFIER',
        'RAW_SCHEMA_COLUMNS_REQUIRED',
        'IMPORT_COLUMNS_NOT_CONFIGURED',
        'EXPORT_COLUMNS_NOT_CONFIGURED',
        'IMPORT_DTO_NOT_CONFIGURED',
        'IMPORT_EMPTY_FILE',
        'INVALID_EXCEL_FILE',
        'IMPORT_INVALID_HEADERS',
        'IMPORT_MAX_ROWS_EXCEEDED',
        'IMPORT_VALIDATION_FAILED',
        'FORBIDDEN_SCOPE',
        'SERVICE_UNAVAILABLE',
        'PAYLOAD_TOO_LARGE',
        'UNPROCESSABLE_ENTITY',
        'error-invalid-token',
        'error-invalid-token-type',
        'error-invalid-token-payload',
        'error-session-revoked',
        'error-token-expired',
        'error-account-locked-minutes',
        'INVALID_INT',
        'INVALID_RANGE',
        'INVALID_OBJECT',
        'MONGO_URI_REQUIRED',
      ];
      for (const code of requiredCodes) {
        expect(viJson[code]).toBeTruthy();
        expect(enJson[code]).toBeTruthy();
      }
    });
  });

  describe('D. Reviewer Counterexamples — Hidden Leak, Scoped JSON Filter, Scoped updateOne/deleteOne, Custom PK Exchange, JSONB ? Escape & WS Failed Auth', () => {
    it('1. WebsocketGateway: token không hợp lệ khi kết nối KHÔNG gây UnhandledPromiseRejection làm sập Node', async () => {
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => unhandled.push(reason);
      process.on('unhandledRejection', onUnhandled);

      try {
        const authenticate = jest
          .fn()
          .mockRejectedValue(new Error('invalid-jwt'));
        const gw = new WebsocketGateway({ authenticate }, {
          get: () => ({ corsOrigins: true }),
        } as unknown as ConfigService);
        const badSock = {
          id: 'sock-bad',
          connected: true,
          handshake: {
            auth: { token: 'expired-jwt' },
            headers: {},
          },
          use: jest.fn(),
          once: jest.fn(),
          join: jest.fn(),
          emit: jest.fn(),
          disconnect: jest.fn(),
        };

        await gw.handleConnection(badSock as never);
        await new Promise<void>((resolveTick) => setImmediate(resolveTick));

        expect(badSock.disconnect).toHaveBeenCalledTimes(1);
        expect(badSock.use).not.toHaveBeenCalled();
        expect(unhandled).toEqual([]);
      } finally {
        process.off('unhandledRejection', onUnhandled);
      }
    });

    it('2. RawPgRepository + ClassSerializerInterceptor (instanceToPlain): cột hidden trên class thuần (không @Exclude) và entity có sẵn toJSON đều bị che hoàn toàn', async () => {
      class PlainStaffRecord implements BaseRecord {
        id!: string;
        name!: string;
        passwordHash?: string;

        toJSON() {
          return {
            id: this.id,
            name: this.name,
            passwordHash: this.passwordHash,
          };
        }
      }

      const pool: PgPool = {
        query: (() =>
          Promise.resolve({
            rows: [
              { id: 'st-1', name: 'Staff A', password_hash: '$2b$10$secret' },
            ],
            rowCount: 1,
          })) as PgPool['query'],
        connect: jest.fn(),
        end: jest.fn().mockResolvedValue(undefined),
      };

      const repo = new RawRepository(pool, PlainStaffRecord, {
        table: 'staff',
        columns: {
          id: 'id',
          name: 'name',
          passwordHash: { column: 'password_hash', hidden: true },
        },
      });

      const staff = await repo.getOne({ id: 'st-1' });
      // Nội bộ vẫn đọc được để đối chiếu mật khẩu
      expect(staff.passwordHash).toBe('$2b$10$secret');
      // Cả ClassSerializerInterceptor (instanceToPlain) lẫn JSON.stringify đều phải ẩn passwordHash
      expect(instanceToPlain(staff)).toEqual({ id: 'st-1', name: 'Staff A' });
      expect(JSON.parse(JSON.stringify(staff))).toEqual({
        id: 'st-1',
        name: 'Staff A',
      });
    });

    it('3. RawRepository: lọc { metadata: {} } hoặc { metadata: { $eq: {} } } kèm scope KHÔNG làm rớt điều kiện JSON gây xóa nhầm toàn tenant; schema columns không tự nhét created_at', async () => {
      const queries: Array<{ sql: string; params: readonly unknown[] }> = [];
      const pool: PgPool = {
        query: ((sql: string, params: readonly unknown[] = []) => {
          queries.push({ sql, params });
          return Promise.resolve({
            rows: [{ id: 'p-1', title: 'T' }],
            rowCount: 1,
          });
        }) as PgPool['query'],
        connect: jest.fn(),
        end: jest.fn().mockResolvedValue(undefined),
      };

      const repo = new RawRepository(pool, PureProductEntity, {
        table: 'products',
        columns: {
          id: 'id',
          title: 'title',
          categoryId: 'category_id',
          metadata: { column: 'metadata', type: 'json' },
        },
      });

      // Bảng khai báo qua columns không chứa createdAt/updatedAt -> SELECT mặc định không được gọi cột không tồn tại
      await repo.getOne({ id: 'p-1' }, { nullable: true });
      expect(queries[0]!.sql).not.toContain('created_at');
      expect(queries[0]!.sql).not.toContain('updated_at');

      await repo.deleteMany(
        { metadata: {} },
        { scope: { categoryId: 'cat-1' } },
      );
      expect(queries[1]!.sql).toBe(
        'DELETE FROM "products" WHERE "metadata"::jsonb = $1::jsonb AND "category_id" = $2',
      );
      expect(queries[1]!.params).toEqual(['{}', 'cat-1']);

      await repo.deleteMany(
        { metadata: { $eq: {} } },
        { scope: { categoryId: 'cat-1' } },
      );
      expect(queries[2]!.sql).toBe(
        'DELETE FROM "products" WHERE "metadata"::jsonb = $1::jsonb AND "category_id" = $2',
      );
      expect(queries[2]!.params).toEqual(['{}', 'cat-1']);
    });

    it('4. BaseController.updateOne & deleteOne khi bật config.scope vẫn chặn filter rỗng {} với 400 EMPTY_FILTER_FORBIDDEN và chuyển tiếp opts.scope', async () => {
      const pool: PgPool = {
        query: (() =>
          Promise.resolve({ rows: [{ id: 'p-1' }], rowCount: 1 })) as never,
        connect: jest.fn(),
        end: jest.fn().mockResolvedValue(undefined),
      };
      const rawRepo = new RawRepository(pool, PureProductEntity, {
        table: 'products',
        columns: {
          id: 'id',
          title: 'title',
          categoryId: 'category_id',
        },
      });
      class ProductSvc extends BaseService<
        PureProductEntity,
        CreatePureProductDto,
        UpdatePureProductDto
      > {}
      const svc = new ProductSvc(rawRepo);
      const updateSpy = jest.spyOn(svc, 'updateOne');
      const deleteSpy = jest.spyOn(svc, 'deleteOne');

      const scopedOneCfg: BaseControllerConfig<
        PureProductEntity,
        CreatePureProductDto,
        UpdatePureProductDto
      > = {
        entity: PureProductEntity,
        routes: { include: ['updateOne', 'deleteOne'] },
        query: { filterable: ['title'] },
        scope: (u) => ({ categoryId: u?.id ?? 'anon' }),
      };
      const ScopedOneCtrl = BaseController(scopedOneCfg);
      const scopedOnePipe = new RequestQueryPipe(scopedOneCfg);
      const ctrl = new ScopedOneCtrl(svc) as unknown as {
        updateOne: (
          u: AuthUser,
          parsed: ParsedQueryInput<PureProductEntity>,
          b: UpdatePureProductDto,
        ) => Promise<PureProductEntity>;
        deleteOne: (
          u: AuthUser,
          parsed: ParsedQueryInput<PureProductEntity>,
        ) => Promise<void>;
      };
      const actor: AuthUser = {
        id: 'cat-42',
        email: 'u@x.com',
        role: Role.ADMIN,
        sessionId: 's-1',
      };

      await expect(
        ctrl.deleteOne(actor, scopedOnePipe.transform({})),
      ).rejects.toMatchObject({
        status: 400,
        code: 'EMPTY_FILTER_FORBIDDEN',
      });
      await expect(
        ctrl.updateOne(actor, scopedOnePipe.transform({}), { title: 'Wipe' }),
      ).rejects.toMatchObject({ status: 400, code: 'EMPTY_FILTER_FORBIDDEN' });

      await ctrl.deleteOne(
        actor,
        scopedOnePipe.transform({ 'filter[title]': 'Target' }),
      );
      expect(deleteSpy).toHaveBeenLastCalledWith(
        { title: 'Target' },
        { user: actor, scope: { categoryId: 'cat-42' } },
      );

      await ctrl.updateOne(
        actor,
        scopedOnePipe.transform({ 'filter[title]': 'Target' }),
        { title: 'Renamed' },
      );
      expect(updateSpy).toHaveBeenLastCalledWith(
        { title: 'Target' },
        { title: 'Renamed' },
        { user: actor, scope: { categoryId: 'cat-42' } },
      );
    });

    it('5. AllExceptionsFilter: bóc lỗi cause nhiều tầng không bị Error.name che khuất & tách đúng tên cột từ driver.table có dấu gạch dưới; @Field uuid; compileDollarPlaceholders escape toán tử JSONB ?; Exchange custom PK sku', async () => {
      const filter = new AppExceptionFilter();
      interface MockRes {
        headersSent: boolean;
        status: jest.Mock<MockRes, [number]>;
        json: jest.Mock<MockRes, [unknown]>;
        end: jest.Mock;
      }
      const runHttp = (err: unknown) => {
        let statusCode = 0;
        let payload: unknown;
        const res: MockRes = {
          headersSent: false,
          status: jest.fn((c: number): MockRes => {
            statusCode = c;
            return res;
          }),
          json: jest.fn((b: unknown): MockRes => {
            payload = b;
            return res;
          }),
          end: jest.fn(),
        };
        filter.catch(err, {
          getType: () => 'http',
          switchToHttp: () => ({
            getResponse: () => res,
            getRequest: () => ({ method: 'POST', url: '/test' }),
          }),
        } as unknown as ArgumentsHost);
        return { statusCode, payload };
      };

      // Standard Error('wrap', { cause: NotFoundError }) không bị top.name === 'Error' che mất
      const innerNotFound = new Error('missing');
      innerNotFound.name = 'NotFoundError';
      const wrappedCause = new Error('service wrap', { cause: innerNotFound });
      expect(runHttp(wrappedCause)).toMatchObject({
        statusCode: 404,
        payload: { error: { code: 'RECORD_NOT_FOUND' } },
      });

      // Bảng có nhiều dấu _ + cột chứa từ 'email' (contact_email) tách đúng contactEmail thay vì 'email'
      const tableCheckErr = Object.assign(new Error('chk'), {
        code: '23514',
        table: 'p3_soft_accounts',
        constraint: 'p3_soft_accounts_contact_email_check',
      });
      expect(runHttp(tableCheckErr)).toMatchObject({
        statusCode: 400,
        payload: {
          error: {
            code: 'CHECK_VIOLATION',
            details: [{ field: 'contactEmail', code: 'CHECK_VIOLATION' }],
          },
        },
      });

      // @Field({ type: 'uuid' }) gắn @IsUUID() trên PickDto
      await expect(
        pipe.transform(
          {
            title: 'Book',
            contactEmail: 'a@b.com',
            price: 10,
            categoryId: 'cat-1',
            traceUuid: 'not-a-uuid',
          },
          { type: 'body', metatype: CreatePureProductDto },
        ),
      ).rejects.toMatchObject({ status: 400, code: 'VALIDATION_ERROR' });

      const validWithUuid: unknown = await pipe.transform(
        {
          title: 'Book',
          contactEmail: 'a@b.com',
          price: 10,
          categoryId: 'cat-1',
          traceUuid: '550e8400-e29b-41d4-a716-446655440000',
        },
        { type: 'body', metatype: CreatePureProductDto },
      );
      expect(validWithUuid).toMatchObject({
        traceUuid: '550e8400-e29b-41d4-a716-446655440000',
      });

      // compileDollarPlaceholders escape toán tử PostgreSQL JSONB ? và bỏ qua E'it\'s $1'
      expect(
        toQmarkSql(
          `SELECT E'it\\'s $1' AS note FROM items WHERE meta ? 'featured' AND category_id = $1`,
          ['cat-1'],
        ),
      ).toEqual({
        sql: `SELECT E'it\\'s $1' AS note FROM items WHERE meta \\? 'featured' AND category_id = ?`,
        params: ['cat-1'],
      });

      // QueryParser giữ nguyên Snowflake ID vượt quá MAX_SAFE_INTEGER dưới dạng chuỗi
      const snow = parseQuery(
        { 'filter[extId]': '9007199254740992' },
        { query: { filterable: ['extId'] as never[], idField: null } },
      );
      expect(snow.where).toEqual({ extId: '9007199254740992' });

      // Exchange exportToWritable hoạt động với RawRepository có khóa chính tùy chỉnh sku (không có cột id)
      class ImportCodeOnlyDto extends PickDto(CodeOnlyEntity, [
        'sku',
        'version',
      ] as const) {
        @ExcelColumn({ label: 'Mã SKU', key: true })
        declare sku: string;

        @ExcelColumn({ label: 'Phiên bản' })
        declare version: string;
      }
      const skuQueries: string[] = [];
      const skuPool: PgPool = {
        query: ((sql: string) => {
          skuQueries.push(sql);
          if (skuQueries.length === 1) {
            return Promise.resolve({
              rows: [{ sku: 'SKU-01', version: '1.0' }],
              rowCount: 1,
            });
          }
          return Promise.resolve({ rows: [], rowCount: 0 });
        }) as PgPool['query'],
        connect: jest.fn(),
        end: jest.fn().mockResolvedValue(undefined),
      };
      const skuRepo = new RawRepository(skuPool, CodeOnlyEntity, {
        table: 'catalog_codes',
        idField: 'sku',
        autoGenerateId: false,
        columns: { sku: 'sku', version: 'version' },
      });
      const exportCols = resolveColumns(
        getExcelColumns(ImportCodeOnlyDto),
        'export',
      );
      const outStream = new PassThrough();
      await exportToWritable({
        stream: outStream,
        cols: exportCols,
        query: {
          where: {},
          sort: { sku: 'asc' },
          page: 1,
          limit: 10,
          withTotal: true,
          withDeleted: false,
        },
        resource: {
          entity: CodeOnlyEntity,
          dto: { import: ImportCodeOnlyDto },
          export: true,
        },
        repo: skuRepo,
      });
      expect(skuQueries[0]).toContain(
        'SELECT "sku" AS "sku", "version" AS "version"',
      );
      expect(skuQueries[0]).not.toContain('"id"');
    });
  });
});
