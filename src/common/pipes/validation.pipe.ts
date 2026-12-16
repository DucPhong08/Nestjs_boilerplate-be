import { type ValidationError, ValidationPipe } from '@nestjs/common';
import { AppError } from '../errors/app.error';
import { flattenErrors } from '../utils';

export const validationPipe = (): ValidationPipe =>
  new ValidationPipe({
    whitelist: true,
    forbidNonWhitelisted: true,
    transform: true,
    exceptionFactory: (errors: ValidationError[]) =>
      AppError.badRequest(
        'VALIDATION_ERROR',
        flattenErrors(errors, { mapWhitelistCode: true }),
      ),
  });
