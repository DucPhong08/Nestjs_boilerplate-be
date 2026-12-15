export interface ErrorDetail {
  field?: string;
  code: string;
  message: string;
}

export class AppError extends Error {
  constructor(
    public readonly code: string,
    public readonly status: number,
    public readonly details?: ErrorDetail[],
  ) {
    super(code);
    this.name = 'AppError';
  }

  static badRequest(code: string, details?: ErrorDetail[]): AppError {
    return new AppError(code, 400, details);
  }

  static unauthorized(code = 'UNAUTHORIZED'): AppError {
    return new AppError(code, 401);
  }

  static forbidden(code = 'FORBIDDEN'): AppError {
    return new AppError(code, 403);
  }

  static notFound(code = 'RECORD_NOT_FOUND'): AppError {
    return new AppError(code, 404);
  }

  static conflict(code: string, details?: ErrorDetail[]): AppError {
    return new AppError(code, 409, details);
  }

  static unprocessable(code: string, details?: ErrorDetail[]): AppError {
    return new AppError(code, 422, details);
  }

  static serviceUnavailable(code = 'SERVICE_UNAVAILABLE'): AppError {
    return new AppError(code, 503);
  }
}
