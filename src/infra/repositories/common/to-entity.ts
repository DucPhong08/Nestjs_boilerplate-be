import type { Type } from '@nestjs/common';
import {
  collectEntityProps,
  FIELD_PROPS_KEY,
  getEntityMeta,
  type EntityPropMeta,
} from '@/infra/dto/field.decorator';
import { classifyProperty } from '@/infra/dto/mapper';
import {
  applyExcludes,
  attachHiddenFields,
  camelToSnake,
  snakeToCamel,
} from './helpers';

export type ScalarCoercer = (raw: unknown) => unknown;

export interface ToEntityOptions {
  prefix?: string;
  lean?: boolean;
}

interface CompiledFieldSpec {
  field: string;
  colKey: string;
  aliasKey: string;
  coercer?: ScalarCoercer;
}

interface CompiledEntityPlan {
  proto: object;
  hasDecoratedProps: boolean;
  fields: readonly CompiledFieldSpec[];
  hiddenFields: ReadonlySet<string>;
}

const entityPlanCache = new WeakMap<
  Type<unknown>,
  Map<string, CompiledEntityPlan>
>();

export function parseBool(raw: unknown): unknown {
  if (typeof raw === 'boolean') return raw;
  if (raw === 'true' || raw === 't' || raw === 1 || raw === '1') return true;
  if (raw === 'false' || raw === 'f' || raw === 0 || raw === '0') return false;
  return raw;
}

export function parseNum(raw: unknown): unknown {
  if (typeof raw === 'number') return raw;
  if (typeof raw === 'string' || typeof raw === 'bigint') {
    const n = Number(raw);
    return Number.isNaN(n) ? raw : n;
  }
  return raw;
}

export function parseString(raw: unknown): unknown {
  if (typeof raw === 'string') return raw;
  if (
    typeof raw === 'number' ||
    typeof raw === 'boolean' ||
    typeof raw === 'bigint'
  ) {
    return String(raw);
  }
  if (raw instanceof Date) return raw.toISOString();
  return raw;
}

export function parseDate(raw: unknown): unknown {
  if (raw instanceof Date) return raw;
  if (typeof raw === 'string' || typeof raw === 'number') {
    const d = new Date(raw);
    return Number.isNaN(d.getTime()) ? raw : d;
  }
  return raw;
}

export function isEntityClass<T extends object = Record<string, unknown>>(
  fn: unknown,
): fn is Type<T> {
  if (typeof fn !== 'function') return false;
  const ctor = fn as Type<T>;
  if (getEntityMeta(ctor) || Reflect.getMetadata(FIELD_PROPS_KEY, ctor)) {
    return true;
  }
  const protoDesc = Object.getOwnPropertyDescriptor(ctor, 'prototype');
  return Boolean(protoDesc && protoDesc.writable === false);
}

function resolveCoercer(
  proto: object,
  field: string,
  prop: EntityPropMeta,
): ScalarCoercer | undefined {
  const rawType = typeof prop.type === 'string' ? prop.type.toLowerCase() : '';
  if (rawType === 'json' || rawType === 'jsonb') return undefined;
  const designType: unknown = Reflect.getMetadata('design:type', proto, field);
  switch (classifyProperty(designType, prop)) {
    case 'boolean':
      return parseBool;
    case 'number':
      return parseNum;
    case 'date':
      return parseDate;
    case 'string':
    case 'enum':
    case 'fk':
      return parseString;
    default:
      return undefined;
  }
}

function compileEntityPlan(
  EntityClass: Type<unknown>,
  prefix: string,
): CompiledEntityPlan {
  let byPrefix = entityPlanCache.get(EntityClass);
  if (!byPrefix) {
    byPrefix = new Map<string, CompiledEntityPlan>();
    entityPlanCache.set(EntityClass, byPrefix);
  }
  const cached = byPrefix.get(prefix);
  if (cached) return cached;

  const meta = getEntityMeta(EntityClass);
  const props = collectEntityProps(EntityClass);
  const propEntries = Object.entries(props).filter(
    (entry): entry is [string, EntityPropMeta] => Boolean(entry[1]),
  );
  const proto = (EntityClass.prototype ?? Object.prototype) as object;
  const hiddenFields = new Set<string>();
  const fields: CompiledFieldSpec[] = [];

  for (const [field, prop] of propEntries) {
    const baseCol =
      field === 'deletedAt' && meta?.softDeleteColumn
        ? meta.softDeleteColumn
        : (prop.column ?? camelToSnake(field));
    fields.push({
      field,
      colKey: prefix ? `${prefix}${baseCol}` : baseCol,
      aliasKey: prefix ? `${prefix}${field}` : field,
      coercer: resolveCoercer(proto, field, prop),
    });
    if (prop.hidden) hiddenFields.add(field);
  }

  if (hiddenFields.size > 0 && proto !== Object.prototype) {
    applyExcludes(proto, hiddenFields);
  }

  const plan: CompiledEntityPlan = {
    proto,
    hasDecoratedProps: propEntries.length > 0,
    fields,
    hiddenFields,
  };
  byPrefix.set(prefix, plan);
  return plan;
}

/**
 * Chuyển hóa nhanh 1 dòng SQL sang instance EntityClass với kế hoạch ánh xạ cột,
 * ép kiểu scalar và ẩn @Field({ hidden: true }) được biên dịch sẵn trong WeakMap.
 */
export function toEntity<E extends object>(
  row: Record<string, unknown>,
  EntityClass: Type<E>,
  prefixOrOpts?: string | ToEntityOptions,
): E {
  const prefix =
    typeof prefixOrOpts === 'string'
      ? prefixOrOpts
      : (prefixOrOpts?.prefix ?? '');
  const lean = typeof prefixOrOpts === 'object' && Boolean(prefixOrOpts?.lean);
  const plan = compileEntityPlan(EntityClass, prefix);
  const out = (lean ? {} : Object.create(plan.proto)) as Record<
    string,
    unknown
  >;

  if (plan.hasDecoratedProps) {
    for (let i = 0; i < plan.fields.length; i++) {
      const spec = plan.fields[i]!;
      let rawVal: unknown;
      if (Object.prototype.hasOwnProperty.call(row, spec.colKey)) {
        rawVal = row[spec.colKey];
      } else if (
        spec.aliasKey !== spec.colKey &&
        Object.prototype.hasOwnProperty.call(row, spec.aliasKey)
      ) {
        rawVal = row[spec.aliasKey];
      } else {
        continue;
      }
      const value =
        rawVal === null || rawVal === undefined || !spec.coercer
          ? rawVal
          : spec.coercer(rawVal);
      // Ghi trực tiếp own data property để không kích hoạt setter prototype của MikroORM
      Object.defineProperty(out, spec.field, {
        value,
        enumerable: !plan.hiddenFields.has(spec.field),
        writable: true,
        configurable: true,
      });
    }
  } else {
    for (const [col, val] of Object.entries(row)) {
      if (prefix && !col.startsWith(prefix)) continue;
      const stripped = prefix ? col.slice(prefix.length) : col;
      Object.defineProperty(out, snakeToCamel(stripped), {
        value: val,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }

  return (
    plan.hiddenFields.size > 0
      ? attachHiddenFields(out, plan.hiddenFields)
      : out
  ) as E;
}

export function toEntities<E extends object>(
  rows: readonly Record<string, unknown>[],
  EntityClass: Type<E>,
  prefixOrOpts?: string | ToEntityOptions,
): E[] {
  return rows.map((row) => toEntity(row, EntityClass, prefixOrOpts));
}
