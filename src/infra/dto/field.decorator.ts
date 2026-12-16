import 'reflect-metadata';
import type { Type } from '@nestjs/common';
import { ApiHideProperty } from '@nestjs/swagger';
import { Exclude } from 'class-transformer';
import type { ColumnDef, ColumnType } from '@/infra/excel/workbook';
import {
  DB_CONTEXTS,
  registerEntityMeta,
  type DbContext,
} from '@/infra/repositories/common/repository';

export interface EntityMetaOptions {
  table: string;
  context?: DbContext;
  softDelete?: boolean;
  softDeleteColumn?: string;
  timestamps?: boolean | { createdAt?: boolean; updatedAt?: boolean };
  autoGenerateId?: boolean;
}

export const ENTITY_META_KEY = Symbol('dto:entityMeta');
export const FIELD_PROPS_KEY = Symbol('dto:fieldProps');
export const SOURCE_ENTITY_KEY = Symbol('dto:sourceEntity');
const EXCEL_COLUMNS_KEY = Symbol('dto:excelColumns');

export function EntityMeta(opts: EntityMetaOptions): ClassDecorator {
  return (target) => {
    const entityClass = target as unknown as Type<unknown>;
    Reflect.defineMetadata(ENTITY_META_KEY, opts, entityClass);
    registerEntityMeta(entityClass, opts.context ?? DB_CONTEXTS.MAIN);
  };
}

export function getEntityMeta(
  EntityClass?: Type<unknown>,
): EntityMetaOptions | undefined {
  if (!EntityClass) return undefined;
  return Reflect.getOwnMetadata(ENTITY_META_KEY, EntityClass) as
    | EntityMetaOptions
    | undefined;
}

export const STRING_FIELD_TYPES = ['string', 'text', 'uuid', 'email'] as const;
export const EXCEL_NUMBER_FIELD_TYPES = [
  'number',
  'integer',
  'smallint',
  'double',
  'float',
  'decimal',
] as const;
export const NUMBER_FIELD_TYPES = [
  ...EXCEL_NUMBER_FIELD_TYPES,
  'bigint',
  'real',
  'numeric',
] as const;
export const DATE_FIELD_TYPES = ['date', 'timestamptz', 'datetime'] as const;
export const JSON_FIELD_TYPES = ['json', 'jsonb'] as const;
export const OTHER_FIELD_TYPES = ['boolean', 'array', 'enum', 'fk'] as const;
export const FIELD_TYPES = [
  ...STRING_FIELD_TYPES,
  ...NUMBER_FIELD_TYPES,
  ...DATE_FIELD_TYPES,
  ...JSON_FIELD_TYPES,
  ...OTHER_FIELD_TYPES,
] as const;

export const ENTITY_REFERENCE_KINDS = [
  'scalar',
  '1:1',
  '1:m',
  'm:1',
  'm:n',
  'embedded',
  'fk',
] as const;

export const FK_RULES = [
  'cascade',
  'no action',
  'set null',
  'set default',
  'restrict',
] as const;

export type FieldType = (typeof FIELD_TYPES)[number];
export type EntityReferenceKind = (typeof ENTITY_REFERENCE_KINDS)[number];
export type FkRule = (typeof FK_RULES)[number];

export interface EntityPropMeta {
  name?: string;
  type?: unknown;
  runtimeType?: string;
  kind?: EntityReferenceKind | (string & {});
  primary?: boolean;
  nullable?: boolean;
  optional?: boolean;
  default?: unknown;
  length?: number;
  precision?: number;
  scale?: number;
  columnType?: string;
  unique?: boolean | string;
  index?: boolean | string;
  hidden?: boolean;
  column?: string;
  select?: boolean;
  array?: boolean;
  items?: readonly unknown[] | (() => unknown);
  target?: () => Type<unknown>;
  onDelete?: FkRule;
  onUpdate?: FkRule;
  mapToPk?: boolean;
}

export interface FieldOptions {
  type?: FieldType;
  kind?: EntityReferenceKind;
  primary?: boolean;
  nullable?: boolean;
  optional?: boolean;
  default?: unknown;
  length?: number;
  precision?: number;
  scale?: number;
  columnType?: string;
  unique?: boolean | string;
  index?: boolean | string;
  hidden?: boolean;
  column?: string;
  select?: boolean;
  array?: boolean;
  items?: readonly unknown[] | (() => unknown);
  target?: () => Type<unknown>;
  onDelete?: FkRule;
  onUpdate?: FkRule;
  mapToPk?: boolean;
}

export function Field(opts: FieldOptions = {}): PropertyDecorator {
  return (target: object, propertyKey: string | symbol) => {
    const key = String(propertyKey);
    const ctor = target.constructor;
    const existing =
      (Reflect.getOwnMetadata(FIELD_PROPS_KEY, ctor) as
        | Record<string, EntityPropMeta>
        | undefined) ?? {};
    const kind: EntityReferenceKind =
      opts.kind ?? (opts.type === 'fk' ? 'fk' : 'scalar');
    Reflect.defineMetadata(
      FIELD_PROPS_KEY,
      {
        ...existing,
        [key]: {
          ...opts,
          name: key,
          kind,
          array: opts.array ?? opts.type === 'array',
        },
      },
      ctor,
    );
    if (opts.hidden) {
      Exclude({ toPlainOnly: true })(target, propertyKey);
      ApiHideProperty()(target, propertyKey);
    }
  };
}

export function collectEntityProps(
  EntityClass: Type<unknown>,
): Record<string, EntityPropMeta | undefined> {
  const chain: Type<unknown>[] = [];
  let cur: unknown = EntityClass;
  while (typeof cur === 'function' && cur !== Function.prototype) {
    chain.unshift(cur as Type<unknown>);
    cur = Object.getPrototypeOf(cur);
  }
  const merged: Record<string, EntityPropMeta | undefined> = {};
  for (const cls of chain) {
    const fieldProps = Reflect.getOwnMetadata(FIELD_PROPS_KEY, cls) as
      | Record<string, EntityPropMeta>
      | undefined;
    if (fieldProps) Object.assign(merged, fieldProps);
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

const EXCEL_DATE_TYPES = new Set<string>(DATE_FIELD_TYPES);
const EXCEL_NUMBER_TYPES = new Set<string>(EXCEL_NUMBER_FIELD_TYPES);

export type ExcelColumnOptions = Omit<ColumnDef, 'type'> & {
  type?: ColumnType;
};

interface RawColumnEntry {
  key: string;
  opts: ExcelColumnOptions;
}

function resolveExcelColumn(
  key: string,
  opts: ExcelColumnOptions,
  designType: unknown,
  prop: EntityPropMeta | undefined,
): Pick<ColumnDef, 'type' | 'required'> {
  const rawType = typeof prop?.type === 'string' ? prop.type.toLowerCase() : '';
  let type: ColumnType = 'string';
  if (opts.type) type = opts.type;
  else if (opts.enumLabels) type = 'enum';
  else if (designType === Date || EXCEL_DATE_TYPES.has(rawType)) type = 'date';
  else if (designType === Boolean || rawType === 'boolean') type = 'boolean';
  else if (designType === Number || EXCEL_NUMBER_TYPES.has(rawType)) {
    type = 'number';
  } else if (rawType === 'email' || key === 'email' || key.endsWith('Email')) {
    type = 'email';
  }

  const required =
    opts.required !== undefined
      ? opts.required
      : opts.import === false
        ? false
        : prop
          ? !prop.nullable && !prop.optional && prop.default === undefined
          : Boolean(opts.key);
  return { type, required };
}

export function ExcelColumn(opts: ExcelColumnOptions): PropertyDecorator {
  return (target: object, propertyKey: string | symbol) => {
    const ctor = target.constructor;
    const list =
      (Reflect.getOwnMetadata(EXCEL_COLUMNS_KEY, ctor) as
        | RawColumnEntry[]
        | undefined) ?? [];
    list.push({ key: String(propertyKey), opts });
    Reflect.defineMetadata(EXCEL_COLUMNS_KEY, list, ctor);
  };
}

export function getExcelColumns(
  DtoClass?: Type<unknown>,
): Record<string, ColumnDef> | undefined {
  if (!DtoClass) return undefined;

  const chain: Type<unknown>[] = [];
  let cur: unknown = DtoClass;
  while (typeof cur === 'function' && cur !== Function.prototype) {
    chain.unshift(cur as Type<unknown>);
    cur = Object.getPrototypeOf(cur);
  }

  const sourceEntity = getSourceEntity(DtoClass);
  const entityProps = {
    ...(sourceEntity ? collectEntityProps(sourceEntity) : {}),
    ...collectEntityProps(DtoClass),
  };
  const out: Record<string, ColumnDef> = {};
  let count = 0;

  for (const cls of chain) {
    const entries =
      (Reflect.getOwnMetadata(EXCEL_COLUMNS_KEY, cls) as
        | RawColumnEntry[]
        | undefined) ?? [];
    for (const { key, opts } of entries) {
      const designType: unknown =
        Reflect.getMetadata('design:type', cls.prototype as object, key) ??
        (sourceEntity
          ? Reflect.getMetadata(
              'design:type',
              sourceEntity.prototype as object,
              key,
            )
          : undefined);
      out[key] = {
        ...opts,
        ...resolveExcelColumn(key, opts, designType, entityProps[key]),
        order: opts.order ?? count++,
      };
    }
  }

  return count > 0 ? out : undefined;
}
