import type { Role } from '@/common/constants';

export interface AuthUser {
  id: string;
  email: string;
  role: Role;
  sessionId: string;
}

declare global {
  namespace Express {
    interface User extends AuthUser {}
  }
}
