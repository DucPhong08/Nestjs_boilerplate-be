import { Entity, Enum, ManyToOne, Property, type Opt } from '@mikro-orm/core';
import { ConfigService } from '@nestjs/config';
import { Role } from '@/common/constants/role.constant';
import { BaseEntity } from '@/common/entity/base.entity';
import type { AppError } from '@/common/errors/app.error';
import type { IAuthUser } from '@/common/interfaces/auth-user.interface';
import { createValidationPipe } from '@/common/pipes/app-validation.pipe';
import {
  getConditionQueryMeta,
  OmitConditionDto,
  PartialDto,
  PickDto,
} from '@/infra/dto/dto-mapper';
import { parseQuery, type QueryParseConfig } from '@/infra/query/query-parser';
import { RedisCacheService } from '@/infra/cache/redis-cache.service';
import { redactSensitive } from '@/common/utils/redact';

@Entity()
class SampleDepartment extends BaseEntity {
  @Property({ length: 50 })
  name!: string;
}

@Entity()
class SampleCourse extends BaseEntity {
  @Property({ length: 12 })
  code!: string;

  @Property()
  credits!: number;

  @Property({ nullable: true, length: 100 })
  note?: string | null;

  @Property({ default: true })
  isActive: Opt<boolean> = true;

  @Enum({ items: () => Role, default: Role.USER })
  accessRole: Opt<Role> = Role.USER;

  @Property({ type: 'array', nullable: true })
  tags?: string[];

  @ManyToOne(() => SampleDepartment)
  dept!: SampleDepartment;

  @Property()
  ownerId!: string;

  @Property()
  internalSecret!: string;
}

class CreateCourseDto extends PickDto(SampleCourse, [
  'code',
  'credits',
  'note',
  'isActive',
  'accessRole',
  'dept',
] as const) {}

class UpdateCourseDto extends PartialDto(CreateCourseDto) {}

class CourseConditionDto extends OmitConditionDto(SampleCourse, [
  'internalSecret',
] as const) {}

describe('Base Hardening — PickDto/PartialDto, FK/Opt/Nullable, Audit Redaction & Cache', () => {
  const pipe = createValidationPipe();

  it('PickDto validate chặt cả T | null, Opt<boolean>, Opt<Role>, @ManyToOne FK và chặn Mass Assignment', async () => {
    const valid: unknown = await pipe.transform(
      { code: 'IT101', credits: 3, dept: 'dept-uuid-01' },
      { type: 'body', metatype: CreateCourseDto },
    );
    expect(valid).toMatchObject({
      code: 'IT101',
      credits: 3,
      dept: 'dept-uuid-01',
    });

    // T | null (design:type = Object): chặn số & chuỗi vượt length: 100
    await expect(
      pipe.transform(
        { code: 'IT101', credits: 3, dept: 'dept-1', note: 999999 },
        { type: 'body', metatype: CreateCourseDto },
      ),
    ).rejects.toMatchObject({ status: 400, code: 'VALIDATION_ERROR' });

    await expect(
      pipe.transform(
        {
          code: 'IT101',
          credits: 3,
          dept: 'dept-1',
          note: 'x'.repeat(101),
        },
        { type: 'body', metatype: CreateCourseDto },
      ),
    ).rejects.toMatchObject({ status: 400, code: 'VALIDATION_ERROR' });

    // Opt<boolean> & Opt<Role>: chặn kiểu sai / enum giả mạo
    await expect(
      pipe.transform(
        {
          code: 'IT101',
          credits: 3,
          dept: 'dept-1',
          isActive: 'not-a-boolean',
        },
        { type: 'body', metatype: CreateCourseDto },
      ),
    ).rejects.toMatchObject({ status: 400, code: 'VALIDATION_ERROR' });

    await expect(
      pipe.transform(
        {
          code: 'IT101',
          credits: 3,
          dept: 'dept-1',
          accessRole: 'SUPER_HACKER_ROLE',
        },
        { type: 'body', metatype: CreateCourseDto },
      ),
    ).rejects.toMatchObject({ status: 400, code: 'VALIDATION_ERROR' });

    // Cột ngoài danh sách PickDto (internalSecret) -> 400 FIELD_NOT_ALLOWED
    try {
      await pipe.transform(
        {
          code: 'IT101',
          credits: 3,
          dept: 'dept-1',
          internalSecret: 'hacked',
        },
        { type: 'body', metatype: CreateCourseDto },
      );
      throw new Error('Expected AppError');
    } catch (err) {
      const appErr = err as AppError;
      expect(appErr.status).toBe(400);
      expect(appErr.details?.[0]?.code).toBe('FIELD_NOT_ALLOWED');
    }
  });

  it('OmitConditionDto tự loại deletedAt & array, đồng thời mở lọc theo khóa ngoại @ManyToOne FK', () => {
    const meta = getConditionQueryMeta(CourseConditionDto);
    expect(meta?.filterable).toContain('dept');
    expect(meta?.filterable).not.toContain('deletedAt');
    expect(meta?.filterable).not.toContain('tags');
    expect(meta?.filterable).not.toContain('internalSecret');

    const parsed = parseQuery(
      { 'filter[dept]': 'dept-cntt-01' },
      { dto: { condition: CourseConditionDto } },
    );
    expect(parsed.where).toEqual({ dept: 'dept-cntt-01' });
  });

  it('PartialDto từ chối null trên cột NOT NULL (code: null -> 400) nhưng cho phép null trên cột nullable: true (note: null -> OK)', async () => {
    await expect(
      pipe.transform(
        { code: null },
        { type: 'body', metatype: UpdateCourseDto },
      ),
    ).rejects.toMatchObject({ status: 400, code: 'VALIDATION_ERROR' });

    const clearedNote: unknown = await pipe.transform(
      { note: null },
      { type: 'body', metatype: UpdateCourseDto },
    );
    expect(clearedNote).toMatchObject({ note: null });
  });

  it('redactSensitive che đệ quy password, pinCode, refreshToken trong cả object đơn lẫn mảng rows import', () => {
    const raw = {
      email: 'sv@qldt.edu.vn',
      password: 'PlainPassword123!',
      refreshToken: 'raw-token',
      rows: [{ email: 'a@b.com', password: 'RowPassword!', pinCode: '1234' }],
    };
    expect(redactSensitive(raw)).toEqual({
      email: 'sv@qldt.edu.vn',
      password: '[REDACTED]',
      refreshToken: '[REDACTED]',
      rows: [
        { email: 'a@b.com', password: '[REDACTED]', pinCode: '[REDACTED]' },
      ],
    });
    expect(raw.password).toBe('PlainPassword123!');
  });

  it('config.scope tự động gắn điều kiện phân quyền theo dòng (Row-level Scope) cho USER và mở toàn quyền cho ADMIN', () => {
    const scopedCfg: QueryParseConfig<SampleCourse> = {
      query: { filterable: ['code'] },
      scope: (user) =>
        user?.role === Role.ADMIN ? {} : { ownerId: user?.id ?? 'anonymous' },
    };

    const normalUser: IAuthUser = {
      id: 'lecturer-42',
      email: 'gv@qldt.edu.vn',
      role: Role.USER,
      sessionId: 's-1',
    };
    const adminUser: IAuthUser = {
      id: 'admin-1',
      email: 'admin@qldt.edu.vn',
      role: Role.ADMIN,
      sessionId: 's-2',
    };

    const userParsed = parseQuery(
      { 'filter[code]': 'IT101' },
      scopedCfg,
      normalUser,
    );
    expect(userParsed.where).toEqual({
      $and: [{ code: 'IT101' }, { ownerId: 'lecturer-42' }],
    });

    const adminParsed = parseQuery(
      { 'filter[code]': 'IT101' },
      scopedCfg,
      adminUser,
    );
    expect(adminParsed.where).toEqual({ code: 'IT101' });
  });

  it('RedisCacheService.remember gộp 20 request đồng thời (Single-Flight) thành đúng 1 lần gọi loader', async () => {
    const mockConfig = {
      getOrThrow: () => ({ ttl: 60, prefix: 'test' }),
    } as unknown as ConfigService;
    const cache = new RedisCacheService(mockConfig);

    let loaderCalls = 0;
    const loader = async () => {
      loaderCalls += 1;
      await new Promise((r) => setTimeout(r, 25));
      return { siteName: 'QLĐT' };
    };

    const results = await Promise.all(
      Array.from({ length: 20 }, () => cache.remember('general', loader)),
    );

    expect(loaderCalls).toBe(1);
    expect(results).toHaveLength(20);
    expect(results[0]).toEqual({ siteName: 'QLĐT' });
  });
});
