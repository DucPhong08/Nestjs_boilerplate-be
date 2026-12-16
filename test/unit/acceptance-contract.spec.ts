import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { ArgumentsHost } from '@nestjs/common';
import { IsOptional, IsString, MinLength } from 'class-validator';
import { Role } from '@/common/constants';
import type { BaseRecord } from '@/common/entity/base.entity';
import { AppError } from '@/common/errors/app.error';
import { AppExceptionFilter } from '@/common/filters/exception.filter';
import type { AuthUser } from '@/common/interfaces/auth-user';
import { validationPipe } from '@/common/pipes/validation.pipe';
import {
  BaseController,
  type BaseControllerConfig,
} from '@/infra/controllers/base.controller';
import {
  type ParsedQueryInput,
  type ParsedSelectInput,
  RequestQueryPipe,
  SelectQueryPipe,
} from '@/infra/query/query.pipe';
import {
  AbstractRepository,
  type BaseRepository,
  type ActionContext,
  type BulkResult,
  type PageResult,
  type QueryOptions,
  type TxHandle,
  type WhereFilter,
} from '@/infra/repositories/common/repository';
import { BaseService } from '@/infra/services/base.service';

class OrmFreeWidget implements BaseRecord {
  id!: string;
  name!: string;
  category!: string;
  createdAt?: Date;
  updatedAt?: Date;
  deletedAt?: Date | null;
}

class CreateWidgetDto {
  @IsString()
  @MinLength(2)
  name!: string;

  @IsString()
  @MinLength(2)
  category!: string;
}

class UpdateWidgetDto {
  @IsOptional()
  @IsString()
  @MinLength(2)
  name?: string;

  @IsOptional()
  @IsString()
  @MinLength(2)
  category?: string;
}

class OrmFreeWidgetService extends BaseService<
  OrmFreeWidget,
  CreateWidgetDto,
  UpdateWidgetDto
> {
  constructor(repo: BaseRepository<OrmFreeWidget>) {
    super(repo);
  }
}

function collectFiles(
  dir: string,
  predicate: (name: string) => boolean,
): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (['.git', '.next', 'node_modules'].includes(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectFiles(full, predicate));
    else if (entry.isFile() && predicate(entry.name)) out.push(full);
  }
  return out;
}

function matchesWhere(
  row: OrmFreeWidget,
  where?: WhereFilter<OrmFreeWidget>,
): boolean {
  if (!where) return true;
  const andList = Array.isArray(where.$and)
    ? (where.$and as readonly WhereFilter<OrmFreeWidget>[])
    : undefined;
  if (andList && !andList.every((sub) => matchesWhere(row, sub))) {
    return false;
  }
  const orList = Array.isArray(where.$or)
    ? (where.$or as readonly WhereFilter<OrmFreeWidget>[])
    : undefined;
  if (orList && orList.length > 0) {
    if (!orList.some((sub) => matchesWhere(row, sub))) return false;
  }
  for (const [k, v] of Object.entries(where)) {
    if (k === '$and' || k === '$or' || v === undefined) continue;
    const actual = (row as unknown as Record<string, unknown>)[k];
    if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
      const ops = v as Record<string, unknown>;
      if ('$eq' in ops && actual !== ops.$eq) return false;
      if ('$ne' in ops && actual === ops.$ne) return false;
      if ('$in' in ops && Array.isArray(ops.$in) && !ops.$in.includes(actual)) {
        return false;
      }
    } else if (actual !== v) {
      return false;
    }
  }
  return true;
}

class InMemoryOrmFreeRepository extends AbstractRepository<OrmFreeWidget> {
  readonly entityClass = OrmFreeWidget;
  readonly idField = 'id' as const;
  readonly supportsSoftDelete = true;
  private readonly store = new Map<string, OrmFreeWidget>();
  private seq = 0;

  async transactional<T>(
    fn: (tx: TxHandle) => Promise<T>,
    existingTx?: TxHandle,
  ): Promise<T> {
    return fn(existingTx ?? { txId: 'orm-free-tx' });
  }

  raw<R = Record<string, unknown>>(): Promise<R[]> {
    return Promise.resolve([]);
  }

  private visibleRows(
    where?: WhereFilter<OrmFreeWidget>,
    withDeleted?: boolean,
  ): OrmFreeWidget[] {
    return [...this.store.values()].filter((row) => {
      if (this.supportsSoftDelete && !withDeleted && row.deletedAt != null) {
        return false;
      }
      return matchesWhere(row, where);
    });
  }

  protected fetchOne(
    where: WhereFilter<OrmFreeWidget>,
    opts?: QueryOptions<OrmFreeWidget>,
  ): Promise<OrmFreeWidget | null> {
    const found = this.visibleRows(where, opts?.withDeleted)[0] ?? null;
    return Promise.resolve(found);
  }

  getMany(
    where?: WhereFilter<OrmFreeWidget>,
    opts?: QueryOptions<OrmFreeWidget>,
  ): Promise<OrmFreeWidget[]> {
    return Promise.resolve(this.visibleRows(where, opts?.withDeleted));
  }

  getPage(
    where?: WhereFilter<OrmFreeWidget>,
    opts?: QueryOptions<OrmFreeWidget>,
  ): Promise<PageResult<OrmFreeWidget>> {
    const rows = this.visibleRows(where, opts?.withDeleted);
    const page = opts?.page ?? 1;
    const limit = opts?.limit ?? 10;
    const start = (page - 1) * limit;
    const data = rows.slice(start, start + limit);
    const total = rows.length;
    const totalPages = Math.max(1, Math.ceil(total / limit));
    return Promise.resolve({
      data,
      total,
      page,
      limit,
      totalPages,
    });
  }

  getMap(
    keyField: keyof OrmFreeWidget,
    where?: WhereFilter<OrmFreeWidget>,
    opts?: QueryOptions<OrmFreeWidget>,
  ): Promise<Map<string, OrmFreeWidget>> {
    const map = new Map<string, OrmFreeWidget>();
    for (const row of this.visibleRows(where, opts?.withDeleted)) {
      const key = (row as unknown as Record<string, unknown>)[keyField];
      if (typeof key === 'string') map.set(key, row);
    }
    return Promise.resolve(map);
  }

  count(
    where?: WhereFilter<OrmFreeWidget>,
    opts?: QueryOptions<OrmFreeWidget>,
  ): Promise<number> {
    return Promise.resolve(this.visibleRows(where, opts?.withDeleted).length);
  }

  async exists(
    where: WhereFilter<OrmFreeWidget>,
    opts?: QueryOptions<OrmFreeWidget>,
  ): Promise<boolean> {
    return (await this.count(where, opts)) > 0;
  }

  create(data: object): Promise<OrmFreeWidget> {
    this.seq += 1;
    const now = new Date();
    const record: OrmFreeWidget = {
      id: `w-${this.seq}`,
      name: '',
      category: '',
      ...(data as Partial<OrmFreeWidget>),
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
    };
    this.store.set(record.id, record);
    return Promise.resolve(record);
  }

  async insertMany(rows: object[]): Promise<BulkResult> {
    for (const row of rows) await this.create(row);
    return { count: rows.length };
  }

  upsertMany(rows: object[]): Promise<BulkResult> {
    return this.insertMany(rows);
  }

  async updateOne(
    where: WhereFilter<OrmFreeWidget>,
    data: object,
  ): Promise<OrmFreeWidget> {
    const row = await this.getOne(where);
    Object.assign(row, data, { updatedAt: new Date() });
    return row;
  }

  updateMany(
    where: WhereFilter<OrmFreeWidget>,
    data: object,
  ): Promise<BulkResult> {
    const rows = this.visibleRows(where);
    for (const row of rows) Object.assign(row, data, { updatedAt: new Date() });
    return Promise.resolve({ count: rows.length });
  }

  deleteMany(
    where: WhereFilter<OrmFreeWidget>,
    opts?: ActionContext,
  ): Promise<BulkResult> {
    const rows = this.visibleRows(where);
    for (const row of rows) {
      if (this.supportsSoftDelete && !opts?.hard) {
        row.deletedAt = new Date();
      } else {
        this.store.delete(row.id);
      }
    }
    return Promise.resolve({ count: rows.length });
  }

  async deleteOne(
    where: WhereFilter<OrmFreeWidget>,
    opts?: ActionContext,
  ): Promise<void> {
    const row = await this.getOne(where);
    await this.deleteMany({ id: row.id }, opts);
  }

  restore(id: string): Promise<OrmFreeWidget> {
    const row = this.store.get(id);
    if (!row || row.deletedAt == null) {
      throw AppError.notFound('RECORD_NOT_FOUND');
    }
    row.deletedAt = null;
    row.updatedAt = new Date();
    return Promise.resolve(row);
  }

  async *streamKeyset(
    where?: WhereFilter<OrmFreeWidget>,
    opts?: Omit<QueryOptions<OrmFreeWidget>, 'sort' | 'limit'> & {
      batchSize?: number;
    },
  ): AsyncGenerator<OrmFreeWidget[], void, unknown> {
    await Promise.resolve();
    const rows = this.visibleRows(where, opts?.withDeleted);
    if (rows.length > 0) yield rows;
  }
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
  const req = { method: 'POST', url: '/widgets' };
  const host = {
    getType: () => 'http',
    switchToHttp: () => ({
      getResponse: () => res,
      getRequest: () => req,
    }),
  } as unknown as ArgumentsHost;
  return { host, getResult: () => ({ statusCode, body }) };
}

describe('Black-box Acceptance Contract (R1 & R3)', () => {
  const rootDir = process.cwd();

  describe('R1 — ORM-free shared base ports & dead code removal', () => {
    it('zero @mikro-orm/* imports across common/, db/, repositories/common/, dto/, base.service, controllers/, query-parser, exchange', () => {
      const targetFiles = [
        ...collectFiles(join(rootDir, 'src/common'), (f) => f.endsWith('.ts')),
        ...collectFiles(join(rootDir, 'src/infra/repositories/postgres'), (f) =>
          f.endsWith('.ts'),
        ),
        ...collectFiles(join(rootDir, 'src/infra/repositories/common'), (f) =>
          f.endsWith('.ts'),
        ),
        ...collectFiles(join(rootDir, 'src/infra/dto'), (f) =>
          f.endsWith('.ts'),
        ),
        ...collectFiles(join(rootDir, 'src/infra/controllers'), (f) =>
          f.endsWith('.ts'),
        ),
        ...collectFiles(join(rootDir, 'src/infra/query'), (f) =>
          f.endsWith('.ts'),
        ),
        ...collectFiles(join(rootDir, 'src/infra/exchange'), (f) =>
          f.endsWith('.ts'),
        ),
        join(rootDir, 'src/infra/services/base.service.ts'),
      ];

      expect(targetFiles.length).toBeGreaterThan(0);
      for (const file of targetFiles) {
        expect(existsSync(file)).toBe(true);
        const content = readFileSync(file, 'utf8');
        expect(content).not.toMatch(/@mikro-orm\//);
      }

      expect(
        existsSync(
          join(rootDir, 'src/common/decorators/optional-prop.decorator.ts'),
        ),
      ).toBe(false);
    });
  });

  describe('R3 — base-fe scaffold, Tailwind v3 pin & skills presence', () => {
    const feRoot = existsSync(join(rootDir, 'base-fe', 'package.json'))
      ? join(rootDir, 'base-fe')
      : resolve(rootDir, '../base-fe');

    it('declares next, typescript, tailwindcss pinned to 3.x (not 4.x), lucide-react, and no nested .git', () => {
      const pkgPath = join(feRoot, 'package.json');
      expect(existsSync(pkgPath)).toBe(true);
      expect(existsSync(join(rootDir, 'base-fe', '.git'))).toBe(false);

      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      };
      const allDeps = {
        ...pkg.dependencies,
        ...pkg.devDependencies,
      };

      expect(allDeps.next).toBeDefined();
      expect(allDeps.typescript).toBeDefined();
      expect(allDeps['lucide-react']).toBeDefined();
      expect(allDeps.tailwindcss).toMatch(/^(?:\^|~)?3\./);
      expect(allDeps.tailwindcss).not.toMatch(/^(?:\^|~)?4\./);

      const globalsCss = readFileSync(
        join(feRoot, 'src/app/globals.css'),
        'utf8',
      );
      expect(globalsCss).toContain('@tailwind base;');
      expect(globalsCss).not.toContain('@import "tailwindcss"');
    });

    it('physically contains both lucian-uxui/SKILL.md and ui-ux/SKILL.md inside base-fe', () => {
      const skillFiles = collectFiles(feRoot, (name) => name === 'SKILL.md');
      const hasLucian = skillFiles.some((p) =>
        p.endsWith(join('lucian-uxui', 'SKILL.md')),
      );
      const hasUiUx = skillFiles.some((p) =>
        p.endsWith(join('ui-ux', 'SKILL.md')),
      );
      expect(hasLucian).toBe(true);
      expect(hasUiUx).toBe(true);
    });
  });

  describe('R1/R2 Compatibility — BaseService + BaseController + AppValidationPipe + AllExceptionsFilter on ORM-free stub', () => {
    const pipe = validationPipe();
    const filter = new AppExceptionFilter();
    const normalUser: AuthUser = {
      id: 'u-1',
      email: 'user@example.com',
      role: Role.USER,
      sessionId: 's-1',
    };
    const adminUser: AuthUser = {
      id: 'a-1',
      email: 'admin@example.com',
      role: Role.ADMIN,
      sessionId: 's-2',
    };

    const widgetConfig: BaseControllerConfig<
      OrmFreeWidget,
      CreateWidgetDto,
      UpdateWidgetDto
    > = {
      entity: OrmFreeWidget,
      softDelete: true,
      dto: { create: CreateWidgetDto, update: UpdateWidgetDto },
      routes: { include: ['getOne', 'updateOne', 'deleteOne'] },
      access: {
        read: [Role.USER, Role.ADMIN],
        write: [Role.ADMIN],
        restore: [Role.ADMIN],
      },
      query: {
        filterable: ['name', 'category'],
        sortable: ['name', 'createdAt'],
      },
    };
    const WidgetController = BaseController(widgetConfig);
    const queryPipe = new RequestQueryPipe(widgetConfig);
    const selectPipe = new SelectQueryPipe(widgetConfig);

    it('runs full CRUD + softDelete + restore through BaseController/BaseService with an ORM-free repository stub', async () => {
      const repo = new InMemoryOrmFreeRepository();
      const service = new OrmFreeWidgetService(repo);
      const ctrl = new WidgetController(service) as unknown as {
        create(u: AuthUser, b: CreateWidgetDto): Promise<OrmFreeWidget>;
        getPage(
          u?: AuthUser,
          parsed?: ParsedQueryInput<OrmFreeWidget>,
        ): Promise<PageResult<OrmFreeWidget>>;
        getById(
          u: AuthUser | undefined,
          id: string,
          parsed?: ParsedSelectInput<OrmFreeWidget>,
        ): Promise<OrmFreeWidget>;
        updateById(
          u: AuthUser,
          id: string,
          b: UpdateWidgetDto,
        ): Promise<OrmFreeWidget>;
        deleteById(u: AuthUser, id: string): Promise<void>;
        restore(u: AuthUser, id: string): Promise<OrmFreeWidget>;
      };

      expect(repo.supportsSoftDelete).toBe(true);

      const validDto = (await pipe.transform(
        { name: 'Alpha', category: 'tools' },
        { type: 'body', metatype: CreateWidgetDto },
      )) as CreateWidgetDto;
      const created = await ctrl.create(adminUser, validDto);
      expect(created.id).toBeDefined();
      expect(created.name).toBe('Alpha');

      const page = await ctrl.getPage(
        normalUser,
        queryPipe.transform({ 'filter[category]': 'tools' }),
      );
      expect(page.total).toBe(1);
      expect(page.data[0]?.id).toBe(created.id);

      const updated = await ctrl.updateById(adminUser, created.id, {
        name: 'Alpha v2',
      });
      expect(updated.name).toBe('Alpha v2');

      await ctrl.deleteById(adminUser, created.id);
      await expect(
        ctrl.getById(
          normalUser,
          created.id,
          selectPipe.transform({ withDeleted: 'true' }),
        ),
      ).rejects.toMatchObject({ status: 404, code: 'RECORD_NOT_FOUND' });

      const softRead = await ctrl.getById(
        adminUser,
        created.id,
        selectPipe.transform({ withDeleted: 'true' }),
      );
      expect(softRead.deletedAt).toBeInstanceOf(Date);

      const restored = await ctrl.restore(adminUser, created.id);
      expect(restored.deletedAt).toBeNull();
      await expect(
        ctrl.getById(normalUser, created.id, selectPipe.transform(undefined)),
      ).resolves.toMatchObject({ id: created.id, name: 'Alpha v2' });

      await expect(
        service.transactional((tx) => Promise.resolve(tx), { txId: 'ext-1' }),
      ).resolves.toEqual({ txId: 'ext-1' });
    });

    it('maps AppValidationPipe errors and native DB driver errors into standard AllExceptionsFilter envelopes', async () => {
      let validationErr: unknown;
      try {
        await pipe.transform(
          { name: 'Ok', category: 'tools', role: Role.ADMIN },
          { type: 'body', metatype: CreateWidgetDto },
        );
      } catch (err) {
        validationErr = err;
      }
      expect(validationErr).toBeInstanceOf(AppError);

      const cases: Array<{
        err: unknown;
        status: number;
        code: string;
        field?: string;
      }> = [
        {
          err: validationErr,
          status: 400,
          code: 'VALIDATION_ERROR',
          field: 'role',
        },
        {
          err: Object.assign(new Error('dup'), {
            code: '23505',
            detail: 'Key (email)=(a@b.com) already exists.',
          }),
          status: 409,
          code: 'EMAIL_TAKEN',
          field: 'email',
        },
        {
          err: Object.assign(new Error('fk'), { code: '23503' }),
          status: 409,
          code: 'FOREIGN_KEY_VIOLATION',
        },
        {
          err: Object.assign(new Error('not null'), {
            code: '23502',
            column: 'name',
          }),
          status: 400,
          code: 'NOT_NULL_VIOLATION',
          field: 'name',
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
            ...(tc.field && { details: [{ field: tc.field }] }),
          },
        });
      }
    });
  });
});
