import { randomUUID } from 'node:crypto';
import type { Type } from '@nestjs/common';
import type { BaseRecord } from '@/common/entity/base.entity';
import { AppError } from '@/common/errors/app.error';
import { chunk, isPlainObject } from '@/common/utils';
import {
  getEntityProps,
  getEntityMeta,
  type EntityPropMeta,
} from '@/infra/dto/field.decorator';
import { classifyProperty } from '@/infra/dto/mapper';
import {
  applyExcludes,
  hideFields,
  batchFields,
  camelToSnake,
  groupByKeys,
  hasFilter,
  hasSinglePk,
  pageSort,
  snakeToCamel,
  withScope,
} from '@/infra/repositories/common/helpers';
import type {
  ActionContext,
  QueryOptions,
  SortOrder,
  WhereFilter,
} from '@/infra/repositories/common/repository';
import {
  parseBool,
  parseDate,
  parseNum,
  parseString,
  type ScalarCoercer,
} from '@/infra/repositories/common/to-entity';
import type {
  CompiledSql,
  PgClient,
  PgColumnDef,
  PgColumnType,
  PgRowMapper,
  PgTableConfig,
} from './pool';

const IDENT_PART_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

// Sau khi tách dấu theo NFD, chỉ đ và Đ cần thay chữ, các dấu tiếng Việt còn lại được bỏ đi.
const VIETNAMESE_MARKS = 'đĐ\u0300\u0301\u0302\u0303\u0306\u0309\u031B\u0323';

const COERCER_BY_PG_TYPE: Partial<Record<PgColumnType, ScalarCoercer>> = {
  string: parseString,
  date: parseDate,
  number: parseNum,
  boolean: parseBool,
};

export interface NormalizedPgTable<E extends BaseRecord = BaseRecord> {
  table: string;
  tableSql: string;
  idField: keyof E & string;
  idColumn: string;
  autoGenerateId: boolean;
  autoCreatedAt: boolean;
  autoUpdatedAt: boolean;
  softDelete: boolean;
  softDeleteColumn: string;
  softDeleteSql: string;
  fieldToColumn: ReadonlyMap<string, string>;
  columnToField: ReadonlyMap<string, string>;
  columnTypes: ReadonlyMap<string, PgColumnType>;
  fieldCoercers: ReadonlyMap<string, ScalarCoercer>;
  allowedFields: ReadonlySet<string>;
  selectFields: readonly string[];
  accentInsensitive: ReadonlySet<string>;
  hiddenFields: ReadonlySet<string>;
  unselectedFields: ReadonlySet<string>;
  jsonFields: ReadonlySet<string>;
  mapper?: PgRowMapper<E>;
}

export function quoteIdent(ident: string): string {
  if (!ident) throw AppError.badRequest('INVALID_SQL_IDENTIFIER');
  const parts = ident.split('.');
  if (parts.length > 2) throw AppError.badRequest('INVALID_SQL_IDENTIFIER');
  return parts
    .map((part) => {
      if (!IDENT_PART_RE.test(part)) {
        throw AppError.badRequest('INVALID_SQL_IDENTIFIER');
      }
      return `"${part}"`;
    })
    .join('.');
}

function propToPgType(
  proto: object,
  field: string,
  prop: EntityPropMeta,
): PgColumnType | undefined {
  const rawType = typeof prop.type === 'string' ? prop.type.toLowerCase() : '';
  if (rawType === 'json' || rawType === 'jsonb') return 'json';
  const designType: unknown = Reflect.getMetadata('design:type', proto, field);
  switch (classifyProperty(designType, prop)) {
    case 'json':
      return 'json';
    case 'boolean':
      return 'boolean';
    case 'number':
      return 'number';
    case 'date':
      return 'date';
    case 'string':
    case 'enum':
    case 'fk':
      return 'string';
    default:
      return undefined;
  }
}

export function tableConfig<E extends BaseRecord>(
  entityClass: Type<E>,
  overrides?: Partial<PgTableConfig<E>>,
): PgTableConfig<E> {
  const meta = getEntityMeta(entityClass);
  const table = overrides?.table ?? meta?.table;
  if (!table) throw AppError.badRequest('RAW_SCHEMA_TABLE_REQUIRED');

  const softDelete = overrides?.softDelete ?? meta?.softDelete ?? false;
  const softDeleteColumn =
    overrides?.softDeleteColumn ?? meta?.softDeleteColumn;
  const timestamps = overrides?.timestamps ?? meta?.timestamps;
  const autoGenerateId = overrides?.autoGenerateId ?? meta?.autoGenerateId;

  const props = getEntityProps(entityClass);
  const propEntries = Object.entries(props).filter(
    (entry): entry is [string, EntityPropMeta] => Boolean(entry[1]),
  );
  const proto = (entityClass.prototype ?? {}) as object;
  const derivedColumns: Record<string, PgColumnDef> = {};
  let primaryField: (keyof E & string) | undefined;

  for (const [field, prop] of propEntries) {
    if (prop.primary) primaryField = field as keyof E & string;
    const type = propToPgType(proto, field, prop);
    const column =
      field === 'deletedAt' && softDeleteColumn
        ? softDeleteColumn
        : (prop.column ?? camelToSnake(field));
    derivedColumns[field] = {
      column,
      ...(type && { type }),
      ...(prop.hidden && { hidden: true }),
      ...(prop.select === false && { select: false }),
    };
  }

  const columns: Record<string, string | PgColumnDef> = propEntries.length
    ? { ...derivedColumns }
    : { ...(overrides?.columns ?? {}) };

  if (propEntries.length && overrides?.columns) {
    for (const [field, ov] of Object.entries(overrides.columns)) {
      if (!ov) continue;
      const spec = typeof ov === 'string' ? { column: ov } : ov;
      const base = derivedColumns[field];
      columns[field] = base ? { ...base, ...spec } : spec;
    }
  }

  return {
    ...overrides,
    table,
    columns,
    idField: overrides?.idField ?? primaryField ?? ('id' as keyof E & string),
    softDelete,
    ...(softDeleteColumn !== undefined && { softDeleteColumn }),
    ...(timestamps !== undefined && { timestamps }),
    ...(autoGenerateId !== undefined && { autoGenerateId }),
  };
}

export function toPgTable<E extends BaseRecord>(
  config: PgTableConfig<E>,
  entityClass?: Type<E>,
): NormalizedPgTable<E> {
  const columnKeys = Object.keys(config.columns ?? {});
  if (!columnKeys.length) {
    throw AppError.badRequest('RAW_SCHEMA_COLUMNS_REQUIRED');
  }
  const tableSql = quoteIdent(config.table);
  const idField = config.idField ?? ('id' as keyof E & string);
  const softDelete = Boolean(config.softDelete);
  const delSpec = config.columns.deletedAt;
  const delCol = typeof delSpec === 'string' ? delSpec : delSpec?.column;
  const softDeleteColumn = config.softDeleteColumn ?? delCol ?? 'deleted_at';

  const declared = new Set(columnKeys);
  const ts = config.timestamps;
  const includeCreated =
    ts === false
      ? false
      : ts === true
        ? true
        : typeof ts === 'object'
          ? ts.createdAt !== false
          : declared.has('createdAt');
  const includeUpdated =
    ts === false
      ? false
      : ts === true
        ? true
        : typeof ts === 'object'
          ? ts.updatedAt !== false
          : declared.has('updatedAt');

  const allowedFields = new Set<string>([
    idField,
    ...(includeCreated ? ['createdAt'] : []),
    ...(includeUpdated ? ['updatedAt'] : []),
    ...(softDelete ? ['deletedAt'] : []),
    ...columnKeys,
  ]);
  const fieldToColumn = new Map<string, string>();
  const columnToField = new Map<string, string>();
  const columnTypes = new Map<string, PgColumnType>();
  const fieldCoercers = new Map<string, ScalarCoercer>();
  const hiddenFields = new Set<string>();
  const unselectedFields = new Set<string>();
  const jsonFields = new Set<string>();

  for (const field of allowedFields) {
    const override =
      field === idField && !config.columns[idField] && config.idColumn
        ? config.idColumn
        : field === 'deletedAt' &&
            softDelete &&
            (config.softDeleteColumn || !config.columns.deletedAt)
          ? softDeleteColumn
          : undefined;
    const rawSpec = config.columns[field];
    const specCol =
      typeof rawSpec === 'string'
        ? rawSpec
        : (rawSpec?.column ?? camelToSnake(field));
    const specType = typeof rawSpec === 'object' ? rawSpec.type : undefined;
    const isHidden = typeof rawSpec === 'object' && Boolean(rawSpec.hidden);
    const isSelected =
      typeof rawSpec === 'object' ? rawSpec.select !== false : true;
    const column = override ?? specCol;

    quoteIdent(column);
    fieldToColumn.set(field, column);
    if (!columnToField.has(column)) columnToField.set(column, field);
    if (specType) {
      columnTypes.set(field, specType);
      const coercer = COERCER_BY_PG_TYPE[specType];
      if (coercer) fieldCoercers.set(field, coercer);
    }
    if (specType === 'json') jsonFields.add(field);
    if (isHidden) hiddenFields.add(field);
    if (!isSelected) unselectedFields.add(field);
  }

  if (entityClass?.prototype) {
    const props = getEntityProps(entityClass);
    for (const [f, m] of Object.entries(props)) {
      if (m?.hidden && allowedFields.has(f)) hiddenFields.add(f);
    }
    if (hiddenFields.size > 0) {
      applyExcludes(entityClass.prototype as object, hiddenFields);
    }
  }

  return {
    table: config.table,
    accentInsensitive: new Set(config.accentInsensitive),
    tableSql,
    idField,
    idColumn: fieldToColumn.get(idField) ?? camelToSnake(idField),
    autoGenerateId: config.autoGenerateId !== false,
    autoCreatedAt: includeCreated && allowedFields.has('createdAt'),
    autoUpdatedAt: includeUpdated && allowedFields.has('updatedAt'),
    softDelete,
    softDeleteColumn,
    softDeleteSql: quoteIdent(softDeleteColumn),
    fieldToColumn,
    columnToField,
    columnTypes,
    fieldCoercers,
    allowedFields,
    selectFields: [...allowedFields].filter((f) => !unselectedFields.has(f)),
    hiddenFields,
    unselectedFields,
    jsonFields,
    mapper: config.mapper,
  };
}

export function pgColumn<E extends BaseRecord>(
  field: string,
  table: NormalizedPgTable<E>,
): string {
  const column = table.allowedFields.has(field)
    ? table.fieldToColumn.get(field)
    : undefined;
  if (!column) throw AppError.badRequest('QUERY_FIELD_NOT_ALLOWED');
  return quoteIdent(column);
}

function toColValue<E extends BaseRecord>(
  field: string,
  value: unknown,
  table: NormalizedPgTable<E>,
): unknown {
  return table.jsonFields.has(field) && value !== null && value !== undefined
    ? JSON.stringify(value)
    : value;
}

export function hydratePgRow<E extends BaseRecord>(
  row: Record<string, unknown>,
  table: NormalizedPgTable<E>,
  opts?: { entityClass?: Type<E>; lean?: boolean; customSelect?: boolean },
): E {
  if (table.mapper && !opts?.customSelect && !opts?.lean) {
    return hideFields(table.mapper(row), table.hiddenFields);
  }
  const target = (
    !opts?.lean && opts?.entityClass?.prototype
      ? Object.create(opts.entityClass.prototype as object)
      : {}
  ) as Record<string, unknown>;

  for (const [col, val] of Object.entries(row)) {
    const field = table.columnToField.get(col) ?? snakeToCamel(col);
    const coercer = table.fieldCoercers.get(field);
    const coerced =
      val === null || val === undefined || !coercer ? val : coercer(val);
    Object.defineProperty(target, field, {
      value: coerced,
      enumerable: !table.hiddenFields.has(field),
      writable: true,
      configurable: true,
    });
  }

  return hideFields(target, table.hiddenFields) as E;
}

const SCALAR_OPS: Record<string, string> = {
  $gt: '>',
  $gte: '>=',
  $lt: '<',
  $lte: '<=',
};

interface WhereFragment {
  sql: string;
  compound?: 'and' | 'or';
  parenthesized?: boolean;
}

export interface WhereSqlOpts {
  requireFilter?: boolean;
  withDeleted?: boolean;
  startIndex?: number;
}

function assertScalarVal(val: unknown, isJson: boolean): void {
  if (typeof val === 'function' || typeof val === 'symbol') {
    throw AppError.badRequest('VALIDATION_ERROR');
  }
  if (isJson) {
    if (
      typeof val === 'object' &&
      val !== null &&
      !Array.isArray(val) &&
      !(val instanceof Date) &&
      !isPlainObject(val)
    ) {
      throw AppError.badRequest('VALIDATION_ERROR');
    }
    return;
  }
  if (
    typeof val === 'object' &&
    val !== null &&
    !(val instanceof Date) &&
    !Buffer.isBuffer(val)
  ) {
    throw AppError.badRequest('VALIDATION_ERROR');
  }
}

interface OpCtx<E extends BaseRecord> {
  key: string;
  col: string;
  val: unknown;
  start: number;
  table: NormalizedPgTable<E>;
  params: unknown[];
}

type OpCompiler = <E extends BaseRecord>(ctx: OpCtx<E>) => WhereFragment;

function compileNull(col: string, neg: boolean): string {
  return neg ? `${col} IS NOT NULL` : `${col} IS NULL`;
}

function compileJson(col: string, ph: string, sym: '=' | '<>'): string {
  return `${col}::jsonb ${sym} ${ph}::jsonb`;
}

function compileEq<E extends BaseRecord>(
  ctx: OpCtx<E> & { neg: boolean },
): string {
  const { key, col, val, neg, start, table, params } = ctx;
  if (val === null) return compileNull(col, neg);
  const isJson = table.jsonFields.has(key);
  assertScalarVal(val, isJson);
  params.push(toColValue(key, val, table));
  const ph = `$${start + params.length - 1}`;
  const sym = neg ? '<>' : '=';
  return isJson ? compileJson(col, ph, sym) : `${col} ${sym} ${ph}`;
}

function compileScalar(sym: string): OpCompiler {
  return ({ col, val, start, params }) => {
    if (val === null) throw AppError.badRequest('VALIDATION_ERROR');
    assertScalarVal(val, false);
    params.push(val);
    return { sql: `${col} ${sym} $${start + params.length - 1}` };
  };
}

function compileIn<E extends BaseRecord>(
  ctx: OpCtx<E>,
  neg: boolean,
): WhereFragment {
  const { key, col, val, start, table, params } = ctx;
  if (!Array.isArray(val)) throw AppError.badRequest('VALIDATION_ERROR');
  if (!val.length) return { sql: neg ? '1 = 1' : '1 = 0' };
  if (val.some((item) => item === undefined)) {
    throw AppError.badRequest('VALIDATION_ERROR');
  }
  const isJson = table.jsonFields.has(key);
  const hasNull = val.some((item) => item === null);
  const items = val.filter((item) => item !== null);
  if (!items.length) return { sql: compileNull(col, neg) };

  const colExpr = isJson ? `${col}::jsonb` : col;
  const list = items
    .map((it) => {
      assertScalarVal(it, isJson);
      params.push(toColValue(key, it, table));
      const p = `$${start + params.length - 1}`;
      return isJson ? `${p}::jsonb` : p;
    })
    .join(', ');
  const base = `${colExpr} ${neg ? 'NOT IN' : 'IN'} (${list})`;
  if (!hasNull) return { sql: base };
  if (!neg) {
    return {
      sql: `(${base} OR ${compileNull(col, false)})`,
      compound: 'or',
      parenthesized: true,
    };
  }
  return {
    sql: `(${base} AND ${compileNull(col, true)})`,
    compound: 'and',
    parenthesized: true,
  };
}

function compileLike<E extends BaseRecord>(
  ctx: OpCtx<E>,
  insensitive: boolean,
): WhereFragment {
  const { key, col, val, start, table, params } = ctx;
  if (
    typeof val !== 'string' &&
    typeof val !== 'number' &&
    typeof val !== 'boolean'
  ) {
    throw AppError.badRequest('VALIDATION_ERROR');
  }
  if (insensitive && table.accentInsensitive.has(key)) {
    const index = start + params.length;
    params.push(VIETNAMESE_MARKS, 'dD', String(val));
    const map = `$${index}, $${index + 1}`;
    return {
      sql: `translate(normalize(${col}, NFD), ${map}) ILIKE translate(normalize($${index + 2}, NFD), ${map}) ESCAPE '\\'`,
    };
  }
  const kw = insensitive ? 'ILIKE' : 'LIKE';
  params.push(String(val));
  return { sql: `${col} ${kw} $${start + params.length - 1} ESCAPE '\\'` };
}

const OP_COMPILERS: Record<string, OpCompiler> = {
  $eq: (ctx) => ({ sql: compileEq({ ...ctx, neg: false }) }),
  $ne: (ctx) => ({ sql: compileEq({ ...ctx, neg: true }) }),
  ...Object.fromEntries(
    Object.entries(SCALAR_OPS).map(([op, sym]) => [op, compileScalar(sym)]),
  ),
  $in: (ctx) => compileIn(ctx, false),
  $nin: (ctx) => compileIn(ctx, true),
  $like: (ctx) => compileLike(ctx, false),
  $ilike: (ctx) => compileLike(ctx, true),
};

function joinFragments(
  fragments: WhereFragment[],
  kind: 'and' | 'or',
): WhereFragment | undefined {
  if (!fragments.length) return undefined;
  if (fragments.length === 1) return fragments[0];
  if (kind === 'or') {
    const joined = fragments
      .map((f) =>
        f.compound === 'and' && !f.parenthesized ? `(${f.sql})` : f.sql,
      )
      .join(' OR ');
    return { sql: `(${joined})`, compound: 'or', parenthesized: true };
  }
  const joined = fragments
    .map((f) => (f.compound && !f.parenthesized ? `(${f.sql})` : f.sql))
    .join(' AND ');
  return { sql: joined, compound: 'and' };
}

type NodeStep =
  | { kind: 'logic'; key: '$and' | '$or'; val: unknown }
  | { kind: 'eq'; key: string; val: unknown }
  | { kind: 'check'; key: string }
  | { kind: 'op'; key: string; op: string; val: unknown };

function toNodeSteps<E extends BaseRecord>(
  node: Record<string, unknown>,
  table: NormalizedPgTable<E>,
): NodeStep[] {
  return Object.entries(node).flatMap<NodeStep>(([key, val]) => {
    if (val === undefined) return [];
    if (key === '$and' || key === '$or') return [{ kind: 'logic', key, val }];
    const isDirectJson =
      table.jsonFields.has(key) &&
      isPlainObject(val) &&
      !Object.keys(val).some((k) => k.startsWith('$'));
    if (val === null || !isPlainObject(val) || isDirectJson) {
      return [{ kind: 'eq', key, val }];
    }
    const ops = Object.entries(val).filter(([, opVal]) => opVal !== undefined);
    return ops.length
      ? ops.map(([op, opVal]) => ({ kind: 'op', key, op, val: opVal }))
      : [{ kind: 'check', key }];
  });
}

function compileNode<E extends BaseRecord>(
  node: unknown,
  table: NormalizedPgTable<E>,
  params: unknown[],
  start: number,
): WhereFragment | undefined {
  if (node === undefined) return undefined;
  if (!isPlainObject(node)) throw AppError.badRequest('VALIDATION_ERROR');

  const parts: WhereFragment[] = [];
  for (const step of toNodeSteps(node, table)) {
    if (step.kind === 'logic') {
      if (!Array.isArray(step.val)) {
        throw AppError.badRequest('VALIDATION_ERROR');
      }
      if (step.key === '$or' && !step.val.length) {
        parts.push({ sql: '1 = 0' });
        continue;
      }
      const subs = step.val
        .map((sub) => compileNode(sub, table, params, start))
        .filter((f): f is WhereFragment => Boolean(f));
      const comb = joinFragments(subs, step.key === '$or' ? 'or' : 'and');
      if (comb) parts.push(comb);
      continue;
    }

    const col = pgColumn(step.key, table);
    if (step.kind === 'check') continue;
    if (step.kind === 'eq') {
      parts.push({
        sql: compileEq({
          key: step.key,
          col,
          val: step.val,
          neg: false,
          start,
          table,
          params,
        }),
      });
      continue;
    }

    const compiler = Object.hasOwn(OP_COMPILERS, step.op)
      ? OP_COMPILERS[step.op]
      : undefined;
    if (!compiler) throw AppError.badRequest('QUERY_OPERATOR_NOT_ALLOWED');
    parts.push(
      compiler({
        key: step.key,
        col,
        val: step.val,
        start,
        table,
        params,
      }),
    );
  }
  return joinFragments(parts, 'and');
}

export function compileWhere<E extends BaseRecord>(
  where: WhereFilter<E> | undefined,
  table: NormalizedPgTable<E>,
  opts?: WhereSqlOpts,
): CompiledSql {
  if (opts?.requireFilter && !hasFilter(where, table.jsonFields)) {
    throw AppError.badRequest('EMPTY_FILTER_FORBIDDEN');
  }
  const params: unknown[] = [];
  const userFrag = compileNode(where, table, params, opts?.startIndex ?? 1);
  if (opts?.requireFilter && !userFrag) {
    throw AppError.badRequest('EMPTY_FILTER_FORBIDDEN');
  }
  if (!table.softDelete || opts?.withDeleted) {
    return { sql: userFrag?.sql ?? '', params };
  }
  const softCond = `${table.softDeleteSql} IS NULL`;
  if (!userFrag) return { sql: softCond, params };
  const wrapped =
    userFrag.compound && !userFrag.parenthesized
      ? `(${userFrag.sql})`
      : userFrag.sql;
  return { sql: `${wrapped} AND ${softCond}`, params };
}

export function compileSelect<E extends BaseRecord>(
  opts: Pick<QueryOptions<E>, 'select'> | undefined,
  table: NormalizedPgTable<E>,
  extraFields: readonly string[] = [],
): string {
  const base = opts?.select?.length ? opts.select : table.selectFields;
  return [...new Set([...base, ...extraFields])]
    .map((f) => `${pgColumn(f, table)} AS ${quoteIdent(f)}`)
    .join(', ');
}

function compileOrderBy<E extends BaseRecord>(
  sort: QueryOptions<E>['sort'] | undefined,
  table: NormalizedPgTable<E>,
): string {
  if (!sort) return '';
  const entries = Object.entries(sort).filter(
    (e): e is [string, SortOrder] => e[1] !== undefined,
  );
  if (!entries.length) return '';
  const parts = entries.map(([field, dir]) => {
    const col = pgColumn(field, table);
    if (dir !== 'asc' && dir !== 'desc') {
      throw AppError.badRequest('QUERY_SORT_NOT_ALLOWED');
    }
    return `${col} ${dir === 'asc' ? 'ASC' : 'DESC'}`;
  });
  return `ORDER BY ${parts.join(', ')}`;
}

export function compileScopedWhere<E extends BaseRecord>(
  table: NormalizedPgTable<E>,
  where: WhereFilter<E> | undefined,
  opts?: QueryOptions<E>,
): CompiledSql {
  return compileWhere(withScope(where, opts?.scope, table.jsonFields), table, {
    withDeleted: opts?.withDeleted,
  });
}

export function compilePageSql<E extends BaseRecord>(params: {
  table: NormalizedPgTable<E>;
  where: WhereFilter<E>;
  opts: QueryOptions<E> | undefined;
  fetchLimit: number;
  offset: number;
}): CompiledSql {
  const { table, where, opts, fetchLimit, offset } = params;
  const sort = pageSort(
    opts?.sort,
    table.idField,
    table.allowedFields.has('createdAt'),
  );
  const base = compileSelectSql({
    table,
    where,
    opts: { ...opts, sort },
    limit: fetchLimit,
  });
  const sqlParams = [...base.params, offset];
  return { sql: `${base.sql} OFFSET $${sqlParams.length}`, params: sqlParams };
}

export async function execUpsertGroups<E extends BaseRecord>(params: {
  tx: PgClient;
  rows: readonly Record<string, unknown>[];
  conflictFields: readonly (keyof E & string)[];
  requestedChunk: number;
  table: NormalizedPgTable<E>;
}): Promise<number> {
  const groups = groupByKeys(stampRows(params.rows, params.table));
  let count = 0;
  for (const group of groups) {
    count += await execChunked({
      tx: params.tx,
      group,
      requestedChunk: params.requestedChunk,
      compile: (batch) =>
        compileUpsert(batch, params.conflictFields, params.table),
    });
  }
  return count;
}

export function stampRows<E extends BaseRecord>(
  rows: readonly object[],
  table: NormalizedPgTable<E>,
): Record<string, unknown>[] {
  const now = new Date();
  return rows.map((row) => {
    const rec = { ...(row as Record<string, unknown>) };
    if (table.autoGenerateId && rec[table.idField] === undefined) {
      rec[table.idField] = randomUUID();
    }
    if (table.autoCreatedAt && rec.createdAt === undefined) rec.createdAt = now;
    if (table.autoUpdatedAt && rec.updatedAt === undefined) rec.updatedAt = now;
    return rec;
  });
}

export function compileInsert<E extends BaseRecord>(
  rows: readonly Record<string, unknown>[],
  table: NormalizedPgTable<E>,
  returning?: string,
): CompiledSql {
  const ret = returning ? ` RETURNING ${returning}` : '';
  const fields = batchFields(rows);
  if (!fields.length) {
    if (rows.length !== 1) throw AppError.badRequest('EMPTY_INSERT_FORBIDDEN');
    return {
      sql: `INSERT INTO ${table.tableSql} DEFAULT VALUES${ret}`,
      params: [],
    };
  }
  const colsSql = fields.map((f) => pgColumn(f, table)).join(', ');
  const params: unknown[] = [];
  const tuples = rows.map((row) => {
    const vals = fields.map((field) => {
      const val = row[field];
      if (val === undefined) return 'DEFAULT';
      params.push(toColValue(field, val, table));
      return `$${params.length}`;
    });
    return `(${vals.join(', ')})`;
  });
  return {
    sql: `INSERT INTO ${table.tableSql} (${colsSql}) VALUES ${tuples.join(', ')}${ret}`,
    params,
  };
}

function compileUpsert<E extends BaseRecord>(
  rows: readonly Record<string, unknown>[],
  conflictFields: readonly (keyof E & string)[],
  table: NormalizedPgTable<E>,
): CompiledSql {
  const fields = batchFields(rows);
  const insert = compileInsert(rows, table);
  const conflictCols = conflictFields.map((f) => pgColumn(f, table));
  const excluded = new Set<string>([
    table.idField,
    'createdAt',
    ...conflictFields,
  ]);
  const updateCols = fields
    .filter((f) => !excluded.has(f))
    .map((f) => pgColumn(f, table));
  const conflictSql = updateCols.length
    ? `ON CONFLICT (${conflictCols.join(', ')}) DO UPDATE SET ${updateCols.map((c) => `${c} = EXCLUDED.${c}`).join(', ')}`
    : `ON CONFLICT (${conflictCols.join(', ')}) DO NOTHING`;
  return { sql: `${insert.sql} ${conflictSql}`, params: insert.params };
}

export async function execChunked(params: {
  tx: PgClient;
  group: readonly Record<string, unknown>[];
  requestedChunk: number;
  compile: (batch: Record<string, unknown>[]) => CompiledSql;
}): Promise<number> {
  const colCount = Math.max(1, batchFields(params.group).length);
  const maxRows = Math.max(1, Math.floor(60_000 / colCount));
  const step = Math.max(1, Math.min(params.requestedChunk, maxRows));
  let count = 0;
  for (const batch of chunk(params.group, step)) {
    const compiled = params.compile(batch);
    const res = await params.tx.query(compiled.sql, compiled.params);
    count += res.rowCount ?? batch.length;
  }
  return count;
}

export function compileSelectSql<E extends BaseRecord>(params: {
  table: NormalizedPgTable<E>;
  where?: WhereFilter<E>;
  opts?: QueryOptions<E>;
  limit: number;
  extra?: readonly string[];
}): CompiledSql {
  const { table, where, opts, limit, extra = [] } = params;
  const selectSql = compileSelect(opts, table, extra);
  const scoped = withScope(where, opts?.scope, table.jsonFields);
  const compiled = compileWhere(scoped, table, {
    withDeleted: opts?.withDeleted,
  });
  const orderSql = compileOrderBy(opts?.sort, table);
  const sqlParams = [...compiled.params, limit];
  const whereSql = compiled.sql ? `WHERE ${compiled.sql}` : '';
  const sql = [
    `SELECT ${selectSql} FROM ${table.tableSql}`,
    whereSql,
    orderSql,
    `LIMIT $${sqlParams.length}`,
  ]
    .filter(Boolean)
    .join(' ');
  return { sql, params: sqlParams };
}

export function compileUpdateSql<E extends BaseRecord>(
  table: NormalizedPgTable<E>,
  where: WhereFilter<E>,
  data: object,
  singleRow: boolean,
): CompiledSql {
  const rec = { ...(data as Record<string, unknown>) };
  if (!Object.values(rec).some((v) => v !== undefined)) {
    throw AppError.badRequest('EMPTY_UPDATE_FORBIDDEN');
  }
  if (table.autoUpdatedAt && rec.updatedAt === undefined) {
    rec.updatedAt = new Date();
  }
  const params: unknown[] = [];
  const sets: string[] = [];
  for (const [f, v] of Object.entries(rec)) {
    if (v === undefined) continue;
    params.push(toColValue(f, v, table));
    sets.push(`${pgColumn(f, table)} = $${params.length}`);
  }
  const cw = compileWhere(where, table, {
    requireFilter: true,
    startIndex: params.length + 1,
  });
  params.push(...cw.params);
  const setSql = sets.join(', ');
  if (!singleRow) {
    return {
      sql: `UPDATE ${table.tableSql} SET ${setSql} WHERE ${cw.sql}`,
      params,
    };
  }
  const ret = compileSelect(undefined, table);
  if (hasSinglePk(where, table.idField)) {
    return {
      sql: `UPDATE ${table.tableSql} SET ${setSql} WHERE ${cw.sql} RETURNING ${ret}`,
      params,
    };
  }
  const idCol = quoteIdent(table.idColumn);
  return {
    sql: `WITH "_target" AS (SELECT ${idCol} FROM ${table.tableSql} WHERE ${cw.sql} LIMIT 1 FOR UPDATE) UPDATE ${table.tableSql} SET ${setSql} WHERE ${idCol} = (SELECT ${idCol} FROM "_target") RETURNING ${ret}`,
    params,
  };
}

export function compileDeleteSql<E extends BaseRecord>(
  table: NormalizedPgTable<E>,
  where: WhereFilter<E>,
  singleRow: boolean,
  hard?: boolean,
): CompiledSql {
  const directPk = singleRow && hasSinglePk(where, table.idField);
  const idCol = quoteIdent(table.idColumn);

  if (table.softDelete && !hard) {
    const now = new Date();
    const sets = [`${table.softDeleteSql} = $1`];
    if (table.autoUpdatedAt) {
      sets.push(`${pgColumn('updatedAt', table)} = $1`);
    }
    const cw = compileWhere(where, table, {
      requireFilter: true,
      withDeleted: false,
      startIndex: 2,
    });
    const setSql = sets.join(', ');
    const sql =
      !singleRow || directPk
        ? `UPDATE ${table.tableSql} SET ${setSql} WHERE ${cw.sql}`
        : `WITH "_target" AS (SELECT ${idCol} FROM ${table.tableSql} WHERE ${cw.sql} LIMIT 1 FOR UPDATE) UPDATE ${table.tableSql} SET ${setSql} WHERE ${idCol} = (SELECT ${idCol} FROM "_target")`;
    return { sql, params: [now, ...cw.params] };
  }

  const cw = compileWhere(where, table, {
    requireFilter: true,
    withDeleted: Boolean(hard),
  });
  const sql =
    !singleRow || directPk
      ? `DELETE FROM ${table.tableSql} WHERE ${cw.sql}`
      : `WITH "_target" AS (SELECT ${idCol} FROM ${table.tableSql} WHERE ${cw.sql} LIMIT 1 FOR UPDATE) DELETE FROM ${table.tableSql} WHERE ${idCol} = (SELECT ${idCol} FROM "_target")`;
  return { sql, params: cw.params };
}

export function compileRestoreSql<E extends BaseRecord>(
  table: NormalizedPgTable<E>,
  id: string,
  opts?: ActionContext<E>,
): CompiledSql {
  const base = {
    [table.idField]: id,
    deletedAt: { $ne: null },
  } as WhereFilter<E>;
  const sets = [`${table.softDeleteSql} = NULL`];
  const prefixParams: unknown[] = [];
  if (table.autoUpdatedAt) {
    prefixParams.push(new Date());
    sets.push(`${pgColumn('updatedAt', table)} = $1`);
  }
  const cw = compileWhere(
    withScope(base, opts?.scope, table.jsonFields),
    table,
    {
      requireFilter: true,
      withDeleted: true,
      startIndex: prefixParams.length + 1,
    },
  );
  return {
    sql: `UPDATE ${table.tableSql} SET ${sets.join(', ')} WHERE ${cw.sql} RETURNING ${compileSelect(undefined, table)}`,
    params: [...prefixParams, ...cw.params],
  };
}
