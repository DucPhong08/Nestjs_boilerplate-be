import {
  Body,
  Controller,
  Get,
  Injectable,
  Param,
  ParseEnumPipe,
  type PipeTransform,
  Put,
} from '@nestjs/common';
import { ApiBody, ApiParam, ApiTags } from '@nestjs/swagger';
import { AuditAction, Role } from '@/common/constants';
import { Auditable, Authorize } from '@/common/decorators';
import { AppError } from '@/common/errors/app.error';
import { isPlainObject } from '@/common/utils';
import {
  SETTING_SCHEMA,
  SettingKey,
  UpdateSettingDto,
  validateSetting,
  type SettingValue,
} from '../dto/setting.dto';
import type { Setting } from '../entities/setting.entity';
import { SettingService } from '../services/setting.service';

@Injectable()
class SettingKeyPipe implements PipeTransform<unknown, SettingKey> {
  transform(value: unknown): SettingKey {
    if (typeof value !== 'string' || !Object.hasOwn(SETTING_SCHEMA, value)) {
      throw AppError.badRequest('error-setting-invalid');
    }
    return value as SettingKey;
  }
}

@Injectable()
class SettingBodyPipe implements PipeTransform<
  unknown,
  { value: Record<string, unknown> }
> {
  transform(raw: unknown): { value: Record<string, unknown> } {
    if (!isPlainObject(raw) || !isPlainObject(raw.value)) {
      throw AppError.badRequest('error-setting-invalid');
    }
    return { value: raw.value };
  }
}

@ApiTags('settings')
@Controller('settings')
@Authorize(Role.ADMIN)
export class SettingController {
  constructor(private readonly settingService: SettingService) {}

  @Get('key/:key')
  @ApiParam({ name: 'key', enum: SettingKey })
  getByKey(
    @Param('key', new ParseEnumPipe(SettingKey)) key: SettingKey,
  ): Promise<{ key: SettingKey; value: SettingValue<SettingKey> }> {
    return this.settingService.get(key);
  }

  @Put('key/:key/value')
  @ApiParam({ name: 'key', enum: SettingKey })
  @ApiBody({ type: UpdateSettingDto })
  @Auditable({
    action: AuditAction.UPDATE,
    description: 'Cập nhật giá trị cấu hình',
  })
  async updateByKey(
    @Param('key', SettingKeyPipe) key: SettingKey,
    // Giữ metatype runtime là Object để APP_PIPE không chặn {} hay field lạ bằng VALIDATION_ERROR
    @Body(SettingBodyPipe) body: { value: Record<string, unknown> },
  ): Promise<Setting> {
    const value = await validateSetting(key, body.value);
    return this.settingService.set(key, value);
  }
}
