import { Role } from '@/common/constants';
import { BaseEntity } from '@/common/entity/base.entity';
import { AppError } from '@/common/errors/app.error';
import type { AuthUser } from '@/common/interfaces/auth-user';
import { BaseController } from '@/infra/controllers/base.controller';
import { Field } from '@/infra/dto/field.decorator';
import { parseQuery, type QueryParseConfig } from '@/infra/query/query.pipe';

class PlainTag extends BaseEntity {
  @Field()
  name!: string;
}

class SoftUser extends BaseEntity {
  @Field()
  email!: string;

  @Field()
  firstName!: string;

  @Field()
  role: Role = Role.USER;

  @Field({ type: 'boolean' })
  isActive = true;

  @Field({ type: 'number', nullable: true })
  age?: number;

  @Field({ hidden: true })
  password?: string;
}

class CreateTagDto {
  name!: string;
}

describe('BaseController Config & parseQuery (Pure Unit Specs)', () => {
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

  const userQueryCfg: QueryParseConfig<SoftUser> = {
    softDelete: true,
    access: {
      read: [Role.USER, Role.ADMIN],
      write: [Role.ADMIN],
      restore: [Role.ADMIN],
    },
    query: {
      filterable: ['email', 'role', 'isActive', 'age'],
      sortable: ['createdAt', 'email'],
      searchable: ['email', 'firstName'],
      defaultSort: { createdAt: 'desc' },
      maxLimit: 50,
    },
  };

  it('poka-yoke: BaseController ném lỗi ngay khi bật import.enabled: true nhưng thiếu dto.import', () => {
    expect(() =>
      BaseController({
        entity: PlainTag,
        dto: { create: CreateTagDto, update: CreateTagDto },
        import: { enabled: true },
      }),
    ).toThrow(/dto\.import/);
  });

  it('parse đúng cả cú pháp phẳng Express 5 (eq, in, between, null) lẫn sort + q + withTotal=false', () => {
    const parsed = parseQuery(
      {
        page: '2',
        limit: '25',
        sort: '-createdAt,email',
        'filter[role]': 'admin',
        'filter[isActive]': 'true',
        'filter[email][in]': 'a@x.com,b@x.com',
        'filter[age][between]': '18,60',
        'filter[age][null]': 'false',
        q: '100%_nguyen',
        withTotal: 'false',
      },
      userQueryCfg,
      adminUser,
    );

    expect(parsed.page).toBe(2);
    expect(parsed.limit).toBe(25);
    expect(parsed.withTotal).toBe(false);
    expect(parsed.sort).toEqual({
      createdAt: 'desc',
      email: 'asc',
      id: 'asc',
    });
    expect(parsed.where).toEqual({
      $and: [
        { role: 'admin' },
        { isActive: true },
        { email: { $in: ['a@x.com', 'b@x.com'] } },
        { age: { $gte: 18, $lte: 60 } },
        { age: { $ne: null } },
        {
          $or: [
            { email: { $ilike: '%100\\%\\_nguyen%' } },
            { firstName: { $ilike: '%100\\%\\_nguyen%' } },
          ],
        },
      ],
    });
  });

  it('chặn trường lọc ngoài allowlist (filter[password], filter[deletedAt]) với 400 QUERY_FIELD_NOT_ALLOWED kèm tên trường', () => {
    for (const badKey of ['filter[password]', 'filter[deletedAt]']) {
      try {
        parseQuery({ [badKey]: 'x' }, userQueryCfg, adminUser);
        throw new Error('Expected AppError');
      } catch (err) {
        expect(err).toBeInstanceOf(AppError);
        const appErr = err as AppError;
        expect(appErr.status).toBe(400);
        expect(appErr.code).toBe('QUERY_FIELD_NOT_ALLOWED');
        expect(appErr.details?.[0]?.field).toBe(
          badKey.slice('filter['.length, -1),
        );
      }
    }
  });

  const expectAppError = (
    fn: () => unknown,
    status: number,
    code: string,
  ): void => {
    try {
      fn();
      throw new Error('Expected AppError');
    } catch (err) {
      expect(err).toBeInstanceOf(AppError);
      expect(err).toMatchObject({ status, code });
    }
  };

  it('chặn toán tử lạ / NoSQL injection ($where, $regex) với 400 QUERY_OPERATOR_NOT_ALLOWED', () => {
    expectAppError(
      () => parseQuery({ 'filter[$where]': '1==1' }, userQueryCfg, adminUser),
      400,
      'QUERY_OPERATOR_NOT_ALLOWED',
    );

    expectAppError(
      () =>
        parseQuery({ 'filter[email][$regex]': '.*' }, userQueryCfg, adminUser),
      400,
      'QUERY_OPERATOR_NOT_ALLOWED',
    );
  });

  it('chặn trường sort ngoài allowlist với 400 QUERY_SORT_NOT_ALLOWED và chặn limit vượt maxLimit', () => {
    expectAppError(
      () => parseQuery({ sort: '-password' }, userQueryCfg, adminUser),
      400,
      'QUERY_SORT_NOT_ALLOWED',
    );

    expectAppError(
      () => parseQuery({ limit: '51' }, userQueryCfg, adminUser),
      400,
      'VALIDATION_ERROR',
    );
  });

  it('sửa E18: Role.USER gửi softDelete=true hoặc withDeleted=true bị bỏ qua (withDeleted=false); Role.ADMIN có quyền restore mới được bật', () => {
    const asUser = parseQuery({ softDelete: 'true' }, userQueryCfg, normalUser);
    expect(asUser.withDeleted).toBe(false);

    const asAdmin = parseQuery(
      { withDeleted: 'true' },
      userQueryCfg,
      adminUser,
    );
    expect(asAdmin.withDeleted).toBe(true);
  });

  it('hỗ trợ cả cú pháp ?condition={"role":"admin"} của QLĐT qua cùng một bộ lọc allowlist', () => {
    const parsed = parseQuery(
      { condition: JSON.stringify({ role: 'admin', age: { gte: 20 } }) },
      userQueryCfg,
      adminUser,
    );
    expect(parsed.where).toEqual({
      $and: [{ role: 'admin' }, { age: { $gte: 20 } }],
    });

    expectAppError(
      () =>
        parseQuery(
          { condition: JSON.stringify({ password: 'leak' }) },
          userQueryCfg,
          adminUser,
        ),
      400,
      'QUERY_FIELD_NOT_ALLOWED',
    );
  });
});
