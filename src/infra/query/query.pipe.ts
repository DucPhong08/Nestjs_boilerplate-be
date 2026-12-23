import { Injectable, type PipeTransform, type Type } from '@nestjs/common';
import { Role } from '@/common/constants';
import type { BaseRecord } from '@/common/entity/base.entity';
import { AppError } from '@/common/errors/app.error';
import type { AuthUser } from '@/common/interfaces/auth-user';
import { isPlainObject } from '@/common/utils';
import { getEntityProps, getSourceEntity } from '@/infra/dto/field.decorator';
import {
  conditionMeta,
  fieldKinds,
  type PropScalarKind,
} from '@/infra/dto/mapper';
import { requireScope, withScope } from '@/infra/repositories/common/helpers';
import {
  ABSOLUTE_MAX_LIMIT,
  DEFAULT_LIMIT,
  DEFAULT_MAX_LIMIT,
  DEFAULT_PAGE,
  DEFAULT_SORT_FIELD,
  DEFAULT_SORT_ORDER,
  type QueryOptions,
  type SortOrder,
  type WhereFilter,
} from '@/infra/repositories/common/repository';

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
  searchWords?: boolean;
  maxFilterValues?: number;
  selectable?: readonly (keyof E & string)[];
  defaultSort?: Partial<Record<keyof E & string, SortOrder>>;
  defaultLimit?: number;
  maxLimit?: number;
  /** Khóa tie-breaker khi sort; đặt null để tắt tự chèn cột khóa chính. */
  idField?: (keyof E & string) | null;
}

/**
 * Giới hạn bản ghi theo người dùng. Trả 'all' khi người dùng được xem tất cả;
 * điều kiện rỗng hoặc có giá trị undefined bị từ chối bằng lỗi 403.
 */
export type ScopeFn<E extends object> = (
  user?: AuthUser,
) => WhereFilter<E> | 'all';

export interface QueryParseConfig<E extends BaseRecord> {
  entity?: Type<E>;
  softDelete?: boolean;
  dto?: { condition?: Type<unknown> };
  access?: AccessPolicy;
  query?: QueryPolicy<E>;
  scope?: ScopeFn<E>;
}

export interface ParsedQuery<E extends object> {
  where: WhereFilter<E>;
  sort: Record<string, SortOrder>;
  select?: (keyof E & string)[];
  page: number;
  limit: number;
  withTotal: boolean;
  withDeleted: boolean;
}

export interface ParsedQueryInput<E extends object> extends Omit<
  ParsedQuery<E>,
  'withDeleted'
> {
  hasExplicitSort: boolean;
  wantsDeleted: boolean;
}

export interface ParsedSelectInput<E extends object> {
  select?: (keyof E & string)[];
  wantsDeleted: boolean;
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
  'isNull',
] as const;

export type FilterOp = (typeof FILTER_OPS)[number];

const OP_SET = new Set<string>(FILTER_OPS);
const UNSAFE_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const BRACKET_RE = /^filter\[([^\]]+)\](?:\[([^\]]+)\])?$/;

function escapeLike(raw: string): string {
  return raw.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

export function scopeClause<E extends object>(
  scopeFn: ScopeFn<E> | undefined,
  user?: AuthUser,
): WhereFilter<E> | undefined {
  const scope = scopeFn ? scopeFn(user) : 'all';
  if (scope === 'all') return undefined;
  requireScope(scope);
  return scope;
}

// badQuery trả mã QUERY_* ở cấp trên (FE map theo mã); badField trả VALIDATION_ERROR kèm details từng trường.
function badQuery(code: string, field: string): never {
  throw AppError.badRequest(code, [{ field, code, message: code }]);
}

function badField(
  field: string,
  code: string,
  message = code,
  args?: Record<string, unknown>,
): never {
  throw AppError.badRequest('VALIDATION_ERROR', [
    { field, code, message, ...(args && { args }) },
  ]);
}

function asText(raw: unknown, field: string): string {
  if (
    typeof raw === 'string' ||
    typeof raw === 'number' ||
    typeof raw === 'boolean'
  ) {
    return String(raw);
  }
  badField(field, 'INVALID_SCALAR');
}

function asBool(raw: unknown, field: string): boolean {
  if (raw === true || raw === 'true') return true;
  if (raw === false || raw === 'false') return false;
  badField(field, 'INVALID_BOOLEAN');
}

function asScalar(
  raw: unknown,
  field: string,
  fieldKind?: PropScalarKind,
): string | number | boolean | null {
  if (raw === null || typeof raw === 'number' || typeof raw === 'boolean') {
    return raw;
  }
  const str = asText(raw, field);
  if (str === 'null') return null;
  if (fieldKind === 'string' || fieldKind === 'fk') return str;
  if (fieldKind === 'boolean') return asBool(str, field);
  if (fieldKind === 'number') {
    const trimmed = str.trim();
    const n = Number(trimmed);
    if (!trimmed || !Number.isFinite(n)) {
      badField(field, 'INVALID_NUMBER');
    }
    return n;
  }
  if (str === 'true') return true;
  if (str === 'false') return false;
  if (/^-?\d+(\.\d+)?$/.test(str)) {
    const n = Number(str);
    const safe = !Number.isInteger(n) || Number.isSafeInteger(n);
    if (Number.isFinite(n) && String(n) === str && safe) return n;
  }
  return str;
}

function asInt(raw: unknown, field: string, min: number, max?: number): number {
  const n = Number(asText(raw, field).trim());
  if (!Number.isInteger(n) || n < min || (max !== undefined && n > max)) {
    if (max === undefined) {
      badField(field, 'INVALID_RANGE', `${field} >= ${min}`);
    }
    badField(field, 'INVALID_RANGE', 'QUERY_VALUE_RANGE', { field, min, max });
  }
  return n;
}

function checkToken(token: string, field: string): void {
  if (!token || token.startsWith('$') || UNSAFE_KEYS.has(token)) {
    badQuery('QUERY_OPERATOR_NOT_ALLOWED', field);
  }
}

function splitValues(
  val: unknown,
  field: string,
  fieldKind?: PropScalarKind,
  maxValues?: number,
): (string | number | boolean | null)[] {
  const raw = Array.isArray(val)
    ? val
    : asText(val, field)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
  if (maxValues && raw.length > maxValues) {
    badField(field, 'TOO_MANY_VALUES', 'TOO_MANY_VALUES', { max: maxValues });
  }
  return raw.map((item) => asScalar(item, field, fieldKind));
}

const MAX_SEARCH_LENGTH = 200;
const MAX_SEARCH_WORDS = 12;

interface FilterClauseCtx {
  filterable: ReadonlySet<string>;
  kinds: Readonly<Record<string, PropScalarKind>>;
  maxFilterValues?: number;
}

function toClause(
  field: string,
  opRaw: string,
  val: unknown,
  ctx: FilterClauseCtx,
): Record<string, unknown> {
  checkToken(field, field);
  checkToken(opRaw, field);
  if (!OP_SET.has(opRaw)) badQuery('QUERY_OPERATOR_NOT_ALLOWED', field);
  if (!ctx.filterable.has(field)) badQuery('QUERY_FIELD_NOT_ALLOWED', field);

  const op = opRaw as FilterOp;
  const fieldKind = ctx.kinds[field];
  switch (op) {
    case 'eq':
      return { [field]: asScalar(val, field, fieldKind) };
    case 'null':
    case 'isNull':
      return { [field]: asBool(val, field) ? null : { $ne: null } };
    case 'like':
    case 'ilike':
      if (fieldKind && fieldKind !== 'string' && fieldKind !== 'enum') {
        badQuery('QUERY_OPERATOR_NOT_ALLOWED', field);
      }
      return {
        [field]: { [`$${op}`]: `%${escapeLike(asText(val, field))}%` },
      };
    case 'in':
    case 'nin':
      return {
        [field]: {
          [`$${op}`]: splitValues(val, field, fieldKind, ctx.maxFilterValues),
        },
      };
    case 'between': {
      const bounds = splitValues(val, field, fieldKind);
      if (bounds.length !== 2 || bounds[0] === null || bounds[1] === null) {
        badField(field, 'INVALID_RANGE', `${field} between cần đúng 2 mốc`);
      }
      return { [field]: { $gte: bounds[0], $lte: bounds[1] } };
    }
    default:
      return { [field]: { [`$${op}`]: asScalar(val, field, fieldKind) } };
  }
}

function searchClauses(
  keyword: unknown,
  policy: QueryPolicy<Record<string, unknown>>,
): Record<string, unknown>[] {
  if (keyword !== undefined && typeof keyword !== 'string') {
    badField('q', 'INVALID_SCALAR');
  }
  const search = keyword?.trim();
  if (!search) return [];

  const { searchable = [], searchWords } = policy;
  if (!searchable.length) badQuery('QUERY_SEARCH_NOT_ALLOWED', 'q');
  if (searchWords && search.length > MAX_SEARCH_LENGTH) {
    badField('q', 'TOO_LONG', 'TOO_LONG', { max: MAX_SEARCH_LENGTH });
  }
  const words = searchWords ? [...new Set(search.split(/\s+/))] : [search];
  if (words.length > MAX_SEARCH_WORDS) {
    badField('q', 'TOO_MANY_WORDS', 'TOO_MANY_WORDS', {
      max: MAX_SEARCH_WORDS,
    });
  }
  return words.map((word) => {
    const pattern = `%${escapeLike(word)}%`;
    return { $or: searchable.map((f) => ({ [f]: { $ilike: pattern } })) };
  });
}

function parseFilterClauses(
  query: Record<string, unknown>,
  filterable: ReadonlySet<string>,
  kinds: Readonly<Record<string, PropScalarKind>>,
  policy: QueryPolicy<Record<string, unknown>>,
): Record<string, unknown>[] {
  const ctx: FilterClauseCtx = {
    filterable,
    kinds,
    maxFilterValues: policy.maxFilterValues,
  };
  const clauses: Record<string, unknown>[] = [];

  for (const [key, val] of Object.entries(query)) {
    if (val === undefined || !key.startsWith('filter[')) continue;
    const match = BRACKET_RE.exec(key);
    if (!match) badField('filter', 'INVALID_FIELD');
    clauses.push(toClause(match[1] ?? '', match[2] ?? 'eq', val, ctx));
  }
  for (const rawObj of [query.filter, query.condition]) {
    if (rawObj === undefined) continue;
    let parsed: unknown = rawObj;
    if (typeof rawObj === 'string') {
      try {
        parsed = JSON.parse(rawObj) as unknown;
      } catch {
        badField('condition', 'INVALID_JSON');
      }
    }
    if (!isPlainObject(parsed)) badField('condition', 'INVALID_OBJECT');
    for (const [field, rawVal] of Object.entries(parsed)) {
      if (rawVal === undefined) continue;
      checkToken(field, field);
      if (!isPlainObject(rawVal)) {
        clauses.push(toClause(field, 'eq', rawVal, ctx));
        continue;
      }
      const entries = Object.entries(rawVal).filter(([, v]) => v !== undefined);
      if (!entries.length) badField(field, 'INVALID_OBJECT');
      for (const [op, opVal] of entries) {
        clauses.push(toClause(field, op, opVal, ctx));
      }
    }
  }
  clauses.push(...searchClauses(query.q ?? query.search, policy));
  return clauses;
}

function wantsDeleted(rawQuery?: Record<string, unknown>): boolean {
  const query = rawQuery ?? {};
  return Boolean(
    (query.withDeleted !== undefined &&
      asBool(query.withDeleted, 'withDeleted')) ||
    (query.softDelete !== undefined && asBool(query.softDelete, 'softDelete')),
  );
}

function canViewDeleted<E extends BaseRecord>(
  wants: boolean,
  resource: Pick<QueryParseConfig<E>, 'softDelete' | 'access'>,
  user?: AuthUser,
): boolean {
  if (!wants || !resource.softDelete || !user) return false;
  const roles = resource.access?.restore ?? [Role.ADMIN];
  return roles.includes(user.role);
}

function tieBreakerOf(
  idField: string | null | undefined,
  entityProps: Record<string, { primary?: boolean } | undefined> | undefined,
  derivedSortable?: readonly string[],
): string | null {
  if (idField !== undefined) return idField;
  if (entityProps && Object.keys(entityProps).length > 0) {
    const primaryKey = Object.entries(entityProps).find(
      ([, p]) => p?.primary,
    )?.[0];
    const candidate = primaryKey ?? ('id' in entityProps ? 'id' : null);
    return candidate && derivedSortable && !derivedSortable.includes(candidate)
      ? null
      : candidate;
  }
  if (derivedSortable !== undefined) {
    return derivedSortable.includes('id') ? 'id' : null;
  }
  return 'id';
}

function defaultSortOf(
  defaultSort: Record<string, SortOrder | undefined> | undefined,
  explicitSortable: readonly string[] | undefined,
  entityProps: Record<string, unknown> | undefined,
  tieBreaker: string | null,
): Record<string, SortOrder | undefined> {
  if (defaultSort) return defaultSort;
  if (explicitSortable !== undefined) {
    if (explicitSortable.includes(DEFAULT_SORT_FIELD)) {
      return { [DEFAULT_SORT_FIELD]: DEFAULT_SORT_ORDER };
    }
    if (tieBreaker && explicitSortable.includes(tieBreaker)) {
      return { [tieBreaker]: 'asc' };
    }
    if (explicitSortable[0]) {
      return { [explicitSortable[0]]: 'asc' };
    }
    return tieBreaker ? { [tieBreaker]: 'asc' } : {};
  }
  if (entityProps && Object.keys(entityProps).length > 0) {
    if (DEFAULT_SORT_FIELD in entityProps) {
      return { [DEFAULT_SORT_FIELD]: DEFAULT_SORT_ORDER };
    }
    return tieBreaker ? { [tieBreaker]: 'asc' } : {};
  }
  return { [DEFAULT_SORT_FIELD]: DEFAULT_SORT_ORDER };
}

function parseSort<E extends BaseRecord>(
  rawSort: unknown,
  resource: QueryParseConfig<E>,
  derivedSortable?: readonly string[],
): Record<string, SortOrder> {
  const sourceEntity =
    resource.entity ?? getSourceEntity(resource.dto?.condition);
  const entityProps = sourceEntity ? getEntityProps(sourceEntity) : undefined;
  const explicitSortable = resource.query?.sortable ?? derivedSortable;
  const tieBreaker = tieBreakerOf(
    resource.query?.idField,
    entityProps,
    derivedSortable,
  );
  const sortMap = defaultSortOf(
    resource.query?.defaultSort,
    explicitSortable,
    entityProps,
    tieBreaker,
  );

  const sortable = new Set<string>([
    ...(tieBreaker ? [tieBreaker] : []),
    ...Object.keys(sortMap),
    ...(explicitSortable ?? []),
  ]);
  const sort: Record<string, SortOrder> = {};

  if (typeof rawSort === 'string' && rawSort.trim()) {
    for (const part of rawSort.split(',')) {
      const token = part.trim();
      if (!token) continue;
      const desc = token.startsWith('-');
      const field = desc ? token.slice(1) : token;
      checkToken(field, field);
      if (!sortable.has(field)) badQuery('QUERY_SORT_NOT_ALLOWED', field);
      sort[field] = desc ? 'desc' : 'asc';
    }
  } else {
    for (const [field, dir] of Object.entries(sortMap)) {
      if (dir === 'asc' || dir === 'desc') sort[field] = dir;
    }
  }

  if (tieBreaker) sort[tieBreaker] ??= 'asc';
  return sort;
}

function parseSelectFields<E extends BaseRecord>(
  rawFields: unknown,
  resource: QueryParseConfig<E>,
): (keyof E & string)[] | undefined {
  if (rawFields === undefined || rawFields === null || rawFields === '') {
    return undefined;
  }
  const chunks = Array.isArray(rawFields)
    ? rawFields.map((item) => asText(item, 'fields'))
    : [asText(rawFields, 'fields')];
  const tokens = [
    ...new Set(
      chunks
        .flatMap((chunk) => chunk.split(','))
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  ];
  if (!tokens.length) return undefined;

  const cfg = resource.query;
  const condMeta = conditionMeta(resource.dto?.condition);
  const sourceEntity =
    resource.entity ?? getSourceEntity(resource.dto?.condition);

  let allowed: Set<string>;
  if (cfg?.selectable) {
    allowed = new Set<string>(cfg.selectable);
  } else if (sourceEntity) {
    const props = getEntityProps(sourceEntity);
    allowed = new Set<string>(
      Object.entries(props)
        .filter(([, prop]) => Boolean(prop) && !prop?.hidden)
        .map(([key]) => key),
    );
  } else {
    const fallback = [
      ...(cfg?.filterable ?? condMeta?.filterable ?? []),
      ...(cfg?.sortable ?? condMeta?.sortable ?? []),
      ...(cfg?.searchable ?? condMeta?.searchable ?? []),
    ];
    if (fallback.length && cfg?.idField !== null) {
      fallback.push((cfg?.idField ?? 'id') as keyof E & string);
    }
    allowed = new Set<string>(fallback);
  }

  for (const token of tokens) {
    checkToken(token, token);
    if (!allowed.has(token)) badQuery('QUERY_FIELD_NOT_ALLOWED', token);
  }

  return tokens as (keyof E & string)[];
}

function parseQueryInput<E extends BaseRecord>(
  rawQuery: Record<string, unknown> | undefined,
  resource: QueryParseConfig<E>,
): ParsedQueryInput<E> {
  const query = rawQuery ?? {};
  const cfg = resource.query;
  const meta = conditionMeta(resource.dto?.condition);
  const kinds = fieldKinds(
    resource.entity ?? getSourceEntity(resource.dto?.condition),
  );
  const maxLimit = Math.min(
    cfg?.maxLimit ?? DEFAULT_MAX_LIMIT,
    ABSOLUTE_MAX_LIMIT,
  );
  const clauses = parseFilterClauses(
    query,
    new Set<string>(cfg?.filterable ?? meta?.filterable ?? []),
    kinds,
    { ...cfg, searchable: cfg?.searchable ?? meta?.searchable },
  );
  const select = parseSelectFields(query.fields, resource);
  return {
    where: (clauses.length <= 1
      ? (clauses[0] ?? {})
      : { $and: clauses }) as WhereFilter<E>,
    sort: parseSort(query.sort, resource, meta?.sortable),
    hasExplicitSort:
      typeof query.sort === 'string' && query.sort.trim().length > 0,
    ...(select && { select }),
    page:
      query.page !== undefined ? asInt(query.page, 'page', 1) : DEFAULT_PAGE,
    limit:
      query.limit !== undefined
        ? asInt(query.limit, 'limit', 1, maxLimit)
        : Math.min(cfg?.defaultLimit ?? DEFAULT_LIMIT, maxLimit),
    withTotal:
      query.withTotal !== undefined
        ? asBool(query.withTotal, 'withTotal')
        : true,
    wantsDeleted: wantsDeleted(query),
  };
}

type ScopedSelectOpts<E extends object> = Pick<
  QueryOptions<E>,
  'select' | 'scope'
> & { withDeleted: boolean };

export function applyScope<E extends BaseRecord>(
  parsed: ParsedQueryInput<E>,
  resource: QueryParseConfig<E>,
  user?: AuthUser,
): ParsedQuery<E>;
export function applyScope<E extends BaseRecord>(
  parsed: ParsedSelectInput<E>,
  resource: QueryParseConfig<E>,
  user?: AuthUser,
): ScopedSelectOpts<E>;
export function applyScope<E extends BaseRecord>(
  parsed: ParsedQueryInput<E> | ParsedSelectInput<E>,
  resource: QueryParseConfig<E>,
  user?: AuthUser,
): ParsedQuery<E> | ScopedSelectOpts<E> {
  const withDeleted = canViewDeleted(parsed.wantsDeleted, resource, user);
  const scoped = scopeClause(resource.scope, user);
  if ('where' in parsed) {
    return {
      where: withScope(parsed.where, scoped),
      sort: parsed.sort,
      ...(parsed.select && { select: parsed.select }),
      page: parsed.page,
      limit: parsed.limit,
      withTotal: parsed.withTotal,
      withDeleted,
    };
  }
  return {
    withDeleted,
    ...(parsed.select && { select: parsed.select }),
    ...(scoped && { scope: scoped }),
  };
}

function ensureQueryObject(
  value: unknown,
): Record<string, unknown> | undefined {
  if (value === undefined) return undefined;
  if (!isPlainObject(value)) {
    throw AppError.badRequest('VALIDATION_ERROR', [
      { field: 'query', code: 'INVALID_OBJECT', message: 'INVALID_OBJECT' },
    ]);
  }
  return value;
}

@Injectable()
export class RequestQueryPipe<
  E extends BaseRecord = BaseRecord,
> implements PipeTransform<unknown, ParsedQueryInput<E>> {
  constructor(private readonly config: QueryParseConfig<E>) {}

  transform(value: unknown): ParsedQueryInput<E> {
    return parseQueryInput(ensureQueryObject(value), this.config);
  }
}

@Injectable()
export class SelectQueryPipe<
  E extends BaseRecord = BaseRecord,
> implements PipeTransform<unknown, ParsedSelectInput<E>> {
  constructor(private readonly config: QueryParseConfig<E>) {}

  transform(value: unknown): ParsedSelectInput<E> {
    const query = ensureQueryObject(value);
    const select = parseSelectFields(query?.fields, this.config);
    return {
      ...(select && { select }),
      wantsDeleted: wantsDeleted(query),
    };
  }
}
