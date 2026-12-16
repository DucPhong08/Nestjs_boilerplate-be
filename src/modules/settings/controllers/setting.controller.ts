import {
  Controller,
  createParamDecorator,
  type ExecutionContext,
  Get,
  Injectable,
  Param,
  ParseEnumPipe,
  type PipeTransform,
  Put,
  type Type,
} from '@nestjs/common';
import { ApiBody, ApiParam, ApiTags } from '@nestjs/swagger';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import type { Request } from 'express';
import { AuditAction, Role } from '@/common/constants';
import { Auditable, Authorize } from '@/common/decorators';
import { AppError } from '@/common/errors/app.error';
import { flattenErrors, isPlainObject } from '@/common/utils';
import {
  SETTING_SCHEMA,
  SettingKey,
  UpdateSettingDto,
  type SettingValue,
} from '../dto/setting.dto';
import type { Setting } from '../entities/setting.entity';
import { SettingService } from '../services/setting.service';

export interface SettingRawPayload {
  key: unknown;
  body: unknown;
}

export interface SettingPayloadInput<K extends SettingKey = SettingKey> {
  key: K;
  value: SettingValue<K>;
}

export const SettingPayload = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): SettingRawPayload => {
    const req = ctx.switchToHttp().getRequest<Request>();
    return { key: req.params?.key, body: req.body };
  },
);

@Injectable()
export class SettingValuePipe implements PipeTransform<
  SettingRawPayload,
  Promise<SettingPayloadInput>
> {
  async transform(raw: SettingRawPayload): Promise<SettingPayloadInput> {
    if (
      typeof raw?.key !== 'string' ||
      !Object.hasOwn(SETTING_SCHEMA, raw.key)
    ) {
      throw AppError.badRequest('error-setting-invalid');
    }
    if (!isPlainObject(raw.body) || !isPlainObject(raw.body.value)) {
      throw AppError.badRequest('error-setting-invalid');
    }

    const key = raw.key as SettingKey;
    const ValueClass: Type<object> = SETTING_SCHEMA[key];
    const instance = plainToInstance(ValueClass, raw.body.value);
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

    return { key, value: instance as SettingValue<SettingKey> };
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
  updateByKey(
    @Param('key') key: SettingKey,
    @SettingPayload(SettingValuePipe) payload: SettingPayloadInput,
  ): Promise<Setting> {
    void key;
    return this.settingService.set(payload.key, payload.value);
  }
}
