import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsBoolean,
  IsString,
  Matches,
  MaxLength,
  MinLength,
  ValidateIf,
} from 'class-validator';
import { Role } from '@/common/constants';
import { ExcelColumn } from '@/infra/dto/field.decorator';
import { OmitConditionDto, PartialDto, PickDto } from '@/infra/dto/mapper';
import { User } from '../entities/user.entity';

export const AVATAR_URL_RE =
  /^(?:https?:\/\/[^\s/\\]\S*|\/images\/(?!\/)(?!.*\.\.)[^\\\s]+)$/i;

export class CreateUserDto extends PickDto(User, [
  'email',
  'firstName',
  'lastName',
  'avatar',
] as const) {
  @Matches(AVATAR_URL_RE)
  avatar?: string | null;

  @ApiProperty({ minLength: 8, maxLength: 100 })
  @IsString()
  @MinLength(8)
  @MaxLength(100)
  password!: string;
}

export class UpdateUserDto extends PartialDto(CreateUserDto) {
  @ApiPropertyOptional()
  @ValidateIf((_, value) => value !== undefined)
  @IsBoolean()
  isActive?: boolean;
}

export class UpdateProfileDto extends PartialDto(
  PickDto(User, ['firstName', 'lastName', 'avatar'] as const),
) {
  @Matches(AVATAR_URL_RE)
  avatar?: string | null;
}

export class UserConditionDto extends OmitConditionDto(User, [
  'password',
  'failedLoginAttempts',
  'lockedUntil',
] as const) {}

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
  email!: string;

  @ExcelColumn({ label: 'Tên', example: 'An', width: 18 })
  firstName!: string;

  @ExcelColumn({ label: 'Họ và đệm', example: 'Nguyễn Văn', width: 22 })
  lastName!: string;

  @ExcelColumn({
    label: 'Mật khẩu',
    required: true,
    sensitive: true,
    export: false,
    width: 20,
  })
  @ApiProperty({ minLength: 8, maxLength: 100 })
  @IsString()
  @MinLength(8)
  @MaxLength(100)
  password!: string;

  @ExcelColumn({ label: 'Ảnh đại diện', width: 30 })
  @Matches(AVATAR_URL_RE)
  avatar?: string | null;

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
