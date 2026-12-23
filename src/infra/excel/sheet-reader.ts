import * as exceljs from 'exceljs';
import { AppError, type ErrorDetail } from '@/common/errors/app.error';
import type { RawSheetRow, ResolvedColumn } from './workbook';

// File này chạy như một tiến trình con không có biến môi trường của app (xem parseExcelBuffer),
// nên không import thứ gì kéo theo config: config sẽ tự nạp .env.

const MAX_RSS_BYTES = 512 * 1024 * 1024;
const RSS_CHECK_MS = 20;
// Nhiều ô có thể trỏ chung một chuỗi dài, nên file nhỏ vẫn bung ra rất lớn khi gửi về
const MAX_TEXT_LENGTH = 10_000_000;

export interface SheetJob {
  buffer: Buffer;
  cols: ResolvedColumn[];
  maxRows: number;
}

export type SheetReply =
  | { rows: RawSheetRow[] }
  | { code: string; details?: ErrorDetail[] };

export function cellToText(val: unknown): string {
  if (typeof val === 'string') return val;
  if (typeof val === 'number' || typeof val === 'boolean') return String(val);
  if (val instanceof Date) return val.toISOString();
  return '';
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

async function readSheet({
  buffer,
  cols,
  maxRows,
}: SheetJob): Promise<RawSheetRow[]> {
  const wb = new exceljs.Workbook();
  try {
    const copy = new Uint8Array(buffer.byteLength);
    copy.set(buffer);
    // ExcelJS bung danh sách chọn ra từng ô; đặt cho cả cột là hàng triệu ô mà import không dùng tới
    await wb.xlsx.load(copy.buffer, { ignoreNodes: ['dataValidations'] });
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
  let textLength = 0;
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
        if (typeof val === 'string') textLength += val.length;
      }
    }
    if (!hasValue) return;
    if (out.length >= maxRows) {
      throw AppError.badRequest('IMPORT_MAX_ROWS_EXCEEDED');
    }
    if (textLength > MAX_TEXT_LENGTH) {
      throw AppError.badRequest('EXCEL_FILE_TOO_LARGE');
    }
    out.push({ rowNumber, raw: record });
  });

  if (!out.length) throw AppError.badRequest('IMPORT_EMPTY_FILE');
  return out;
}

async function reply(job: SheetJob): Promise<SheetReply> {
  try {
    return { rows: await readSheet(job) };
  } catch (err) {
    if (!(err instanceof AppError)) throw err;
    return { code: err.code, details: err.details };
  }
}

if (require.main === module) {
  // Dữ liệu giải nén nằm ngoài heap nên --max-old-space-size không chặn được file zip bom
  setInterval(() => {
    if (process.memoryUsage.rss() > MAX_RSS_BYTES) {
      process.kill(process.pid, 'SIGKILL');
    }
  }, RSS_CHECK_MS).unref();

  process.once('message', (job: SheetJob) => {
    void reply(job).then((res) =>
      process.send?.(res, undefined, undefined, () => process.disconnect()),
    );
  });
}
