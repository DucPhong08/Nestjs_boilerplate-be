import type { Writable } from 'stream';
import type { BaseEntity } from '@/common/entity/base.entity';
import { AppError } from '@/common/errors/app.error';
import type { IAuthUser } from '@/common/interfaces/auth-user.interface';
import { getExcelColumns } from '@/infra/dto/excel-column.decorator';
import {
  buildErrorBuffer,
  buildTemplateBuffer,
  cellToText,
  parseExcelBuffer,
  resolveColumns,
  writeExportWorkbook,
  type RawSheetRow,
  type ResolvedColumn,
} from '@/infra/excel/workbook';
import type { ParsedQuery } from '@/infra/query/query-parser';
import type { BaseRepository } from '@/infra/repositories/common/base-repository.interface';
import {
  EXPORT_STREAM_BATCH_SIZE,
  IMPORT_CHUNK_SIZE,
  MAX_IMPORT_ROWS,
} from '@/infra/repositories/common/repository.types';
import {
  resolveExportConfig,
  resolveImportConfig,
  type ExchangeConfig,
  type ImportCommitMode,
  type ImportCommitResult,
  type ImportConflictStrategy,
  type ImportContext,
  type ImportPayload,
  type ImportRow,
  type ImportValidationResult,
} from './exchange.types';
import {
  mergeBatchIssues,
  reconcileConflicts,
  summarizeRows,
  validateAndDedupeRows,
} from './row-validator';

function readProp(target: object, key: string): unknown {
  return (target as Record<string, unknown>)[key];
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

export function resolveExchangeColumns<E extends BaseEntity, I extends object>(
  resource: ExchangeConfig<E, I>,
  mode: 'import' | 'export',
): ResolvedColumn[] {
  const source = resource.columns ?? getExcelColumns(resource.dto?.import);
  return resolveColumns(source, mode);
}

async function preloadAndReconcile<
  E extends BaseEntity,
  I extends object,
>(params: {
  rows: ImportRow<I>[];
  singleKey?: ResolvedColumn;
  onConflict: ImportConflictStrategy;
  resource: ExchangeConfig<E, I>;
  repo: BaseRepository<E>;
  user: IAuthUser;
}): Promise<{ rows: ImportRow<I>[]; existing: Map<string, E> }> {
  const { rows, singleKey, onConflict, resource, repo, user } = params;
  const existing = new Map<string, E>();
  if (!singleKey) return { rows, existing };

  const keyField = singleKey.field;
  const keys = [
    ...new Set(
      rows.flatMap((r) =>
        r.status === 'VALID' ? [cellToText(readProp(r.data, keyField))] : [],
      ),
    ),
  ].filter(Boolean);

  const rawScope = resource.scope
    ? (resource.scope(user) as Record<string, unknown>)
    : null;
  const activeScope =
    rawScope && Object.keys(rawScope).length > 0 ? rawScope : null;
  const allowedIds = new Set<string>();

  for (let i = 0; i < keys.length; i += IMPORT_CHUNK_SIZE) {
    const slice = keys.slice(i, i + IMPORT_CHUNK_SIZE);
    const chunkMap = await repo.getMap(
      keyField as keyof E & string,
      repo.where({ [keyField]: { $in: slice } }),
      {
        limit: slice.length,
        withDeleted: Boolean(resource.softDelete),
        lean: true,
      },
    );
    for (const [k, item] of chunkMap) existing.set(k, item);
    if (!activeScope || chunkMap.size === 0) continue;

    const scopedRows = await repo.getMany(
      repo.where({ $and: [{ [keyField]: { $in: slice } }, activeScope] }),
      {
        select: ['id'],
        limit: slice.length,
        withDeleted: Boolean(resource.softDelete),
        lean: true,
      },
    );
    for (const sr of scopedRows) allowedIds.add(sr.id);
  }

  const checked = activeScope
    ? rows.map((row): ImportRow<I> => {
        if (row.status !== 'VALID') return row;
        const keyVal = cellToText(readProp(row.data, keyField));
        const matched = existing.get(keyVal);
        if (!matched || allowedIds.has(matched.id)) return row;
        return {
          rowNumber: row.rowNumber,
          status: 'INVALID',
          raw: row.raw,
          errors: [
            {
              field: keyField,
              code: 'FORBIDDEN_SCOPE',
              message: `${singleKey.label} "${keyVal}" thuộc phạm vi đơn vị khác`,
            },
          ],
        };
      })
    : rows;

  return {
    rows: reconcileConflicts(checked, existing, singleKey, onConflict),
    existing,
  };
}

async function evaluateImport<E extends BaseEntity, I extends object>(
  payload: ImportPayload,
  resource: ExchangeConfig<E, I>,
  repo: BaseRepository<E>,
  user: IAuthUser,
) {
  const cols = resolveExchangeColumns(resource, 'import');
  if (!cols.length) throw AppError.badRequest('IMPORT_COLUMNS_NOT_CONFIGURED');

  const ImportDto = resource.dto?.import;
  if (!ImportDto) throw AppError.badRequest('IMPORT_DTO_NOT_CONFIGURED');

  const importCfg = resolveImportConfig(resource.import);
  const keyCols = cols.filter((c) => c.key);
  const onConflict: ImportConflictStrategy =
    payload.onConflict ?? importCfg?.onConflict ?? 'upsert';
  const mode: ImportCommitMode =
    payload.mode ?? importCfg?.mode ?? 'all-or-nothing';

  // 1–3. Đọc nguồn dữ liệu, chuẩn hoá từng ô, validate theo dto.import và bắt trùng trong file
  const rawRows = await extractRawRows(payload, cols);
  const initialRows = validateAndDedupeRows<I>(
    rawRows,
    cols,
    keyCols,
    ImportDto,
  );

  // 4. Preload dữ liệu hiện có từ DB theo lô $in, kiểm tra scope(user) và đối chiếu xung đột
  const preloaded = await preloadAndReconcile({
    rows: initialRows,
    singleKey: keyCols.length === 1 ? keyCols[0] : undefined,
    onConflict,
    resource,
    repo,
    user,
  });
  let rows = preloaded.rows;
  const existing = preloaded.existing;

  // 5. Validate nghiệp vụ theo lô (validateBatch)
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

  // 6. Tổng hợp kết quả
  const result: ImportValidationResult<I> = {
    rows,
    summary: summarizeRows(rows),
  };
  return { cols, keyCols, onConflict, mode, existing, result };
}

export function buildImportTemplate<E extends BaseEntity, I extends object>(
  resource: ExchangeConfig<E, I>,
): Promise<Buffer> {
  return buildTemplateBuffer(resolveExchangeColumns(resource, 'import'));
}

export async function validateImport<E extends BaseEntity, I extends object>(
  payload: ImportPayload,
  resource: ExchangeConfig<E, I>,
  repo: BaseRepository<E>,
  user: IAuthUser,
): Promise<ImportValidationResult<I>> {
  const { result } = await evaluateImport(payload, resource, repo, user);
  return result;
}

export async function buildImportErrorWorkbook<
  E extends BaseEntity,
  I extends object,
>(
  payload: ImportPayload,
  resource: ExchangeConfig<E, I>,
  repo: BaseRepository<E>,
  user: IAuthUser,
): Promise<Buffer> {
  const { cols, result } = await evaluateImport(payload, resource, repo, user);
  return buildErrorBuffer(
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

function assertAllOrNothingValid<I extends object>(
  mode: ImportCommitMode,
  result: ImportValidationResult<I>,
): void {
  if (mode !== 'all-or-nothing' || result.summary.invalid === 0) return;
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

export async function commitImport<E extends BaseEntity, I extends object>(
  payload: ImportPayload,
  resource: ExchangeConfig<E, I>,
  repo: BaseRepository<E>,
  user: IAuthUser,
): Promise<ImportCommitResult> {
  const { keyCols, onConflict, mode, existing, result } = await evaluateImport(
    payload,
    resource,
    repo,
    user,
  );
  assertAllOrNothingValid(mode, result);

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

  const importCfg = resolveImportConfig(resource.import);
  const chunkSize = importCfg?.chunkSize ?? IMPORT_CHUNK_SIZE;
  const keyFields = keyCols.map((c) => c.field as keyof E & string);
  const existingById = new Map<string, E>(
    [...existing.values()].map((item) => [item.id, item]),
  );

  // Băm mật khẩu / biến đổi CPU-bound chạy NGOÀI DB transaction để không giữ kết nối
  const preSaveCtx: ImportContext<E> = { user, existing, mode };
  const prepared: object[] =
    allDtos.length && importCfg?.beforeSave
      ? await importCfg.beforeSave(allDtos, preSaveCtx)
      : allDtos;

  const commitSummary = await repo.transactional(async (tx) => {
    const toCreate = prepared.slice(0, createRows.length);
    const toUpdate = prepared.slice(createRows.length).map((row, idx) => {
      const prev = existingById.get(updateRows[idx]?.existingId ?? '');
      return {
        ...(prev && { id: prev.id, createdAt: prev.createdAt }),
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
  E extends BaseEntity,
  I extends object,
>(params: {
  stream: Writable;
  cols: ResolvedColumn[];
  query: ParsedQuery<E>;
  resource: ExchangeConfig<E, I>;
  repo: BaseRepository<E>;
}): Promise<void> {
  const { stream, cols, query, resource, repo } = params;
  const exportCfg = resolveExportConfig(resource.export);
  const selectFields = [
    ...new Set(['id', ...cols.map((c) => c.field)]),
  ] as (keyof E & string)[];

  const batches = repo.streamKeyset(query.where, {
    select: selectFields,
    batchSize: exportCfg?.batchSize ?? EXPORT_STREAM_BATCH_SIZE,
    withDeleted: query.withDeleted,
  });

  await writeExportWorkbook(stream, cols, batches);
}
