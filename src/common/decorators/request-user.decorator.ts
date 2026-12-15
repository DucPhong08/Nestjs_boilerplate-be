import { createParamDecorator, type ExecutionContext } from '@nestjs/common';
import type { Request } from 'express';
import type { IAuthUser } from '@/common/interfaces/auth-user.interface';

export const ReqUser = createParamDecorator(
  (field: keyof IAuthUser | undefined, ctx: ExecutionContext) => {
    const { user } = ctx.switchToHttp().getRequest<Request>();
    return field ? user?.[field] : user;
  },
);
