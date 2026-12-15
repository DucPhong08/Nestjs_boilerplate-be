import type { Type } from '@nestjs/common';
import { OmitType, PartialType, PickType } from '@nestjs/swagger';
import {
  MetadataStorage,
  ReferenceKind,
  type EntityProperty,
} from '@mikro-orm/core';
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
  MaxLength,
  ValidateIf,
} from 'class-validator';

const SOURCE_ENTITY_KEY = Symbol('dto:sourceEntity');
const CONDITION_META_KEY = Symbol('dto:conditionMeta');

export interface ConditionQueryMeta {
  filterable: string[];
  sortable: string[];
  searchable: string[];
}

export function collectEntityProps(
  EntityClass: Type<unknown>,
): Record<string, EntityProperty | undefined> {
  const chain: Type<unknown>[] = [];
  let cur: unknown = EntityClass;
  while (typeof cur === 'function' && cur !== Function.prototype) {
    chain.unshift(cur as Type<unknown>);
    cur = Object.getPrototypeOf(cur);
  }
  const merged: Record<string, EntityProperty | undefined> = {};
  for (const cls of chain) {
    const meta = MetadataStorage.getMetadataFromDecorator(cls as never);
    Object.assign(merged, meta.properties);
  }
  return merged;
}

export function getSourceEntity(
  DtoClass?: Type<unknown>,
): Type<unknown> | undefined {
  let cur: unknown = DtoClass;
  while (typeof cur === 'function' && cur !== Function.prototype) {
    const found = Reflect.getOwnMetadata(SOURCE_ENTITY_KEY, cur) as
      | Type<unknown>
      | undefined;
    if (found) return found;
    cur = Object.getPrototypeOf(cur);
  }
  return undefined;
}

export function getConditionQueryMeta(
  ConditionDto?: Type<unknown>,
): ConditionQueryMeta | undefined {
  if (!ConditionDto) return undefined;
  return Reflect.getMetadata(CONDITION_META_KEY, ConditionDto) as
    | ConditionQueryMeta
    | undefined;
}

function resolveEnumItems(prop?: EntityProperty): unknown[] | null {
  if (!prop?.items) return null;
  if (Array.isArray(prop.items)) return prop.items;
  if (typeof prop.items === 'function') {
    const map = (prop.items as () => Record<string, unknown>)();
    return Object.values(map);
  }
  return null;
}

type PropScalarKind =
  | 'fk'
  | 'enum'
  | 'array'
  | 'json'
  | 'boolean'
  | 'number'
  | 'date'
  | 'string'
  | 'other';

function classifyProperty(
  designType: unknown,
  prop?: EntityProperty,
): PropScalarKind {
  if (
    prop?.kind === ReferenceKind.MANY_TO_ONE ||
    prop?.kind === ReferenceKind.ONE_TO_ONE
  ) {
    return 'fk';
  }
  if (prop?.kind && prop.kind !== ReferenceKind.SCALAR) return 'other';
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
    raw === 'number' ||
    raw === 'integer' ||
    raw === 'smallint' ||
    raw === 'double' ||
    raw === 'float' ||
    raw === 'decimal' ||
    rt === 'number' ||
    defType === 'number'
  ) {
    return 'number';
  }
  if (
    designType === Date ||
    raw === 'date' ||
    raw === 'timestamptz' ||
    raw === 'datetime' ||
    rt === 'date' ||
    (prop?.default as unknown) instanceof Date
  ) {
    return 'date';
  }
  if (
    designType === String ||
    raw === 'string' ||
    raw === 'text' ||
    raw === 'uuid' ||
    rt === 'string' ||
    defType === 'string' ||
    typeof prop?.length === 'number' ||
    (prop && designType === Object)
  ) {
    return 'string';
  }
  return 'other';
}

function attachPropertyValidators(
  dtoProto: object,
  entityProto: object,
  key: string,
  prop?: EntityProperty,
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

  const kind = classifyProperty(designType, prop);
  switch (kind) {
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
      if (key === 'email' || key.endsWith('Email')) {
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
    attachPropertyValidators(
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
  return PartialType(DtoClass, { skipNullProperties: false });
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
    if (kind === 'string' && key !== 'id') searchable.push(key);
  }

  const meta: ConditionQueryMeta = { filterable, sortable, searchable };
  Reflect.defineMetadata(CONDITION_META_KEY, meta, ConditionClass);
  return ConditionClass as Type<Partial<Omit<T, K | ('deletedAt' & keyof T)>>>;
}
