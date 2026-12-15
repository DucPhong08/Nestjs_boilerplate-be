import {
  type CallHandler,
  type ExecutionContext,
  Injectable,
  type NestInterceptor,
  Optional,
  RequestTimeoutException,
  SetMetadata,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { type Observable, throwError, TimeoutError } from 'rxjs';
import { catchError, timeout } from 'rxjs/operators';

export const ROUTE_TIMEOUT_KEY = 'route:timeout_ms';
export const SetTimeout = (ms: number): MethodDecorator & ClassDecorator =>
  SetMetadata(ROUTE_TIMEOUT_KEY, ms);

@Injectable()
export class TimeoutInterceptor implements NestInterceptor {
  constructor(
    private readonly timeoutMs: number = 15_000,
    @Optional() private readonly reflector?: Reflector,
  ) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const customMs = this.reflector?.getAllAndOverride<number>(
      ROUTE_TIMEOUT_KEY,
      [context.getHandler(), context.getClass()],
    );
    const effectiveMs = customMs ?? this.timeoutMs;
    if (effectiveMs <= 0) return next.handle();

    return next.handle().pipe(
      timeout(effectiveMs),
      catchError((err: unknown) => {
        if (err instanceof TimeoutError) {
          return throwError(
            () => new RequestTimeoutException('error-request-timeout'),
          );
        }
        return throwError(() => err);
      }),
    );
  }
}
