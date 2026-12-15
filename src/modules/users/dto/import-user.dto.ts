import { IsString, MaxLength, MinLength } from 'class-validator';
import { Role } from '@/common/constants/role.constant';
import { PickDto } from '@/infra/dto/dto-mapper';
import { ExcelColumn } from '@/infra/dto/excel-column.decorator';
import { User } from '../entities/user.entity';

export class ImportUserDto extends PickDto(User, [
  'email',
  'firstName',
  'lastName',
  'avatar',
] as const) {
  @ExcelColumn({
    label: 'Email',
    key: true,
    example: 'nguyenvana@example.com',
    width: 28,
  })
  override email!: string;

  @ExcelColumn({ label: 'Tên', example: 'An', width: 18 })
  override firstName!: string;

  @ExcelColumn({ label: 'Họ và đệm', example: 'Nguyễn Văn', width: 22 })
  override lastName!: string;

  @ExcelColumn({
    label: 'Mật khẩu',
    required: true,
    sensitive: true,
    export: false,
    width: 20,
  })
  @IsString()
  @MinLength(8)
  @MaxLength(100)
  password!: string;

  @ExcelColumn({ label: 'Ảnh đại diện', width: 30 })
  override avatar?: string;

  @ExcelColumn({
    label: 'Vai trò',
    import: false,
    enumLabels: {
      [Role.ADMIN]: 'Quản trị viên',
      [Role.USER]: 'Người dùng',
    },
    width: 16,
  })
  role?: Role;

  @ExcelColumn({ label: 'Kích hoạt', import: false, width: 14 })
  isActive?: boolean;

  @ExcelColumn({
    label: 'Ngày tạo',
    import: false,
    format: 'dd/MM/yyyy HH:mm',
    width: 20,
  })
  createdAt?: Date;
}
