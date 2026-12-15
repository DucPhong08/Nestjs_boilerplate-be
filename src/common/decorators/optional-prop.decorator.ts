import { ValidateIf, type ValidationOptions } from 'class-validator';

/**
 * Thay thế an toàn cho @IsOptional(): chỉ bỏ qua khi giá trị là undefined,
 * từ chối null trên các cột NOT NULL thay vì để lọt xuống DB gây lỗi 500.
 */
export const OptionalProp = (
  validationOptions?: ValidationOptions,
): PropertyDecorator =>
  ValidateIf((_obj, value) => value !== undefined, validationOptions);
