import type { Type } from '@nestjs/common';
import type { FilterQuery } from '@mikro-orm/core';
import { Role } from '@/common/constants/role.constant';
import type { BaseEntity } from '@/common/entity/base.entity';
import { AppError } from '@/common/errors/app.error';
import type { IAuthUser } from '@/common/interfaces/auth-user.interface';
import { getConditionQueryMeta } from '@/infra/dto/dto-mapper';
import {
  ABSOLUTE_MAX_LIMIT,
  DEFAULT_LIMIT,
  DEFAULT_MAX_LIMIT,
  DEFAULT_PAGE,
  DEFAULT_SORT_FIELD,
  DEFAULT_SORT_ORDER,
  type SortOrder,
} from '@/infra/repositories/common/repository.types';

export interface AccessPolicy {
  read?: 'public' | readonly Role[];
  write?: readonly Role[];
  restore?: readonly Role[];
  import?: readonly Role[];
  export?: 'public' | readonly Role[];
}

export interface QueryPolicy<E> {
  filterable?: readonly (keyof E & string)[];
  sortable?: readonly (keyof E & string)[];
  searchable?: readonly (keyof E & string)[];
  defaultSort?: Partial<Record<keyof E & string, SortOrder>>;
  defaultLimit?: number;
  maxLimit?: number;
}

export interface QueryParseConfig<E extends BaseEntity> {
  softDelete?: boolean;
  dto?: { condition?: Type<unknown> };
  access?: AccessPolicy;
  query?: QueryPolicy<E>;
  scope?: (user?: IAuthUser) => FilterQuery<E>;
}

export interface ParsedQuery<E> {
  where: FilterQuery<E>;
  sort: Record<string, SortOrder>;
  page: number;
  limit: number;
  withTotal: boolean;
  withDeleted: boolean;
}

export const FILTER_OPS = [
  'eq',
  'ne',
  'gt',
  'gte',
  'lt',
  'lte',
  'in',
  'nin',
  'like',
  'ilike',
  'between',
  'null',
] as const;

export type FilterOp = (typeof FILTER_OPS)[number];

const OP_SET = new Set<string>(FILTER_OPS);
const UNSAFE_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const BRACKET_RE = /^filter\[([^\]]+)\](?:\[([^\]]+)\])?$/;

export function escapeLike(raw: string): string {
  return raw.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

function asText(raw: unknown, field: string): string {
  if (
    typeof raw === 'string' ||
    typeof raw === 'number' ||
    typeof raw === 'boolean'
  ) {
    return String(raw);
  }
  throw AppError.badRequest('VALIDATION_ERROR', [
    { field, code: 'INVALID_SCALAR', message: `${field} phải là giá trị đơn` },
  ]);
}

function asScalar(
  raw: unknown,
  field: string,
): string | number | boolean | null {
  if (raw === null || typeof raw === 'number' || typeof raw === 'boolean') {
    return raw;
  }
  const str = asText(raw, field);
  if (str === 'true') return true;
  if (str === 'false') return false;
  if (str === 'null') return null;
  if (/^-?\d+(\.\d+)?$/.test(str) && !/^0\d+/.test(str)) {
    const n = Number(str);
    if (Number.isSafeInteger(n) || !Number.isInteger(n)) return n;
  }
  return str;
}

function asBool(raw: unknown, field: string): boolean {
  if (raw === true || raw === 'true') return true;
  if (raw === false || raw === 'false') return false;
  throw AppError.badRequest('VALIDATION_ERROR', [
    { field, code: 'INVALID_BOOLEAN', message: `${field} phải là boolean` },
  ]);
}

function asInt(raw: unknown, field: string, min: number, max?: number): number {
  const n = Number(asText(raw, field).trim());
  if (!Number.isInteger(n) || n < min || (max !== undefined && n > max)) {
    const msg =
      max !== undefined
        ? `${field} phải trong khoảng ${min}..${max}`
        : `${field} >= ${min}`;
    throw AppError.badRequest('VALIDATION_ERROR', [
      { field, code: 'INVALID_RANGE', message: msg },
    ]);
  }
  return n;
}

function checkToken(token: string, field: string): void {
  if (!token || token.startsWith('$') || UNSAFE_KEYS.has(token)) {
    throw AppError.badRequest('QUERY_OPERATOR_NOT_ALLOWED', [
      {
        field,
        code: 'QUERY_OPERATOR_NOT_ALLOWED',
        message: 'QUERY_OPERATOR_NOT_ALLOWED',
      },
    ]);
  }
}

function buildClause(
  field: string,
  op: FilterOp,
  val: unknown,
): Record<string, unknown> {
  const asList = () =>
    Array.isArray(val)
      ? val.map((item) => asScalar(item, field))
      : asText(val, field)
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
          .map((s) => asScalar(s, field));

  switch (op) {
    case 'eq':
      return { [field]: asScalar(val, field) };
    case 'ne':
      return { [field]: { $ne: asScalar(val, field) } };
    case 'gt':
      return { [field]: { $gt: asScalar(val, field) } };
    case 'gte':
      return { [field]: { $gte: asScalar(val, field) } };
    case 'lt':
      return { [field]: { $lt: asScalar(val, field) } };
    case 'lte':
      return { [field]: { $lte: asScalar(val, field) } };
    case 'in':
      return { [field]: { $in: asList() } };
    case 'nin':
      return { [field]: { $nin: asList() } };
    case 'like':
      return { [field]: { $like: `%${escapeLike(asText(val, field))}%` } };
    case 'ilike':
      return { [field]: { $ilike: `%${escapeLike(asText(val, field))}%` } };
    case 'between': {
      const bounds = asList();
      if (bounds.length !== 2 || bounds[0] === null || bounds[1] === null) {
        throw AppError.badRequest('VALIDATION_ERROR', [
          {
            field,
            code: 'INVALID_RANGE',
            message: `${field} between cần đúng 2 mốc`,
          },
        ]);
      }
      return { [field]: { $gte: bounds[0], $lte: bounds[1] } };
    }
    case 'null':
      return { [field]: asBool(val, field) ? null : { $ne: null } };
  }
}

function parseSort<E extends BaseEntity>(
  rawSort: unknown,
  resource: QueryParseConfig<E>,
  derivedSortable?: readonly string[],
): Record<string, SortOrder> {
  const defaultSort: Record<string, SortOrder | undefined> = resource.query
    ?.defaultSort ?? {
    [DEFAULT_SORT_FIELD]: DEFAULT_SORT_ORDER,
  };
  const sortable = new Set<string>([
    'id',
    ...Object.keys(defaultSort),
    ...(resource.query?.sortable ?? derivedSortable ?? []),
  ]);
  const sort: Record<string, SortOrder> = {};

  if (typeof rawSort === 'string' && rawSort.trim()) {
    for (const part of rawSort.split(',')) {
      const token = part.trim();
      if (!token) continue;
      const desc = token.startsWith('-');
      const field = desc ? token.slice(1) : token;
      checkToken(field, field);
      if (!sortable.has(field)) {
        throw AppError.badRequest('QUERY_SORT_NOT_ALLOWED', [
          {
            field,
            code: 'QUERY_SORT_NOT_ALLOWED',
            message: 'QUERY_SORT_NOT_ALLOWED',
          },
        ]);
      }
      sort[field] = desc ? 'desc' : 'asc';
    }
  } else {
    for (const [field, dir] of Object.entries(defaultSort)) {
      if (dir === 'asc' || dir === 'desc') sort[field] = dir;
    }
  }

  sort.id ??= 'asc';
  return sort;
}

function parseNestedFilter(
  nested: Record<string, unknown>,
  pushClause: (field: string, op: string, val: unknown) => void,
): void {
  for (const [field, rawVal] of Object.entries(nested)) {
    if (rawVal === undefined) continue;
    checkToken(field, field);
    if (
      rawVal === null ||
      typeof rawVal !== 'object' ||
      Array.isArray(rawVal)
    ) {
      pushClause(field, 'eq', rawVal);
      continue;
    }
    for (const [op, opVal] of Object.entries(
      rawVal as Record<string, unknown>,
    )) {
      if (opVal !== undefined) pushClause(field, op, opVal);
    }
  }
}

function toConditionObject(rawObj: unknown): Record<string, unknown> {
  let parsed: unknown = rawObj;
  if (typeof rawObj === 'string') {
    try {
      parsed = JSON.parse(rawObj) as unknown;
    } catch {
      throw AppError.badRequest('VALIDATION_ERROR', [
        { field: 'condition', code: 'INVALID_JSON', message: 'INVALID_JSON' },
      ]);
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw AppError.badRequest('VALIDATION_ERROR', [
      { field: 'condition', code: 'INVALID_OBJECT', message: 'INVALID_OBJECT' },
    ]);
  }
  return parsed as Record<string, unknown>;
}

function parseFilterClauses(
  query: Record<string, unknown>,
  filterable: ReadonlySet<string>,
  searchable: readonly string[],
): Record<string, unknown>[] {
  const clauses: Record<string, unknown>[] = [];

  const pushClause = (field: string, opRaw: string, val: unknown): void => {
    checkToken(field, field);
    checkToken(opRaw, field);
    if (!OP_SET.has(opRaw)) {
      throw AppError.badRequest('QUERY_OPERATOR_NOT_ALLOWED', [
        {
          field,
          code: 'QUERY_OPERATOR_NOT_ALLOWED',
          message: 'QUERY_OPERATOR_NOT_ALLOWED',
        },
      ]);
    }
    if (!filterable.has(field)) {
      throw AppError.badRequest('QUERY_FIELD_NOT_ALLOWED', [
        {
          field,
          code: 'QUERY_FIELD_NOT_ALLOWED',
          message: 'QUERY_FIELD_NOT_ALLOWED',
        },
      ]);
    }
    clauses.push(buildClause(field, opRaw as FilterOp, val));
  };

  for (const [key, val] of Object.entries(query)) {
    if (val === undefined) continue;
    const match = BRACKET_RE.exec(key);
    if (match) pushClause(match[1] ?? '', match[2] ?? 'eq', val);
  }

  for (const rawObj of [query.filter, query.condition]) {
    if (rawObj !== undefined) {
      parseNestedFilter(toConditionObject(rawObj), pushClause);
    }
  }

  if (typeof query.q === 'string' && query.q.trim()) {
    if (!searchable.length) {
      throw AppError.badRequest('QUERY_SEARCH_NOT_ALLOWED', [
        {
          field: 'q',
          code: 'QUERY_SEARCH_NOT_ALLOWED',
          message: 'QUERY_SEARCH_NOT_ALLOWED',
        },
      ]);
    }
    const pattern = `%${escapeLike(query.q.trim())}%`;
    clauses.push({
      $or: searchable.map((f) => ({ [f]: { $ilike: pattern } })),
    });
  }

  return clauses;
}

export function parseQuery<E extends BaseEntity>(
  rawQuery: Record<string, unknown> | undefined,
  resource: QueryParseConfig<E>,
  user?: IAuthUser,
): ParsedQuery<E> {
  const query = rawQuery ?? {};
  const cfg = resource.query;
  const conditionMeta = getConditionQueryMeta(resource.dto?.condition);
  const filterableList = cfg?.filterable ?? conditionMeta?.filterable ?? [];
  const sortableList = cfg?.sortable ?? conditionMeta?.sortable;
  const searchableList = cfg?.searchable ?? conditionMeta?.searchable;
  const maxLimit = Math.min(
    cfg?.maxLimit ?? DEFAULT_MAX_LIMIT,
    ABSOLUTE_MAX_LIMIT,
  );
  const defaultLimit = Math.min(cfg?.defaultLimit ?? DEFAULT_LIMIT, maxLimit);

  const page =
    query.page !== undefined ? asInt(query.page, 'page', 1) : DEFAULT_PAGE;
  const limit =
    query.limit !== undefined
      ? asInt(query.limit, 'limit', 1, maxLimit)
      : defaultLimit;
  const withTotal =
    query.withTotal !== undefined ? asBool(query.withTotal, 'withTotal') : true;

  const wantDeleted =
    (query.withDeleted !== undefined &&
      asBool(query.withDeleted, 'withDeleted')) ||
    (query.softDelete !== undefined && asBool(query.softDelete, 'softDelete'));
  const restoreRoles =
    resource.access?.restore ?? (resource.softDelete ? [Role.ADMIN] : []);
  const withDeleted = Boolean(
    wantDeleted &&
    resource.softDelete &&
    user &&
    restoreRoles.includes(user.role),
  );

  const clauses = parseFilterClauses(
    query,
    new Set<string>(filterableList),
    searchableList ?? [],
  );

  if (resource.scope) {
    const scoped = resource.scope(user) as Record<string, unknown>;
    if (Object.keys(scoped).length > 0) clauses.push(scoped);
  }

  const where = (
    clauses.length === 0
      ? {}
      : clauses.length === 1
        ? clauses[0]
        : { $and: clauses }
  ) as FilterQuery<E>;

  return {
    where,
    sort: parseSort(query.sort, resource, sortableList),
    page,
    limit,
    withTotal,
    withDeleted,
  };
}
