import {
  applyDecorators,
  createParamDecorator,
  SetMetadata,
  type ExecutionContext,
} from '@nestjs/common';
import { ApiBearerAuth } from '@nestjs/swagger';
import type { Request } from 'express';
import {
  AUDIT_LOG_KEY,
  Role,
  type AuditAction,
  type AuditLogProps,
} from './constants';
import type { AuthUser } from './interfaces/auth-user';

export const IS_PUBLIC_KEY = 'isPublic';
export const Public = () => SetMetadata(IS_PUBLIC_KEY, true);

export const ROLES_KEY = 'roles';
export const Authorize = (...roles: Role[]) =>
  applyDecorators(
    ApiBearerAuth(),
    SetMetadata(ROLES_KEY, roles.length ? roles : [Role.ADMIN]),
  );

export const ReqUser = createParamDecorator(
  (field: keyof AuthUser | undefined, ctx: ExecutionContext) => {
    const { user } = ctx.switchToHttp().getRequest<Request>();
    return field ? user?.[field] : user;
  },
);

export interface AuditableOptions extends Omit<AuditLogProps, 'action'> {
  action?: AuditAction | (string & {});
}

export const Auditable = (
  options: AuditableOptions = {},
): MethodDecorator & ClassDecorator => SetMetadata(AUDIT_LOG_KEY, options);
