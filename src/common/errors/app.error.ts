export interface ErrorDetail {
  field?: string;
  code: string;
  message: string;
  args?: Record<string, unknown>;
}

export class AppError extends Error {
  constructor(
    public readonly code: string,
    public readonly status: number,
    public readonly details?: ErrorDetail[],
    public readonly args?: Record<string, unknown>,
  ) {
    super(code);
    this.name = 'AppError';
  }

  static badRequest(
    code: string,
    details?: ErrorDetail[],
    args?: Record<string, unknown>,
  ): AppError {
    return new AppError(code, 400, details, args);
  }

  static unauthorized(
    code = 'UNAUTHORIZED',
    args?: Record<string, unknown>,
  ): AppError {
    return new AppError(code, 401, undefined, args);
  }

  static forbidden(
    code = 'FORBIDDEN',
    args?: Record<string, unknown>,
  ): AppError {
    return new AppError(code, 403, undefined, args);
  }

  static notFound(
    code = 'RECORD_NOT_FOUND',
    args?: Record<string, unknown>,
  ): AppError {
    return new AppError(code, 404, undefined, args);
  }

  static conflict(
    code: string,
    details?: ErrorDetail[],
    args?: Record<string, unknown>,
  ): AppError {
    return new AppError(code, 409, details, args);
  }

  static unprocessable(
    code: string,
    details?: ErrorDetail[],
    args?: Record<string, unknown>,
  ): AppError {
    return new AppError(code, 422, details, args);
  }

  static serviceUnavailable(
    code = 'SERVICE_UNAVAILABLE',
    args?: Record<string, unknown>,
  ): AppError {
    return new AppError(code, 503, undefined, args);
  }
}
