import type { Type } from '@nestjs/common';
import type { EntityProperty } from '@mikro-orm/core';
import type { ColumnDef, ColumnType } from '@/infra/excel/workbook';
import { collectEntityProps, getSourceEntity } from './dto-mapper';

const EXCEL_COLUMNS_KEY = Symbol('dto:excelColumns');

export type ExcelColumnOptions = Omit<ColumnDef, 'type'> & {
  type?: ColumnType;
};

interface RawColumnEntry {
  key: string;
  opts: ExcelColumnOptions;
}

function inferColumnType(
  key: string,
  opts: ExcelColumnOptions,
  designType: unknown,
  prop?: EntityProperty,
): ColumnType {
  if (opts.type) return opts.type;
  if (opts.enumLabels) return 'enum';

  const rawType = typeof prop?.type === 'string' ? prop.type.toLowerCase() : '';
  if (
    designType === Date ||
    rawType === 'date' ||
    rawType === 'timestamptz' ||
    rawType === 'datetime'
  ) {
    return 'date';
  }
  if (designType === Boolean || rawType === 'boolean') return 'boolean';
  if (
    designType === Number ||
    rawType === 'number' ||
    rawType === 'integer' ||
    rawType === 'smallint' ||
    rawType === 'double'
  ) {
    return 'number';
  }
  if (key === 'email' || key.endsWith('Email')) return 'email';
  return 'string';
}

function inferRequired(
  opts: ExcelColumnOptions,
  prop?: EntityProperty,
): boolean {
  if (opts.required !== undefined) return opts.required;
  if (opts.import === false) return false;
  if (prop) {
    return !prop.nullable && !prop.optional && prop.default === undefined;
  }
  return Boolean(opts.key);
}

export function ExcelColumn(opts: ExcelColumnOptions): PropertyDecorator {
  return (target: object, propertyKey: string | symbol) => {
    const key = String(propertyKey);
    const ctor = target.constructor;
    const list =
      (Reflect.getOwnMetadata(EXCEL_COLUMNS_KEY, ctor) as
        | RawColumnEntry[]
        | undefined) ?? [];
    list.push({ key, opts });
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
  const entityProps = sourceEntity ? collectEntityProps(sourceEntity) : {};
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
      const prop = entityProps[key];
      out[key] = {
        ...opts,
        type: inferColumnType(key, opts, designType, prop),
        required: inferRequired(opts, prop),
        order: opts.order ?? count,
      };
      count += 1;
    }
  }

  return count > 0 ? out : undefined;
}
