import type { Type } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import type { BaseRecord } from '@/common/entity/base.entity';
import { flattenErrors, readProp, stripUndefined } from '@/common/utils';
import {
  type ColumnType,
  type RawSheetRow,
  type ResolvedColumn,
} from '@/infra/excel/workbook';
import { cellToText } from '@/infra/excel/sheet-reader';
import type {
  ConflictStrategy,
  ImportRow,
  ImportSummary,
  RowIssue,
} from './service';

const TRUE_TOKENS = new Set(['true', '1', 'x', 'yes', 'có', 'co']);
const FALSE_TOKENS = new Set(['false', '0', '', 'no', 'không', 'khong']);

export function rowKeySig(
  record: object,
  keyCols: readonly ResolvedColumn[],
): string {
  if (keyCols.length === 1) {
    return cellToText(readProp(record, keyCols[0]!.field));
  }
  return JSON.stringify(
    keyCols.map((c) => cellToText(readProp(record, c.field))),
  );
}

export function formatKeyDisplay(
  record: object,
  keyCols: readonly ResolvedColumn[],
): { label: string; value: string; primaryField: string } {
  const first = keyCols[0];
  if (keyCols.length === 1 && first) {
    return {
      label: first.label,
      value: cellToText(readProp(record, first.field)),
      primaryField: first.field,
    };
  }
  return {
    label: keyCols.map((c) => c.label).join(' + '),
    value: keyCols
      .map((c) => cellToText(readProp(record, c.field)))
      .join(' / '),
    primaryField: first?.field ?? 'id',
  };
}

type EnumLookups = ReadonlyMap<string, ReadonlyMap<string, string>>;
type CellParseResult = { value: unknown } | { issue: RowIssue };
type CellParser = (
  val: unknown,
  col: ResolvedColumn,
  lookups: EnumLookups,
) => CellParseResult;

const DMY_RE = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/;
const ISO_DATE_RE =
  /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;

function parseExcelDate(val: unknown): Date | null {
  if (val instanceof Date) return Number.isNaN(val.getTime()) ? null : val;
  if (typeof val === 'number' && Number.isFinite(val) && val > 1) {
    const d = new Date(Math.round((val - 25569) * 86_400_000));
    return Number.isNaN(d.getTime()) ? null : d;
  }
  if (typeof val !== 'string') return null;
  const text = val.trim();
  const dmy = DMY_RE.exec(text);
  const iso = ISO_DATE_RE.exec(text);
  if (!dmy && !iso) return null;
  const year = dmy ? Number(dmy[3]) : Number(iso![1]);
  const month = dmy ? Number(dmy[2]) : Number(iso![2]);
  const day = dmy ? Number(dmy[1]) : Number(iso![3]);
  const cal = new Date(Date.UTC(year, month - 1, day));
  const validCal =
    cal.getUTCFullYear() === year &&
    cal.getUTCMonth() === month - 1 &&
    cal.getUTCDate() === day;
  if (!validCal) return null;
  const candidate = dmy ? cal : new Date(text);
  return Number.isNaN(candidate.getTime()) ? null : candidate;
}

const CELL_PARSERS: Record<ColumnType, CellParser> = {
  email: (val) => ({
    value: cellToText(val).normalize('NFC').trim().toLowerCase(),
  }),
  string: (val) => ({
    value: cellToText(val).normalize('NFC').trim(),
  }),
  number: (val, col) => {
    const n =
      typeof val === 'number'
        ? val
        : Number(cellToText(val).replace(/,/g, '').trim());
    if (!Number.isFinite(n)) {
      return {
        issue: {
          field: col.field,
          code: 'INVALID_NUMBER',
          message: `${col.label} phải là số hợp lệ`,
        },
      };
    }
    return { value: n };
  },
  boolean: (val, col) => {
    if (typeof val === 'boolean') return { value: val };
    const token = cellToText(val).normalize('NFC').trim().toLowerCase();
    if (TRUE_TOKENS.has(token)) return { value: true };
    if (FALSE_TOKENS.has(token)) return { value: false };
    return {
      issue: {
        field: col.field,
        code: 'INVALID_BOOLEAN',
        message: `${col.label} không hợp lệ (chấp nhận Có/Không, true/false, 1/0)`,
      },
    };
  },
  date: (val, col) => {
    const parsed = parseExcelDate(val);
    if (!parsed) {
      return {
        issue: {
          field: col.field,
          code: 'INVALID_DATE',
          message: `${col.label} không đúng định dạng ngày hợp lệ (dd/MM/yyyy)`,
        },
      };
    }
    return { value: parsed };
  },
  enum: (val, col, lookups) => {
    const enumMap = lookups.get(col.field);
    const token = cellToText(val).normalize('NFC').trim().toLowerCase();
    const resolved = enumMap ? enumMap.get(token) : cellToText(val).trim();
    if (!resolved) {
      return {
        issue: {
          field: col.field,
          code: 'INVALID_ENUM',
          message: `${col.label} không thuộc danh sách giá trị cho phép`,
        },
      };
    }
    return { value: resolved };
  },
};

function enumLookups(cols: readonly ResolvedColumn[]): EnumLookups {
  const lookups = new Map<string, Map<string, string>>();
  for (const col of cols) {
    if (col.type !== 'enum' || !col.enumLabels) continue;
    const map = new Map<string, string>();
    for (const [val, label] of Object.entries(col.enumLabels)) {
      map.set(val.normalize('NFC').trim().toLowerCase(), val);
      map.set(label.normalize('NFC').trim().toLowerCase(), val);
    }
    lookups.set(col.field, map);
  }
  return lookups;
}

function parseRowCells(
  raw: Record<string, unknown>,
  cols: readonly ResolvedColumn[],
  lookups: EnumLookups,
): { normalized: Record<string, unknown>; errors: RowIssue[] } {
  const normalized: Record<string, unknown> = {};
  const errors: RowIssue[] = [];

  for (const col of cols) {
    const val = raw[col.field];
    const empty =
      val === undefined ||
      val === null ||
      (typeof val === 'string' && !val.trim());
    if (empty) {
      if (col.required) {
        errors.push({
          field: col.field,
          code: 'REQUIRED',
          message: `${col.label} là bắt buộc`,
        });
      }
      continue;
    }
    const parsed = CELL_PARSERS[col.type](val, col, lookups);
    if ('issue' in parsed) errors.push(parsed.issue);
    else normalized[col.field] = parsed.value;
  }

  return { normalized, errors };
}

export function validateRows<C extends object>(
  rawRows: RawSheetRow[],
  cols: ResolvedColumn[],
  keyCols: ResolvedColumn[],
  CreateDto?: Type<C>,
): ImportRow<C>[] {
  const lookups = enumLookups(cols);
  const seenKeys = new Map<string, number>();
  const rows: ImportRow<C>[] = [];

  for (const { rowNumber, raw } of rawRows) {
    const { normalized, errors } = parseRowCells(raw, cols, lookups);

    let dtoInstance = normalized as C;
    if (!errors.length && CreateDto) {
      dtoInstance = plainToInstance(CreateDto, normalized);
      const dtoErrors = validateSync(dtoInstance as object, {
        whitelist: true,
      });
      if (dtoErrors.length) errors.push(...flattenErrors(dtoErrors));
      stripUndefined(dtoInstance);
    }

    if (errors.length) {
      rows.push({ rowNumber, status: 'INVALID', raw, errors });
      continue;
    }

    if (keyCols.length) {
      const compositeKey = rowKeySig(normalized, keyCols);
      const firstRow = seenKeys.get(compositeKey);
      if (firstRow !== undefined) {
        rows.push({
          rowNumber,
          status: 'DUPLICATE_IN_FILE',
          raw,
          errors: [
            {
              field: keyCols[0]?.field,
              code: 'DUPLICATE_IN_FILE',
              message: `Trùng khóa định danh trong file với dòng ${firstRow}`,
            },
          ],
        });
        continue;
      }
      seenKeys.set(compositeKey, rowNumber);
    }

    rows.push({ rowNumber, status: 'VALID', raw, data: dtoInstance });
  }

  return rows;
}

export function reconcileConflicts<E extends BaseRecord, C extends object>(
  rows: ImportRow<C>[],
  existing: ReadonlyMap<string, E>,
  keySpec: ResolvedColumn | readonly ResolvedColumn[],
  onConflict: ConflictStrategy,
): ImportRow<C>[] {
  const keyCols = Array.isArray(keySpec) ? keySpec : [keySpec];
  if (!keyCols.length) return rows;

  return rows.map((row): ImportRow<C> => {
    if (row.status !== 'VALID') return row;
    const keySig = rowKeySig(row.data, keyCols);
    const matched = existing.get(keySig);
    if (!matched) return row;

    if (onConflict === 'upsert') {
      const matchedId =
        typeof matched.id === 'string' && matched.id ? matched.id : keySig;
      return {
        rowNumber: row.rowNumber,
        status: 'EXISTS_WILL_UPDATE',
        raw: row.raw,
        data: row.data,
        existingId: matchedId,
      };
    }
    if (onConflict === 'skip') {
      return {
        rowNumber: row.rowNumber,
        status: 'EXISTS_WILL_SKIP',
        raw: row.raw,
        data: row.data,
      };
    }
    const display = formatKeyDisplay(row.data, keyCols);
    return {
      rowNumber: row.rowNumber,
      status: 'INVALID',
      raw: row.raw,
      errors: [
        {
          field: display.primaryField,
          code: 'ALREADY_EXISTS',
          message: `${display.label} "${display.value}" đã tồn tại trong hệ thống`,
        },
      ],
    };
  });
}

export function mergeBatchIssues<C extends object>(
  rows: ImportRow<C>[],
  candidateIndices: number[],
  issues: RowIssue[],
): ImportRow<C>[] {
  const byRowIdx = new Map<number, RowIssue[]>();
  for (const issue of issues) {
    if (issue.rowIndex === undefined) continue;
    const globalIdx = candidateIndices[issue.rowIndex];
    if (globalIdx === undefined) continue;
    const list = byRowIdx.get(globalIdx) ?? [];
    list.push(issue);
    byRowIdx.set(globalIdx, list);
  }

  return rows.map((r, idx) => {
    const rowIssues = byRowIdx.get(idx);
    return rowIssues?.length
      ? {
          rowNumber: r.rowNumber,
          status: 'INVALID',
          raw: r.raw,
          errors: rowIssues,
        }
      : r;
  });
}

export function summarizeRows<C extends object>(
  rows: ImportRow<C>[],
): ImportSummary {
  let willCreate = 0;
  let willUpdate = 0;
  let willSkip = 0;
  let invalid = 0;
  for (const r of rows) {
    if (r.status === 'VALID') willCreate++;
    else if (r.status === 'EXISTS_WILL_UPDATE') willUpdate++;
    else if (r.status === 'EXISTS_WILL_SKIP') willSkip++;
    else invalid++;
  }
  return {
    total: rows.length,
    valid: willCreate + willUpdate,
    invalid,
    willCreate,
    willUpdate,
    willSkip,
  };
}
