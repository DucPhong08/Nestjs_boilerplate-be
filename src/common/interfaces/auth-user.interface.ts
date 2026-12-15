import type { Role } from '@/common/constants/role.constant';

export interface IAuthUser {
  id: string;
  email: string;
  role: Role;
  sessionId: string;
}

declare global {
  namespace Express {
    interface User extends IAuthUser {}
  }
}
