import type { Type } from '@nestjs/common';
import type { Writable } from 'stream';
import type { BaseRecord } from '@/common/entity/base.entity';
import { AppError, type ErrorDetail } from '@/common/errors/app.error';
import type { AuthUser } from '@/common/interfaces/auth-user';
import { readProp } from '@/common/utils';
import {
  collectEntityProps,
  getExcelColumns,
  getSourceEntity,
} from '@/infra/dto/field.decorator';
import {
  cellToText,
  errorBuffer,
  parseExcelBuffer,
  resolveColumns,
  templateBuffer,
  writeWorkbook,
  type ColumnDef,
  type RawSheetRow,
  type ResolvedColumn,
} from '@/infra/excel/workbook';
import {
  resolveScopeClause,
  type ParsedQuery,
  type QueryParseConfig,
} from '@/infra/query/query.pipe';
import {
  DEFAULT_MANY_LIMIT,
  EXPORT_STREAM_BATCH_SIZE,
  IMPORT_CHUNK_SIZE,
  MAX_IMPORT_ROWS,
  type BaseRepository,
  type TxHandle,
  type WhereFilter,
} from '@/infra/repositories/common/repository';
import {
  formatKeyDisplay,
  mergeBatchIssues,
  reconcileConflicts,
  rowKeySig,
  summarizeRows,
  validateRows,
} from './row-validator';

export const IMPORT_CONFLICT_STRATEGIES = ['upsert', 'skip', 'error'] as const;
export type ImportConflictStrategy =
  (typeof IMPORT_CONFLICT_STRATEGIES)[number];

export const IMPORT_COMMIT_MODES = ['all-or-nothing', 'partial'] as const;
export type ImportCommitMode = (typeof IMPORT_COMMIT_MODES)[number];

export interface RowIssue extends ErrorDetail {
  rowIndex?: number;
}

export type ImportRow<C extends object = Record<string, unknown>> =
  | {
      rowNumber: number;
      status: 'VALID';
      raw: Record<string, unknown>;
      data: C;
    }
  | {
      rowNumber: number;
      status: 'EXISTS_WILL_UPDATE';
      raw: Record<string, unknown>;
      data: C;
      existingId: string;
    }
  | {
      rowNumber: number;
      status: 'EXISTS_WILL_SKIP';
      raw: Record<string, unknown>;
      data: C;
    }
  | {
      rowNumber: number;
      status: 'INVALID' | 'DUPLICATE_IN_FILE';
      raw: Record<string, unknown>;
      errors: ErrorDetail[];
    };

export interface ImportSummary {
  total: number;
  valid: number;
  invalid: number;
  willCreate: number;
  willUpdate: number;
  willSkip: number;
}

export interface ImportValidationResult<
  C extends object = Record<string, unknown>,
> {
  summary: ImportSummary;
  rows: ImportRow<C>[];
}

export interface ImportCommitResult {
  created: number;
  updated: number;
  skipped: number;
  failed: number;
}

export interface ImportContext<E extends BaseRecord> {
  user: AuthUser;
  tx?: TxHandle;
  existing: ReadonlyMap<string, E>;
  mode: ImportCommitMode;
}

export interface ImportConfig<E extends BaseRecord, I extends object> {
  enabled?: boolean;
  onConflict?: ImportConflictStrategy;
  mode?: ImportCommitMode;
  chunkSize?: number;
  validateBatch?: (
    rows: I[],
    ctx: ImportContext<E>,
  ) => Promise<RowIssue[]> | RowIssue[];
  beforeSave?: (
    rows: I[],
    ctx: ImportContext<E>,
  ) => Promise<object[]> | object[];
  afterCommit?: (
    result: ImportCommitResult,
    ctx: { user: AuthUser },
  ) => Promise<void> | void;
}

export interface ExportConfig {
  enabled?: boolean;
  fileName?: string;
  batchSize?: number;
}

export type ImportOption<E extends BaseRecord, I extends object> =
  | boolean
  | ImportConfig<E, I>;

export type ExportOption = boolean | ExportConfig;

export function importConfig<E extends BaseRecord, I extends object>(
  opt?: ImportOption<E, I>,
): ImportConfig<E, I> | null {
  if (!opt) return null;
  if (opt === true) return { enabled: true };
  return opt.enabled === false ? null : { ...opt, enabled: true };
}

export function exportConfig(opt?: ExportOption): ExportConfig | null {
  if (!opt) return null;
  if (opt === true) return { enabled: true };
  return opt.enabled === false ? null : { ...opt, enabled: true };
}

export interface ImportPayload {
  buffer?: Buffer;
  rows?: Record<string, unknown>[];
  onConflict?: ImportConflictStrategy;
  mode?: ImportCommitMode;
}

export interface ExchangeConfig<
  E extends BaseRecord,
  I extends object = Partial<E>,
> extends QueryParseConfig<E> {
  entity: Type<E>;
  dto?: { condition?: Type<unknown>; import?: Type<I> };
  columns?: Partial<Record<keyof E & string, ColumnDef>> &
    Record<string, ColumnDef>;
  import?: ImportOption<E, I>;
  export?: ExportOption;
}

function primaryField<E extends BaseRecord>(
  entityClass?: Type<E>,
  dtoClass?: Type<unknown>,
): keyof E & string {
  const target = entityClass ?? getSourceEntity(dtoClass);
  if (target) {
    const props = collectEntityProps(target);
    const pk = Object.entries(props).find(([, p]) => p?.primary)?.[0];
    if (pk) return pk as keyof E & string;
  }
  return 'id' as keyof E & string;
}

async function preloadExisting<E extends BaseRecord, I extends object>(params: {
  rows: ImportRow<I>[];
  keyCols: readonly ResolvedColumn[];
  pkField: keyof E & string;
  activeScope: Record<string, unknown> | null;
  withDeleted: boolean;
  repo: BaseRepository<E>;
}): Promise<{ existing: Map<string, E>; allowedIds: Set<string> }> {
  const { rows, keyCols, pkField, activeScope, withDeleted, repo } = params;
  const existing = new Map<string, E>();
  const allowedIds = new Set<string>();
  const isSingle = keyCols.length === 1;
  const keyField = keyCols[0]!.field;
  const step = isSingle
    ? IMPORT_CHUNK_SIZE
    : Math.max(1, Math.floor(IMPORT_CHUNK_SIZE / keyCols.length));

  const tupleSigs = new Set<string>();
  const items: (string | Record<string, unknown>)[] = isSingle
    ? [
        ...new Set(
          rows.flatMap((r) =>
            r.status === 'VALID'
              ? [cellToText(readProp(r.data, keyField))]
              : [],
          ),
        ),
      ].filter(Boolean)
    : [];

  if (!isSingle) {
    const seen = new Map<string, Record<string, unknown>>();
    for (const r of rows) {
      if (r.status !== 'VALID') continue;
      const entries = keyCols
        .map((col) => [col.field, readProp(r.data, col.field)] as const)
        .filter(
          ([, v]) => v !== undefined && v !== null && cellToText(v) !== '',
        );
      if (entries.length === keyCols.length) {
        const sig = rowKeySig(r.data, keyCols);
        tupleSigs.add(sig);
        seen.set(sig, Object.fromEntries(entries));
      }
    }
    items.push(...seen.values());
  }

  for (let i = 0; i < items.length; i += step) {
    const slice = items.slice(i, i + step);
    const fetchLimit = Math.max(DEFAULT_MANY_LIMIT, slice.length * 4);
    const where = (
      isSingle ? { [keyField]: { $in: slice } } : { $or: slice }
    ) as WhereFilter<E>;

    const found = await repo.getMany(where, {
      limit: fetchLimit,
      withDeleted,
      lean: true,
    });
    for (const item of found) {
      const sig = isSingle
        ? cellToText(readProp(item, keyField))
        : rowKeySig(item, keyCols);
      if (!sig || (!isSingle && !tupleSigs.has(sig))) continue;
      const prev = existing.get(sig);
      if (!prev || (prev.deletedAt != null && item.deletedAt == null)) {
        existing.set(sig, item);
      }
    }
    if (!activeScope || found.length === 0) continue;

    const scopedRows = await repo.getMany(
      { $and: [where, activeScope] } as WhereFilter<E>,
      { select: [pkField], limit: fetchLimit, withDeleted, lean: true },
    );
    for (const sr of scopedRows) {
      const idText = cellToText(readProp(sr, pkField));
      if (idText) allowedIds.add(idText);
    }
  }
  return { existing, allowedIds };
}

async function reconcileRows<E extends BaseRecord, I extends object>(params: {
  rows: ImportRow<I>[];
  keyCols: readonly ResolvedColumn[];
  onConflict: ImportConflictStrategy;
  resource: ExchangeConfig<E, I>;
  repo: BaseRepository<E>;
  user: AuthUser;
}): Promise<{ rows: ImportRow<I>[]; existing: Map<string, E> }> {
  const { rows, keyCols, onConflict, resource, repo, user } = params;
  if (!keyCols.length) return { rows, existing: new Map<string, E>() };

  const pkField = primaryField(
    resource.entity ?? repo.entityClass,
    resource.dto?.import,
  );
  const activeScope = resolveScopeClause(resource.scope, user);
  const { existing, allowedIds } = await preloadExisting({
    rows,
    keyCols,
    pkField,
    activeScope,
    withDeleted: Boolean(resource.softDelete),
    repo,
  });

  const checked = activeScope
    ? rows.map((row): ImportRow<I> => {
        if (row.status !== 'VALID') return row;
        const sig = rowKeySig(row.data, keyCols);
        const matched = existing.get(sig);
        const matchedId = matched
          ? cellToText(readProp(matched, pkField)) || sig
          : '';
        if (!matched || allowedIds.has(matchedId)) return row;
        const display = formatKeyDisplay(row.data, keyCols);
        return {
          rowNumber: row.rowNumber,
          status: 'INVALID',
          raw: row.raw,
          errors: [
            {
              field: display.primaryField,
              code: 'FORBIDDEN_SCOPE',
              message: `${display.label} "${display.value}" thuộc phạm vi đơn vị khác`,
            },
          ],
        };
      })
    : rows;

  return {
    rows: reconcileConflicts(checked, existing, keyCols, onConflict),
    existing,
  };
}

async function extractRawRows(
  payload: ImportPayload,
  cols: ResolvedColumn[],
): Promise<RawSheetRow[]> {
  if (payload.buffer !== undefined) {
    return parseExcelBuffer(payload.buffer, cols);
  }
  if (Array.isArray(payload.rows)) {
    if (!payload.rows.length) throw AppError.badRequest('IMPORT_EMPTY_FILE');
    if (payload.rows.length > MAX_IMPORT_ROWS) {
      throw AppError.badRequest('IMPORT_MAX_ROWS_EXCEEDED');
    }
    return payload.rows.map((raw, idx) => ({
      rowNumber: idx + 2,
      raw: raw && typeof raw === 'object' ? raw : {},
    }));
  }
  throw AppError.badRequest('VALIDATION_ERROR');
}

export function exchangeColumns<E extends BaseRecord, I extends object>(
  resource: ExchangeConfig<E, I>,
  mode: 'import' | 'export',
): ResolvedColumn[] {
  const source = resource.columns ?? getExcelColumns(resource.dto?.import);
  return resolveColumns(source, mode);
}

async function evaluateImport<E extends BaseRecord, I extends object>(
  payload: ImportPayload,
  resource: ExchangeConfig<E, I>,
  repo: BaseRepository<E>,
  user: AuthUser,
) {
  const cols = exchangeColumns(resource, 'import');
  if (!cols.length) throw AppError.badRequest('IMPORT_COLUMNS_NOT_CONFIGURED');

  const ImportDto = resource.dto?.import;
  if (!ImportDto) throw AppError.badRequest('IMPORT_DTO_NOT_CONFIGURED');

  const importCfg = importConfig(resource.import);
  const keyCols = cols.filter((c) => c.key);
  const onConflict: ImportConflictStrategy =
    payload.onConflict ?? importCfg?.onConflict ?? 'upsert';
  const mode: ImportCommitMode =
    payload.mode ?? importCfg?.mode ?? 'all-or-nothing';

  const rawRows = await extractRawRows(payload, cols);
  const initialRows = validateRows<I>(rawRows, cols, keyCols, ImportDto);

  const preloaded = await reconcileRows({
    rows: initialRows,
    keyCols,
    onConflict,
    resource,
    repo,
    user,
  });
  let rows = preloaded.rows;
  const existing = preloaded.existing;

  if (importCfg?.validateBatch) {
    const candidateIndices: number[] = [];
    const candidateDtos: I[] = [];
    rows.forEach((r, idx) => {
      if (r.status === 'VALID' || r.status === 'EXISTS_WILL_UPDATE') {
        candidateIndices.push(idx);
        candidateDtos.push(r.data);
      }
    });
    if (candidateDtos.length) {
      const issues = await importCfg.validateBatch(candidateDtos, {
        user,
        existing,
        mode,
      });
      rows = mergeBatchIssues(rows, candidateIndices, issues);
    }
  }

  const result: ImportValidationResult<I> = {
    rows,
    summary: summarizeRows(rows),
  };
  return { cols, keyCols, onConflict, mode, existing, result };
}

export function importTemplate<E extends BaseRecord, I extends object>(
  resource: ExchangeConfig<E, I>,
): Promise<Buffer> {
  return templateBuffer(exchangeColumns(resource, 'import'));
}

export async function validateImport<E extends BaseRecord, I extends object>(
  payload: ImportPayload,
  resource: ExchangeConfig<E, I>,
  repo: BaseRepository<E>,
  user: AuthUser,
): Promise<ImportValidationResult<I>> {
  const { result } = await evaluateImport(payload, resource, repo, user);
  return result;
}

export async function errorWorkbook<E extends BaseRecord, I extends object>(
  payload: ImportPayload,
  resource: ExchangeConfig<E, I>,
  repo: BaseRepository<E>,
  user: AuthUser,
): Promise<Buffer> {
  const { cols, result } = await evaluateImport(payload, resource, repo, user);
  return errorBuffer(
    cols,
    result.rows.map((row) => ({
      raw: row.raw,
      errorText:
        row.status === 'INVALID' || row.status === 'DUPLICATE_IN_FILE'
          ? row.errors.map((e) => e.message).join('; ')
          : '',
    })),
  );
}

export async function commitImport<E extends BaseRecord, I extends object>(
  payload: ImportPayload,
  resource: ExchangeConfig<E, I>,
  repo: BaseRepository<E>,
  user: AuthUser,
): Promise<ImportCommitResult> {
  const { keyCols, onConflict, mode, existing, result } = await evaluateImport(
    payload,
    resource,
    repo,
    user,
  );
  if (mode === 'all-or-nothing' && result.summary.invalid > 0) {
    const details = result.rows
      .flatMap((r) =>
        r.status === 'INVALID' || r.status === 'DUPLICATE_IN_FILE'
          ? [
              {
                field: r.errors[0]?.field,
                code: r.errors[0]?.code ?? 'INVALID_ROW',
                message: `Dòng ${r.rowNumber}: ${r.errors.map((e) => e.message).join('; ')}`,
              },
            ]
          : [],
      )
      .slice(0, 20);
    throw AppError.unprocessable('IMPORT_VALIDATION_FAILED', details);
  }

  const createRows = result.rows.filter(
    (r): r is Extract<ImportRow<I>, { status: 'VALID' }> =>
      r.status === 'VALID',
  );
  const updateRows = result.rows.filter(
    (r): r is Extract<ImportRow<I>, { status: 'EXISTS_WILL_UPDATE' }> =>
      r.status === 'EXISTS_WILL_UPDATE',
  );
  const allDtos = [
    ...createRows.map((r) => r.data),
    ...updateRows.map((r) => r.data),
  ];

  const importCfg = importConfig(resource.import);
  const chunkSize = importCfg?.chunkSize ?? IMPORT_CHUNK_SIZE;
  const keyFields = keyCols.map((c) => c.field as keyof E & string);
  const pkField = primaryField(
    resource.entity ?? repo.entityClass,
    resource.dto?.import,
  );
  const existingById = new Map<string, E>(
    [...existing.entries()].map(([sig, item]) => [
      typeof item[pkField] === 'string' && item[pkField]
        ? String(item[pkField])
        : sig,
      item,
    ]),
  );

  const preSaveCtx: ImportContext<E> = { user, existing, mode };
  const prepared: object[] =
    allDtos.length && importCfg?.beforeSave
      ? await importCfg.beforeSave(allDtos, preSaveCtx)
      : allDtos;

  const commitSummary = await repo.transactional(async (tx) => {
    const toCreate = prepared.slice(0, createRows.length);
    const toUpdate = prepared.slice(createRows.length).map((row, idx) => {
      const prev = existingById.get(updateRows[idx]?.existingId ?? '');
      const prevPk = prev?.[pkField];
      return {
        ...(prev && prevPk !== undefined && { [pkField]: prevPk }),
        ...(prev?.createdAt !== undefined && { createdAt: prev.createdAt }),
        ...row,
        updatedAt: new Date(),
        ...(resource.softDelete && { deletedAt: null }),
      };
    });

    if (keyFields.length > 0 && onConflict === 'upsert') {
      const merged = [...toCreate, ...toUpdate];
      if (merged.length) {
        await repo.upsertMany(merged, keyFields, { tx, chunkSize });
      }
    } else {
      if (toCreate.length) await repo.insertMany(toCreate, { tx, chunkSize });
      if (toUpdate.length && keyFields.length > 0) {
        await repo.upsertMany(toUpdate, keyFields, { tx, chunkSize });
      }
    }

    return {
      created: toCreate.length,
      updated: toUpdate.length,
      skipped: result.summary.willSkip,
      failed: result.summary.invalid,
    };
  });

  if (importCfg?.afterCommit) {
    await importCfg.afterCommit(commitSummary, { user });
  }
  return commitSummary;
}

export async function exportToWritable<
  E extends BaseRecord,
  I extends object,
>(params: {
  stream: Writable;
  cols: ResolvedColumn[];
  query: ParsedQuery<E>;
  resource: ExchangeConfig<E, I>;
  repo: BaseRepository<E>;
}): Promise<void> {
  const { stream, cols, query, resource, repo } = params;
  const exportCfg = exportConfig(resource.export);
  const selectFields = [...new Set(cols.map((c) => c.field))] as (keyof E &
    string)[];

  const batches = repo.streamKeyset(query.where, {
    select: selectFields,
    batchSize: exportCfg?.batchSize ?? EXPORT_STREAM_BATCH_SIZE,
    withDeleted: query.withDeleted,
  });

  await writeWorkbook(stream, cols, batches);
}
