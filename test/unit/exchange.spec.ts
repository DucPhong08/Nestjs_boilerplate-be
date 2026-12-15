import { Entity, Property } from '@mikro-orm/core';
import * as exceljs from 'exceljs';
import { BaseEntity } from '@/common/entity/base.entity';
import { escapeFormula, resolveColumns } from '@/infra/excel/workbook';
import { buildImportTemplate } from '@/infra/exchange/exchange.service';
import type { ExchangeConfig } from '@/infra/exchange/exchange.types';
import {
  reconcileConflicts,
  validateAndDedupeRows,
} from '@/infra/exchange/row-validator';

@Entity()
class SampleMember extends BaseEntity {
  @Property()
  email!: string;

  @Property()
  fullName!: string;

  @Property()
  role!: string;

  @Property()
  isActive!: boolean;

  @Property()
  password!: string;

  @Property()
  createdAtDate!: Date;
}

const SampleMemberExchange: ExchangeConfig<SampleMember> = {
  entity: SampleMember,
  columns: {
    email: {
      label: 'Email',
      type: 'email',
      required: true,
      key: true,
      example: 'member@example.com',
    },
    fullName: {
      label: 'Họ tên',
      type: 'string',
      required: true,
      example: 'Nguyễn Văn A',
    },
    role: {
      label: 'Vai trò',
      type: 'enum',
      enumLabels: { admin: 'Quản trị', staff: 'Nhân viên' },
      example: 'staff',
    },
    isActive: {
      label: 'Hoạt động',
      type: 'boolean',
    },
    password: {
      label: 'Mật khẩu',
      type: 'string',
      required: true,
      sensitive: true,
      example: 'NEVER_LEAK_THIS',
    },
    createdAtDate: {
      label: 'Ngày tạo',
      type: 'date',
      import: false,
    },
  },
};

describe('Phase 5 — Excel & Exchange Pure Unit Specs', () => {
  it('resolveColumns dùng chung 1 hàm cho cả import và export: ẩn sensitive khi export, ẩn example của sensitive khi import', () => {
    const importCols = resolveColumns(SampleMemberExchange.columns, 'import');
    const exportCols = resolveColumns(SampleMemberExchange.columns, 'export');

    expect(importCols.map((c) => c.field)).toEqual([
      'email',
      'fullName',
      'role',
      'isActive',
      'password',
    ]);
    expect(
      importCols.find((c) => c.field === 'password')?.example,
    ).toBeUndefined();

    expect(exportCols.map((c) => c.field)).toEqual([
      'email',
      'fullName',
      'role',
      'isActive',
      'createdAtDate',
    ]);
  });

  it('escapeFormula chặn toàn bộ tiền tố Excel Formula Injection (=, +, -, @, tab, cr)', () => {
    expect(escapeFormula('=CMD()')).toBe("'=CMD()");
    expect(escapeFormula('  +SUM(A1:A2)')).toBe("'  +SUM(A1:A2)");
    expect(escapeFormula('-10+20')).toBe("'-10+20");
    expect(escapeFormula('@attacker')).toBe("'@attacker");
    expect(escapeFormula('\t=1+1')).toBe("'\t=1+1");
    expect(escapeFormula('Nguyễn Văn An')).toBe('Nguyễn Văn An');
    expect(escapeFormula(42)).toBe(42);
  });

  it('buildImportTemplate tạo đủ sheet Dữ liệu + Hướng dẫn + _Enums ẩn và gắn DataValidation theo dải ô', async () => {
    const buf = await buildImportTemplate(SampleMemberExchange);
    const wb = new exceljs.Workbook();
    await wb.xlsx.load(buf as unknown as Parameters<typeof wb.xlsx.load>[0]);

    const dataSheet = wb.getWorksheet('Dữ liệu');
    const guideSheet = wb.getWorksheet('Hướng dẫn');
    const enumSheet = wb.getWorksheet('_Enums');

    expect(dataSheet).toBeDefined();
    expect(guideSheet).toBeDefined();
    expect(enumSheet?.state).toBe('veryHidden');

    const headers = [1, 2, 3, 4, 5].map(
      (idx) => dataSheet?.getRow(1).getCell(idx).text ?? '',
    );
    expect(headers).toEqual([
      'Email *',
      'Họ tên *',
      'Vai trò',
      'Hoạt động',
      'Mật khẩu *',
    ]);

    expect(dataSheet?.getRow(2).getCell(3).value).toBe('Nhân viên');
    expect(dataSheet?.getRow(2).getCell(5).value).toBeNull();

    expect(dataSheet?.getCell('C2').dataValidation).toMatchObject({
      type: 'list',
      formulae: ["'_Enums'!$A$1:$A$2"],
    });
    expect(dataSheet?.getCell('C5001').dataValidation).toMatchObject({
      type: 'list',
      formulae: ["'_Enums'!$A$1:$A$2"],
    });
    expect(dataSheet?.getCell('D5001').dataValidation).toMatchObject({
      type: 'list',
      formulae: ["'_Enums'!$B$1:$B$2"],
    });
  });

  it('validateAndDedupeRows + reconcileConflicts hoạt động thuần bộ nhớ với Discriminated Union', () => {
    const cols = resolveColumns(SampleMemberExchange.columns, 'import');
    const keyCols = cols.filter((c) => c.key);
    const rows = validateAndDedupeRows(
      [
        {
          rowNumber: 2,
          raw: {
            email: '  A@Example.com ',
            fullName: 'An',
            role: 'Quản trị',
            isActive: 'Có',
            password: 'Secret123!',
          },
        },
        {
          rowNumber: 3,
          raw: {
            email: 'a@example.com',
            fullName: 'An Dup',
            password: 'Secret123!',
          },
        },
      ],
      cols,
      keyCols,
    );

    expect(rows.map((r) => r.status)).toEqual(['VALID', 'DUPLICATE_IN_FILE']);

    const existing = new Map<string, SampleMember>();
    const sampleExisting = new SampleMember();
    sampleExisting.id = 'existing-id-1';
    sampleExisting.email = 'a@example.com';
    existing.set('a@example.com', sampleExisting);

    const reconciled = reconcileConflicts(
      rows,
      existing,
      keyCols[0]!,
      'upsert',
    );
    expect(reconciled[0]).toMatchObject({
      status: 'EXISTS_WILL_UPDATE',
      existingId: 'existing-id-1',
    });
  });
});
