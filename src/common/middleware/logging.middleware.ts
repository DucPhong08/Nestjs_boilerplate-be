import { randomUUID } from 'node:crypto';
import { Injectable, Logger, type NestMiddleware } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import { runWithRequestId } from '../utils';

const SAFE_REQ_ID_RE = /^[a-zA-Z0-9._-]{1,128}$/;

@Injectable()
export class LoggingMiddleware implements NestMiddleware {
  private readonly logger = new Logger('HTTP');

  use(request: Request, response: Response, next: NextFunction): void {
    const incoming = request.headers['x-request-id'];
    const rawId = Array.isArray(incoming) ? incoming[0] : incoming;
    const requestId =
      rawId && SAFE_REQ_ID_RE.test(rawId) ? rawId : randomUUID();

    response.setHeader('X-Request-Id', requestId);
    const startedAt = process.hrtime.bigint();
    // Bỏ query string: callback OAuth mang mã đăng nhập, bộ lọc có thể chứa email
    const [path] = request.originalUrl.split('?');

    // 'close' tới cả khi client ngắt giữa chừng, còn 'finish' thì không
    response.on('close', () => {
      const durationMs =
        Number(process.hrtime.bigint() - startedAt) / 1_000_000;
      const aborted = response.writableFinished ? '' : ' (ngắt giữa chừng)';
      this.logger.log(
        `[${requestId}] ${request.method} ${path} ${response.statusCode} ${durationMs.toFixed(2)}ms${aborted}`,
      );
    });

    runWithRequestId(requestId, next);
  }
}
