import type { Type as NestType } from '@nestjs/common';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { plainToInstance, Type } from 'class-transformer';
import {
  IsBoolean,
  IsDate,
  IsDefined,
  IsOptional,
  IsString,
  IsUrl,
  validate,
} from 'class-validator';
import { AppError } from '@/common/errors/app.error';
import { flattenErrors } from '@/common/utils';

export class GeneralInfo {
  @ApiProperty({ description: 'Tên ứng dụng' })
  @IsString()
  appName!: string;

  @ApiPropertyOptional({ description: 'Mô tả ứng dụng' })
  @IsOptional()
  @IsString()
  appDescription?: string;

  @ApiPropertyOptional({ description: 'Logo ứng dụng (URL)' })
  @IsOptional()
  @IsUrl()
  appLogo?: string;

  @ApiPropertyOptional({ description: 'Ngôn ngữ mặc định' })
  @IsOptional()
  @IsString()
  defaultLanguage?: string;

  @ApiPropertyOptional({ description: 'Múi giờ' })
  @IsOptional()
  @IsString()
  timezone?: string;

  @ApiPropertyOptional({ description: 'Email liên hệ' })
  @IsOptional()
  @IsString()
  contactEmail?: string;

  @ApiPropertyOptional({ description: 'Số điện thoại liên hệ' })
  @IsOptional()
  @IsString()
  contactPhone?: string;

  @ApiPropertyOptional({ description: 'Địa chỉ' })
  @IsOptional()
  @IsString()
  address?: string;
}

export class MaintenanceSettings {
  @ApiProperty({ description: 'Thời gian bắt đầu bảo trì' })
  @Type(() => Date)
  @IsDate()
  scheduledStart!: Date;

  @ApiProperty({ description: 'Thời gian kết thúc bảo trì' })
  @Type(() => Date)
  @IsDate()
  scheduledEnd!: Date;

  @ApiProperty({ description: 'Tiêu đề bảo trì (Tiếng Việt)' })
  @IsString()
  titleVi!: string;

  @ApiProperty({ description: 'Tiêu đề bảo trì (Tiếng Anh)' })
  @IsString()
  titleEn!: string;

  @ApiPropertyOptional({
    description: 'Nội dung thông báo bảo trì (Tiếng Việt)',
  })
  @IsOptional()
  @IsString()
  messageVi?: string;

  @ApiPropertyOptional({
    description: 'Nội dung thông báo bảo trì (Tiếng Anh)',
  })
  @IsOptional()
  @IsString()
  messageEn?: string;

  @ApiPropertyOptional({ description: 'Có bật chế độ bảo trì không' })
  @IsOptional()
  @IsBoolean()
  enabled?: boolean;
}

export class UpdateSettingDto {
  @IsDefined({ message: 'error-setting-invalid' })
  value!: unknown;
}

export const SETTING_SCHEMA = {
  MAINTENANCE_SETTINGS: MaintenanceSettings,
  GENERAL_INFO: GeneralInfo,
} as const;

export type SettingKey = keyof typeof SETTING_SCHEMA;

export type SettingValue<K extends SettingKey = SettingKey> = InstanceType<
  (typeof SETTING_SCHEMA)[K]
>;

export const SettingKey = {
  MAINTENANCE_SETTINGS: 'MAINTENANCE_SETTINGS',
  GENERAL_INFO: 'GENERAL_INFO',
} as const satisfies { readonly [K in SettingKey]: K };

export async function validateSetting<K extends SettingKey>(
  key: K,
  value: Record<string, unknown>,
): Promise<SettingValue<K>> {
  const ValueClass: NestType<object> = SETTING_SCHEMA[key];
  const instance = plainToInstance(ValueClass, value);
  const errors = await validate(instance, {
    whitelist: true,
    forbidNonWhitelisted: true,
    stopAtFirstError: true,
  });
  if (errors.length > 0) {
    throw AppError.badRequest(
      'error-setting-invalid',
      flattenErrors(errors, { mapWhitelistCode: true }),
    );
  }
  return instance as SettingValue<K>;
}
