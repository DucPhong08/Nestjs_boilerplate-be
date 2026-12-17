import { PassThrough } from 'node:stream';
import type { ArgumentsHost } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import * as exceljs from 'exceljs';
import { Role } from '@/common/constants';
import { BaseEntity } from '@/common/entity/base.entity';
import { AppError } from '@/common/errors/app.error';
import { AppExceptionFilter } from '@/common/filters/exception.filter';
import { validationPipe } from '@/common/pipes/validation.pipe';
import { chunk, mapLimit } from '@/common/utils';
import { Field } from '@/infra/dto/field.decorator';
import { PickDto } from '@/infra/dto/mapper';
import { writeWorkbook, type ResolvedColumn } from '@/infra/excel/workbook';
import { validateRows } from '@/infra/exchange/row-validator';
import { applyScope, parseQueryInput } from '@/infra/query/query.pipe';
import {
  fieldSig,
  groupByKeys,
  toQmarkSql,
} from '@/infra/repositories/common/helpers';
import { toEntity } from '@/infra/repositories/common/to-entity';
import {
  CreateUserDto,
  UpdateProfileDto,
  UpdateUserDto,
} from '@/modules/users/dto/user.dto';
import type { UserRepository } from '@/modules/users/repositories/user.repository';
import { UserService } from '@/modules/users/services/user.service';

class EdgeEntity extends BaseEntity {
  @Field({ length: 120 })
  email!: string;

  @Field({ type: 'integer', optional: true })
  score?: number;

  @Field({ type: 'boolean', default: true })
  active!: boolean;

  @Field({ hidden: true, nullable: true })
  secretHash?: string | null;
}

const EdgeCreateDto = PickDto(EdgeEntity, ['email', 'score', 'active']);

describe('Clean Linear Refactor — Edge Cases & Architectural Boundaries', () => {
  describe('1. validateRows linear cell parser & date/boolean/enum boundaries', () => {
    const cols: ResolvedColumn[] = [
      {
        field: 'email',
        label: 'Email',
        type: 'email',
        required: true,
        key: true,
        order: 1,
        width: 24,
      },
      {
        field: 'score',
        label: 'Điểm',
        type: 'number',
        required: false,
        order: 2,
        width: 14,
      },
      {
        field: 'active',
        label: 'Kích hoạt',
        type: 'boolean',
        required: true,
        order: 3,
        width: 14,
      },
      {
        field: 'joinedAt',
        label: 'Ngày vào',
        type: 'date',
        required: false,
        order: 4,
        width: 18,
      },
      {
        field: 'level',
        label: 'Cấp độ',
        type: 'enum',
        enumLabels: { junior: 'Mới vào', senior: 'Chuyên gia' },
        required: false,
        order: 5,
        width: 18,
      },
    ];
    const keyCols = cols.filter((c) => c.key);

    it('xử lý đúng ngày nhuận 29/02/2024, từ chối 29/02/2025, số serial Excel <= 1 và Date(NaN)', () => {
      const res = validateRows(
        [
          {
            rowNumber: 2,
            raw: {
              email: '  USER@Example.COM ',
              score: '1,250.5',
              active: 'Có',
              joinedAt: '29/02/2024',
              level: 'Chuyên gia',
            },
          },
          {
            rowNumber: 3,
            raw: {
              email: 'bad-leap@example.com',
              active: 'Không',
              joinedAt: '29/02/2025',
            },
          },
          {
            rowNumber: 4,
            raw: {
              email: 'bad-serial@example.com',
              active: true,
              joinedAt: 0,
            },
          },
          {
            rowNumber: 5,
            raw: {
              email: 'nan-date@example.com',
              active: '0',
              joinedAt: new Date('invalid'),
            },
          },
          {
            rowNumber: 6,
            raw: {
              email: 'iso-bad-leap@example.com',
              active: '1',
              joinedAt: '2025-02-29',
            },
          },
          {
            rowNumber: 7,
            raw: {
              email: 'iso-bad-day@example.com',
              active: '1',
              joinedAt: '2024-02-31',
            },
          },
          {
            rowNumber: 8,
            raw: {
              email: 'num-str@example.com',
              active: '1',
              joinedAt: '0',
            },
          },
          {
            rowNumber: 9,
            raw: {
              email: 'iso-leap@example.com',
              active: '1',
              joinedAt: '2024-02-29T08:30:00.000Z',
            },
          },
        ],
        cols,
        keyCols,
      );

      expect(res[0]).toMatchObject({
        status: 'VALID',
        data: {
          email: 'user@example.com',
          score: 1250.5,
          active: true,
          joinedAt: new Date(Date.UTC(2024, 1, 29)),
          level: 'senior',
        },
      });
      for (const badIdx of [1, 2, 3, 4, 5, 6]) {
        expect(res[badIdx]).toMatchObject({
          status: 'INVALID',
          errors: [
            expect.objectContaining({
              field: 'joinedAt',
              code: 'INVALID_DATE',
            }),
          ],
        });
      }
      expect(res[7]).toMatchObject({
        status: 'VALID',
        data: {
          email: 'iso-leap@example.com',
          joinedAt: new Date('2024-02-29T08:30:00.000Z'),
        },
      });
    });

    it('phát hiện trùng khóa trong file, chuỗi rỗng trên cột bắt buộc và áp dụng PickDto validator', () => {
      const res = validateRows(
        [
          { rowNumber: 2, raw: { email: 'dup@example.com', active: '1' } },
          { rowNumber: 3, raw: { email: 'DUP@example.com', active: 'co' } },
          { rowNumber: 4, raw: { email: '   ', active: 'maybe' } },
        ],
        cols,
        keyCols,
        EdgeCreateDto,
      );

      expect(res[0]?.status).toBe('VALID');
      expect(res[1]).toMatchObject({
        status: 'DUPLICATE_IN_FILE',
        errors: [expect.objectContaining({ code: 'DUPLICATE_IN_FILE' })],
      });
      expect(res[2]).toMatchObject({
        status: 'INVALID',
        errors: [
          expect.objectContaining({ field: 'email', code: 'REQUIRED' }),
          expect.objectContaining({ field: 'active', code: 'INVALID_BOOLEAN' }),
        ],
      });
    });
  });

  describe('2. toQmarkSql linear SQL scanner edge cases', () => {
    it('bỏ qua $n bên trong nháy đơn, E-escape, nháy kép, dollar-quote và comment', () => {
      const sql = [
        `SELECT "$1_col", 'a''$1b', E'it\\'s $1 \\?', $$body $1$$, $tag$x $2$tag$`,
        `-- comment $1`,
        `/* block $2 */ FROM items WHERE code = $2 AND flag = ? AND id = $1`,
      ].join('\n');

      const out = toQmarkSql(sql, ['id-1', 'code-2']);
      expect(out.params).toEqual(['code-2', 'id-1']);
      expect(out.sql).toContain(`"$1_col"`);
      expect(out.sql).toContain(`'a''$1b'`);
      expect(out.sql).toContain(`E'it\\'s $1 \\?'`);
      expect(out.sql).toContain(`$$body $1$$`);
      expect(out.sql).toContain(`$tag$x $2$tag$`);
      expect(out.sql).toContain(`WHERE code = ? AND flag = \\? AND id = ?`);
    });

    it('ném AppError VALIDATION_ERROR khi chỉ số $n vượt quá mảng params', () => {
      expect(() =>
        toQmarkSql('SELECT * FROM t WHERE id = $2', ['only-one']),
      ).toThrow(AppError);
    });
  });

  describe('3. parseQueryInput, applyScope & toEntity scalar plan', () => {
    const resource = {
      entity: EdgeEntity,
      query: { filterable: ['email', 'score', 'active'] as const },
      scope: () => ({ active: true }),
    };

    it('chặn JSON lỗi, object rỗng, between thiếu mốc và key độc hại', () => {
      expect(() => parseQueryInput({ condition: '{broken' }, resource)).toThrow(
        AppError,
      );
      expect(() =>
        parseQueryInput({ filter: { score: {} } }, resource),
      ).toThrow(AppError);
      expect(() =>
        parseQueryInput({ filter: { score: { eq: undefined } } }, resource),
      ).toThrow(AppError);
      expect(() =>
        parseQueryInput({ 'filter[score][between]': '10' }, resource),
      ).toThrow(AppError);
      expect(() =>
        parseQueryInput({ filter: { $where: '1=1' } }, resource),
      ).toThrow(AppError);

      const parsed = parseQueryInput(
        { 'filter[score][between]': '10,20' },
        resource,
      );
      const scoped = applyScope(parsed, resource);
      expect(scoped.where).toEqual({
        $and: [{ score: { $gte: 10, $lte: 20 } }, { active: true }],
      });
    });

    it('toEntity ép kiểu scalar và ẩn trường hidden khỏi JSON/Object.keys', () => {
      const entity = toEntity(
        {
          id: 'u-1',
          email: 'a@b.com',
          score: '42',
          active: 't',
          secret_hash: 'top-secret',
        },
        EdgeEntity,
      );
      expect(entity.score).toBe(42);
      expect(entity.active).toBe(true);
      expect(Object.keys(entity)).not.toContain('secretHash');
      expect(JSON.stringify(entity)).not.toContain('top-secret');
    });
  });

  describe('4. AppExceptionFilter circular cause safety & UserService.updateArgs guard', () => {
    it('không treo vòng lặp khi lỗi có cause trỏ vòng tròn', () => {
      const filter = new AppExceptionFilter();
      const circular = new Error('boom') as Error & {
        code?: string;
        constraint?: string;
        cause?: unknown;
      };
      circular.code = '23505';
      circular.constraint = 'users_email_unique';
      circular.cause = circular;

      const statusMock = jest.fn().mockReturnThis();
      const jsonMock = jest.fn();
      const host = {
        getType: () => 'http',
        switchToHttp: () => ({
          getResponse: () => ({
            headersSent: false,
            status: statusMock,
            json: jsonMock,
          }),
          getRequest: () => ({ method: 'POST', url: '/users' }),
        }),
      } as unknown as ArgumentsHost;

      filter.catch(circular, host);
      expect(statusMock).toHaveBeenCalledWith(409);
      const body = (jsonMock.mock.calls[0] as [Record<string, unknown>])[0];
      expect(body.success).toBe(false);
      expect(body.error).toMatchObject({
        code: 'EMAIL_TAKEN',
        details: [{ field: 'email', code: 'EMAIL_TAKEN' }],
      });
    });

    it('UserService chặn non-admin đổi isActive và khóa phạm vi an toàn khi admin đổi isActive', async () => {
      const updateById = jest.fn().mockResolvedValue({ id: 'u-target' });
      const repo = { updateById } as unknown as UserRepository;
      const config = {
        get: () => ({ bcryptRounds: 4 }),
      } as unknown as ConfigService;
      const service = new UserService(repo, config);

      await expect(
        service.updateById(
          'u-target',
          { isActive: false },
          {
            user: {
              id: 'u-normal',
              email: 'u@test.com',
              role: Role.USER,
              sessionId: 's-1',
            },
          },
        ),
      ).rejects.toMatchObject({ status: 403 });

      await service.updateById(
        'u-target',
        { isActive: false, email: '  NEXT@Example.com ' },
        {
          user: {
            id: 'admin-1',
            email: 'admin@test.com',
            role: Role.ADMIN,
            sessionId: 's-2',
          },
        },
      );

      const callArgs = updateById.mock.calls[0] as [
        string,
        Record<string, unknown>,
        { scope?: Record<string, unknown> },
      ];
      expect(callArgs[0]).toBe('u-target');
      expect(callArgs[1]).toEqual({
        isActive: false,
        email: 'next@example.com',
      });
      expect(callArgs[2]?.scope).toEqual({
        role: Role.USER,
        id: { $ne: 'admin-1' },
      });
    });

    it('validationPipe chấp nhận avatar Nano Banana /images/..., https://, null nhưng chặn javascript: và path traversal', async () => {
      const pipe = validationPipe();
      const validCreate: unknown = await pipe.transform(
        {
          email: 'studio@example.com',
          firstName: 'Thảo',
          lastName: 'Nguyễn',
          password: 'Password123!',
          avatar: '/images/avatars/avatar-1.webp',
        },
        { type: 'body', metatype: CreateUserDto },
      );
      expect(validCreate).toMatchObject({
        avatar: '/images/avatars/avatar-1.webp',
      });

      const clearUpdate: UpdateUserDto = { avatar: null };
      const cleared: unknown = await pipe.transform(clearUpdate, {
        type: 'body',
        metatype: UpdateUserDto,
      });
      expect(cleared).toMatchObject({ avatar: null });

      const clearProfile: UpdateProfileDto = { avatar: null };
      const clearedProfile: unknown = await pipe.transform(clearProfile, {
        type: 'body',
        metatype: UpdateProfileDto,
      });
      expect(clearedProfile).toMatchObject({ avatar: null });

      for (const unsafe of [
        'javascript:alert(1)',
        'data:text/html,<script>alert(1)</script>',
        '/images/../etc/passwd',
        '/images//evil.webp',
      ]) {
        await expect(
          pipe.transform(
            { avatar: unsafe },
            { type: 'body', metatype: UpdateUserDto },
          ),
        ).rejects.toMatchObject({ status: 400, code: 'VALIDATION_ERROR' });
      }
    });

    it('writeWorkbook định dạng đúng boolean, enum, date hợp lệ/lỗi và chặn Excel formula injection', async () => {
      const exportCols: ResolvedColumn[] = [
        { field: 'name', label: 'Tên', type: 'string', order: 1, width: 20 },
        {
          field: 'active',
          label: 'Hoạt động',
          type: 'boolean',
          order: 2,
          width: 14,
        },
        {
          field: 'role',
          label: 'Vai trò',
          type: 'enum',
          enumLabels: { admin: 'Quản trị', evil: '=CMD()' },
          order: 3,
          width: 16,
        },
        {
          field: 'createdAt',
          label: 'Ngày tạo',
          type: 'date',
          format: 'dd/MM/yyyy HH:mm',
          order: 4,
          width: 20,
        },
      ];
      const chunks: Buffer[] = [];
      const stream = new PassThrough();
      stream.on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)));

      async function* rows() {
        await Promise.resolve();
        yield [
          {
            name: '=SUM(A1:A2)',
            active: true,
            role: 'evil',
            createdAt: new Date('2026-12-16T08:05:00.000Z'),
          },
          {
            name: null,
            active: false,
            role: 'admin',
            createdAt: 'not-a-date',
          },
        ];
      }

      await writeWorkbook(stream, exportCols, rows());
      const wb = new exceljs.Workbook();
      await wb.xlsx.load(
        Buffer.concat(chunks) as unknown as Parameters<typeof wb.xlsx.load>[0],
      );
      const sheet = wb.getWorksheet('Dữ liệu');
      expect([1, 2, 3, 4].map((i) => sheet?.getRow(2).getCell(i).text)).toEqual(
        ["'=SUM(A1:A2)", 'Có', "'=CMD()", '16/12/2026 08:05'],
      );
      expect([1, 2, 3, 4].map((i) => sheet?.getRow(3).getCell(i).text)).toEqual(
        ['', 'Không', 'Quản trị', ''],
      );
    });
  });

  describe('7. chunk, mapLimit (sliding-window pLimit) & fieldSig', () => {
    it('chunk cắt mảng theo kích thước lô, xử lý mảng rỗng và kẹp size <= 0 về 1', () => {
      expect(chunk([], 3)).toEqual([]);
      expect(chunk([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
      expect(chunk(['a', 'b'], 0)).toEqual([['a'], ['b']]);
    });

    it('mapLimit giữ nguyên thứ tự đầu vào, không vượt quá giới hạn đồng thời và chuyển tiếp lỗi', async () => {
      expect(await mapLimit([], 4, (x: number) => Promise.resolve(x))).toEqual(
        [],
      );

      let active = 0;
      let maxActive = 0;
      const delays = [30, 5, 20, 2, 15, 1, 10];
      const out = await mapLimit(delays, 3, async (ms, idx) => {
        active++;
        if (active > maxActive) maxActive = active;
        await new Promise((r) => setTimeout(r, ms));
        active--;
        return `${idx}:${ms}`;
      });

      expect(maxActive).toBeLessThanOrEqual(3);
      expect(maxActive).toBeGreaterThanOrEqual(2);
      expect(out).toEqual([
        '0:30',
        '1:5',
        '2:20',
        '3:2',
        '4:15',
        '5:1',
        '6:10',
      ]);

      await expect(
        mapLimit([1, 2, 3], 2, (n) =>
          n === 2
            ? Promise.reject(new Error('boom-2'))
            : Promise.resolve(n * 10),
        ),
      ).rejects.toThrow('boom-2');
    });

    it('fieldSig và groupByKeys (Map.groupBy) gom đúng nhóm khóa và bảo toàn thứ tự xuất hiện', () => {
      expect(fieldSig({ b: 2, a: 1, c: undefined })).toBe(
        fieldSig({ a: 9, b: 0 }),
      );
      expect(fieldSig({ a: null })).not.toBe(fieldSig({ a: undefined }));

      const r1 = { b: 1, a: 2 };
      const r2 = { a: 3 };
      const r3 = { a: 4, b: 5, c: undefined };
      expect(groupByKeys([r1, r2, r3])).toEqual([[r1, r3], [r2]]);
    });
  });
});
