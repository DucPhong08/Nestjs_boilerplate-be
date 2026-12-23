import { once } from 'node:events';
import type { Writable } from 'stream';
import * as exceljs from 'exceljs';
import { AppError, type ErrorDetail } from '@/common/errors/app.error';
import { readProp } from '@/common/utils';
import { MAX_IMPORT_ROWS } from '@/infra/repositories/common/repository';

export const COLUMN_TYPES = [
  'string',
  'number',
  'boolean',
  'date',
  'enum',
  'email',
] as const;

export type ColumnType = (typeof COLUMN_TYPES)[number];

export interface ColumnDef {
  label: string;
  type: ColumnType;
  required?: boolean;
  key?: boolean;
  sensitive?: boolean;
  import?: boolean;
  export?: boolean;
  example?: string | number | boolean;
  enumLabels?: Record<string, string>;
  width?: number;
  format?: string;
  order?: number;
}

export interface ResolvedColumn extends ColumnDef {
  field: string;
  order: number;
  width: number;
}

export interface RawSheetRow {
  rowNumber: number;
  raw: Record<string, unknown>;
}

export interface ErrorSheetRow {
  raw: Record<string, unknown>;
  errorText: string;
}

export function cellToText(val: unknown): string {
  if (typeof val === 'string') return val;
  if (typeof val === 'number' || typeof val === 'boolean') return String(val);
  if (val instanceof Date) return val.toISOString();
  return '';
}

function colLetter(colIdx1Based: number): string {
  let n = colIdx1Based;
  let out = '';
  while (n > 0) {
    out = String.fromCharCode(65 + ((n - 1) % 26)) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

function unwrapCell(val: exceljs.CellValue): unknown {
  if (val === null || val === undefined) return undefined;
  if (val instanceof Date || typeof val !== 'object') return val;
  if ('result' in val) return val.result ?? undefined;
  if ('richText' in val && Array.isArray(val.richText)) {
    return val.richText.map((part) => part.text).join('');
  }
  if ('text' in val && typeof val.text === 'string') return val.text;
  return undefined;
}

export function escapeFormula(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  return /^[=+\-@]/.test(value.trimStart()) || /^[\t\r]/.test(value)
    ? `'${value}`
    : value;
}

export function sheetColumns(
  columns: Record<string, ColumnDef | undefined> | undefined,
  mode: 'import' | 'export',
): ResolvedColumn[] {
  return Object.entries(columns ?? {})
    .filter((entry): entry is [string, ColumnDef] => {
      const col = entry[1];
      if (!col) return false;
      return mode === 'export'
        ? col.export !== false && !col.sensitive
        : col.import !== false;
    })
    .map(([field, col], idx) => ({
      ...col,
      field,
      order: col.order ?? idx + 1,
      width:
        col.width ??
        (col.type === 'date'
          ? 18
          : col.type === 'boolean'
            ? 14
            : Math.max(18, col.label.length + 5)),
      example: col.sensitive ? undefined : col.example,
    }))
    .sort((a, b) => a.order - b.order);
}

export async function templateBuffer(cols: ResolvedColumn[]): Promise<Buffer> {
  if (!cols.length) throw AppError.badRequest('IMPORT_COLUMNS_NOT_CONFIGURED');

  const wb = new exceljs.Workbook();
  const dataSheet = wb.addWorksheet('Dữ liệu', {
    views: [{ state: 'frozen', ySplit: 1 }],
  });
  const guideSheet = wb.addWorksheet('Hướng dẫn', {
    views: [{ state: 'frozen', ySplit: 1 }],
  });
  const enumSheet = wb.addWorksheet('_Enums', { state: 'veryHidden' });

  dataSheet.columns = cols.map((col) => ({
    header: `${col.label}${col.required ? ' *' : ''}`,
    key: col.field,
    width: col.width,
  }));
  dataSheet.getRow(1).font = { bold: true };

  const sample: Record<string, unknown> = {};
  for (const col of cols) {
    if (col.example === undefined) continue;
    const key = cellToText(col.example);
    sample[col.field] =
      col.type === 'enum' && col.enumLabels?.[key]
        ? col.enumLabels[key]
        : col.example;
  }
  if (Object.keys(sample).length) dataSheet.addRow(sample);

  const dvContainer = readProp(dataSheet, 'dataValidations') as
    | { model: Record<string, exceljs.DataValidation> }
    | undefined;
  const validations = dvContainer?.model ?? {};
  let enumColIdx = 1;
  cols.forEach((col, idx) => {
    const options =
      col.type === 'enum' && col.enumLabels
        ? Object.values(col.enumLabels)
        : col.type === 'boolean'
          ? ['Có', 'Không']
          : null;
    if (!options?.length) return;

    const refLetter = colLetter(enumColIdx++);
    options.forEach((opt, rowIdx) => {
      enumSheet.getCell(`${refLetter}${rowIdx + 1}`).value = opt;
    });
    const targetLetter = colLetter(idx + 1);
    validations[`${targetLetter}2:${targetLetter}${MAX_IMPORT_ROWS + 1}`] = {
      type: 'list',
      allowBlank: !col.required,
      formulae: [`'_Enums'!$${refLetter}$1:$${refLetter}$${options.length}`],
    };
  });

  guideSheet.columns = [
    { header: 'Tên cột', key: 'label', width: 26 },
    { header: 'Mã trường', key: 'field', width: 20 },
    { header: 'Bắt buộc', key: 'required', width: 14 },
    { header: 'Khóa định danh', key: 'key', width: 16 },
    { header: 'Kiểu & Giá trị hợp lệ', key: 'rule', width: 44 },
  ];
  guideSheet.getRow(1).font = { bold: true };
  for (const col of cols) {
    guideSheet.addRow({
      label: col.label,
      field: col.field,
      required: col.required ? 'Có' : 'Không',
      key: col.key ? 'Có' : 'Không',
      rule:
        col.type === 'enum' && col.enumLabels
          ? `Chọn một trong: ${Object.values(col.enumLabels).join(', ')}`
          : col.type === 'date'
            ? 'Ngày định dạng dd/MM/yyyy'
            : col.type === 'boolean'
              ? 'Có / Không (hoặc true / false / 1 / 0)'
              : col.type,
    });
  }

  return Buffer.from(await wb.xlsx.writeBuffer());
}

export async function parseExcelBuffer(
  buffer: Buffer,
  cols: ResolvedColumn[],
): Promise<RawSheetRow[]> {
  if (!buffer.length) throw AppError.badRequest('IMPORT_EMPTY_FILE');
  const wb = new exceljs.Workbook();
  try {
    const copy = new Uint8Array(buffer.byteLength);
    copy.set(buffer);
    await wb.xlsx.load(copy.buffer);
  } catch {
    throw AppError.badRequest('INVALID_EXCEL_FILE');
  }

  const sheet = wb.worksheets[0];
  if (!sheet || sheet.rowCount < 2) {
    throw AppError.badRequest('IMPORT_EMPTY_FILE');
  }

  const normHeader = (s: string) =>
    s.replace(/\*+$/, '').normalize('NFC').trim().toLowerCase();
  const byHeader = new Map<string, ResolvedColumn>();
  for (const col of cols) {
    byHeader.set(normHeader(col.label), col);
    byHeader.set(normHeader(col.field), col);
  }

  const colIndexMap = new Map<number, ResolvedColumn>();
  sheet.getRow(1).eachCell((cell, colNumber) => {
    const key = normHeader(cellToText(unwrapCell(cell.value)));
    if (!key || key === 'lỗi' || key === 'error') return;
    const matched = byHeader.get(key);
    if (matched) colIndexMap.set(colNumber, matched);
  });

  const mapped = new Set([...colIndexMap.values()].map((c) => c.field));
  const missing = cols.filter((c) => c.required && !mapped.has(c.field));
  if (!colIndexMap.size || missing.length) {
    throw AppError.badRequest(
      'IMPORT_INVALID_HEADERS',
      missing.map<ErrorDetail>((c) => ({
        field: c.field,
        code: 'MISSING_HEADER',
        message: `Thiếu cột bắt buộc "${c.label}"`,
        args: { label: c.label },
      })),
    );
  }

  const out: RawSheetRow[] = [];
  sheet.eachRow({ includeEmpty: false }, (row, rowNumber) => {
    if (rowNumber === 1) return;
    const record: Record<string, unknown> = {};
    let hasValue = false;
    for (const [colIdx, col] of colIndexMap.entries()) {
      const val = unwrapCell(row.getCell(colIdx).value);
      if (
        val !== undefined &&
        val !== null &&
        !(typeof val === 'string' && !val.trim())
      ) {
        hasValue = true;
        record[col.field] = val;
      }
    }
    if (!hasValue) return;
    if (out.length >= MAX_IMPORT_ROWS) {
      throw AppError.badRequest('IMPORT_MAX_ROWS_EXCEEDED');
    }
    out.push({ rowNumber, raw: record });
  });

  if (!out.length) throw AppError.badRequest('IMPORT_EMPTY_FILE');
  return out;
}

export async function errorBuffer(
  cols: ResolvedColumn[],
  rows: ErrorSheetRow[],
): Promise<Buffer> {
  const wb = new exceljs.Workbook();
  const sheet = wb.addWorksheet('Dữ liệu', {
    views: [{ state: 'frozen', ySplit: 1 }],
  });

  sheet.columns = [
    ...cols.map((col) => ({
      header: `${col.label}${col.required ? ' *' : ''}`,
      key: col.field,
      width: col.width,
    })),
    { header: 'Lỗi', key: '__errors__', width: 45 },
  ];

  const errFill: exceljs.Fill = {
    type: 'pattern',
    pattern: 'solid',
    fgColor: { argb: 'FFFFC7CE' },
  };
  const header = sheet.getRow(1);
  header.font = { bold: true };
  const errHeaderCell = header.getCell(cols.length + 1);
  errHeaderCell.font = { bold: true, color: { argb: 'FF9C0006' } };
  errHeaderCell.fill = errFill;

  for (const row of rows) {
    const outRow: Record<string, unknown> = {};
    for (const col of cols) {
      outRow[col.field] = escapeFormula(row.raw[col.field] ?? '');
    }
    outRow.__errors__ = escapeFormula(row.errorText);
    const added = sheet.addRow(outRow);
    if (row.errorText) {
      const errCell = added.getCell(cols.length + 1);
      errCell.font = { color: { argb: 'FF9C0006' } };
      errCell.fill = errFill;
    }
  }

  return Buffer.from(await wb.xlsx.writeBuffer());
}

export async function writeWorkbook(
  stream: Writable,
  cols: ResolvedColumn[],
  batches: AsyncIterable<readonly object[]>,
): Promise<void> {
  const wb = new exceljs.stream.xlsx.WorkbookWriter({
    stream,
    useStyles: true,
  });
  const sheet = wb.addWorksheet('Dữ liệu');
  sheet.columns = cols.map((col) => ({
    header: col.label,
    key: col.field,
    width: col.width,
  }));
  const headerRow = sheet.getRow(1);
  headerRow.font = { bold: true };
  headerRow.commit();

  // Client ngắt giữa chừng thì 'drain' và 'finish' không bao giờ tới, chỉ có 'close'
  const closed = stream.destroyed
    ? Promise.resolve()
    : new Promise<void>((resolve) => {
        stream.once('close', resolve);
      });
  const pad = (n: number) => String(n).padStart(2, '0');
  for await (const batch of batches) {
    if (stream.writableNeedDrain) {
      await Promise.race([once(stream, 'drain'), closed]);
    }
    if (stream.destroyed) return;
    for (const entity of batch) {
      const rowValues: Record<string, unknown> = {};
      cols.forEach((col) => {
        const val = readProp(entity, col.field);
        if (val === null || val === undefined) {
          rowValues[col.field] = '';
          return;
        }
        switch (col.type) {
          case 'boolean':
            rowValues[col.field] = val ? 'Có' : 'Không';
            return;
          case 'enum': {
            const key = cellToText(val);
            rowValues[col.field] = escapeFormula(col.enumLabels?.[key] ?? key);
            return;
          }
          case 'date': {
            const d = val instanceof Date ? val : new Date(cellToText(val));
            if (Number.isNaN(d.getTime())) {
              rowValues[col.field] = '';
              return;
            }
            const base = `${pad(d.getUTCDate())}/${pad(d.getUTCMonth() + 1)}/${d.getUTCFullYear()}`;
            rowValues[col.field] = col.format?.includes('HH:mm')
              ? `${base} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`
              : base;
            return;
          }
          default:
            rowValues[col.field] = escapeFormula(val);
        }
      });
      sheet.addRow(rowValues).commit();
    }
  }

  await Promise.race([wb.commit(), closed]);
}
