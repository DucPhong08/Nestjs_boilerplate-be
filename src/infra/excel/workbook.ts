import { fork } from 'node:child_process';
import { once } from 'node:events';
import type { Writable } from 'stream';
import * as exceljs from 'exceljs';
import { AppError } from '@/common/errors/app.error';
import { readProp } from '@/common/utils';
import { MAX_IMPORT_ROWS } from '@/infra/repositories/common/repository';
import { cellToText, type SheetJob, type SheetReply } from './sheet-reader';

const READER_HEAP_MB = 256;
const READER_TIMEOUT_MS = 15_000;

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

function colLetter(colIdx1Based: number): string {
  let n = colIdx1Based;
  let out = '';
  while (n > 0) {
    out = String.fromCharCode(65 + ((n - 1) % 26)) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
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

/**
 * ExcelJS chưa vá lỗi treo và cạn bộ nhớ với file tạo có chủ ý, nên file được đọc trong tiến trình
 * con: hỏng thì chỉ lượt import đó lỗi. Worker thread không thay được vì terminate() không dừng
 * được vòng lặp kẹt.
 */
export async function parseExcelBuffer(
  buffer: Buffer,
  cols: ResolvedColumn[],
): Promise<RawSheetRow[]> {
  if (!buffer.length) throw AppError.badRequest('IMPORT_EMPTY_FILE');

  const res = await runSheetReader({ buffer, cols, maxRows: MAX_IMPORT_ROWS });
  if ('code' in res) throw AppError.badRequest(res.code, res.details);
  return res.rows;
}

function runSheetReader(job: SheetJob): Promise<SheetReply> {
  return new Promise((resolve, reject) => {
    const child = fork(require.resolve('./sheet-reader'), [], {
      // Nhóm tiến trình riêng để tín hiệu tắt app không giết lượt đọc mà request đang chờ
      detached: true,
      env: {},
      execArgv: [`--max-old-space-size=${READER_HEAP_MB}`],
      serialization: 'advanced',
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
      timeout: READER_TIMEOUT_MS,
      killSignal: 'SIGKILL',
    });
    let res: SheetReply | undefined;
    child.once('message', (msg) => {
      res = msg as SheetReply;
    });
    child.once('error', reject);
    child.once('close', (exitCode, signal) => {
      if (res) return resolve(res);
      // Hết giờ hoặc hết bộ nhớ thì chết vì tín hiệu; thoát bằng mã là lỗi của app
      if (signal) return resolve({ code: 'EXCEL_FILE_TOO_LARGE' });
      reject(new Error(`Tiến trình đọc Excel thoát với mã ${exitCode}`));
    });
    child.send(job);
  });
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
