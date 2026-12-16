import 'reflect-metadata';
import type { Type } from '@nestjs/common';
import { EntitySchema, raw } from '@mikro-orm/core';
import { AppError } from '@/common/errors/app.error';
import { isPlainObject } from '@/common/utils';
import {
  collectEntityProps,
  getEntityMeta,
  type EntityMetaOptions,
  type EntityPropMeta,
} from '@/infra/dto/field.decorator';
import { classifyProperty, type PropScalarKind } from '@/infra/dto/mapper';
import { camelToSnake } from '../common/helpers';

export const SOFT_DELETE_FILTER = 'softDelete';

const sqlSchemaCache = new WeakMap<Type<unknown>, EntitySchema<unknown>>();
const mongoSchemaCache = new WeakMap<Type<unknown>, EntitySchema<unknown>>();
const COMPARISON_OPS = new Set<string>(['$gt', '$gte', '$lt', '$lte']);
const PATTERN_OPS = new Set<string>(['$like', '$ilike']);
const ALLOWED_SCALAR_OPS = new Set<string>([
  '$eq',
  '$ne',
  '$gt',
  '$gte',
  '$lt',
  '$lte',
  '$like',
  '$ilike',
]);
const UNSAFE_FIELD_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const REGEX_META_RE = /[.*+?^${}()|[\]\\]/g;

export function assertSafeFieldKey(field: string): void {
  if (!field || field.includes('\0')) {
    throw AppError.badRequest('QUERY_FIELD_NOT_ALLOWED');
  }
  for (const segment of field.split('.')) {
    if (
      !segment ||
      UNSAFE_FIELD_KEYS.has(segment) ||
      segment in Object.prototype ||
      segment.startsWith('$')
    ) {
      throw AppError.badRequest('QUERY_FIELD_NOT_ALLOWED');
    }
  }
}

export function likePatternToRegex(
  pattern: string,
  caseInsensitive: boolean,
): RegExp {
  const segments: string[] = [];
  let current = '';

  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === '\\' && i + 1 < pattern.length) {
      current += pattern[++i]!.replace(REGEX_META_RE, '\\$&');
      continue;
    }
    if (ch === '%') {
      segments.push(current);
      current = '';
      while (pattern[i + 1] === '%') i++;
      continue;
    }
    if (ch === '_') {
      current += '.';
      continue;
    }
    current += ch.replace(REGEX_META_RE, '\\$&');
  }
  segments.push(current);

  const flags = caseInsensitive ? 'is' : 's';
  if (segments.length === 1) {
    return new RegExp(`^${segments[0]!}$`, flags);
  }

  // Mỗi segment chỉ gồm literal và '.', dùng lookahead + backreference để tránh backtracking hàm mũ (ReDoS).
  let body = segments[0]!;
  let groupIdx = 1;
  for (let i = 1; i < segments.length - 1; i++) {
    const seg = segments[i]!;
    if (!seg) continue;
    body += `(?=(.*?${seg}))\\${groupIdx++}`;
  }
  body += `.*${segments[segments.length - 1]!}`;
  return new RegExp(`^${body}$`, flags);
}

function resolveOrmType(kind: PropScalarKind, prop: EntityPropMeta): string {
  const rawType = typeof prop.type === 'string' ? prop.type.toLowerCase() : '';
  switch (kind) {
    case 'json':
      return 'json';
    case 'boolean':
      return 'boolean';
    case 'date':
      return 'datetime';
    case 'number':
      if (
        rawType === 'smallint' ||
        rawType === 'bigint' ||
        rawType === 'double'
      ) {
        return rawType;
      }
      if (rawType === 'float' || rawType === 'real') return 'float';
      if (
        rawType === 'decimal' ||
        rawType === 'numeric' ||
        typeof prop.precision === 'number' ||
        typeof prop.scale === 'number'
      ) {
        return 'decimal';
      }
      if (rawType === 'integer') return 'integer';
      if (typeof prop.default === 'number' && !Number.isInteger(prop.default)) {
        return 'double';
      }
      return 'integer';
    case 'array':
      return 'array';
    case 'string':
    case 'fk':
    case 'enum':
    case 'other':
      return rawType === 'text' ? 'text' : 'string';
  }
}

function addSchemaProp<E>(params: {
  schema: EntitySchema<E>;
  proto: object;
  meta: EntityMetaOptions;
  field: string;
  prop: EntityPropMeta;
  isPrimary: boolean;
  autoUpdatedAt: boolean;
  isMongo: boolean;
}): void {
  const {
    schema,
    proto,
    meta,
    field,
    prop,
    isPrimary,
    autoUpdatedAt,
    isMongo,
  } = params;
  const designType: unknown = Reflect.getMetadata('design:type', proto, field);
  const kind = classifyProperty(designType, prop);
  const fieldName =
    isPrimary && isMongo
      ? '_id'
      : meta.softDelete && field === 'deletedAt'
        ? (meta.softDeleteColumn ??
          prop.column ??
          (isMongo ? 'deletedAt' : 'deleted_at'))
        : (prop.column ?? (isMongo ? field : camelToSnake(field)));

  const rawType = typeof prop.type === 'string' ? prop.type.toLowerCase() : '';
  const colType =
    prop.columnType ??
    (rawType === 'numeric'
      ? typeof prop.precision === 'number' && typeof prop.scale === 'number'
        ? `numeric(${prop.precision},${prop.scale})`
        : 'numeric'
      : rawType === 'real' || rawType === 'jsonb' || rawType === 'timestamptz'
        ? rawType
        : undefined);
  const nullable =
    prop.nullable ?? (isMongo && prop.optional ? true : undefined);

  const propOpts: Record<string, unknown> = {
    fieldName,
    ...(colType && { columnType: colType }),
    ...(nullable !== undefined && { nullable }),
    ...(prop.default !== undefined && { default: prop.default }),
    ...(typeof prop.length === 'number' && { length: prop.length }),
    ...(typeof prop.precision === 'number' && { precision: prop.precision }),
    ...(typeof prop.scale === 'number' && { scale: prop.scale }),
    ...(prop.unique !== undefined && { unique: prop.unique }),
    ...(prop.index !== undefined && { index: prop.index }),
    ...(prop.hidden && { hidden: true }),
    ...(prop.select === false && { lazy: true }),
    ...(field === 'updatedAt' &&
      autoUpdatedAt && { onUpdate: () => new Date() }),
  };

  const targetEntity = prop.target?.();
  if (kind === 'fk' && targetEntity) {
    if (getEntityMeta(targetEntity)) {
      toEntitySchema(targetEntity, { isMongo });
    }
    schema.addManyToOne(field as never, targetEntity as never, {
      ...propOpts,
      joinColumn: fieldName,
      mapToPk: prop.mapToPk ?? prop.kind === 'fk',
      ...(prop.onDelete && { deleteRule: prop.onDelete }),
      ...(prop.onUpdate && { updateRule: prop.onUpdate }),
    });
    return;
  }
  if (kind === 'enum') {
    schema.addEnum(field as never, undefined, {
      ...propOpts,
      items: prop.items as never,
    });
    return;
  }
  const ormType = resolveOrmType(kind, prop);
  if (isPrimary) schema.addPrimaryKey(field as never, ormType, propOpts);
  else schema.addProperty(field as never, ormType, propOpts);
}

export function toEntitySchema<E = unknown>(
  EntityClass: Type<E>,
  opts?: { isMongo?: boolean },
): EntitySchema<E> {
  const isMongo = Boolean(opts?.isMongo);
  const cache = isMongo ? mongoSchemaCache : sqlSchemaCache;
  const cached = cache.get(EntityClass);
  if (cached) return cached as EntitySchema<E>;

  const meta = getEntityMeta(EntityClass);
  if (!meta?.table) throw AppError.badRequest('ORM_SCHEMA_TABLE_REQUIRED');

  const schema = new EntitySchema<E>({
    class: EntityClass,
    tableName: meta.table,
  });
  cache.set(EntityClass, schema as EntitySchema<unknown>);

  if (meta.softDelete) {
    schema.meta.filters[SOFT_DELETE_FILTER] = {
      name: SOFT_DELETE_FILTER,
      cond: { deletedAt: null },
      default: true,
    };
  }

  const props = collectEntityProps(EntityClass);
  const proto = (EntityClass.prototype ?? {}) as object;
  const ts = meta.timestamps;
  const autoUpdatedAt =
    ts === false
      ? false
      : typeof ts === 'object'
        ? ts.updatedAt !== false
        : true;
  let primaryField: string | undefined;
  for (const [field, prop] of Object.entries(props)) {
    if (prop?.primary) primaryField = field;
  }
  primaryField ??= 'id';

  if (!props[primaryField]) {
    schema.addPrimaryKey(primaryField as never, 'string', {
      fieldName: isMongo ? '_id' : 'id',
    });
  }

  for (const [field, prop] of Object.entries(props)) {
    if (!prop) continue;
    addSchemaProp({
      schema,
      proto,
      meta,
      field,
      prop,
      isPrimary: field === primaryField,
      autoUpdatedAt,
      isMongo,
    });
  }

  if (meta.softDelete && !props.deletedAt) {
    schema.addProperty('deletedAt' as never, 'datetime', {
      fieldName:
        meta.softDeleteColumn ?? (isMongo ? 'deletedAt' : 'deleted_at'),
      nullable: true,
      default: null,
    });
  }

  return schema;
}

export interface MikroFilterCtx {
  idField: string;
  jsonFields: ReadonlySet<string>;
  allowedFields?: ReadonlySet<string>;
  isMongo?: boolean;
}

function assertScalar(val: unknown, isJson: boolean): void {
  if (typeof val === 'function' || typeof val === 'symbol') {
    throw AppError.badRequest('VALIDATION_ERROR');
  }
  if (typeof val !== 'object' || val === null || val instanceof Date) return;
  if (isJson && (Array.isArray(val) || isPlainObject(val))) return;
  if (!isJson && Buffer.isBuffer(val)) return;
  throw AppError.badRequest('VALIDATION_ERROR');
}

function jsonRaw(val: unknown): unknown {
  assertScalar(val, true);
  return raw<object, unknown>('?::jsonb', [JSON.stringify(val)]);
}

function compileJsonInOp(params: {
  key: string;
  op: '$in' | '$nin';
  values: unknown;
  idField: string;
  isMongo?: boolean;
}): Record<string, unknown> | undefined {
  const { key, op, values, idField, isMongo } = params;
  if (!Array.isArray(values)) throw AppError.badRequest('VALIDATION_ERROR');
  if (!values.length) {
    return op === '$in' ? { [idField]: { $in: [] } } : undefined;
  }
  if (isMongo) {
    const items: unknown[] = [];
    for (const item of values) {
      if (item === undefined) throw AppError.badRequest('VALIDATION_ERROR');
      if (item !== null) assertScalar(item, true);
      items.push(item);
    }
    return { [key]: { [op]: items } };
  }
  const cmpOp = op === '$in' ? '$eq' : '$ne';
  const clauses = values.map((item) => {
    if (item === undefined) throw AppError.badRequest('VALIDATION_ERROR');
    return item === null
      ? { [key]: { [cmpOp]: null } }
      : { [key]: { [cmpOp]: jsonRaw(item) } };
  });
  return clauses.length === 1
    ? clauses[0]
    : { [op === '$in' ? '$or' : '$and']: clauses };
}

function compileJsonField(
  key: string,
  val: unknown,
  idField: string,
  isMongo?: boolean,
): Record<string, unknown> | undefined {
  if (val === null) return { [key]: null };
  if (!isPlainObject(val) || !Object.keys(val).some((k) => k.startsWith('$'))) {
    if (isMongo) {
      assertScalar(val, true);
      return { [key]: val };
    }
    return { [key]: { $eq: jsonRaw(val) } };
  }
  const andClauses: Record<string, unknown>[] = [];
  for (const [op, opVal] of Object.entries(val)) {
    if (opVal === undefined) continue;
    if (op === '$in' || op === '$nin') {
      const compiled = compileJsonInOp({
        key,
        op,
        values: opVal,
        idField,
        isMongo,
      });
      if (compiled) andClauses.push(compiled);
      continue;
    }
    if (op !== '$eq' && op !== '$ne') {
      throw AppError.badRequest('QUERY_OPERATOR_NOT_ALLOWED');
    }
    if (opVal === null) {
      andClauses.push({ [key]: { [op]: null } });
      continue;
    }
    if (isMongo) {
      assertScalar(opVal, true);
      andClauses.push({ [key]: { [op]: opVal } });
      continue;
    }
    andClauses.push({ [key]: { [op]: jsonRaw(opVal) } });
  }
  if (!andClauses.length) return undefined;
  return andClauses.length === 1 ? andClauses[0] : { $and: andClauses };
}

function compileInOp(
  key: string,
  op: '$in' | '$nin',
  values: unknown,
): Record<string, unknown> | undefined {
  if (!Array.isArray(values)) throw AppError.badRequest('VALIDATION_ERROR');
  if (!values.length) return op === '$in' ? { [key]: { $in: [] } } : undefined;
  let hasNull = false;
  const nonNull: unknown[] = [];
  for (const item of values) {
    if (item === undefined) throw AppError.badRequest('VALIDATION_ERROR');
    if (item === null) hasNull = true;
    else {
      assertScalar(item, false);
      nonNull.push(item);
    }
  }
  if (!hasNull) return { [key]: { [op]: nonNull } };
  if (!nonNull.length) {
    return { [key]: op === '$in' ? { $eq: null } : { $ne: null } };
  }
  return op === '$in'
    ? { $or: [{ [key]: { $in: nonNull } }, { [key]: { $eq: null } }] }
    : { $and: [{ [key]: { $nin: nonNull } }, { [key]: { $ne: null } }] };
}

function compileScalarField(
  key: string,
  val: unknown,
  isMongo?: boolean,
): Record<string, unknown> | undefined {
  if (val === null) return { [key]: null };
  if (!isPlainObject(val)) {
    assertScalar(val, false);
    return { [key]: val };
  }
  const scalarOps: Record<string, unknown> = {};
  const extraClauses: Record<string, unknown>[] = [];

  for (const [op, opVal] of Object.entries(val)) {
    if (opVal === undefined) continue;
    if (op === '$in' || op === '$nin') {
      const inClause = compileInOp(key, op, opVal);
      if (inClause) extraClauses.push(inClause);
      continue;
    }
    if (!ALLOWED_SCALAR_OPS.has(op)) {
      throw AppError.badRequest('QUERY_OPERATOR_NOT_ALLOWED');
    }
    if (COMPARISON_OPS.has(op)) {
      if (opVal === null) throw AppError.badRequest('VALIDATION_ERROR');
      assertScalar(opVal, false);
      scalarOps[op] = opVal;
      continue;
    }
    if (!PATTERN_OPS.has(op)) {
      if (opVal !== null) assertScalar(opVal, false);
      scalarOps[op] = opVal;
      continue;
    }
    if (
      typeof opVal !== 'string' &&
      typeof opVal !== 'number' &&
      typeof opVal !== 'boolean'
    ) {
      throw AppError.badRequest('VALIDATION_ERROR');
    }
    if (!isMongo) {
      scalarOps[op] = String(opVal);
      continue;
    }
    const regex = likePatternToRegex(String(opVal), op === '$ilike');
    if (scalarOps.$regex !== undefined) {
      extraClauses.push({ [key]: { $regex: regex } });
    } else {
      scalarOps.$regex = regex;
    }
  }

  if (Object.keys(scalarOps).length) extraClauses.unshift({ [key]: scalarOps });
  if (!extraClauses.length) return undefined;
  return extraClauses.length === 1 ? extraClauses[0] : { $and: extraClauses };
}

export function compileMikroFilter(
  node: unknown,
  ctx: MikroFilterCtx,
): Record<string, unknown> {
  if (node === undefined) return {};
  if (!isPlainObject(node)) throw AppError.badRequest('VALIDATION_ERROR');
  const merged: Record<string, unknown> = {};
  const andList: Record<string, unknown>[] = [];

  for (const [key, val] of Object.entries(node)) {
    if (val === undefined) continue;
    if (key === '$and' || key === '$or') {
      if (!Array.isArray(val)) throw AppError.badRequest('VALIDATION_ERROR');
      if (key === '$or' && !val.length) {
        andList.push({ [ctx.idField]: { $in: [] } });
        continue;
      }
      const subs = val
        .map((sub) => compileMikroFilter(sub, ctx))
        .filter((item) => Object.keys(item).length > 0);
      if (subs.length) andList.push({ [key]: subs });
      continue;
    }
    assertSafeFieldKey(key);
    if (ctx.allowedFields?.size && !ctx.allowedFields.has(key)) {
      throw AppError.badRequest('QUERY_FIELD_NOT_ALLOWED');
    }
    const clause = ctx.jsonFields.has(key)
      ? compileJsonField(key, val, ctx.idField, ctx.isMongo)
      : compileScalarField(key, val, ctx.isMongo);
    if (!clause) continue;
    const keys = Object.keys(clause);
    if (
      keys.length === 1 &&
      keys[0] &&
      !keys[0].startsWith('$') &&
      !(keys[0] in merged)
    ) {
      merged[keys[0]] = clause[keys[0]];
    } else {
      andList.push(clause);
    }
  }

  if (!andList.length) return merged;
  if (Object.keys(merged).length) andList.unshift(merged);
  return andList.length === 1 && andList[0] ? andList[0] : { $and: andList };
}
