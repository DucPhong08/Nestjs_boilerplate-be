import { applyDecorators, SetMetadata } from '@nestjs/common';
import { ApiBearerAuth } from '@nestjs/swagger';
import { Role } from '@/common/constants/role.constant';

export const ROLES_KEY = 'roles';

export const Authorize = (...roles: Role[]) =>
  applyDecorators(
    ApiBearerAuth(),
    SetMetadata(ROLES_KEY, roles.length ? roles : [Role.ADMIN]),
  );
