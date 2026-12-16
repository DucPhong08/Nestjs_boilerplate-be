import type { Type } from '@nestjs/common';
import { OmitType, PartialType, PickType } from '@nestjs/swagger';
import { Type as TransformType } from 'class-transformer';
import {
  IsArray,
  IsBoolean,
  IsDate,
  IsEmail,
  IsIn,
  IsNotEmpty,
  IsNumber,
  IsObject,
  IsString,
  IsUUID,
  MaxLength,
  ValidateIf,
} from 'class-validator';
import {
  collectEntityProps,
  DATE_FIELD_TYPES,
  getSourceEntity,
  NUMBER_FIELD_TYPES,
  SOURCE_ENTITY_KEY,
  STRING_FIELD_TYPES,
  type EntityPropMeta,
} from './field.decorator';

const CONDITION_META_KEY = Symbol('dto:conditionMeta');

export const PROP_SCALAR_KINDS = [
  'fk',
  'enum',
  'array',
  'json',
  'boolean',
  'number',
  'date',
  'string',
  'other',
] as const;

export type PropScalarKind = (typeof PROP_SCALAR_KINDS)[number];

export interface ConditionQueryMeta {
  filterable: string[];
  sortable: string[];
  searchable: string[];
}

export function conditionMeta(
  ConditionDto?: Type<unknown>,
): ConditionQueryMeta | undefined {
  if (!ConditionDto) return undefined;
  return Reflect.getMetadata(CONDITION_META_KEY, ConditionDto) as
    | ConditionQueryMeta
    | undefined;
}

function resolveEnumItems(prop?: EntityPropMeta): unknown[] | null {
  if (!prop?.items) return null;
  if (Array.isArray(prop.items)) return [...(prop.items as unknown[])];
  if (typeof prop.items === 'function') {
    const res = prop.items();
    if (Array.isArray(res)) return [...(res as unknown[])];
    if (res && typeof res === 'object') {
      return Object.values(res as Record<string, unknown>);
    }
  }
  return null;
}

const NUMBER_TYPES = new Set<string>(NUMBER_FIELD_TYPES);
const DATE_TYPES = new Set<string>([...DATE_FIELD_TYPES, 'timestamp']);
const STRING_TYPES = new Set<string>([...STRING_FIELD_TYPES, 'varchar']);

export function classifyProperty(
  designType: unknown,
  prop?: EntityPropMeta,
): PropScalarKind {
  if (prop?.kind === 'm:1' || prop?.kind === '1:1' || prop?.kind === 'fk') {
    return 'fk';
  }
  if (prop?.kind && prop.kind !== 'scalar') return 'other';
  if (resolveEnumItems(prop)?.length) return 'enum';

  const raw = typeof prop?.type === 'string' ? prop.type.toLowerCase() : '';
  const rt = (prop?.runtimeType ?? '').toLowerCase();
  const defType = typeof prop?.default;

  if (
    prop?.array ||
    raw === 'array' ||
    raw.endsWith('[]') ||
    designType === Array
  ) {
    return 'array';
  }
  if (raw === 'json' || raw === 'jsonb' || rt === 'object') return 'json';
  if (
    designType === Boolean ||
    raw === 'boolean' ||
    rt === 'boolean' ||
    defType === 'boolean'
  ) {
    return 'boolean';
  }
  if (
    designType === Number ||
    NUMBER_TYPES.has(raw) ||
    rt === 'number' ||
    defType === 'number' ||
    typeof prop?.precision === 'number' ||
    typeof prop?.scale === 'number'
  ) {
    return 'number';
  }
  if (
    designType === Date ||
    DATE_TYPES.has(raw) ||
    rt === 'date' ||
    prop?.default instanceof Date
  ) {
    return 'date';
  }
  if (
    designType === String ||
    STRING_TYPES.has(raw) ||
    rt === 'string' ||
    defType === 'string' ||
    typeof prop?.length === 'number' ||
    (prop && designType === Object)
  ) {
    return 'string';
  }
  return 'other';
}

export function fieldKinds(
  EntityClass?: Type<unknown>,
): Record<string, PropScalarKind> {
  if (!EntityClass) return {};
  const props = collectEntityProps(EntityClass);
  const out: Record<string, PropScalarKind> = {};
  for (const [key, prop] of Object.entries(props)) {
    if (!prop) continue;
    const designType: unknown = Reflect.getMetadata(
      'design:type',
      EntityClass.prototype as object,
      key,
    );
    out[key] = classifyProperty(designType, prop);
  }
  return out;
}

function applyValidators(
  dtoProto: object,
  entityProto: object,
  key: string,
  prop?: EntityPropMeta,
): void {
  const designType: unknown = Reflect.getMetadata(
    'design:type',
    entityProto,
    key,
  );
  const isNullable = Boolean(prop?.nullable);
  const isOptional =
    isNullable || Boolean(prop?.optional) || prop?.default !== undefined;

  if (isNullable) {
    ValidateIf((_o, val) => val !== undefined && val !== null)(dtoProto, key);
  } else if (isOptional) {
    ValidateIf((_o, val) => val !== undefined)(dtoProto, key);
  }

  switch (classifyProperty(designType, prop)) {
    case 'enum': {
      const items = resolveEnumItems(prop);
      if (items?.length) IsIn(items)(dtoProto, key);
      return;
    }
    case 'fk':
      IsString()(dtoProto, key);
      if (!isOptional) IsNotEmpty()(dtoProto, key);
      return;
    case 'array':
      IsArray()(dtoProto, key);
      return;
    case 'json':
      IsObject()(dtoProto, key);
      return;
    case 'boolean':
      IsBoolean()(dtoProto, key);
      return;
    case 'number':
      IsNumber()(dtoProto, key);
      return;
    case 'date':
      TransformType(() => Date)(dtoProto, key);
      IsDate()(dtoProto, key);
      return;
    case 'string':
      IsString()(dtoProto, key);
      if (!isOptional) IsNotEmpty()(dtoProto, key);
      if (typeof prop?.length === 'number' && prop.length > 0) {
        MaxLength(prop.length)(dtoProto, key);
      }
      if (prop?.type === 'uuid') {
        IsUUID()(dtoProto, key);
      } else if (
        prop?.type === 'email' ||
        key === 'email' ||
        key.endsWith('Email')
      ) {
        IsEmail()(dtoProto, key);
      }
      return;
    case 'other':
      return;
  }
}

export function PickDto<T extends object, K extends keyof T & string>(
  EntityClass: Type<T>,
  keys: readonly K[],
): Type<Pick<T, K>> {
  const Picked = PickType(EntityClass, keys);
  Reflect.defineMetadata(SOURCE_ENTITY_KEY, EntityClass, Picked);
  const props = collectEntityProps(EntityClass);

  for (const key of keys) {
    applyValidators(
      Picked.prototype as object,
      EntityClass.prototype as object,
      key,
      props[key],
    );
  }
  return Picked;
}

export function PartialDto<T extends object>(
  DtoClass: Type<T>,
): Type<Partial<T>> {
  const PartialClass = PartialType(DtoClass, { skipNullProperties: false });
  const sourceEntity = getSourceEntity(DtoClass);
  if (sourceEntity) {
    Reflect.defineMetadata(SOURCE_ENTITY_KEY, sourceEntity, PartialClass);
  }
  return PartialClass;
}

export function OmitConditionDto<
  T extends object,
  K extends keyof T & string = never,
>(
  EntityClass: Type<T>,
  omittedKeys: readonly K[] = [],
): Type<Partial<Omit<T, K | ('deletedAt' & keyof T)>>> {
  const allOmitted = [...new Set<string>(['deletedAt', ...omittedKeys])];
  const ConditionClass = PartialType(
    OmitType(EntityClass, allOmitted as (keyof T)[]),
  );
  Reflect.defineMetadata(SOURCE_ENTITY_KEY, EntityClass, ConditionClass);
  const omitted = new Set<string>(allOmitted);
  const props = collectEntityProps(EntityClass);
  const filterable: string[] = [];
  const sortable: string[] = [];
  const searchable: string[] = [];

  for (const [key, prop] of Object.entries(props)) {
    if (omitted.has(key) || !prop || prop.hidden) continue;
    const designType: unknown = Reflect.getMetadata(
      'design:type',
      EntityClass.prototype as object,
      key,
    );
    const kind = classifyProperty(designType, prop);
    if (kind === 'other' || kind === 'json' || kind === 'array') continue;

    filterable.push(key);
    if (kind !== 'fk') sortable.push(key);
    if (kind === 'string' && key !== 'id' && !prop.primary) {
      searchable.push(key);
    }
  }

  const meta: ConditionQueryMeta = { filterable, sortable, searchable };
  Reflect.defineMetadata(CONDITION_META_KEY, meta, ConditionClass);
  return ConditionClass as Type<Partial<Omit<T, K | ('deletedAt' & keyof T)>>>;
}
