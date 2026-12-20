import {
  applyDecorators,
  createParamDecorator,
  SetMetadata,
  type ExecutionContext,
} from '@nestjs/common';
import { ApiBearerAuth } from '@nestjs/swagger';
import type { Request } from 'express';
import { AUDIT_LOG_KEY, Role, type AuditAction } from './constants';
import type { AuthUser } from './interfaces/auth-user';

export const IS_PUBLIC_KEY = 'isPublic';
export const Public = () => SetMetadata(IS_PUBLIC_KEY, true);

export const ROLES_KEY = 'roles';
export const Authorize = (role: Role, ...roles: Role[]) =>
  applyDecorators(ApiBearerAuth(), SetMetadata(ROLES_KEY, [role, ...roles]));

export const Authenticated = () =>
  Authorize(...(Object.values(Role) as [Role, ...Role[]]));

// Quyền của route sinh tự động: 'public' mở route, thiếu hoặc rỗng thì chỉ ADMIN
export const Access = (policy?: 'public' | readonly Role[]) => {
  if (policy === 'public') return Public();
  const [role = Role.ADMIN, ...roles] = policy ?? [];
  return Authorize(role, ...roles);
};

export const ReqUser = createParamDecorator(
  (field: keyof AuthUser | undefined, ctx: ExecutionContext) => {
    const { user } = ctx.switchToHttp().getRequest<Request>();
    return field ? user?.[field] : user;
  },
);

export interface AuditLogProps {
  action?: string;
  description?: string;
  sourceId?: string;
  metadata?: Record<string, unknown>;
  logResponse?: boolean;
  logError?: boolean;
  uId?: string;
  uCode?: string;
  uName?: string;
  uEmail?: string;
}

export interface AuditableOptions extends Omit<AuditLogProps, 'action'> {
  action?: AuditAction | (string & {});
}

export const Auditable = (
  options: AuditableOptions = {},
): MethodDecorator & ClassDecorator => SetMetadata(AUDIT_LOG_KEY, options);
