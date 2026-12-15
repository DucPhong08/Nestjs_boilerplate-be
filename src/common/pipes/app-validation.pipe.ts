import { type ValidationError, ValidationPipe } from '@nestjs/common';
import { AppError, type ErrorDetail } from '../errors/app.error';

function collectDetails(
  errors: ValidationError[],
  parentPath = '',
): ErrorDetail[] {
  const details: ErrorDetail[] = [];

  for (const err of errors) {
    const field = parentPath ? `${parentPath}.${err.property}` : err.property;
    if (err.constraints) {
      for (const [rule, message] of Object.entries(err.constraints)) {
        details.push({
          field,
          code: rule === 'whitelistValidation' ? 'FIELD_NOT_ALLOWED' : rule,
          message,
        });
      }
    }
    if (err.children?.length) {
      details.push(...collectDetails(err.children, field));
    }
  }

  return details;
}

export const createValidationPipe = (): ValidationPipe =>
  new ValidationPipe({
    whitelist: true,
    forbidNonWhitelisted: true,
    transform: true,
    exceptionFactory: (errors: ValidationError[]) =>
      AppError.badRequest('VALIDATION_ERROR', collectDetails(errors)),
  });
