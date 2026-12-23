import { Exclude } from 'class-transformer';
import type { BaseRecord } from '@/common/entity/base.entity';
import { AppError } from '@/common/errors/app.error';
import { isPlainObject, posInt, readProp } from '@/common/utils';
import {
  DEFAULT_LIMIT,
  DEFAULT_PAGE,
  DEFAULT_SORT_FIELD,
  DEFAULT_SORT_ORDER,
  type PageResult,
  type QueryOptions,
  type WhereFilter,
} from './repository';

export function camelToSnake(name: string): string {
  return name
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase();
}

export function snakeToCamel(name: string): string {
  return name.replace(/_([a-z0-9])/g, (_, ch: string) => ch.toUpperCase());
}

const hiddenProtoCache = new Map<string, object>();
const excludedMap = new WeakMap<object, Set<string>>();
const HIDDEN_TO_JSON = Symbol('repo:hiddenToJson');

export function applyExcludes(
  proto: object,
  hiddenFields: ReadonlySet<string>,
): void {
  let seen = excludedMap.get(proto);
  if (!seen) excludedMap.set(proto, (seen = new Set<string>()));
  for (const field of hiddenFields) {
    if (seen.has(field)) continue;
    seen.add(field);
    Exclude({ toPlainOnly: true })(proto, field);
  }
}

export function hideFields<T extends object>(
  target: T,
  fields: readonly string[] | ReadonlySet<string>,
): T {
  const hiddenSet: ReadonlySet<string> =
    fields instanceof Set
      ? (fields as ReadonlySet<string>)
      : new Set<string>(fields);
  if (!hiddenSet.size) return target;

  const currentProto: unknown = Object.getPrototypeOf(target);
  if (currentProto === Object.prototype || currentProto === null) {
    const key = [...hiddenSet].sort().join('\0');
    let proto = hiddenProtoCache.get(key);
    if (!proto) {
      class HiddenRecord {}
      proto = HiddenRecord.prototype as object;
      for (const field of hiddenSet) {
        Exclude({ toPlainOnly: true })(proto, field);
      }
      hiddenProtoCache.set(key, proto);
    }
    Object.setPrototypeOf(target, proto);
  } else if (typeof currentProto === 'object') {
    applyExcludes(currentProto, hiddenSet);
  }

  const rec = target as Record<string, unknown>;
  for (const field of hiddenSet) {
    if (!Object.prototype.hasOwnProperty.call(target, field)) continue;
    Object.defineProperty(target, field, {
      value: rec[field],
      enumerable: false,
      writable: true,
      configurable: true,
    });
  }

  const inherited = (target as { toJSON?: unknown }).toJSON as
    | ((this: Record<string, unknown>) => unknown)
    | undefined;
  if (typeof inherited === 'function' && HIDDEN_TO_JSON in inherited) {
    return target;
  }

  const wrapper = function (this: Record<string, unknown>) {
    const proto: unknown = Object.getPrototypeOf(this);
    const isMikroProto =
      typeof proto === 'object' && proto !== null && '__meta' in proto;
    const useInherited =
      typeof inherited === 'function' &&
      (!isMikroProto || Object.prototype.hasOwnProperty.call(this, '__helper'));
    const base = useInherited ? inherited.call(this) : this;
    if (!isPlainObject(base) && (typeof base !== 'object' || base === null)) {
      return base;
    }
    const clean: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(base as Record<string, unknown>)) {
      if (!hiddenSet.has(k)) clean[k] = v;
    }
    if (base === this) return clean;
    for (const [k, v] of Object.entries(this)) {
      if (!hiddenSet.has(k) && !(k in clean) && !k.startsWith('__')) {
        clean[k] = v;
      }
    }
    return clean;
  };

  Object.defineProperty(wrapper, HIDDEN_TO_JSON, { value: true });
  Object.defineProperty(target, 'toJSON', {
    enumerable: false,
    configurable: true,
    value: wrapper,
  });
  return target;
}

function hasFieldVal(val: unknown): boolean {
  if (!isPlainObject(val)) return val !== undefined;
  for (const [op, opVal] of Object.entries(val)) {
    if (opVal === undefined) continue;
    if (op === '$nin' && Array.isArray(opVal) && opVal.length === 0) continue;
    if (!op.startsWith('$') && isPlainObject(opVal)) {
      if (hasFieldVal(opVal)) return true;
      continue;
    }
    return true;
  }
  return false;
}

export function hasFilter(
  node: unknown,
  jsonFields?: ReadonlySet<string>,
): boolean {
  if (!isPlainObject(node)) return false;
  for (const [key, val] of Object.entries(node)) {
    if (val === undefined) continue;
    if (key === '$and' || key === '$or') {
      if (Array.isArray(val) && val.some((sub) => hasFilter(sub, jsonFields))) {
        return true;
      }
      continue;
    }
    if (
      jsonFields?.has(key) &&
      isPlainObject(val) &&
      !Object.keys(val).some((k) => k.startsWith('$'))
    ) {
      return true;
    }
    if (hasFieldVal(val)) return true;
  }
  return false;
}

export function requireFilter(
  where: unknown,
  jsonFields?: ReadonlySet<string>,
): void {
  if (!hasFilter(where, jsonFields)) {
    throw AppError.badRequest('EMPTY_FILTER_FORBIDDEN');
  }
}

function hasGap(node: unknown): boolean {
  if (node === undefined) return true;
  if (Array.isArray(node)) return node.some(hasGap);
  if (!isPlainObject(node)) return false;
  const values = Object.values(node);
  return !values.length || values.some(hasGap);
}

/** Phạm vi thiếu giá trị thì từ chối: bỏ qua điều kiện thiếu sẽ mở quyền cho mọi bản ghi. */
export function requireScope(
  scope: unknown,
  jsonFields?: ReadonlySet<string>,
): void {
  if (hasGap(scope) || !hasFilter(scope, jsonFields)) {
    throw AppError.forbidden();
  }
}

export function withScope<E extends object>(
  where: WhereFilter<E> | undefined,
  scope?: WhereFilter<E>,
  jsonFields?: ReadonlySet<string>,
): WhereFilter<E> {
  if (!scope) return (where ?? {}) as WhereFilter<E>;
  requireScope(scope, jsonFields);
  const hasAnyKey =
    Boolean(where) &&
    isPlainObject(where) &&
    Object.values(where).some((v) => v !== undefined);
  return !hasAnyKey || !where
    ? scope
    : ({ $and: [where, scope] } as WhereFilter<E>);
}

export function paginate(opts?: { page?: number; limit?: number }): {
  page: number;
  limit: number;
  offset: number;
} {
  const page = posInt(opts?.page, DEFAULT_PAGE);
  const limit = posInt(opts?.limit, DEFAULT_LIMIT);
  return { page, limit, offset: (page - 1) * limit };
}

export function pageSort<E extends object>(
  sort: QueryOptions<E>['sort'] | undefined,
  idField: keyof E & string,
  hasCreatedAt: boolean,
): NonNullable<QueryOptions<E>['sort']> {
  if (sort !== undefined) return sort;
  return (
    hasCreatedAt
      ? { [DEFAULT_SORT_FIELD]: DEFAULT_SORT_ORDER, [idField]: 'asc' }
      : { [idField]: 'asc' }
  ) as NonNullable<QueryOptions<E>['sort']>;
}

export function pageResult<E>(
  data: E[],
  total: number,
  page: number,
  limit: number,
): PageResult<E> {
  const safePage = posInt(page, DEFAULT_PAGE);
  const safeLimit = limit >= 1 ? posInt(limit, DEFAULT_LIMIT) : DEFAULT_LIMIT;
  const sliced = data.length > safeLimit ? data.slice(0, safeLimit) : data;
  if (!Number.isFinite(total) || total < 0) {
    return {
      data: sliced,
      total: -1,
      page: safePage,
      limit: safeLimit,
      totalPages: -1,
    };
  }
  const safeTotal = total === 0 ? 0 : Math.trunc(total);
  return {
    data: sliced,
    total: safeTotal,
    page: safePage,
    limit: safeLimit,
    totalPages: Math.ceil(safeTotal / safeLimit),
  };
}

export function rowsToMap<E extends BaseRecord>(
  rows: E[],
  keyField: keyof E & string,
): Map<string, E> {
  const map = new Map<string, E>();
  for (const row of rows) {
    const val = readProp(row, keyField);
    if (
      typeof val === 'string' ||
      typeof val === 'number' ||
      typeof val === 'boolean'
    ) {
      map.set(String(val), row);
    }
  }
  return map;
}

export function singlePk(
  where: unknown,
  idField = 'id',
): string | number | undefined {
  if (!isPlainObject(where) || '$or' in where) return undefined;
  const raw = where[idField];
  if (typeof raw === 'string' || typeof raw === 'number') return raw;
  if (isPlainObject(raw)) {
    const entries = Object.entries(raw).filter(([, v]) => v !== undefined);
    const eqVal =
      entries.length === 1 && entries[0]?.[0] === '$eq'
        ? entries[0][1]
        : undefined;
    if (typeof eqVal === 'string' || typeof eqVal === 'number') return eqVal;
  }
  if (!Array.isArray(where.$and)) return undefined;
  for (const item of where.$and) {
    const found = singlePk(item, idField);
    if (found !== undefined) return found;
  }
  return undefined;
}

export function hasSinglePk(where: unknown, idField = 'id'): boolean {
  return singlePk(where, idField) !== undefined;
}

export function batchFields(
  rows: readonly Record<string, unknown>[],
): string[] {
  const fields = new Set<string>();
  for (const row of rows) {
    for (const [k, v] of Object.entries(row)) {
      if (v !== undefined) fields.add(k);
    }
  }
  return [...fields];
}

export function fieldSig(row: Record<string, unknown>): string {
  return Object.keys(row)
    .filter((k) => row[k] !== undefined)
    .sort()
    .join('\0');
}

export function groupByKeys(
  rows: readonly Record<string, unknown>[],
): Record<string, unknown>[][] {
  return [...Map.groupBy(rows, fieldSig).values()];
}

/**
 * Chuyển đổi placeholder chuẩn $1..$n sang ? cho các SQL driver dùng dấu hỏi chấm,
 * bỏ qua chuỗi nháy đơn/kép, dollar-quote và comment; giữ nguyên truy vấn dùng ? sẵn.
 */
export function toQmarkSql(
  sql: string,
  params: readonly unknown[],
): { sql: string; params: unknown[] } {
  let outSql = '';
  const outParams: unknown[] = [];
  let hasDollar = false;
  let i = 0;

  while (i < sql.length) {
    const ch = sql[i];
    const next = sql[i + 1];

    if (ch === "'" || ch === '"') {
      const prev = i > 0 ? sql[i - 1] : '';
      const allowEscape =
        ch === "'" &&
        (prev === 'E' || prev === 'e') &&
        (i === 1 || !/[a-zA-Z0-9_]/.test(sql[i - 2] ?? ''));
      const re =
        ch === '"'
          ? /^"(?:""|[^"])*(?:"|$)/
          : allowEscape
            ? /^'(?:\\[\s\S]|''|[^'\\])*(?:'|\\?$)/
            : /^'(?:''|[^'])*(?:'|$)/;
      const lit = re.exec(sql.slice(i))?.[0] ?? ch;
      outSql += lit;
      i += lit.length;
      continue;
    }
    if (ch === '-' && next === '-') {
      const nl = sql.indexOf('\n', i + 2);
      const end = nl === -1 ? sql.length : nl + 1;
      outSql += sql.slice(i, end);
      i = end;
      continue;
    }
    if (ch === '/' && next === '*') {
      const close = sql.indexOf('*/', i + 2);
      const end = close === -1 ? sql.length : close + 2;
      outSql += sql.slice(i, end);
      i = end;
      continue;
    }
    const tag =
      ch === '$'
        ? /^\$[a-zA-Z_][a-zA-Z0-9_]*\$|^\$\$/.exec(sql.slice(i))
        : null;
    if (tag) {
      const close = sql.indexOf(tag[0], i + tag[0].length);
      const end = close === -1 ? sql.length : close + tag[0].length;
      outSql += sql.slice(i, end);
      i = end;
      continue;
    }
    const match = ch === '$' ? /^\$([1-9]\d*)/.exec(sql.slice(i)) : null;
    if (match?.[1]) {
      const paramIdx = Number(match[1]);
      if (paramIdx > params.length) {
        throw AppError.badRequest('VALIDATION_ERROR');
      }
      hasDollar = true;
      outSql += '?';
      outParams.push(params[paramIdx - 1]);
      i += match[0].length;
      continue;
    }
    if (ch === '\\' && next === '?') {
      outSql += '\\?';
      i += 2;
      continue;
    }
    if (ch === '?') {
      outSql += '\\?';
      i++;
      continue;
    }
    outSql += ch;
    i++;
  }

  return hasDollar
    ? { sql: outSql, params: outParams }
    : { sql, params: [...params] };
}
